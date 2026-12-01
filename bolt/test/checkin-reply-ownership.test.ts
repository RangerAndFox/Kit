import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { App } from '@slack/bolt'

const { rpc, from, model } = vi.hoisted(() => ({ rpc: vi.fn(), from: vi.fn(), model: vi.fn() }))
vi.mock('../../src/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc, from }) }))
vi.mock('../src/llm/client', () => ({ anthropic: { messages: { create: model } }, SPECIALIST_MODEL: 'test' }))
import { checkinActionIsCurrent, isReplyOwnershipConflict } from '../src/checkins/reply-ownership'
import { buildConfirmBlocks, handleCheckinReply } from '../src/checkins/reply'
import { hasCheckinReplyIntent, isExplicitCheckinSkip } from '../src/checkins/reply-intent'

const open = { id: 'old', staff_id: 'staff', slack_user_id: 'U_ME', check_in_date: '2026-09-24',
  status: 'sent', dm_channel_id: 'D_ME', dm_ts: '100.1', candidate_projects: [] }

describe('check-in reply ownership', () => {
  beforeEach(() => {
    rpc.mockReset()
    from.mockReset()
    model.mockReset()
  })
  it('passes Jonathan’s delivery question through without a claim or a parser call', async () => {
    const replyText = 'can you figure out on hbcu how they asked us to deliver, with or without the x frame'
    expect(await handleCheckinReply({ app: {} as App, open, replyText, replyTs: '200.1' })).toBe(false)
    expect(rpc).not.toHaveBeenCalled()
    expect(from).not.toHaveBeenCalled()
    expect(model).not.toHaveBeenCalled()
  })
  it.each(['skip', 'please skip my check-in', 'skip today’s check-in', 'didn’t work today'])(
    'recognizes an explicit hours skip: %s', input => {
      expect(isExplicitCheckinSkip(input)).toBe(true)
    })
  it('keeps unrelated uses of skip and bare project numbers out of hours routing', () => {
    for (const input of ['skip the X frame', 'should we skip?', 'skip, and what is the deadline?', 'don’t skip']) {
      expect(isExplicitCheckinSkip(input)).toBe(false)
    }
    expect(hasCheckinReplyIntent('2647', 1)).toBe(false)
    expect(hasCheckinReplyIntent('2 4.5', 2)).toBe(true)
  })
  it('skips only on an explicit message and does not ask the model', async () => {
    const postMessage = vi.fn().mockResolvedValue({})
    const select = vi.fn().mockResolvedValue({ data: [{ id: 'old' }], error: null })
    const eq = vi.fn().mockReturnValue({ eq: vi.fn().mockReturnValue({ select }) })
    const update = vi.fn().mockReturnValue({ eq })
    rpc.mockResolvedValue({ data: true, error: null })
    from.mockReturnValue({ update })
    const app = { client: { chat: { postMessage } } } as unknown as App
    expect(await handleCheckinReply({ app, open, replyText: 'skip', replyTs: '200.1' })).toBe(true)
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ status: 'skipped' }))
    expect(eq.mock.results[0].value.eq).toHaveBeenCalledWith('status', 'replied')
    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('Marked as skipped') }))
    expect(model).not.toHaveBeenCalled()
  })
  it('ignores a hallucinated skip from the hours parser and reopens the check-in', async () => {
    const postMessage = vi.fn()
    const update = vi.fn().mockReturnValue({ eq: vi.fn().mockReturnValue({ eq: vi.fn().mockResolvedValue({ error: null }) }) })
    rpc.mockResolvedValue({ data: true, error: null })
    from.mockReturnValue({ update })
    model.mockResolvedValue({ content: [{ type: 'text', text: '{"skip":true,"entries":[]}' }] })
    const app = { client: { chat: { postMessage } } } as unknown as App
    expect(await handleCheckinReply({ app, open, replyText: 'can you check the 4h cut?', replyTs: '200.1' })).toBe(false)
    expect(update).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'sent' }))
    expect(postMessage).not.toHaveBeenCalled()
  })
  it('fails closed on read errors and missing claims', async () => {
    rpc.mockResolvedValueOnce({ data: null, error: { message: 'unavailable' } })
    await expect(checkinActionIsCurrent('row', 'parsed')).rejects.toThrow('ownership unavailable')
    rpc.mockResolvedValueOnce({ data: null, error: null })
    expect(await checkinActionIsCurrent('row', 'parsed')).toBe(false)
    rpc.mockResolvedValueOnce({ data: false, error: null })
    expect(await checkinActionIsCurrent('row', 'parsed')).toBe(false)
    rpc.mockResolvedValueOnce({ data: true, error: null })
    expect(await checkinActionIsCurrent('row', 'parsed')).toBe(true)
    expect(rpc).toHaveBeenLastCalledWith('checkin_action_is_current', { p_checkin_id: 'row', p_expected_status: 'parsed' })
  })
  it('only treats the explicit ownership conflict as already consumed', () => {
    expect(isReplyOwnershipConflict({ code: '23505', message: 'checkin_reply_already_owned' })).toBe(true)
    expect(isReplyOwnershipConflict({ code: '23505', message: 'some other constraint' })).toBe(false)
    expect(isReplyOwnershipConflict(null)).toBe(false)
  })
  it('consumes a duplicate recovery event before parsing or adhoc fallback', async () => {
    rpc.mockResolvedValue({ data: null, error: { code: '23505', message: 'checkin_reply_already_owned' } })
    const app = {} as App
    const open = { id: 'old', staff_id: 'staff', slack_user_id: 'U_ME', check_in_date: '2026-09-24',
      status: 'sent', dm_channel_id: 'D_ME', dm_ts: '100.1', candidate_projects: [] }
    expect(await handleCheckinReply({ app, open, replyText: '1h CS Demo\n2h CS Teams', replyTs: '200.1', replyTimestamps: ['200.1', '200.2'] })).toBe(true)
    expect(rpc).toHaveBeenCalledWith('claim_checkin_reply', { p_checkin_id: 'old', p_reply_timestamps: ['200.1', '200.2'] })
    rpc.mockResolvedValue({ data: null, error: { message: 'database unavailable' } })
    await expect(handleCheckinReply({ app, open, replyText: '1h CS Demo', replyTs: '200.1' })).rejects.toThrow('reply claim failed')
  })
  it('does not label a historical check-in anchor as Today', () => {
    const card = JSON.stringify(buildConfirmBlocks({ checkinId: 'old', anchorDate: '2026-09-24', currentDate: '2026-10-01', entries: [
      { projectQuery: '2638', hours: 1, spentDate: '2026-09-24', resolution: 'matched', harvest_project_name: 'CS Demo' },
    ] }))
    expect(card).toContain('Thursday, September 24, 2026')
    expect(card).not.toContain('Today')
  })
})
