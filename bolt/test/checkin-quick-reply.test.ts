import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { App } from '@slack/bolt'

type Row = Record<string, unknown>
type Entry = Record<string, unknown>
const mocks = vi.hoisted(() => ({ rows: [] as Record<string, unknown>[], rpc: vi.fn(), confirm: vi.fn() }))
vi.mock('../../src/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: () => table(), rpc: mocks.rpc }) }))
vi.mock('../src/checkins/confirm', async () => ({
  ...await vi.importActual<object>('../src/checkins/confirm'), handleCheckinConfirm: mocks.confirm,
}))
/** Filters and compare-and-set updates over an in-memory daily_hours_checkins. */
function table() {
  const filters: Array<(r: Row) => boolean> = []
  let patch: Row | null = null
  const run = () => {
    const hit = mocks.rows.filter((r) => filters.every((f) => f(r)))
    if (patch) hit.forEach((r) => Object.assign(r, patch))
    return hit
  }
  const q = {
    select: (): typeof q => q, order: (): typeof q => q, limit: (): typeof q => q,
    eq: (k: string, v: unknown): typeof q => { filters.push((r) => r[k] === v); return q },
    neq: (k: string, v: unknown): typeof q => { filters.push((r) => r[k] !== v); return q },
    gte: (k: string, v: string): typeof q => { filters.push((r) => String(r[k]) >= v); return q },
    in: (k: string, v: unknown[]): typeof q => { filters.push((r) => v.includes(r[k])); return q },
    update: (p: Row): typeof q => { patch = p; return q },
    maybeSingle: async () => ({ data: run()[0] ?? null, error: null }),
    then: (ok: (value: unknown) => unknown, no: (reason: unknown) => unknown) => Promise.resolve({ data: run(), error: null }).then(ok, no),
  }
  return q
}
import { composeReminder, handleDayOff, handleSameAgain, loadLastSplit, pickLastSplit, registerQuickReplyHandlers } from '../src/checkins/quick-reply'
import { composeNudge } from '../src/checkins/daily-hours'
import { describeLogged } from '../src/checkins/confirm'

const TODAY = '2026-12-18' // Friday
const entry = (hours: number, name: string, extra = {}) => ({
  hours, resolution: 'matched', harvest_project_id: name.length, harvest_project_name: name, projectQuery: name, ...extra })
const split = [entry(2, 'Biz Apps', { notes: 'comps' }), entry(1, 'Azure SQL'), entry(5, 'Misc')]
const logged = (id: string, date: string, entries: unknown[] = split, extra = {}) =>
  ({ id, staff_id: 'S1', slack_user_id: 'U1', status: 'logged', origin: 'scheduled', check_in_date: date, parsed_entries: entries, ...extra })
const client = { chat: { postMessage: vi.fn(), update: vi.fn() } }
const app = { client } as unknown as App
const tap = { app, actorSlackUserId: 'U1', channelId: 'D1', messageTs: '100.1' }

beforeEach(() => {
  vi.resetAllMocks()
  client.chat.update.mockResolvedValue({ ok: true })
  client.chat.postMessage.mockResolvedValue({ ok: true })
  mocks.rows = [logged('yesterday', '2026-12-17'), { id: 'today', staff_id: 'S1', slack_user_id: 'U1', status: 'sent',
    check_in_date: TODAY, dm_channel_id: 'D1', dm_ts: '100.1', parsed_entries: null }]
  mocks.rpc.mockImplementation(async (_: string, { p_checkin_id }: { p_checkin_id: string }) => {
    const row = mocks.rows.find((r) => r.id === p_checkin_id && ['sent', 'nudged'].includes(String(r.status)))
    if (row) row.status = 'replied'
    return { data: !!row, error: null }
  })
})

describe('the suggested split', () => {
  it('reads like the playbook and offers one tap', async () => {
    const message = composeReminder(TODAY, await loadLastSplit('S1', TODAY))
    expect(message.text).toBe('How did today split? Yesterday was 2h Biz Apps, 1h Azure SQL, 5h Misc.')
    expect(JSON.stringify(message.blocks)).toContain('"value":"yesterday"')
  })
  it('names an earlier day, and ignores days too old to be useful', () => {
    expect(composeReminder('2026-12-21', pickLastSplit([logged('a', TODAY)], '2026-12-21')).text).toContain('Friday was')
    expect(pickLastSplit([logged('a', '2026-12-01')], TODAY)).toBeNull()
  })
  it.each([
    ['logged in two pieces', [logged('a', '2026-12-17'), logged('b', '2026-12-17')]],
    ['only the corrected part of a day', [logged('a', '2026-12-17', split, { origin: 'partial-retry' })]],
    ['a reply covering several days', [logged('a', '2026-12-17', [entry(8, 'A'), entry(4, 'B', { spentDate: '2026-12-16' })])]],
    ['a day with more hours still unlogged', [logged('a', '2026-12-17'), logged('b', '2026-12-17', split, { status: 'parsed' })]],
    ['a day another check-in partly logged', [logged('a', '2026-12-17'), logged('b', '2026-12-17', [], { status: 'sent', harvest_entry_ids: [7] })]],
    ['an unmatched line', [logged('a', '2026-12-17', [{ hours: 4, resolution: 'unmatched' }])]],
  ])('suggests nothing for %s', (_label, rows) => {
    expect(pickLastSplit(rows, TODAY)).toBeNull()
    expect(JSON.stringify(composeReminder(TODAY, null).blocks)).not.toContain('checkin_same_again')
  })
})

describe('the buttons', () => {
  const again = (extra = {}) => handleSameAgain({ ...tap, sourceCheckinId: 'yesterday', actionTs: '200.5', ...extra })
  it('Same again logs exactly the shown split to this check-in’s day, without old notes', async () => {
    await again()
    const row = mocks.rows[1]
    expect(row.status).toBe('parsed')
    expect((row.parsed_entries as Entry[]).map((e) => [e.hours, e.harvest_project_name, e.spentDate, e.notes])).toEqual([
      [2, 'Biz Apps', TODAY, undefined], [1, 'Azure SQL', TODAY, undefined], [5, 'Misc', TODAY, undefined]])
    expect(mocks.rpc).toHaveBeenCalledWith('claim_checkin_reply', { p_checkin_id: 'today', p_reply_timestamps: ['200.5'] })
    expect(mocks.confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ checkinId: 'today', actorSlackUserId: 'U1' }))
    expect(JSON.stringify(client.chat.update.mock.calls[0][0].blocks)).not.toContain('"actions"')
  })
  it('neither button touches a day that is already partly in Harvest', async () => {
    for (const partial of [{ origin: 'partial-retry' }, { harvest_entry_ids: [7] }]) {
      Object.assign(mocks.rows[1], { origin: 'scheduled', harvest_entry_ids: null }, partial)
      await again(); await handleDayOff(tap)
      expect(mocks.rows[1].status).toBe('sent')
    }
    expect(mocks.confirm).not.toHaveBeenCalled()
    expect(client.chat.postMessage.mock.calls.every(([m]) => m.text.includes('just the missing time'))).toBe(true)
  })
  it('a second tap logs nothing more', async () => {
    await again(); await again({ actionTs: '200.6' })
    expect(mocks.confirm).toHaveBeenCalledOnce()
  })
  it('another person can’t use the buttons, or borrow someone else’s split', async () => {
    await again({ actorSlackUserId: 'U2' }); await handleDayOff({ ...tap, actorSlackUserId: 'U2' })
    mocks.rows[0].staff_id = 'S2'; await again()
    expect(mocks.confirm).not.toHaveBeenCalled()
    expect(mocks.rows[1].status).toBe('sent')
  })
  it('Day off closes the check-in, and never undoes logged hours', async () => {
    await handleDayOff(tap)
    expect(mocks.rows[1].status).toBe('skipped')
    mocks.rows[1].status = 'logged'; await handleDayOff(tap)
    expect(mocks.rows[1].status).toBe('logged')
  })
  it('is acknowledged and explains itself when something breaks', async () => {
    const actions = new Map<string, (input: unknown) => Promise<void>>()
    registerQuickReplyHandlers({ client, action: (id: string, fn: (input: unknown) => Promise<void>) => actions.set(id, fn) } as unknown as App)
    mocks.rpc.mockResolvedValue({ data: null, error: { message: 'secret database detail' } })
    const ack = vi.fn()
    await actions.get('checkin_same_again')!({ ack, body: { user: { id: 'U1' }, channel: { id: 'D1' }, message: { ts: '100.1' } }, action: { value: 'yesterday', action_ts: '200.5' } })
    expect(ack).toHaveBeenCalledOnce()
    expect(client.chat.postMessage.mock.calls[0][0].text).toContain('didn’t go through')
    expect(client.chat.postMessage.mock.calls[0][0].text).not.toContain('database')
  })
})

