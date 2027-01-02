/**
 * Daily Hours Check-in — Reply Parser + Confirmation
 *
 * When a creative DMs Kit while they have an open check-in (status='sent'
 * or 'nudged' for today), this module:
 *   1. Parses the natural-language reply with Claude Haiku into structured
 *      { projectQuery, hours, notes }[] entries.
 *   2. Resolves each projectQuery to a real Harvest project via search.
 *   3. Posts a confirmation card (text-only — reply "yes" to log, "redo"
 *      to start over; Slack never delivered this app's button clicks).
 *   4. Stores parsed_entries on the check-in row, status='parsed'.
 */

import type { App } from '@slack/bolt'
import { createAdminClient } from '../../../src/lib/supabase/admin'
import {
  searchProjects,
  type HarvestProject,
} from '../../../src/lib/harvest/client'
import { anthropic, SPECIALIST_MODEL } from '../llm/client'
import {
  checkinToday,
  checkinDateMinusDays,
  resolveSpentDate,
  resolveDayPhrase,
  inferSharedDayFromText,
  formatLongDate,
} from './date'
import { handleCheckinConfirm, handleCheckinRedo } from './confirm'
import type { Json } from '../../../src/types/supabase'
import { isReplyOwnershipConflict } from './reply-ownership'
import { hasCheckinReplyIntent, isExplicitCheckinSkip } from './reply-intent'

interface OpenCheckin {
  id: string
  staff_id: string
  slack_user_id: string
  check_in_date: string
  status: string
  dm_channel_id: string | null
  dm_ts: string | null
  candidate_projects: any
}

export interface ParsedEntry {
  projectQuery: string
  hours: number
  notes?: string
  /** Day to log to (YYYY-MM-DD). Defaults to the check-in day. */
  spentDate?: string
  // Resolved after Harvest lookup:
  harvest_project_id?: number
  harvest_project_name?: string
  resolution: 'matched' | 'ambiguous' | 'unmatched'
  candidates?: { id: number; name: string }[]
}

/**
 * Return the open check-in row for this user, or null if none.
 * Open = status in ('sent', 'nudged') within the last two calendar days —
 * check_in_date is stamped in the USER's timezone (which may differ from
 * the studio's), so an exact studio-today match would miss rows around
 * midnight boundaries.
 */
export async function findOpenCheckin(slackUserId: string): Promise<OpenCheckin | null> {
  const sb = createAdminClient()
  // A targeted partial retry keeps the original work date so corrected hours
  // land on the right day. Prefer it over ordinary recent reminders and allow
  // the full confirmation window; its explicit origin prevents old generic
  // prompts from swallowing unrelated DMs.
  const { data: retryRows, error: retryError } = await sb
    .from('daily_hours_checkins')
    .select(
      'id, staff_id, slack_user_id, check_in_date, status, dm_channel_id, dm_ts, candidate_projects',
    )
    .eq('slack_user_id', slackUserId)
    .eq('origin', 'partial-retry')
    .in('status', ['sent', 'nudged'])
    .gte('check_in_date', checkinDateMinusDays(14))
    .order('updated_at', { ascending: false })
    .limit(1)
  if (retryError) console.warn(`[checkin-reply] partial retry lookup failed: ${retryError.message}`)
  if (retryRows?.[0]) return retryRows[0] as OpenCheckin

  // limit(1) instead of maybeSingle(): if a redo + the scheduled send ever
  // produce two open rows, maybeSingle() errors and ALL replies leak past the
  // check-in interceptor. Prefer the newest open row instead.
  const { data, error } = await sb
    .from('daily_hours_checkins')
    .select(
      'id, staff_id, slack_user_id, check_in_date, status, dm_channel_id, dm_ts, candidate_projects',
    )
    .eq('slack_user_id', slackUserId)
    .gte('check_in_date', checkinDateMinusDays(2))
    .in('status', ['sent', 'nudged'])
    .order('created_at', { ascending: false })
    .limit(1)
  if (error) {
    console.warn(`[checkin-reply] findOpenCheckin failed: ${error.message}`)
    return null
  }
  return (data?.[0] as OpenCheckin) || null
}

