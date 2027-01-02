import { beforeEach, expect, it, vi } from 'vitest'
import type { App } from '@slack/bolt'

const { from } = vi.hoisted(() => ({ from: vi.fn() }))
vi.mock('../../src/lib/supabase/admin', () => ({ createAdminClient: () => ({ from, rpc: vi.fn() }) }))
import { passOverCheckinReply } from '../src/checkins/reply'
import { makeReplyRecoveryDeps } from '../src/checkins/reply-recovery'

const ROW = { id: 'c1', staff_id: 's1', slack_user_id: 'U1', check_in_date: '2027-01-04', status: 'sent', dm_channel_id: 'D1', dm_ts: '100.0', reply_ts: null, candidate_projects: [] }
const claimed = new Set<string>()
const nowTs = (secondsAgo: number) => `${Math.floor(Date.now() / 1000) - secondsAgo}.000001`

beforeEach(() => {
  claimed.clear()
  from.mockImplementation((table: string) => {
    const query: Record<string, unknown> = {}
    for (const method of ['select', 'eq', 'gt', 'order', 'limit', 'in']) query[method] = () => query
    query.upsert = async (row: { reply_ts: string }) => { claimed.add(row.reply_ts); return { error: null } }
    query.then = (resolve: (value: unknown) => void) => resolve({
      data: table === 'checkin_reply_claims' ? [...claimed].map((reply_ts) => ({ reply_ts })) : [], error: null,
    })
    return query
  })
})
const read = (messages: object[]) => makeReplyRecoveryDeps({ client: { conversations: {
  history: async () => ({ messages }), replies: async () => ({ messages: [] }),
} } } as unknown as App).readMessages(ROW)

it('skips the message Kit answered but still recovers hours it missed before that', async () => {
  const [missed, chat] = [nowTs(900), nowTs(600)]
  await passOverCheckinReply(ROW, chat)
  const waiting = await read([{ ts: missed, user: 'U1', text: '4h on Rayfin' }, { ts: chat, user: 'U1', text: 'trim the 30 min cut' }])
  expect(waiting.map((message) => message.ts)).toEqual([missed])
})
it('waits while Kit may still be reading a new message', async () => {
  expect(await read([{ ts: nowTs(20), user: 'U1', text: '4h on Rayfin' }])).toEqual([])
})
