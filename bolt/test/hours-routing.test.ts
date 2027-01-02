import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { App } from '@slack/bolt'

/** Who decides that a DM is a timesheet? The model is faked: these prove the routing, not its judgment. */
const { createMock, runSpecialist, findOpen, reply, parsedText, passOver, adhoc } = vi.hoisted(() => ({
  createMock: vi.fn(), runSpecialist: vi.fn(), findOpen: vi.fn(), reply: vi.fn(), parsedText: vi.fn(), passOver: vi.fn(), adhoc: vi.fn(),
}))
vi.mock('@anthropic-ai/sdk', () => ({ default: class { messages = { create: createMock } } }))
vi.mock('../src/llm/specialist', () => ({ runSpecialist }))
vi.mock('../src/checkins/reply', async () => ({
  ...await vi.importActual('../src/checkins/reply'),
  findOpenCheckin: findOpen, handleCheckinReply: reply, handleParsedCheckinText: parsedText, passOverCheckinReply: passOver,
}))
vi.mock('../src/checkins/adhoc', () => ({ handleAdhocHoursEntry: adhoc }))

import { handleConversationalMessage } from '../src/handlers/messages'
import { answeredHoursCard } from '../src/checkins/hours-card'
import { opensWithHours } from '../src/checkins/reply-intent'
import { resetMemoryForTest } from '../src/llm/memory'

const OPEN = { id: 'c1', status: 'sent', dm_channel_id: 'D1', check_in_date: '2027-01-04', candidate_projects: [{}, {}] }
type Post = { ts: string; bot_id?: string; text?: string; latest_reply?: string; thread_ts?: string; blocks?: unknown[] }
const card = (ts: string): Post => ({ ts, bot_id: 'BKIT', text: 'Confirm hours', blocks: [{ type: 'actions', elements: [{ action_id: 'checkin_confirm', value: `c${ts}` }] }] })
const kitSaid = (ts: string, text = 'Want me to check Frame.io?'): Post => ({ ts, bot_id: 'BKIT', text })

function slack(history: Post[] = [], replies: Post[] = []) {
  const postMessage = vi.fn().mockResolvedValue({ ok: true, ts: '99.0' })
  return { postMessage, app: { client: {
    auth: { test: async () => ({ user_id: 'UKIT' }) },
    chat: { postMessage },
    users: { info: async () => ({ user: { profile: {} } }) },
    assistant: { threads: { setStatus: async () => ({}) } },
    conversations: { history: async () => ({ messages: history }), replies: async () => ({ messages: replies }) },
  } } as unknown as App }
}
const say = (app: App, messageText: string, channelType = 'im') => handleConversationalMessage({
  app, channelId: 'D1', userId: 'U1', teamId: '', messageText, messageTs: '50.0', threadTs: '50.0', assistantThreadTs: '50.0', channelType, isDirectMention: false,
})
const text = (value: string) => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: value }] })
const logs = (report: string, also_asked = false) => ({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'h', name: 'log_hours', input: { report, also_asked } }] })
const tools = () => createMock.mock.calls[0][0].tools.map((tool: { name: string }) => tool.name)

beforeEach(() => {
  vi.resetAllMocks()
  resetMemoryForTest()
  findOpen.mockResolvedValue(null)
  passOver.mockResolvedValue(undefined)
})

describe('Kit decides whether a DM reports hours', () => {
  it.each(['can you trim the 30 min cut for Rayfin?', 'remind me in 2 hours', 'is the 2h film on Frame.io?'])(
    'answers “%s” and keeps the check-in open', async (message) => {
      findOpen.mockResolvedValue(OPEN)
      createMock.mockResolvedValueOnce(text('On it.'))
      const { app, postMessage } = slack()
      await say(app, message)
      expect(postMessage.mock.calls[0][0].text).toBe('On it.')
      expect(reply).not.toHaveBeenCalled()
      expect(adhoc).not.toHaveBeenCalled()
      expect(passOver).toHaveBeenCalledWith(OPEN, '50.0')
    })
  it('uses an answer with no digits, and says nothing beside the card', async () => {
    findOpen.mockResolvedValue(OPEN)
    reply.mockResolvedValue(true)
    createMock.mockResolvedValueOnce(logs('4h on Rayfin'))
    const { app, postMessage } = slack()
    await say(app, 'put me down for four on Rayfin')
    expect(reply).toHaveBeenCalledWith(expect.objectContaining({ open: OPEN, replyText: '4h on Rayfin', replyTs: '50.0', readByKit: true }))
    expect(JSON.stringify(createMock.mock.calls[0][0].messages)).toContain('2027-01-04')
    expect(postMessage).not.toHaveBeenCalled()
    expect(passOver).not.toHaveBeenCalled()
  })
  it('starts a new card when no check-in is open, and asks when nothing could be read', async () => {
    adhoc.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    createMock.mockResolvedValue(logs('4h on Rayfin'))
    const { app, postMessage } = slack()
    await say(app, '4h on Rayfin')
    expect(adhoc).toHaveBeenCalledWith(expect.objectContaining({ messageText: '4h on Rayfin' }))
    expect(postMessage).not.toHaveBeenCalled()
    await say(app, '4h on Rayfin')
    expect(postMessage.mock.calls[0][0].text).toContain('which project or how long')
  })
  it('posts the card once and still answers the rest of the message', async () => {
    adhoc.mockResolvedValue(true)
    createMock.mockResolvedValueOnce(logs('4h on Rayfin', true)).mockResolvedValueOnce(logs('4h on Rayfin', true)).mockResolvedValueOnce(text('V3 is up.'))
    const { app, postMessage } = slack()
    await say(app, '4h on Rayfin. is V3 up?')
    expect(adhoc).toHaveBeenCalledOnce()
    expect(postMessage.mock.calls.map(([message]) => message.text)).toEqual(['V3 is up.'])
    // The card comes last, so a typed yes still confirms it.
    expect(adhoc.mock.invocationCallOrder[0]).toBeGreaterThan(postMessage.mock.invocationCallOrder[0])
  })
  it('still shows the card when answering the rest fails', async () => {
    adhoc.mockResolvedValue(true)
    createMock.mockResolvedValueOnce(logs('4h on Rayfin', true)).mockRejectedValueOnce(new Error('overloaded'))
    await say(slack().app, '4h on Rayfin. is V3 up?')
    expect(adhoc).toHaveBeenCalledOnce()
  })
  it('reads hours that mention onboarding or a Frame.io link as hours', async () => {
    adhoc.mockResolvedValue(true)
    for (const message of ['2h onboarding Sam to Rayfin', '3h on https://f.io/abc123']) {
      createMock.mockResolvedValueOnce(logs(message))
      await say(slack().app, message)
      expect(adhoc).toHaveBeenLastCalledWith(expect.objectContaining({ messageText: message }))
    }
  })
  it('says so when the card could not be saved', async () => {
    adhoc.mockRejectedValue(new Error('db down'))
    createMock.mockResolvedValueOnce(logs('4h on Rayfin'))
    const { app, postMessage } = slack()
    await say(app, '4h on Rayfin')
    expect(postMessage.mock.calls[0][0].text).toContain('didn’t save')
  })
  it('is not offered in a channel', async () => {
    createMock.mockResolvedValueOnce(logs('4h on Rayfin')).mockResolvedValueOnce(text('DM me your hours.'))
    await say(slack().app, '4h on Rayfin', 'channel')
    expect(tools()).not.toContain('log_hours')
    expect(adhoc).not.toHaveBeenCalled()
  })
  it.each(['skip', 'day off', '4 2'])('takes the exact reply “%s” without the model', async (message) => {
    findOpen.mockResolvedValue(OPEN)
    reply.mockResolvedValue(true)
    await say(slack().app, message)
    expect(reply).toHaveBeenCalledOnce()
    expect(createMock).not.toHaveBeenCalled()
  })
})

