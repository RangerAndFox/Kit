/**
 * Daily health digest — pure formatting + check-in roll-up (unit-tested).
 *
 * The watchdog (`health-cron.ts`) only speaks up on a state *flip*. This digest
 * repeats what is still wrong once a day, so a slow-burn problem (a backlog
 * quietly growing) is visible before it becomes an incident. It says nothing
 * when nothing needs attention.
 *
 * Everything here is pure so it can be tested without Slack or Supabase.
 */

import type { CheckResult } from './diff'

/** A daily_hours_checkins row, narrowed to the fields the roll-up needs. */
export interface CheckinRow {
  check_in_date: string // 'YYYY-MM-DD', the local check-in day
  status: string
  reply_ts: string | null
  harvest_entry_ids: unknown // jsonb: array of Harvest ids, or null
  parsed_entries?: unknown
  error_message?: string | null
  origin?: string | null
}

export interface CheckinSummary {
  /**
   * True when the check-in data could NOT be read (query/RLS/permission error).
   * A failed read must never look like a healthy zero backlog — that would
   * fabricate an all-clear for exactly the silent-failure class this exists to
   * catch — so this escalates the digest instead.
   */
  unavailable: boolean
  loggedToday: number
  /** Past-day rows where the person replied but the hours never logged. */
  repliedUnlogged: number
  /** Positive, fully-resolved entries still waiting for the person's confirmation. */
  awaitingConfirmation: number
  /** Positive entries that cannot log until the person corrects a project match. */
  needsClarification: number
  /** Old parsed cards outside the safe automatic-confirmation window. */
  expired: number
  /** Partial confirmations where at least one Harvest write succeeded. */
  partialFailures: number
  /** Past-day DMs that were never answered — soft, the person's choice. */
  sentNoReply: number
  // --- The migration-048 class. Any of these > 0 is urgent. ---
  failed: number
  stuckLogging: number
  loggedWithoutIds: number
  harvestIdButStuck: number
  /** Oldest past-day check_in_date still unlogged (reply present), or null. */
  oldestUnlogged: string | null
}

/** The summary to use when the check-in data could not be loaded. */
export function unavailableCheckinSummary(): CheckinSummary {
  return {
    unavailable: true,
    loggedToday: 0,
    repliedUnlogged: 0,
    awaitingConfirmation: 0,
    needsClarification: 0,
    expired: 0,
    partialFailures: 0,
    sentNoReply: 0,
    failed: 0,
    stuckLogging: 0,
    loggedWithoutIds: 0,
    harvestIdButStuck: 0,
    oldestUnlogged: null,
  }
}

// Statuses that are NOT part of the "replied but unlogged" backlog: 'logged'
// and 'skipped' are genuinely done, and 'failed' is already reported by its own
// counter — counting a failed row here too would double-report one row as both
// "N confirms FAILED" and "N replies still unlogged" (matches the runbook SQL,
// which scopes replied_but_unlogged to the non-terminal, non-failed statuses).
const BACKLOG_EXCLUDE = new Set(['logged', 'skipped', 'failed', 'expired'])

// Open (awaiting a reply) statuses. A row here is unanswered even if it carries
// a stale reply_ts — reply.ts's reopen() reverts a non-hours/unparseable reply
// back to 'sent' and historically left reply_ts set — so it must count as
// sent-no-reply, never as a lost-hours "reply", regardless of that timestamp.
const OPEN_STATUSES = new Set(['sent', 'nudged'])
const CHECKIN_ACTIONABLE_DAYS = 14

function hasHarvestIds(v: unknown): boolean {
  return Array.isArray(v) && v.length > 0
}

function parsedEntries(v: unknown): any[] {
  return Array.isArray(v) ? v : []
}

function positiveEntries(v: unknown): any[] {
  return parsedEntries(v).filter((e) => Number(e?.hours) > 0)
}

