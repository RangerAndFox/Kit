/**
 * One-tap answers to the daily hours reminder: [Same again] and [Day off].
 *
 * The reminder shows the exact split it would log, and the button carries the
 * id of the check-in that split came from, so a tap can only log what the
 * person saw. Both buttons act on the check-in created for THAT message
 * (matched by DM + message ts + owner), never on whichever one happens to be
 * open, and "Same again" goes through the existing claim and confirm path.
 */

import type { App, BlockAction, ButtonAction } from '@slack/bolt'
import type { KnownBlock } from '@slack/types'
import { createAdminClient } from '../../../src/lib/supabase/admin'
import type { Json } from '../../../src/types/supabase'
import { handleCheckinConfirm, slackText } from './confirm'
import { friendlyDay, ymdAddDays } from './date'
import { isReplyOwnershipConflict } from './reply-ownership'

const LOOKBACK_DAYS = 7
const MAX_ITEMS = 6

interface SplitEntry {
  projectQuery?: string
  hours: number
  spentDate?: string
  resolution: 'matched'
  harvest_project_id: number
  harvest_project_name: string
}
interface LoggedRow {
  id: string; check_in_date: string; status: string; origin?: string | null
  parsed_entries: unknown; harvest_entry_ids?: unknown
}
export interface LastSplit { checkinId: string; date: string; entries: SplitEntry[] }

const hasHarvestHours = (row: { harvest_entry_ids?: unknown }) =>
  Array.isArray(row.harvest_entry_ids) && row.harvest_entry_ids.length > 0

/** The row's entries, if it is one complete, fully matched day. Pure. */
function wholeDay(row: LoggedRow): { date: string; entries: SplitEntry[] } | null {
  const entries = (Array.isArray(row.parsed_entries) ? row.parsed_entries : []) as SplitEntry[]
  // A partial retry keeps only its corrected lines, so it isn't the whole day.
  if (!entries.length || entries.length > MAX_ITEMS || row.origin === 'partial-retry') return null
  const dates = new Set(entries.map((e) => e.spentDate || row.check_in_date))
  const total = entries.reduce((sum, e) => sum + Number(e.hours), 0)
  if (dates.size !== 1 || !(total > 0 && total <= 24)) return null
  if (entries.some((e) => e.resolution !== 'matched' || !e.harvest_project_id || !e.harvest_project_name || !(Number(e.hours) > 0))) return null
  return { date: [...dates][0], entries }
}

/**
 * The most recent day this person logged through Kit, if it can be shown as one
 * honest split. If that day was logged in pieces, suggest nothing. Pure.
 */
export function pickLastSplit(rows: LoggedRow[], today: string): LastSplit | null {
  const datesOf = (row: LoggedRow) => (Array.isArray(row.parsed_entries) ? row.parsed_entries : [])
    .map((e) => (e as SplitEntry)?.spentDate || row.check_in_date)
  const latest = rows.filter((row) => row.status === 'logged').flatMap(datesOf).filter((d) => d < today).sort().at(-1)
  if (!latest || latest < ymdAddDays(today, -LOOKBACK_DAYS)) return null
  // Any other check-in holding hours for that day, logged or not, means this split isn't all of it.
  const touching = rows.filter((row) => datesOf(row).includes(latest) ||
    (row.check_in_date === latest && hasHarvestHours(row)))
  const day = touching.length === 1 && touching[0].status === 'logged' ? wholeDay(touching[0]) : null
  return day ? { checkinId: touching[0].id, ...day } : null
}

/** Uses the person's own Kit check-ins, never a shared Harvest account. */
export async function loadLastSplit(staffId: string, today: string): Promise<LastSplit | null> {
  const { data, error } = await createAdminClient()
    .from('daily_hours_checkins')
    .select('id, check_in_date, status, origin, parsed_entries, harvest_entry_ids')
    .eq('staff_id', staffId)
    .neq('status', 'skipped')
    .gte('check_in_date', ymdAddDays(today, -LOOKBACK_DAYS))
    .order('check_in_date', { ascending: false })
    .limit(20)
  if (error) throw new Error(`last split unavailable: ${error.message}`)
  return pickLastSplit((data || []) as LoggedRow[], today)
}