/**
 * Interpret a short reply as a confirm/redo decision on a parsed check-in.
 * Deliberately strict: the ENTIRE message must be a known phrase, so
 * "yes but what's the Frame.io link?" never silently logs hours. Pure —
 * unit-tested.
 */
const CONFIRM_TEXT_RE =
  /^(?:yes|y|yep|yup|yeah|confirm|confirmed|correct|looks good|lgtm|log it|log them|do it|send it|go ahead|:white_check_mark:|:thumbsup:|✅|👍)[.!\s]*$/i
const REDO_TEXT_RE =
  /^(?:no|nope|redo|edit|change|wrong|start over|try again|:pencil2:|✏️)[.!\s]*$/i

export function parseConfirmDecision(text: string): 'confirm' | 'redo' | null {
  const trimmed = (text || '').trim()
  if (!trimmed || trimmed.length > 40) return null
  if (CONFIRM_TEXT_RE.test(trimmed)) return 'confirm'
  if (REDO_TEXT_RE.test(trimmed)) return 'redo'
  return null
}

/**
 * The user's most recent check-in awaiting confirmation (status='parsed'),
 * capped at the same 14-day window enforced by the confirm handler, so a
 * targeted partial retry remains confirmable without resurrecting stale hours.
 */
export async function findParsedCheckin(slackUserId: string, checkinId?: string): Promise<OpenCheckin | null> {
  const actionableSince = checkinDateMinusDays(14)
  const sb = createAdminClient()
  let query = sb
    .from('daily_hours_checkins')
    .select(
      'id, staff_id, slack_user_id, check_in_date, status, dm_channel_id, dm_ts, candidate_projects',
    )
    .eq('slack_user_id', slackUserId)
    .eq('status', 'parsed')
    .gte('check_in_date', actionableSince)
  if (checkinId) query = query.eq('id', checkinId)
  const { data, error } = await query
    .order('check_in_date', { ascending: false })
    .limit(1)
  if (error) {
    console.warn(`[checkin-reply] findParsedCheckin failed: ${error.message}`)
    return null
  }
  return (data?.[0] as OpenCheckin) || null
}

/**
 * Text fallback for the confirmation card's buttons: a typed "yes"/"redo"
 * completes or resets the pending check-in. Exists because button clicks
 * travel a different Slack delivery path than messages, and only messages
 * are verifiably reaching us — the check-in flow must not depend on the
 * flakier of the two. Returns true when the message was consumed.
 */
export async function handleParsedCheckinText(opts: {
  app: App
  slackUserId: string
  replyText: string
  /** Channel where the typed decision arrived; defaults to the Assistant DM. */
  responseChannelId?: string
  /** The card being answered. A yes/redo must never reach a different pending card. */
  expectedCheckinId?: string
}): Promise<boolean> {
  const decision = parseConfirmDecision(opts.replyText)
  if (!decision) return false
  const parsedRow = await findParsedCheckin(opts.slackUserId, opts.expectedCheckinId)
  if (opts.expectedCheckinId && !parsedRow) return false
  console.log(
    `[checkin-confirm] decision=${decision}, found=${!!parsedRow}`,
  )
  if (!parsedRow) {
    // Decision word but no pending check-in: tell them, so a lost "yes"
    // doesn't just vanish into the orchestrator.
    await opts.app.client.chat
      .postMessage({
        channel: opts.responseChannelId || opts.slackUserId,
        text: 'There aren’t any hours waiting to be logged.',
      })
      .catch(() => {})
    return true
  }
  if (decision === 'confirm') {
    await handleCheckinConfirm({
      app: opts.app,
      client: opts.app.client,
      body: {},
      checkinId: parsedRow.id,
      actorSlackUserId: opts.slackUserId,
    })
  } else {
    await handleCheckinRedo({
      app: opts.app,
      client: opts.app.client,
      body: {},
      checkinId: parsedRow.id,
      actorSlackUserId: opts.slackUserId,
    })
  }
  return true
}

