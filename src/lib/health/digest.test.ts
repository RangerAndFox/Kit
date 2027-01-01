/**
 * Daily health digest — pure roll-up + formatting tests.
 *
 * Run: npx tsx --test src/lib/health/digest.test.ts
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  summarizeCheckins,
  checkinsUrgent,
  formatHealthDigest,
  unavailableCheckinSummary,
  type CheckinRow,
  type CheckinSummary,
} from './digest'
import type { CheckResult } from './diff'

const TODAY = '2026-08-12'
const row = (over: Partial<CheckinRow>): CheckinRow => ({
  check_in_date: '2026-08-10',
  status: 'logged',
  reply_ts: null,
  harvest_entry_ids: [123],
  ...over,
})

const allGreenChecks: CheckResult[] = [
  { key: 'dropbox', label: 'Dropbox', ok: true, detail: '10ms' },
  { key: 'harvest', label: 'Harvest', ok: true, detail: '20ms' },
  { key: 'supabase', label: 'Supabase', ok: true, detail: '5ms' },
  { key: 'cron:delivery-dropbox-scan', label: 'Delivery queue scan', ok: true, detail: '0m' },
  { key: 'cron:pre-meeting-scan', label: 'Meeting briefings scan', ok: true, detail: '3m' },
]

const emptySummary: CheckinSummary = summarizeCheckins([], TODAY)

describe('summarizeCheckins', () => {
  it('counts a replied-but-unlogged past day as lost hours (not sent-no-reply)', () => {
    const s = summarizeCheckins(
      [row({
        check_in_date: '2026-08-05', status: 'parsed', reply_ts: '123.45', harvest_entry_ids: null,
        parsed_entries: [{ hours: 8, resolution: 'matched', harvest_project_id: 1 }],
      })],
      TODAY,
    )
    assert.equal(s.repliedUnlogged, 1)
    assert.equal(s.awaitingConfirmation, 1)
    assert.equal(s.sentNoReply, 0)
    assert.equal(s.oldestUnlogged, '2026-08-05')
  })

  it('an unanswered past-day DM is sent-no-reply (soft), not lost hours', () => {
    const s = summarizeCheckins([row({ status: 'sent', reply_ts: null, harvest_entry_ids: null })], TODAY)
    assert.equal(s.repliedUnlogged, 0)
    assert.equal(s.sentNoReply, 1)
  })

  it('flags the migration-048 signatures: failed, stuck-in-logging, logged-without-ids', () => {
    const s = summarizeCheckins(
      [
        row({ status: 'failed', harvest_entry_ids: null }),
        row({ status: 'logging', harvest_entry_ids: null }),
        row({ status: 'logged', harvest_entry_ids: null }),
        row({ status: 'logged', harvest_entry_ids: [] }),
      ],
      TODAY,
    )
    assert.equal(s.failed, 1)
    assert.equal(s.stuckLogging, 1)
    assert.equal(s.loggedWithoutIds, 2)
    assert.equal(checkinsUrgent(s), true)
  })

  it('does not flag an operator-verified Harvest reconciliation without captured ids', () => {
    const s = summarizeCheckins([
      row({ status: 'logged', harvest_entry_ids: null, origin: 'manual-reconciliation' }),
    ], TODAY)
    assert.equal(s.loggedWithoutIds, 0)
    assert.equal(checkinsUrgent(s), false)
  })

  it('flags a Harvest id present but status never advanced (inconsistency)', () => {
    const s = summarizeCheckins([row({ status: 'parsed', harvest_entry_ids: [999] })], TODAY)
    assert.equal(s.harvestIdButStuck, 1)
    assert.equal(checkinsUrgent(s), true)
  })

  it('a partial-failure row is reported separately from a total confirmation failure', () => {
    // confirm.ts logs matched entries and fails the rest, writing the succeeded
    // ids on a 'failed' row — a known, already-explained shape, not the anomaly.
    const s = summarizeCheckins([row({ status: 'failed', harvest_entry_ids: [555] })], TODAY)
    assert.equal(s.failed, 0)
    assert.equal(s.partialFailures, 1)
    assert.equal(s.harvestIdButStuck, 0)
  })

  it('separates clarification, expired, and zero-hour cards from actionable confirmations', () => {
    const s = summarizeCheckins(
      [
        row({
          check_in_date: '2026-08-10', status: 'parsed', reply_ts: '1', harvest_entry_ids: null,
          parsed_entries: [{ hours: 3, resolution: 'unmatched', projectQuery: '3639' }],
        }),
        row({
          check_in_date: '2026-07-20', status: 'parsed', reply_ts: '2', harvest_entry_ids: null,
          parsed_entries: [{ hours: 8, resolution: 'matched', harvest_project_id: 2 }],
        }),
        row({
          check_in_date: '2026-08-05', status: 'parsed', reply_ts: '3', harvest_entry_ids: null,
          parsed_entries: [{ hours: 0, resolution: 'ambiguous' }],
        }),
      ],
      TODAY,
    )
    assert.equal(s.needsClarification, 1)
    assert.equal(s.awaitingConfirmation, 0)
    assert.equal(s.expired, 1)
    assert.equal(s.repliedUnlogged, 1)
  })

  it('a past-day failed row with a reply counts once as failed, not also as backlog', () => {
    // confirm.ts only reaches 'failed' after a reply, so reply_ts is set; the
    // row is reported by s.failed and must not also inflate repliedUnlogged.
    const s = summarizeCheckins(
      [row({ check_in_date: '2026-08-05', status: 'failed', reply_ts: '1.2', harvest_entry_ids: null })],
      TODAY,
    )
    assert.equal(s.failed, 1)
    assert.equal(s.repliedUnlogged, 0)
    assert.equal(s.oldestUnlogged, null)
  })

  it('counts only today rows toward loggedToday and treats today as not-past', () => {
    const s = summarizeCheckins(
      [
        row({ check_in_date: TODAY, status: 'logged' }),
        row({ check_in_date: TODAY, status: 'sent', reply_ts: null, harvest_entry_ids: null }),
      ],
      TODAY,
    )
    assert.equal(s.loggedToday, 1)
    assert.equal(s.sentNoReply, 0) // today's unanswered DM is the day in progress, not a backlog
    assert.equal(checkinsUrgent(s), false)
  })

  it('a skipped past day is terminal — never counted as backlog', () => {
    const s = summarizeCheckins([row({ status: 'skipped', reply_ts: '1.2', harvest_entry_ids: null })], TODAY)
    assert.equal(s.repliedUnlogged, 0)
  })

  it('a reopened past-day row (status=sent WITH a stale reply_ts) is sent-no-reply, not lost hours', () => {
    // reply.ts reopen() reverts a non-hours/unparseable reply to 'sent'; an
    // open status is unanswered regardless of a leftover reply_ts stamp.
    const s = summarizeCheckins(
      [row({ check_in_date: '2026-08-05', status: 'sent', reply_ts: '1.2', harvest_entry_ids: null })],
      TODAY,
    )
    assert.equal(s.repliedUnlogged, 0)
    assert.equal(s.sentNoReply, 1)
    assert.equal(s.oldestUnlogged, null)
  })
})

describe('formatHealthDigest', () => {
  const digest = (checks: CheckResult[], s: CheckinSummary) => formatHealthDigest(checks, s, 'Tue Aug 12')
  it('says nothing when nothing needs attention', () => {
    assert.equal(digest(allGreenChecks, summarizeCheckins([row({ check_in_date: TODAY, status: 'logged' })], TODAY)), null)
    assert.equal(digest(allGreenChecks, emptySummary), null)
  })
  it('names what is broken, in one line each', () => {
    const checks = allGreenChecks.map((c) => (c.key === 'dropbox' ? { ...c, ok: false, detail: '401 unauthorized' } : c))
    assert.equal(digest(checks, emptySummary), '*One thing needs a look, Tue Aug 12*\n• *Dropbox* isn’t working (401 unauthorized).')
  })
  it('reports stuck hours and unreadable check-ins even when every service is up', () => {
    assert.match(digest(allGreenChecks, summarizeCheckins([row({ status: 'logging', harvest_entry_ids: null })], TODAY))!, /got stuck while logging/)
    assert.match(digest(allGreenChecks, unavailableCheckinSummary())!, /couldn’t read the hours check-ins/)
  })
  it('speaks up when the only problem is hours that expired before being logged', () => {
    const s = summarizeCheckins([row({ check_in_date: '2026-07-20', status: 'expired', reply_ts: '2', harvest_entry_ids: null })], TODAY)
    assert.match(digest(allGreenChecks, s)!, /1 set of hours expired before being logged/)
  })
  it('keeps a quiet backlog visible', () => {
    const s = summarizeCheckins([row({
      check_in_date: '2026-08-05', status: 'parsed', reply_ts: '1.2', harvest_entry_ids: null,
      parsed_entries: [{ hours: 8, resolution: 'matched', harvest_project_id: 1 }],
    })], TODAY)
    assert.match(digest(allGreenChecks, s)!, /1 set of hours is waiting on the person to confirm, oldest from 2026-08-05/)
  })
})