export function describeSplit(entries: Array<{ hours: number; harvest_project_name?: string }>): string {
  return entries.map((e) => `${Number(e.hours)}h ${slackText(e.harvest_project_name || '')}`).join(', ')
}

export function composeReminder(today: string, last: LastSplit | null): { text: string; blocks: KnownBlock[] } {
  const day = last ? friendlyDay(last.date, today) : ''
  const text = last
    ? `How did today split? ${day[0].toUpperCase()}${day.slice(1)} was ${describeSplit(last.entries)}.`
    : 'How did today split? Something like “4h Rayfin, 2h on 2611” is plenty.'
  return {
    text,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text } },
      {
        type: 'actions',
        elements: [
          ...(last ? [{
            type: 'button' as const, action_id: 'checkin_same_again', value: last.checkinId,
            text: { type: 'plain_text' as const, text: 'Same again' },
          }] : []),
          { type: 'button', action_id: 'checkin_day_off', value: 'day-off', text: { type: 'plain_text', text: 'Day off' } },
        ],
      },
    ],
  }
}

interface Tap {
  app: App
  actorSlackUserId: string
  channelId: string
  /** ts of the reminder that holds the button. */
  messageTs: string
}

async function checkinForReminder(tap: Tap) {
  const { data, error } = await createAdminClient()
    .from('daily_hours_checkins')
    .select('id, staff_id, status, check_in_date, origin, harvest_entry_ids')
    .eq('slack_user_id', tap.actorSlackUserId)
    .eq('dm_channel_id', tap.channelId)
    .eq('dm_ts', tap.messageTs)
    .limit(1)
    .maybeSingle()
  if (error) throw new Error(`reminder lookup failed: ${error.message}`)
  return data
}

const say = (tap: Tap, text: string) => tap.app.client.chat.postMessage({ channel: tap.channelId, text })

/** Replace the answered reminder so its buttons can't be tapped again. */
async function closeReminder(tap: Tap, text: string): Promise<void> {
  await tap.app.client.chat.update({
    channel: tap.channelId, ts: tap.messageTs, text,
    blocks: [{ type: 'section', text: { type: 'mrkdwn', text } }],
  }).catch((err: Error) => console.warn(`[checkin-quick] reminder update failed: ${err.message}`))
}

const isOpen = (status: string) => status === 'sent' || status === 'nudged'
/** "Fix what's missing" reopens the same check-in, with part of the day already in Harvest. */
const isPartlyLogged = (row: { origin?: string | null; harvest_entry_ids?: unknown }) =>
  row.origin === 'partial-retry' || hasHarvestHours(row)
const PARTLY_LOGGED = 'Part of that day is already in Harvest. Send me just the missing time, like “3h on 2639”.'
const ALREADY_ANSWERED = 'You’ve already answered that one, so I left it as it is.'

export async function handleDayOff(tap: Tap): Promise<void> {
  const open = await checkinForReminder(tap)
  if (!open) { await say(tap, 'I couldn’t find that check-in. Reply “skip” and I’ll mark the day off.'); return }
  if (isOpen(open.status) && isPartlyLogged(open)) { await say(tap, PARTLY_LOGGED); return }
  const { data: skipped, error } = await createAdminClient()
    .from('daily_hours_checkins')
    .update({ status: 'skipped', updated_at: new Date().toISOString() })
    .eq('id', open.id)
    .in('status', ['sent', 'nudged'])
    .select('id')
  if (error) throw new Error(`day off failed: ${error.message}`)
  if (!skipped?.length) { await say(tap, ALREADY_ANSWERED); return }
  await closeReminder(tap, 'Day off. Nothing to log.')
}