/**
 * Pull the first complete JSON object out of a model response.
 *
 * Replaces a fence-stripping regex that only matched fences anchored at the
 * very start/end of the response: any leading prose, or a fence the model
 * closed differently, produced "LLM returned non-JSON" even though valid JSON
 * was sitting in the text. Scans with string/escape awareness so braces inside
 * string values don't end the object early.
 *
 * Returns null when no BALANCED object exists — notably when the response was
 * truncated mid-object. That must stay a hard failure: a partial parse would
 * log a subset of someone's hours and silently lose the rest. Pure — tested.
 */
export function extractJsonObject(raw: string | null | undefined): string | null {
  if (!raw) return null
  let s = String(raw).trim()
  // Prefer a fenced block's contents when one is present anywhere in the text.
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fenced) s = fenced[1].trim()

  const start = s.indexOf('{')
  if (start === -1) return null

  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < s.length; i++) {
    const c = s[i]
    if (inString) {
      if (escaped) escaped = false
      else if (c === '\\') escaped = true
      else if (c === '"') inString = false
      continue
    }
    if (c === '"') {
      inString = true
      continue
    }
    if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth === 0) return s.slice(start, i + 1)
    }
  }
  return null // unbalanced — truncated or malformed
}

/**
 * Longest reply we'll hand to the parser. Beyond this it isn't one day's hours,
 * and long inputs are where the model starts inventing duplicate entries.
 */
const MAX_REPLY_CHARS = 4000

/**
 * Parse a natural-language hours reply into structured entries.
 * Uses Claude Haiku — fast, cheap, deterministic enough for this.
 */
export async function parseReplyWithLLM(opts: {
  replyText: string
  candidateProjects: { harvest_project_name: string }[]
  /** Today's date (YYYY-MM-DD, studio tz) — the anchor for relative days. */
  today?: string
}): Promise<{
  entries: { projectQuery: string; hours: number; notes?: string; date?: string | null }[]
}> {
  const { replyText, candidateProjects } = opts
  const today = opts.today || checkinToday()
  if ((replyText || '').length > MAX_REPLY_CHARS) {
    throw new Error(
      `reply is ${replyText.length} chars (limit ${MAX_REPLY_CHARS}) — too long to be one day's hours`,
    )
  }
  const candidateList = candidateProjects
    .map((c) => `- ${c.harvest_project_name}`)
    .join('\n')

  const systemPrompt = `You parse short messages from creatives logging daily hours.

Today's date is ${today}.

Output strict JSON with this shape:
{
  "entries": [ { "projectQuery": string, "hours": number, "notes": string | null, "date": string | null } ]
}

Rules:
- Extract each (project, hours) pair the user reports as time worked. Return entries=[] for questions, unrelated messages, and requests to skip.
- "projectQuery" should be the project name as the user said it (no normalization needed — we'll fuzzy-match it ourselves).
- "hours" must be a number (parse "4h" → 4, "2.5 hours" → 2.5, "30 min" → 0.5).
- "notes" is anything they added after the hours (or null).
- "date": if the user names a day for an entry ("yesterday", "Monday", "last Tuesday", "Tuesday the 8th", "June 20"), copy that day reference VERBATIM as a short lowercase string (e.g. "monday", "tuesday the 8th", "yesterday", "june 20"). Do NOT convert it to a calendar date — we resolve the real date ourselves. If no day is mentioned, use null.
- Each entry keeps its OWN day. A message can span several days, e.g. "8h ProjectA monday, 6h ProjectB tuesday" → two entries, date "monday" and "tuesday".
- A day phrase that scopes the whole message applies to every entry. Example: "On Tuesday the 8th I did 4h on ProjectA and 3h on ProjectB" → both entries use date "tuesday the 8th".
- If the user just gives bare numbers in order matching the candidate list, map them positionally.
- Report each (project, day) ONCE. Combine repeats into a single entry with the hours summed; never emit the same project/day twice, and never pad the list to reach a total.
- Extract ONLY what the message actually states. If it names three projects, return exactly three entries.

The user was offered these candidate projects (in order):
${candidateList || '(none — they have to name projects themselves)'}

Return ONLY the JSON object, no prose, no code fences.`

  const res = await anthropic.messages.create({
    // A multi-project reply needs more than the previous 800-token ceiling:
    // the JSON was being cut off mid-object, which surfaced as the misleading
    // "LLM returned non-JSON" on exactly the longest (most valuable) replies.
    model: SPECIALIST_MODEL,
    max_tokens: 2000,
    system: systemPrompt,
    messages: [{ role: 'user', content: replyText }],
  })

  const text =
    res.content
      ?.filter((b: any) => b.type === 'text')
      .map((b: any) => b.text)
      .join('') || ''

  // Truncation is its own failure, named as such. Never salvage a partial
  // object: logging a subset of someone's hours is worse than not logging.
  if ((res as any).stop_reason === 'max_tokens') {
    throw new Error('LLM response was truncated (hit max_tokens) — reply too long to parse reliably')
  }

  const json = extractJsonObject(text)
  if (!json) {
    throw new Error('LLM returned no complete JSON object')
  }
  let parsed: any
  try {
    parsed = JSON.parse(json)
  } catch {
    throw new Error('LLM returned non-JSON')
  }
  return {
    entries: Array.isArray(parsed.entries) ? parsed.entries : [],
  }
}