describe('nudges and receipts', () => {
  const nudge = (status: string, entries: Parameters<typeof composeNudge>[0]['entries']) => composeNudge({ checkinId: 'c', status, date: '2026-12-17', today: '2026-12-21', entries })
  it('nudges in one line, with working buttons for hours that only need a tap', () => {
    expect(nudge('sent', []).text).toBe('Hours for Thursday are still open. A rough split is fine.')
    expect(nudge('parsed', split).text).toBe('Hours for Thursday aren’t logged yet: 2h Biz Apps, 1h Azure SQL, 5h Misc.')
    expect(JSON.stringify(nudge('parsed', split).blocks)).toContain('checkin_confirm')
    expect(JSON.stringify(nudge('parsed', [{ hours: 2, resolution: 'unmatched' }]).blocks)).not.toContain('checkin_confirm')
    expect(nudge('parsed', [entry(2, 'A'), entry(3, 'B', { spentDate: '2026-12-18' })]).text).toContain('2h A (Thursday), 3h B (Friday)')
  })
  it('gives one line per day', () => {
    const e = (hours: number, name: string, spent_date: string) => ({ hours, spent_date, project: { name } }) as Parameters<typeof describeLogged>[0][number]
    expect(describeLogged([e(2, 'Biz Apps', '2026-12-17'), e(1.5, 'R&F', '2026-12-17'), e(4, 'Misc', '2026-12-21')], '2026-12-21'))
      .toEqual(['3.5h for Thursday: Biz Apps 2, R&amp;F 1.5', '4h for today: Misc 4'])
  })
})
