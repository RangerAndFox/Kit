/**
 * Daily Hours Check-in — shared helpers.
 *
 * The CANONICAL scheduled sender is now reminder-delivery.ts (durable occurrence
 * + effectively-once delivery to Kit's direct-message conversation). This file
 * keeps the shared, pure pieces it reuses — the local-hour resolver (localHourAt)
 * and candidate merging; the message body lives in quick-reply.ts — plus the
 * (currently dormant) evening nudge. No suggested-projects list (operator
 * direction): replies are free-form and the resolver fuzzy-matches project
 * code, client name, or keywords.
 *
 * The reply is handled separately in handlers/messages.ts (intercepts a reply
 * from staff with an open check-in row, in a DM or a legacy personal Kit channel).
 */

import { listTimeEntriesForUser } from '../../../src/lib/harvest/client'
import { isOnTimeOff } from '../../../src/lib/staff/time-off'
import type { App } from '@slack/bolt'
import type { KnownBlock } from '@slack/types'
import { createAdminClient } from '../../../src/lib/supabase/admin'
import { CHECKIN_STALE_AFTER_DAYS, checkinToday, friendlyDay, ymdAddDays } from './date'
import { describeSplit } from './quick-reply'
import type { ActiveChannel } from './slack-activity'
import { checkinActionIsCurrent } from './reply-ownership'

interface CandidateProject {
  harvest_project_id?: number
  harvest_project_name: string
  signal_hours_last_7d: number
  reasons: string[]
  slack_channel_id?: string
  slack_channel_name?: string
}

/**
 * Merge Harvest-derived candidates with Slack-activity ones. Harvest entries
 * (real logged hours) rank first; inferred project channels the artist is in
 * but hasn't billed to are appended, deduped by project name. Capped at `max`.
 */
export function mergeCandidates(
  harvest: CandidateProject[],
  active: ActiveChannel[],
  max = 6,
): CandidateProject[] {
  const seen = new Set(harvest.map((c) => c.harvest_project_name.trim().toLowerCase()))
  const merged = [...harvest]
  for (const a of active) {
    const key = a.projectName.trim().toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    merged.push({
      harvest_project_name: a.projectName,
      signal_hours_last_7d: 0,
      reasons: [`Active in #${a.channelName}`],
      slack_channel_id: a.channelId,
      slack_channel_name: a.channelName,
    })
  }
  return merged.slice(0, max)
}

/**
 * Local hour (0-23) at an instant in the given timezone. Computed per call via
 * Intl so DST is always right. Shared by the durable scheduler and tests.
 */
export function localHourAt(now: Date, tz: string): number {
  return Number(
    new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hourCycle: 'h23' }).format(
      now,
    ),
  )
}

interface ParsedLine { hours: number; spentDate?: string; resolution?: string; harvest_project_name?: string }

/** One line, and for a card still waiting, the same buttons it had. Pure. */
export function composeNudge(opts: {
  checkinId: string; status: string; date: string; today: string; entries: ParsedLine[]
}): { text: string; blocks?: KnownBlock[] } {
  const day = friendlyDay(opts.date, opts.today)
  if (opts.status !== 'parsed') return { text: `Hours for ${day} are still open. A rough split is fine.` }
  const ready = opts.entries.every((e) => e?.resolution === 'matched' && e.harvest_project_name)
  // A reply can cover several days, so only claim one day when it is one.
  const oneDay = opts.entries.every((e) => (e?.spentDate || opts.date) === opts.date)
  const text = !ready ? `Hours for ${day} need a fix before I can log them.`
    : oneDay ? `Hours for ${day} aren’t logged yet: ${describeSplit(opts.entries)}.`
      : `These hours aren’t logged yet: ${opts.entries.map((e) =>
        `${describeSplit([e])} (${friendlyDay(e.spentDate || opts.date, opts.today)})`).join(', ')}.`
  return {
    text,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text } },
      { type: 'actions', elements: [
        ...(ready ? [{ type: 'button' as const, style: 'primary' as const, action_id: 'checkin_confirm', value: opts.checkinId, text: { type: 'plain_text' as const, text: 'Log it' } }] : []),
        { type: 'button', action_id: 'checkin_redo', value: opts.checkinId, text: { type: 'plain_text', text: 'Change' } },
      ] },
    ],
  }
}