/**
 * Resolve a free-form project query against Harvest. Returns one match,
 * or a list of candidates if ambiguous.
 */
export async function resolveHarvestProject(query: string): Promise<{
  resolution: 'matched' | 'ambiguous' | 'unmatched'
  project?: HarvestProject
  candidates?: HarvestProject[]
}> {
  const matches = await searchProjects(query)
  if (matches.length === 0) return { resolution: 'unmatched' }
  if (matches.length === 1) return { resolution: 'matched', project: matches[0] }
  // Prefer exact name match if present.
  const exact = matches.find((p) => p.name.toLowerCase() === query.toLowerCase())
  if (exact) return { resolution: 'matched', project: exact }
  // Otherwise return top 3 as ambiguous candidates.
  return { resolution: 'ambiguous', candidates: matches.slice(0, 3) }
}

/** The card's notification text, which is also what Kit sees of it later. */
export function hoursCardText(entries: ParsedEntry[]): string {
  return entries.every((entry) => entry.resolution === 'matched')
    ? 'Confirm hours'
    : 'I couldn’t place some of those hours. Tap Change, then send them again with the project number.'
}

/**
 * Render the Block Kit confirmation card.
 */
export function buildConfirmBlocks(opts: {
  checkinId: string
  entries: ParsedEntry[]
  /** The check-in day; entries logged to a different day are labelled. */
  anchorDate?: string
  /** Actual current local date, distinct from an older check-in's anchor. */
  currentDate?: string
}) {
  const { checkinId, entries, anchorDate } = opts
  const currentDate = opts.currentDate || checkinToday()
  const entryLine = (e: ParsedEntry) => {
    if (e.resolution === 'matched') {
      const note = e.notes ? ` _(${e.notes})_` : ''
      return `• *${e.hours}h* — ${e.harvest_project_name}${note}`
    }
    if (e.resolution === 'ambiguous') {
      const opts = (e.candidates || []).map((c) => c.name).join(' / ')
      return `• *${e.hours}h* — “${e.projectQuery}” could be ${opts}`
    }
    return `• *${e.hours}h* — “${e.projectQuery}” isn’t a project I can find`
  }
  const byDate = new Map<string, ParsedEntry[]>()
  for (const entry of entries) {
    const date = entry.spentDate || anchorDate || 'Date not specified'
    byDate.set(date, [...(byDate.get(date) || []), entry])
  }
  const datedLines = [...byDate.entries()].flatMap(([date, datedEntries]) => {
    const exactDate = date === 'Date not specified' ? date : formatLongDate(date)
    // An old reminder is not "Today" merely because it is the parse anchor.
    const heading = date === currentDate ? `*Today — ${exactDate}*` : `*${exactDate}*`
    return [heading, ...datedEntries.map(entryLine)]
  })
  const allMatched = entries.every((e) => e.resolution === 'matched')

  // Buttons + typed fallback. (Buttons were briefly removed on a
  // misdiagnosis — the real killer was a status-constraint violation in
  // the confirm handler's claim write that swallowed BOTH paths silently.
  // Fixed in migration 048; both paths work.)
  return [
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `${allMatched ? 'Ready to log:' : 'I couldn’t place everything:'}\n\n${datedLines.join('\n')}`,
      },
    },
    ...(allMatched ? [] : [{
      type: 'context',
      elements: [{ type: 'mrkdwn', text: 'Tap Change, then send them again with the project number.' }],
    }]),
    {
      type: 'actions',
      elements: allMatched
        ? [
            {
              type: 'button',
              text: { type: 'plain_text', text: 'Log it' },
              style: 'primary',
              action_id: 'checkin_confirm',
              value: checkinId,
            },
            {
              type: 'button',
              text: { type: 'plain_text', text: 'Change' },
              action_id: 'checkin_redo',
              value: checkinId,
            },
          ]
        : [
            {
              type: 'button',
              text: { type: 'plain_text', text: 'Change' },
              action_id: 'checkin_redo',
              value: checkinId,
            },
          ],
    },
  ]
}