describe('a typed yes', () => {
  it('confirms the hours card Kit just posted', async () => {
    parsedText.mockResolvedValue(true)
    await say(slack([card('40.0')]).app, 'yes')
    expect(parsedText).toHaveBeenCalledOnce()
    expect(createMock).not.toHaveBeenCalled()
  })
  it('answers Kit’s newer question without logging hours', async () => {
    createMock.mockResolvedValueOnce(text('V3 is the newest.'))
    const { app, postMessage } = slack([kitSaid('45.0'), card('40.0')])
    await say(app, 'yes')
    expect(parsedText).not.toHaveBeenCalled()
    expect(postMessage.mock.calls[0][0].text).toBe('V3 is the newest.')
  })
  const asks = (history: Post[], replies: Post[] = [], threadTs?: string) =>
    answeredHoursCard({ app: slack(history, replies).app, channelId: 'D1', messageTs: '50.0', threadTs })
  it('knows which card it answers', async () => {
    expect(await asks([])).toBe(null)
    expect(await asks([kitSaid('30.0'), card('40.0')])).toBe('c40.0')
    expect(await asks([card('40.0'), card('30.0')])).toBe('c40.0')
    expect(await asks([{ ts: '20.0', latest_reply: '45.0' }, card('40.0')])).toBe(null)
    expect(await asks([{ ts: '20.0', latest_reply: '50.0' }, card('40.0')], [kitSaid('30.0'), { ts: '35.0', text: '4h on Rayfin' }], '20.0')).toBe('c40.0')
    expect(await asks([{ ts: '20.0', latest_reply: '50.0' }, card('40.0')], [kitSaid('45.0')], '20.0')).toBe(null)
  })
  it('finds Kit’s question in a thread that was answered later', async () => {
    const thread = { ts: '20.0', latest_reply: '55.0' }
    expect(await asks([thread, card('40.0')], [kitSaid('45.0'), kitSaid('55.0')])).toBe(null)
    expect(await asks([thread, card('40.0')], [kitSaid('30.0'), kitSaid('55.0')])).toBe('c40.0')
  })
  it('answers Kit’s question when the reply is right under it, even if a card came later', async () => {
    const thread = { ts: '20.0', latest_reply: '50.0' }
    const question = [{ ts: '20.0', text: '4h on Rayfin. is V3 up?' }, kitSaid('30.0', 'Found two. Want the latest?')]
    expect(await asks([thread, card('40.0')], question, '20.0')).toBe(null)
    expect(await asks([thread, card('40.0')], [...question, { ts: '50.0', text: 'no' }])).toBe(null)
    // An answer that asks nothing leaves the later card as the only thing to say yes to.
    expect(await asks([thread, card('40.0')], [kitSaid('30.0', 'IQ is due Friday: <https://x.co/a?b=1>')], '20.0')).toBe('c40.0')
  })
  it('does not log hours when Slack can’t be read', async () => {
    const { app } = slack()
    app.client.conversations.history = vi.fn().mockRejectedValue(new Error('ratelimited')) as never
    expect(await answeredHoursCard({ app, channelId: 'D1', messageTs: '50.0' })).toBe(null)
  })
  it('keeps review notes that mention a duration on the Frame.io path', () => {
    for (const note of ['notes on the 30 min cut https://f.io/abc', 'at 2 min the logo jumps', '2 min in, the logo jumps']) expect(opensWithHours(note)).toBe(false)
    for (const hours of ['3h on https://f.io/abc', 'I worked 2.5 hours onboarding Sam', 'log 4h on Rayfin']) expect(opensWithHours(hours)).toBe(true)
  })
})