/**
 * Send a single nudge for each unfinished check-in: no reply yet
 * (status='sent'), or a confirmation card never clicked (status='parsed').
 *
 * This function existed but was never scheduled, so NOTHING chased an
 * unconfirmed card — hours people had already reported sat parsed-but-unlogged
 * indefinitely (72h across the team when this was found), and the missing-time
 * monitor never surfaced them because it only reports 3+ CONSECUTIVE missing
 * days and these were scattered singles. It now runs each morning (never after
 * hours, per operator direction).
 *
 * Scans back over the staleness window rather than today only: a card that goes
 * unclicked is exactly the case that needs following up, and it is worth
 * nothing if the reminder only ever fires on the day it was posted. Still at
 * most one nudge per check-in (nudged_at), so re-running is safe.
 */
export async function nudgePendingCheckins(app: App): Promise<{ nudged: number }> {
  const sb = createAdminClient()
  const today = checkinToday()
  const { data: rows, error } = await sb
    .from('daily_hours_checkins')
    .select('id, staff_id, slack_user_id, dm_channel_id, dm_ts, status, check_in_date, nudged_at, parsed_entries')
    .gte('check_in_date', ymdAddDays(today, -CHECKIN_STALE_AFTER_DAYS))
    .in('status', ['sent', 'parsed'])
  if (error) throw new Error(`load pending failed: ${error.message}`)

  let nudged = 0
  for (const r of rows || []) {
    if (!r.dm_channel_id) continue
    const entries = Array.isArray(r.parsed_entries) ? r.parsed_entries : []
    // Zero-hour cards are closed by the health reconciliation and do not need
    // reminders. For parsed positive-hour cards, remind every other morning
    // until confirmed; unanswered initial prompts still receive only one nudge.
    if (r.status === 'parsed' && !entries.some((e: any) => Number(e?.hours) > 0)) continue
    if (r.status === 'sent' && r.nudged_at) continue
    if (r.status === 'parsed' && r.nudged_at) {
      const ageMs = Date.now() - new Date(r.nudged_at).getTime()
      if (Number.isFinite(ageMs) && ageMs < 48 * 60 * 60 * 1000) continue
    }
    try {
      // Only suppress unanswered prompts. A direct Harvest entry never
      // confirms a separate parsed card and never changes the check-in.
      if (r.status === 'sent') {
        const { data: staff, error } = await sb.from('staff').select('harvest_user_id')
          .eq('id', r.staff_id).eq('slack_user_id', r.slack_user_id).eq('is_active', true).maybeSingle()
        if (error || !staff?.harvest_user_id) continue
        if (await isOnTimeOff({ staffId: r.staff_id, date: r.check_in_date })) continue
        // A shared Harvest bucket cannot prove that this particular artist logged time.
        const { data: owners, error: mappingError } = await sb.from('staff')
          .select('id').eq('harvest_user_id', staff.harvest_user_id).limit(2)
        if (mappingError) continue
        if (owners?.length === 1 && owners[0].id === r.staff_id &&
            String(staff.harvest_user_id) !== process.env.HARVEST_FREELANCER_USER_ID) {
          const logged = await listTimeEntriesForUser({
            userId: staff.harvest_user_id, from: r.check_in_date, to: r.check_in_date,
          })
          if (logged.some(entry => entry.spent_date === r.check_in_date && entry.hours > 0)) continue
        }
      }
      // The scan may race a confirmation. Also reject historical duplicate
      // cards whose source reply belongs to a different check-in.
      if (!await checkinActionIsCurrent(r.id, r.status)) continue
      // Name the day: with the window reaching back, "today's hours" would be
      // wrong for anything the reminder catches up on.
      await app.client.chat.postMessage({
        channel: r.dm_channel_id,
        ...composeNudge({ checkinId: r.id, status: r.status, date: r.check_in_date, today, entries: entries as unknown as ParsedLine[] }),
      })
      // Keep 'parsed' status (the card is still actionable) and refresh the
      // nudge timestamp so it is eligible again after the two-day cooldown.
      await sb
        .from('daily_hours_checkins')
        .update({
          ...(r.status === 'sent' ? { status: 'nudged' } : {}),
          nudged_at: new Date().toISOString(),
        })
        .eq('id', r.id)
        .eq('status', r.status)
      nudged++
    } catch (err: any) {
      console.warn(`[daily-hours] nudge failed for ${r.slack_user_id}: ${err.message}`)
    }
  }
  console.log(`[daily-hours] nudge cycle done — nudged=${nudged}`)
  return { nudged }
}
