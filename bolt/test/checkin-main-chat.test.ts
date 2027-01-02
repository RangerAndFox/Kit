import { beforeEach, expect, it, vi } from 'vitest'
import type { App } from '@slack/bolt'

const mocks = vi.hoisted(() => ({
  database: vi.fn(), insert: vi.fn(), readCheckin: vi.fn(), parse: vi.fn(),
  getTask: vi.fn(), logHours: vi.fn(), postMessage: vi.fn(), createMock: vi.fn(),
}))
vi.mock('@anthropic-ai/sdk', () => ({ default: class { messages = { create: mocks.createMock } } }))
vi.mock('../../src/lib/supabase/admin', () => ({ createAdminClient: mocks.database }))
vi.mock('../src/checkins/user-tz', () => ({ resolveUserTimezone: async () => 'America/Los_Angeles' }))
vi.mock('../src/checkins/reply', async () => ({
  ...await vi.importActual('../src/checkins/reply'),
  findOpenCheckin: async () => null,
  parseReplyWithLLM: mocks.parse,
  resolveHarvestProject: async () => ({ resolution: 'matched', project: { id: 22, name: 'Rayfin' } }),
}))
vi.mock('../src/checkins/reply-ownership', async () => ({
  ...await vi.importActual('../src/checkins/reply-ownership'),
  checkinActionIsCurrent: async () => true,
}))
vi.mock('../../src/lib/harvest/client', async () => ({
  ...await vi.importActual('../../src/lib/harvest/client'),
  getDefaultTask: mocks.getTask,
  createTimeEntry: mocks.logHours,
}))

import { handleConversationalMessage } from '../src/handlers/messages'
import { handleCheckinConfirm } from '../src/checkins/confirm'

const app = {
  client: { chat: { postMessage: mocks.postMessage }, users: { info: async () => ({ user: { profile: {} } }) } },
} as unknown as App
const staff = { id: 'staff', slack_user_id: 'U1', employment_type: 'employee', harvest_user_id: 11 }

beforeEach(() => {
  vi.resetAllMocks()
  mocks.createMock.mockResolvedValue({ stop_reason: 'tool_use', content: [
    { type: 'tool_use', id: 'h', name: 'log_hours', input: { report: '2h on Rayfin', also_asked: false } },
  ] })
  mocks.parse.mockResolvedValue({ entries: [{ projectQuery: 'Rayfin', hours: 2 }] })
  mocks.getTask.mockResolvedValue({ id: 33, name: 'Production' })
  mocks.logHours.mockImplementation(async ({ spentDate }) => ({
    id: 44, hours: 2, spent_date: spentDate, project: { name: 'Rayfin' }, task: { name: 'Production' },
  }))
  mocks.database.mockReturnValue({
    from(table: string) {
      if (table === 'staff') {
        const query = { eq: () => query, maybeSingle: async () => ({ data: staff }), limit: async () => ({ data: [staff] }) }
        return { select: () => query }
      }
      if (table === 'daily_hours_checkins') {
        const claimed = { eq: () => claimed, select: async () => ({ data: [{ id: 'checkin' }] }) }
        return {
          insert: mocks.insert.mockReturnValue({ select: () => ({ single: async () => ({ data: { id: 'checkin' } }) }) }),
          select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: mocks.readCheckin() }) }) }),
          update: () => claimed,
        }
      }
      throw new Error(`Unexpected table ${table}`)
    },
  })
  mocks.readCheckin.mockImplementation(() => ({ ...mocks.insert.mock.calls[0][0], id: 'checkin' }))
})

function sendHours(assistantThreadTs: string) {
  return handleConversationalMessage({
    app, channelId: 'DKIT', userId: 'U1', teamId: '', messageText: 'I worked 2h on Rayfin',
    messageTs: '2.0', threadTs: assistantThreadTs, assistantThreadTs,
    channelType: 'im', isDirectMention: false,
  })
}

it.each([['main DM with fallback thread timestamp', '2.0'], ['existing Assistant thread', '1.0']])(
  'keeps the review card and Harvest receipt in the main DM: %s',
  async (_label, assistantThreadTs) => {
    await sendHours(assistantThreadTs)
    expect(mocks.insert).toHaveBeenCalledWith(expect.objectContaining({ dm_channel_id: 'DKIT', dm_ts: '2.0', reply_ts: '2.0' }))
    expect(mocks.logHours).not.toHaveBeenCalled()
    await handleCheckinConfirm({ app, client: app.client, body: {}, checkinId: 'checkin', actorSlackUserId: 'U1' })

    expect(mocks.logHours).toHaveBeenCalledOnce()
    expect(mocks.postMessage).toHaveBeenCalledTimes(2)
    const [card, receipt] = mocks.postMessage.mock.calls.map(([message]) => message)
    expect(card).toMatchObject({ channel: 'DKIT', text: 'Confirm hours' })
    expect(receipt).toMatchObject({ channel: 'DKIT', text: expect.stringMatching(/^Logged 2h for .+: Rayfin 2\.$/) })
    expect(card).not.toHaveProperty('thread_ts')
    expect(receipt).not.toHaveProperty('thread_ts')
  },
)

it('keeps the hours parse error in the main chat without creating a check-in', async () => {
  mocks.parse.mockRejectedValueOnce(new Error('parse unavailable'))
  await sendHours('1.0')
  expect(mocks.postMessage).toHaveBeenCalledExactlyOnceWith({ channel: 'DKIT', text: expect.stringContaining('I didn’t catch that') })
  expect(mocks.insert).not.toHaveBeenCalled()
})