/**
 * Kit answered this message as conversation, so the recovery poll must not
 * read it later as hours. Claims only this message: the check-in stays open and
 * an earlier reply Kit missed can still be recovered.
 */
export async function passOverCheckinReply(open: OpenCheckin, messageTs: string): Promise<void> {
  if (!open.dm_channel_id) return
  const { error } = await createAdminClient().from('checkin_reply_claims').upsert(
    { staff_id: open.staff_id, channel_id: open.dm_channel_id, reply_ts: messageTs, checkin_id: open.id },
    { onConflict: 'staff_id,channel_id,reply_ts', ignoreDuplicates: true },
  )
  if (error) console.warn(`[checkin-reply] could not pass over ${open.id}: ${error.message}`)
}

/**
 * Handle a DM reply when an open check-in exists.
 * Returns true if the message was handled (caller should NOT route to orchestrator).
 *
 * Routing contract: the check-in must never swallow an unrelated DM. A reply
 * that parses to zero entries (and isn't a skip) is treated as "not an hours
 * message" — the check-in re-opens and the message falls through to the
 * normal pipeline. A parse FAILURE also re-opens the row so the user's retry
 * (or `skip`) is intercepted again instead of dead-ending.
 */
export async function handleCheckinReply(opts: {
  app: App
  open: OpenCheckin
  replyText: string
  replyTs: string
  replyTimestamps?: string[]
  /** Kit read the conversation and replyText is its summary of the hours reported. */
  readByKit?: boolean
}): Promise<boolean> {
  const { app, open, replyText, replyTs } = opts
  if (!open.dm_channel_id) return false
  if (!opts.readByKit && !hasCheckinReplyIntent(replyText, open.candidate_projects?.length ?? 0)) return false
  const sb = createAdminClient()

  // Claim the row (compare-and-set on the open statuses) so two rapid
  // messages don't both run the parser. Losing the race means another
  // message is mid-parse — let this one fall through to the orchestrator.
  const { data: claimed, error: claimError } = await sb.rpc('claim_checkin_reply', {
    p_checkin_id: open.id,
    p_reply_timestamps: opts.replyTimestamps || [replyTs],
  })
  // Consumed replies must not fall through to create a fresh adhoc card.
  if (isReplyOwnershipConflict(claimError)) return true
  if (claimError) throw new Error(`check-in reply claim failed: ${claimError.message}`)
  if (!claimed) return false

  // Re-open the check-in (undo the claim) — used on every path where this
  // message turned out not to complete the check-in. Keep reply_ts as the
  // durable recovery cursor: clearing it lets the safety poll ingest the same
  // rejected/failed message again and can resurrect a card after Redo.
  const reopen = () =>
    sb
      .from('daily_hours_checkins')
      .update({ status: 'sent', updated_at: new Date().toISOString() })
      .eq('id', open.id)
      .eq('status', 'replied')

  // Only explicit intent can skip a check-in. The model cannot set this status.
  if (!opts.readByKit && isExplicitCheckinSkip(replyText)) {
    const { data: skipped, error: skipError } = await sb
      .from('daily_hours_checkins')
      .update({ status: 'skipped', updated_at: new Date().toISOString() })
      .eq('id', open.id)
      .eq('status', 'replied')
      .select('id')
    if (skipError) {
      await reopen()
      throw new Error(`check-in skip failed: ${skipError.message}`)
    }
    if (!skipped?.length) return true
    await app.client.chat.postMessage({
      channel: open.dm_channel_id,
      text: 'Day off. Nothing to log.',
    })
    return true
  }

  let parsed: Awaited<ReturnType<typeof parseReplyWithLLM>>
  try {
    parsed = await parseReplyWithLLM({
      replyText,
      candidateProjects: open.candidate_projects || [],
      today: open.check_in_date,
    })
  } catch (err: any) {
    console.warn(`[checkin-reply] parse failed: ${err.message}`)
    await reopen()
    await app.client.chat.postMessage({
      channel: open.dm_channel_id,
      text:
        'I didn’t catch that. Something like “Tuesday: 4h Rayfin, 2h IQ Sizzle” works.',
    })
    return true
  }

  if (parsed.entries.length === 0) {
    // Not an hours message at all (e.g. "what's the Frame.io link?").
    // Re-open the check-in and let the orchestrator answer the question.
    await reopen()
    return false
  }

  // Resolve each entry against Harvest in parallel.
  const sharedDay = inferSharedDayFromText(replyText, open.check_in_date)
  const resolved: ParsedEntry[] = await Promise.all(
    parsed.entries.map(async (e: any) => {
      const r = await resolveHarvestProject(e.projectQuery)
      return {
        projectQuery: e.projectQuery,
        hours: Number(e.hours),
        notes: e.notes || undefined,
        spentDate: resolveSpentDate(
          resolveDayPhrase(e.date, open.check_in_date) || sharedDay,
          open.check_in_date,
        ),
        resolution: r.resolution,
        harvest_project_id: r.project?.id,
        harvest_project_name: r.project?.name,
        candidates:
          r.candidates?.map((c) => ({ id: c.id, name: c.name })) || undefined,
      }
    }),
  )

  // Stash on the row only while this parser still owns its `replied` claim.
  // A Redo can arrive while Harvest resolution is in flight. Without this
  // compare-and-set, the late parser overwrites `sent` back to `parsed` and
  // recreates the card the person just cleared.
  const { data: stored, error: storeError } = await sb
    .from('daily_hours_checkins')
    .update({
      status: 'parsed',
      parsed_entries: resolved as unknown as Json,
      updated_at: new Date().toISOString(),
    })
    .eq('id', open.id)
    .eq('status', 'replied')
    .select('id')

  if (storeError) {
    console.warn(`[checkin-reply] parsed write failed for ${open.id}: ${storeError.message}`)
    await reopen()
    await app.client.chat.postMessage({
      channel: open.dm_channel_id,
      text: 'Those hours didn’t save. Please send them once more.',
    })
    return true
  }
  if (!stored?.length) {
    console.log(`[checkin-reply] discarded stale parse for ${open.id}; row was changed during parsing`)
    return true
  }

  // Keep the confirmation card in the main chat with the reminder and receipt.
  await app.client.chat.postMessage({
    channel: open.dm_channel_id,
    text: hoursCardText(resolved),
    blocks: buildConfirmBlocks({
      checkinId: open.id,
      entries: resolved,
      anchorDate: open.check_in_date,
    }),
  })

  return true
}