function dateMinusDays(ymd: string, days: number): string {
  const d = new Date(`${ymd}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() - days)
  return d.toISOString().slice(0, 10)
}

/**
 * Roll up recent check-ins into the counts the digest reports.
 * `todayISO` is today's date in the studio timezone ('YYYY-MM-DD'); a row is
 * "past day" when its check_in_date is strictly before it.
 */
export function summarizeCheckins(rows: CheckinRow[], todayISO: string): CheckinSummary {
  const s: CheckinSummary = {
    unavailable: false,
    loggedToday: 0,
    repliedUnlogged: 0,
    awaitingConfirmation: 0,
    needsClarification: 0,
    expired: 0,
    partialFailures: 0,
    sentNoReply: 0,
    failed: 0,
    stuckLogging: 0,
    loggedWithoutIds: 0,
    harvestIdButStuck: 0,
    oldestUnlogged: null,
  }
  const actionableCutoff = dateMinusDays(todayISO, CHECKIN_ACTIONABLE_DAYS)
  for (const r of rows) {
    const past = r.check_in_date < todayISO
    const replied = !!r.reply_ts
    const logged = r.status === 'logged'

    if (r.status === 'failed') {
      if (hasHarvestIds(r.harvest_entry_ids)) s.partialFailures++
      else s.failed++
    }
    if (r.status === 'logging') s.stuckLogging++
    // Entries reconciled against Harvest by an operator are complete even when
    // Kit did not create (and therefore could not capture) the provider IDs.
    // Keep the explicit origin marker auditable without manufacturing a daily
    // health incident for hours already verified in Harvest.
    if (logged && !hasHarvestIds(r.harvest_entry_ids) && r.origin !== 'manual-reconciliation') s.loggedWithoutIds++
    // Only 'parsed' — a row that never advanced past parsing yet carries a
    // Harvest id (the real, unexplained inconsistency). A 'failed' row can
    // legitimately carry ids from a partial success (confirm.ts logs matched
    // entries, fails the rest); counting it here would double-report one row.
    if (r.status === 'parsed' && hasHarvestIds(r.harvest_entry_ids) && r.origin !== 'partial-retry') {
      s.harvestIdButStuck++
    }

    if (r.check_in_date === todayISO && logged) s.loggedToday++

    if (r.status === 'expired') {
      s.expired++
      continue
    }

    if (past && r.status === 'parsed') {
      const positive = positiveEntries(r.parsed_entries)
      // A zero-hour parse is not missing time. The reconciliation step closes
      // these rows, but ignore them here immediately so one stale row cannot
      // manufacture a health incident before cleanup runs.
      if (positive.length === 0) continue
      if (r.check_in_date < actionableCutoff) {
        s.expired++
        continue
      }
      if (positive.some((e) => e.resolution !== 'matched' || !e.harvest_project_id)) {
        s.needsClarification++
      } else {
        s.awaitingConfirmation++
      }
      s.repliedUnlogged++
      if (!s.oldestUnlogged || r.check_in_date < s.oldestUnlogged) s.oldestUnlogged = r.check_in_date
      continue
    }

    if (past && !BACKLOG_EXCLUDE.has(r.status)) {
      if (replied && !OPEN_STATUSES.has(r.status)) {
        s.repliedUnlogged++
        if (!s.oldestUnlogged || r.check_in_date < s.oldestUnlogged) s.oldestUnlogged = r.check_in_date
      } else {
        s.sentNoReply++
      }
    }
  }
  return s
}

/** True when the check-in state shows the acute, drop-everything failure class. */
export function checkinsUrgent(s: CheckinSummary): boolean {
  return (
    s.unavailable ||
    s.failed > 0 ||
    s.stuckLogging > 0 ||
    s.loggedWithoutIds > 0 ||
    s.harvestIdButStuck > 0
  )
}

/**
 * Render the Slack (mrkdwn) digest, or null when nothing needs attention. Pure.
 * Waiting confirmations count as worth a line, because hours are still unlogged.
 */
export function formatHealthDigest(checks: CheckResult[], checkins: CheckinSummary, dateLabel: string): string | null {
  const blind = (c: CheckResult) => c.unknown || ['cron:telemetry', 'cron:configuration'].includes(c.key)
  const down = checks.filter((c) => !c.ok)
  const why = (c: CheckResult) => (c.detail ? ` (${c.detail})` : '')
  const lines = [
    ...down.filter((c) => !blind(c)).map((c) => c.key.startsWith('cron:')
      ? `• *${c.label}* hasn’t run when it should have${why(c)}.`
      : `• *${c.label}* isn’t working${why(c)}.`),
    ...down.filter(blind).map((c) => `• I couldn’t check *${c.label}*${why(c)}. It may be fine.`),
    ...timeLoggingLines(checkins).map((line) => `• ${line}`),
  ]
  if (!lines.length) return null
  const head = lines.length === 1 ? 'One thing needs a look' : `${lines.length} things need a look`
  return [`*${head}, ${dateLabel}*`, ...lines].join('\n')
}

function timeLoggingLines(s: CheckinSummary): string[] {
  if (s.unavailable) return ['I couldn’t read the hours check-ins, so some hours may be stuck without showing here.']
  const n = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`
  const lines: string[] = []
  if (s.failed) lines.push(`${n(s.failed, 'person’s hours', 'sets of hours')} didn’t log at all.`)
  if (s.partialFailures) lines.push(`${n(s.partialFailures, 'set of hours', 'sets of hours')} only partly logged.`)
  if (s.stuckLogging) lines.push(`${n(s.stuckLogging, 'set of hours', 'sets of hours')} got stuck while logging.`)
  if (s.loggedWithoutIds) lines.push(`${n(s.loggedWithoutIds, 'check-in says', 'check-ins say')} logged, but I have no Harvest record to match.`)
  if (s.harvestIdButStuck) lines.push(`${n(s.harvestIdButStuck, 'check-in is', 'check-ins are')} in Harvest but still open here.`)
  if (s.expired) lines.push(`${n(s.expired, 'set of hours', 'sets of hours')} expired before being logged, and ${s.expired === 1 ? 'needs' : 'need'} adding to Harvest by hand.`)
  const waiting = s.awaitingConfirmation + s.needsClarification
  if (waiting) lines.push(`${n(waiting, 'set of hours is', 'sets of hours are')} waiting on the person to confirm${s.oldestUnlogged ? `, oldest from ${s.oldestUnlogged}` : ''}.`)
  return lines
}
