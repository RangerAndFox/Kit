import { describe, it, expect, vi } from 'vitest'

import {
  looksLikeRecoverableCheckinReply,
  recoveryAfterTs,
  messagesForRecovery,
  recoverMissedCheckinReplies,
  type RecoverableCheckin,
  type ReplyRecoveryDeps,
} from '../src/checkins/reply-recovery'

const ROW: RecoverableCheckin = {
  id: 'checkin-1',
  staff_id: 'staff-1',
  slack_user_id: 'U_ME',
  check_in_date: '2026-08-21',
  status: 'sent',
  dm_channel_id: 'C_PERSONAL',
  dm_ts: '1000.000001',
  reply_ts: null,
  candidate_projects: [],
}

describe('missed hours reply recovery', () => {
  it('keeps recovery after the rejected reply when a redo returns the row to sent', () => {
    expect(recoveryAfterTs({ dm_ts: '1000.000001', reply_ts: '1001.000001' })).toBe(
      '1001.000001',
    )
    expect(recoveryAfterTs({ dm_ts: '1000.000001', reply_ts: null })).toBe('1000.000001')
  })

  it('accepts explicit hours and skip replies but ignores unrelated conversation', () => {
    expect(looksLikeRecoverableCheckinReply('2 hours Fabric\n30 mins Biz Apps')).toBe(true)
    expect(looksLikeRecoverableCheckinReply('skip')).toBe(true)
    expect(looksLikeRecoverableCheckinReply("didn't work!")).toBe(true)
    expect(looksLikeRecoverableCheckinReply("what's the Frame.io link?")).toBe(false)
  })

  it('recovers a contiguous burst with ownership keys for every message', async () => {
    const handle = vi.fn(async () => true)
    const deps: ReplyRecoveryDeps = {
      loadOpen: async () => [ROW],
      readMessages: async () => [
        { ts: '1002.000001', user: 'U_ME', text: '30 mins Biz Apps' },
        { ts: '1001.000001', user: 'U_ME', text: '2 hours Fabric' },
        { ts: '1001.500001', bot_id: 'B_KIT', text: 'bot text' },
      ],
      handle,
      handleParsed: vi.fn(async () => true),
    }

    const result = await recoverMissedCheckinReplies({} as any, deps)

    expect(result).toEqual({ scanned: 1, recovered: 1, ignored: 0, failed: 0 })
    expect(handle).toHaveBeenCalledOnce()
    expect(handle).toHaveBeenCalledWith(
      ROW,
      '2 hours Fabric\n30 mins Biz Apps',
      '1001.000001',
      ['1001.000001', '1002.000001'],
    )
  })

  it('does not consume a later day’s reply, even when that check-in is already logged', () => {
    const old = { ...ROW, dm_ts: '1000.0' }
    expect(messagesForRecovery([
      { ts: '1100.0', user: 'U_ME', text: '2h before the next prompt' },
      { ts: '2100.0', user: 'U_ME', text: '8h for the new day' },
      { ts: '2101.0', user: 'U_ME', text: 'yes', thread_ts: '2000.0' },
    ], old, '2000.0').map(m => m.ts)).toEqual(['1100.0'])
  })

  it('keeps explicit late replies to the old reminder and excludes already consumed messages', () => {
    const old = { ...ROW, dm_ts: '1000.0', reply_ts: '1100.0' }
    expect(messagesForRecovery([
      { ts: '1100.0', user: 'U_ME', text: 'old reply' },
      { ts: '2100.0', user: 'U_ME', text: '4h yesterday', thread_ts: '1000.0' },
      { ts: '2200.0', user: 'U_ME', text: '4h today' },
    ], old, '2000.0').map(m => m.ts)).toEqual(['2100.0'])
  })

  it('does not feed unrelated personal-channel messages to the hours parser', async () => {
    const handle = vi.fn(async () => true)
    const deps: ReplyRecoveryDeps = {
      loadOpen: async () => [ROW],
      readMessages: async () => [
        { ts: '1001.000001', user: 'U_ME', text: 'Can you find the client brief?' },
      ],
      handle,
      handleParsed: vi.fn(async () => true),
    }

    const result = await recoverMissedCheckinReplies({} as any, deps)
    expect(result).toEqual({ scanned: 1, recovered: 0, ignored: 1, failed: 0 })
    expect(handle).not.toHaveBeenCalled()
  })

  it('isolates a channel read failure so another open check-in can recover', async () => {
    const second = { ...ROW, id: 'checkin-2', slack_user_id: 'U_TWO' }
    const handle = vi.fn(async () => true)
    const deps: ReplyRecoveryDeps = {
      loadOpen: async () => [ROW, second],
      readMessages: async (row) => {
        if (row.id === ROW.id) throw new Error('missing_scope')
        return [{ ts: '1001.000001', user: 'U_TWO', text: '4h on 2637' }]
      },
      handle,
      handleParsed: vi.fn(async () => true),
    }

    const result = await recoverMissedCheckinReplies({} as any, deps)
    expect(result).toEqual({ scanned: 2, recovered: 1, ignored: 0, failed: 1 })
    expect(handle).toHaveBeenCalledOnce()
  })

  it('recovers a typed confirmation for an already parsed check-in', async () => {
    const parsed = { ...ROW, status: 'parsed', reply_ts: '1001.000001' }
    const handle = vi.fn(async () => true)
    const handleParsed = vi.fn(async () => true)
    const deps: ReplyRecoveryDeps = {
      loadOpen: async () => [parsed],
      readMessages: async () => [{ ts: '1002.000001', user: 'U_ME', text: 'yes' }],
      handle,
      handleParsed,
    }

    const result = await recoverMissedCheckinReplies({} as any, deps)
    expect(result).toEqual({ scanned: 1, recovered: 1, ignored: 0, failed: 0 })
    expect(handle).not.toHaveBeenCalled()
    expect(handleParsed).toHaveBeenCalledWith(parsed, 'yes', '1002.000001')
  })

  it('does not treat an hours message as confirmation after the row is parsed', async () => {
    const parsed = { ...ROW, status: 'parsed', reply_ts: '1001.000001' }
    const handleParsed = vi.fn(async () => true)
    const deps: ReplyRecoveryDeps = {
      loadOpen: async () => [parsed],
      readMessages: async () => [{ ts: '1002.000001', user: 'U_ME', text: '4h on 2637' }],
      handle: vi.fn(async () => true),
      handleParsed,
    }

    const result = await recoverMissedCheckinReplies({} as any, deps)
    expect(result).toEqual({ scanned: 1, recovered: 0, ignored: 1, failed: 0 })
    expect(handleParsed).not.toHaveBeenCalled()
  })
})