export async function handleSameAgain(tap: Tap & { sourceCheckinId: string; actionTs: string }): Promise<void> {
  const sb = createAdminClient()
  const open = await checkinForReminder(tap)
  if (!open) { await say(tap, 'I couldn’t find that check-in. Reply with your hours and I’ll log them.'); return }
  if (!isOpen(open.status)) { await say(tap, ALREADY_ANSWERED); return }
  if (isPartlyLogged(open)) { await say(tap, PARTLY_LOGGED); return }

  // The split must still be this person's own logged day.
  const { data: source, error: sourceError } = await sb
    .from('daily_hours_checkins')
    .select('id, check_in_date, status, origin, parsed_entries')
    .eq('id', tap.sourceCheckinId)
    .eq('staff_id', open.staff_id)
    .eq('status', 'logged')
    .maybeSingle()
  if (sourceError) throw new Error(`source split unavailable: ${sourceError.message}`)
  const day = source ? wholeDay(source as LoggedRow) : null
  if (!day) { await say(tap, 'I can’t reuse that split anymore. Reply with your hours and I’ll log them.'); return }

  // Same claim a typed reply uses. Slack retries carry the same action ts, so a
  // repeated delivery can't claim twice.
  const { data: claimed, error: claimError } = await sb.rpc('claim_checkin_reply', {
    p_checkin_id: open.id, p_reply_timestamps: [tap.actionTs],
  })
  if (isReplyOwnershipConflict(claimError)) return
  if (claimError) throw new Error(`same-again claim failed: ${claimError.message}`)
  if (!claimed) return

  // Yesterday's notes described yesterday's work, so they don't carry over.
  const entries = day.entries.map((e) => ({
    projectQuery: e.projectQuery || e.harvest_project_name,
    hours: Number(e.hours),
    spentDate: open.check_in_date,
    resolution: 'matched' as const,
    harvest_project_id: e.harvest_project_id,
    harvest_project_name: e.harvest_project_name,
  }))
  const { data: stored, error: storeError } = await sb
    .from('daily_hours_checkins')
    .update({ status: 'parsed', parsed_entries: entries as unknown as Json, updated_at: new Date().toISOString() })
    .eq('id', open.id)
    .eq('status', 'replied')
    .select('id')
  if (storeError || !stored?.length) {
    await sb.from('daily_hours_checkins').update({ status: 'sent', updated_at: new Date().toISOString() })
      .eq('id', open.id).eq('status', 'replied')
    throw new Error(`same-again save failed: ${storeError?.message || 'check-in changed'}`)
  }
  await closeReminder(tap, `Same again: ${describeSplit(entries)}.`)
  await handleCheckinConfirm({
    app: tap.app, client: tap.app.client, body: {}, checkinId: open.id, actorSlackUserId: tap.actorSlackUserId,
  })
}

export function registerQuickReplyHandlers(app: App): void {
  const tapFrom = (body: BlockAction): Tap => ({
    app, actorSlackUserId: body.user?.id || '',
    channelId: body.channel?.id || '',
    messageTs: body.message?.ts || '',
  })
  const run = async (tap: Tap, work: () => Promise<void>) => {
    if (!tap.actorSlackUserId || !tap.channelId.startsWith('D') || !tap.messageTs) return
    try { await work() } catch (err) {
      console.error('[checkin-quick] failed:', err)
      await say(tap, 'That didn’t go through. Reply with your hours and I’ll take it from there.').catch(() => {})
    }
  }
  app.action<BlockAction<ButtonAction>>('checkin_same_again', async ({ ack, body, action }) => {
    await ack()
    const tap = tapFrom(body)
    await run(tap, () => handleSameAgain({ ...tap, sourceCheckinId: action.value || '', actionTs: action.action_ts || '' }))
  })
  app.action<BlockAction<ButtonAction>>('checkin_day_off', async ({ ack, body }) => {
    await ack()
    const tap = tapFrom(body)
    await run(tap, () => handleDayOff(tap))
  })
  // A link button still sends an event that Slack expects to be acknowledged.
  app.action('checkin_open_harvest', async ({ ack }) => { await ack() })
}
