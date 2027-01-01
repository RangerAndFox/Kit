/**
 * Brain Flagger — Phase 4 proactive flagging.
 *
 * Two checks, both posting flags in-channel with provenance:
 *
 *  1. Deadline watch (swept) — walks each brain's "Watchlist (deadlines
 *     & risks)" section, surfaces dated items within a lead window.
 *
 *  2. Mistake-catch (event-driven, narrow) — when a new message hits the
 *     ingest path, checks it against the brain's canonical IDs and the
 *     delivery date/spec lines. Posts a correction in-thread only when
 *     Haiku is highly confident (>= 0.85) that the message contains a
 *     value that contradicts the brain.
 *
 * Locked v1 (KIT-BRAIN-SPEC.md §3.2):
 *   - Mistake-catch scope is intentionally narrow. Superseded-decision
 *     detection and broader semantic "confusion catching" are deferred
 *     until this earns trust in real use.
 *
 * Spec: KIT-BRAIN-SPEC.md §3.2
 */

import Anthropic from '@anthropic-ai/sdk'
import {
  type Brain,
  type BrainProvenance,
  parseBrain,
} from './format'
import { createAdminClient } from '@/lib/supabase/admin'

// ─── Deadline watch ────────────────────────────────────────────────────────

export interface DueWatchItem {
  /** The bullet text as it appears in the brain. */
  text: string
  /** Parsed date the watch item references. */
  dueDate: Date
  /** Days until the due date (negative = past due). */
  daysUntil: number
  /** Section the bullet lives in. */
  section: string
  /** Stable id used to dedupe against kit_actions. */
  itemKey: string
}

const WATCHLIST_SECTIONS = new Set([
  'Watchlist (deadlines & risks)',
  'Watchlist',
])

// ISO date: 2026-06-22 (the seed path emits these)
const ISO_DATE_RE = /\b(\d{4})-(\d{2})-(\d{2})\b/

// Loose "Month DD" / "DD Month" patterns. Year inferred from current
// year when the date is in the future; rolls to next year if "Month DD"
// has already passed this year.
const MONTH_NAMES = [
  'jan', 'january', 'feb', 'february', 'mar', 'march', 'apr', 'april',
  'may', 'jun', 'june', 'jul', 'july', 'aug', 'august',
  'sep', 'sept', 'september', 'oct', 'october', 'nov', 'november',
  'dec', 'december',
]
const MONTH_DD_RE = new RegExp(
  `\\b(${MONTH_NAMES.join('|')})\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:\\s*,?\\s*(\\d{4}))?\\b`,
  'i',
)

/** How long a missed date still counts as news. */
const OVERDUE_DAYS = 3

const MONTH_INDEX: Record<string, number> = {
  jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2, apr: 3, april: 3,
  may: 4, jun: 5, june: 5, jul: 6, july: 6, aug: 7, august: 7,
  sep: 8, sept: 8, september: 8, oct: 9, october: 9, nov: 10, november: 10,
  dec: 11, december: 11,
}

export function parseDateFromBullet(text: string, now: Date = new Date()): Date | null {
  const iso = text.match(ISO_DATE_RE)
  if (iso) {
    const [, y, m, d] = iso
    const parsed = new Date(Number(y), Number(m) - 1, Number(d))
    if (!Number.isNaN(parsed.getTime())) return parsed
  }
  const md = text.match(MONTH_DD_RE)
  if (md) {
    const month = MONTH_INDEX[md[1].toLowerCase()]
    const day = Number(md[2])
    let year = md[3] ? Number(md[3]) : now.getFullYear()
    if (month === undefined || !Number.isFinite(day) || day < 1 || day > 31) return null
    let parsed = new Date(year, month, day)
    if (!md[3]) {
      // No year: a date that just passed is overdue. Older ones mean next year.
      const oldest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - OVERDUE_DAYS)
      if (parsed.getTime() < oldest.getTime()) {
        parsed = new Date(year + 1, month, day)
      }
    }
    if (!Number.isNaN(parsed.getTime())) return parsed
  }
  return null
}

/** Midnight of the studio's current calendar day, in process-local time. */
function studioDay(now: Date): Date {
  const [y, m, d] = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Detroit', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now).split('-').map(Number)
  return new Date(y, m - 1, d)
}

function dayString(d: Date): string {
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-')
}

export interface FindDueOpts {
  /** How far ahead we flag items. Defaults to 3 days. */
  leadDays?: number
  /** Reference "now" — for tests + cron determinism. */
  now?: Date
}

/**
 * Walk a parsed brain and return Watchlist items whose dates fall within
 * the lead window, or passed within OVERDUE_DAYS. Older dates are history, not
 * news. Days are counted on the studio's calendar. Deterministic; safe to test.
 */
export function findDueWatchlistItems(brain: Brain, opts: FindDueOpts = {}): DueWatchItem[] {
  const today = studioDay(opts.now ?? new Date())
  const leadDays = opts.leadDays ?? 3
  const out: DueWatchItem[] = []
  for (const section of brain.sections) {
    if (!WATCHLIST_SECTIONS.has(section.heading)) continue
    for (const bullet of section.bullets) {
      // Skip placeholder/system bullets — they're not real watch items.
      if (bullet.provenance?.src === 'system') continue
      if (/^no watchlist items/i.test(bullet.text)) continue
      const date = parseDateFromBullet(bullet.text, today)
      if (!date) continue
      // Both are midnights; rounding absorbs a daylight-saving hour.
      const daysUntil = Math.round((date.getTime() - today.getTime()) / 86_400_000)
      if (daysUntil > leadDays || daysUntil < -OVERDUE_DAYS) continue
      out.push({
        text: bullet.text,
        dueDate: date,
        daysUntil,
        section: section.heading,
        itemKey: simpleHash(bullet.text.trim().toLowerCase()),
      })
    }
  }
  return out
}

function simpleHash(s: string): string {
  let h = 0
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) - h + s.charCodeAt(i)) | 0
  }
  return Math.abs(h).toString(36)
}

// ─── Mistake-catch (event-driven, Haiku) ───────────────────────────────────

export interface MistakeCatch {
  /** The corrected/canonical value as it appears in the brain. */
  canonical: string
  /** The incorrect value spotted in the message (verbatim quote). */
  incorrect: string
  /** Which brain section the canonical fact lives in. */
  evidence_section: string
  /** Provenance of the canonical fact, if available. */
  provenance?: BrainProvenance
  /** Confidence 0..1; only >= 0.85 should be posted in-channel. */
  confidence: number
  /** One-sentence suggestion to post in-thread. */
  suggestion: string
}

export interface MistakeCatchResult {
  catches: MistakeCatch[]
  /** Skip reason when the writer did not run (no key, no candidate facts). */
  skipped?: string
}

/**
 * Pull the bullets that are eligible to be the "canonical" side of a
 * mistake-catch. Narrow scope: glossary + the date/spec lines from
 * Operating context.
 */
export function collectCanonicalFacts(brain: Brain): Array<{ text: string; section: string; provenance?: BrainProvenance }> {
  const out: Array<{ text: string; section: string; provenance?: BrainProvenance }> = []
  for (const s of brain.sections) {
    const heading = s.heading.toLowerCase()
    if (heading.startsWith('glossary')) {
      for (const b of s.bullets) {
        if (b.provenance?.src === 'system') continue
        // Bullets containing URLs are links, not comparable spec facts.
        // A stored Frame.io/Dropbox link's ID "contradicts" every OTHER
        // link ever pasted (new cuts get new IDs by design) — this had
        // Kit posting "the view ID differs from the canonical one" on
        // every frame link in the channel.
        if (/https?:\/\//i.test(b.text)) continue
        out.push({ text: b.text, section: s.heading, provenance: b.provenance })
      }
    } else if (heading === 'operating context') {
      for (const b of s.bullets) {
        if (b.provenance?.src === 'system') continue
        // Hard-skip anything that looks financial — mistake-catch posts
        // its corrections in-channel where artists may be watching, and
        // we never want a "you wrote $40k, the budget is $50k" reply
        // to leak the budget to the whole channel.
        if (/\$|\bbudget\b|\brevenue\b|\bcost\b|\bmargin\b|\brate\b|\binvoice\b/i.test(b.text)) {
          continue
        }
        // Bullets containing URLs are links, not comparable spec facts.
        if (/https?:\/\//i.test(b.text)) continue
        // Only the "spec-like" bullets — dates, codes, formats.
        if (
          /\b\d{4}-\d{2}-\d{2}\b/.test(b.text) ||
          /\b(prores|h\.?264|h\.?265|aac|stereo|mono|5\.?1|wav|mp4|mov|fps|kbps|mbps|loudness|lufs|true\s*peak)\b/i.test(b.text) ||
          /\bdelivery\b/i.test(b.text) ||
          /\b(sku|asset id|project code)\b/i.test(b.text) ||
          /\b\d{4,}\b/.test(b.text) // long numeric — e.g. SKU
        ) {
          out.push({ text: b.text, section: s.heading, provenance: b.provenance })
        }
      }
    }
  }
  return out
}

const MISTAKE_SYSTEM_PROMPT = `You are the Brain Mistake-Catcher for Ranger & Fox, a video studio. Your scope is INTENTIONALLY NARROW.

You receive:
- A list of CANONICAL FACTS from a project's brain (glossary entries, delivery dates, broadcast specs).
- A NEW SLACK MESSAGE someone just posted in that project's channel.

Your only job: detect cases where the new message states a value that CONTRADICTS a canonical fact. This is the "you wrote SKU 44071, the at-risk item is 44017" catch class.

Output JSON ONLY in this shape:
{
  "catches": [
    {
      "canonical": "<exact text from the canonical facts list>",
      "incorrect": "<the contradictory value as quoted from the message>",
      "evidence_section": "<the section the canonical fact came from>",
      "confidence": <0.0..1.0>,
      "suggestion": "<one-sentence correction message to post in-thread, e.g. 'I think you meant asset ID 44017 — 44071 is a different SKU per our glossary.'>"
    }
  ]
}

RULES:
- Only flag clear contradictions of a SPECIFIC numeric/code/date/spec value. NOT vibes, NOT decisions, NOT opinions.
- Confidence calibration:
    0.9+ : message explicitly states a value that directly contradicts a canonical (e.g. wrong SKU number, wrong delivery date, wrong codec).
    0.7-0.9 : strong implication of contradiction but some ambiguity.
    < 0.7 : do not include — would be noise.
- If the message just MENTIONS a canonical fact correctly, return no catches.
- If the message is unrelated to canonical facts, return no catches.
- If the message asks a question ("is the SKU 44071?"), return no catches — questions aren't mistakes.
- URLs and the IDs inside them (Frame.io review/share/view links, Dropbox links, any [link] placeholder) are NEVER mistakes — every new cut gets a new link ID by design. Never flag a link or an ID that came from a URL.
- Return {"catches": []} when in doubt. False positives erode trust.`

export interface CheckMistakeOpts {
  brain: Brain
  messageText: string
}

/**
 * Neutralize URLs before the contradiction check: the long IDs inside
 * Frame.io/Dropbox links read as "values" to the model and contradict any
 * stored link ID by design (every cut gets a fresh link). Pure — tested.
 */
export function sanitizeMessageForMistakeCheck(text: string): string {
  return text
    .replace(/<(https?:\/\/[^|>]+)(\|[^>]*)?>/gi, '[link]') // Slack-formatted <url|label>
    .replace(/https?:\/\/\S+/gi, '[link]')
}

/** Does the sanitized message still contain anything a canonical fact could contradict? */
function hasComparableValues(text: string): boolean {
  return (
    /\d/.test(text) ||
    /\b(prores|h\.?264|h\.?265|aac|stereo|mono|wav|mp4|mov|fps|kbps|mbps|lufs|true\s*peak|sku|asset id|project code)\b/i.test(
      text,
    )
  )
}

/**
 * Run a Haiku check on a message against the brain's canonical facts.
 * Returns only HIGH-confidence catches; callers should filter again
 * before posting in-channel.
 */
export async function checkMessageForMistakes(opts: CheckMistakeOpts): Promise<MistakeCatchResult> {
  const facts = collectCanonicalFacts(opts.brain)
  if (facts.length === 0) {
    return { catches: [], skipped: 'no_canonical_facts' }
  }

  // Strip URLs, then bail without an LLM call if nothing comparable remains —
  // a bare pasted Frame.io link (the most common channel message) can't
  // contradict a spec fact, and used to cost a Haiku call plus a false
  // ":eyes:" reply every time.
  const messageText = sanitizeMessageForMistakeCheck(opts.messageText)
  if (!hasComparableValues(messageText)) {
    return { catches: [], skipped: 'no_comparable_values' }
  }

  const apiKey = process.env.ANTHROPIC_API_KEY
  if (!apiKey) {
    return { catches: [], skipped: 'no_anthropic_api_key' }
  }
  const client = new Anthropic({ apiKey })

  const userPrompt = `CANONICAL FACTS (the source of truth for this project):
${facts.map((f, i) => `${i + 1}. [${f.section}] ${f.text}`).join('\n')}

NEW MESSAGE just posted in the channel:
"""
${messageText}
"""

Decide whether the message contains a value that contradicts any canonical fact. Output JSON only.`

  const res = await client.messages.create({
    model: 'claude-haiku-4-5-20251001',
    max_tokens: 512,
    system: MISTAKE_SYSTEM_PROMPT,
    messages: [{ role: 'user', content: userPrompt }],
  })

  const text = res.content
    .filter((c: any) => c.type === 'text')
    .map((c: any) => c.text)
    .join('\n')
  const cleaned = text.replace(/```(?:json)?\s*([\s\S]*?)\s*```/g, '$1').trim()

  let parsed: any
  try {
    parsed = JSON.parse(cleaned)
  } catch (err) {
    console.error('[brain.flagger] mistake-catch JSON parse failed:', cleaned.slice(0, 200))
    return { catches: [], skipped: 'parse_error' }
  }
  const catches: MistakeCatch[] = []
  if (Array.isArray(parsed?.catches)) {
    for (const c of parsed.catches) {
      const canonical = String(c?.canonical || '').trim()
      const incorrect = String(c?.incorrect || '').trim()
      const evidence = String(c?.evidence_section || '').trim()
      const conf = Number(c?.confidence)
      const suggestion = String(c?.suggestion || '').trim()
      if (!canonical || !incorrect || !evidence || !suggestion) continue
      if (!Number.isFinite(conf)) continue
      const factMatch = facts.find((f) => f.text === canonical)
      catches.push({
        canonical,
        incorrect,
        evidence_section: evidence,
        provenance: factMatch?.provenance,
        confidence: Math.max(0, Math.min(1, conf)),
        suggestion,
      })
    }
  }
  return { catches }
}

// ─── kit_actions audit ─────────────────────────────────────────────────────

export interface KitActionInsertOpts {
  workspaceId: string
  projectId?: string | null
  type: 'brain_deadline_flag' | 'brain_mistake_catch'
  title: string
  description: string
  payload?: Record<string, unknown>
  confidence: number
  dedupKey?: string
  reasoning?: string
}

export type KitActionResult =
  | { outcome: 'recorded'; id: string }
  | { outcome: 'duplicate' }
  | { outcome: 'failed'; error: string }

/**
 * Insert a kit_actions row. A failed write is reported separately from a
 * duplicate: treating the two alike once silenced every deadline alert.
 * Statuses must satisfy kit_actions_status_check.
 */
export async function recordKitAction(opts: KitActionInsertOpts): Promise<KitActionResult> {
  const sb = createAdminClient()
  const auditDetails = {
    confidence: opts.confidence,
    reasoning: opts.reasoning ?? null,
    payload: opts.payload ?? null,
    dedup_key: opts.dedupKey ?? null,
  }
  if (opts.dedupKey) {
    // Match the key, not the whole body: the body holds "due in N days",
    // which changes daily and would make the same item look new each day.
    const key = JSON.stringify(opts.dedupKey).replace(/[\\%_]/g, '\\$&')
    const { data: existing, error } = await sb
      .from('kit_actions')
      .select('id')
      .eq('workspace_id', opts.workspaceId)
      .eq('action_type', opts.type)
      .like('body', `%"dedup_key":${key}}`)
      .in('status', ['auto_sent', 'dismissed'])
      .limit(1)
    if (error) return actionFailed('lookup', error.message)
    if (existing && existing.length > 0) return { outcome: 'duplicate' }
  }
  const { data, error } = await sb
    .from('kit_actions')
    .insert({
      workspace_id: opts.workspaceId,
      project_id: opts.projectId ?? null,
      action_type: opts.type,
      // Nobody has to act on these, so never 'pending': readers list that as
      // an open to-do.
      status: 'auto_sent',
      requires_approval: false,
      title: opts.title,
      body: `${opts.description}\n\n${JSON.stringify(auditDetails)}`,
    })
    .select('id')
    .single()
  if (error || !data) return actionFailed('insert', error?.message || 'no row returned')
  return { outcome: 'recorded', id: data.id }
}

function actionFailed(step: string, error: string): KitActionResult {
  console.error(`[brain.flagger] kit_actions ${step} failed:`, error)
  return { outcome: 'failed', error }
}

/** Free a claim whose message was not posted, so the next sweep can try again. */
async function releaseKitAction(id: string): Promise<void> {
  const { error } = await createAdminClient().from('kit_actions').delete().eq('id', id)
  if (error) console.error('[brain.flagger] kit_actions release failed:', error.message)
}

/** Keep the record but show that the alert was not delivered. */
async function dismissKitAction(id: string): Promise<void> {
  const { error } = await createAdminClient().from('kit_actions').update({ status: 'dismissed' }).eq('id', id)
  if (error) console.error('[brain.flagger] kit_actions update failed:', error.message)
}

// ─── Swept deadline-watch driver ───────────────────────────────────────────

/** Slack answered and did not post the message, so a repeat cannot duplicate it. */
export class SlackRejectedError extends Error {
  /** `permanent`: the channel itself is unusable, so trying again is pointless. */
  constructor(message: string, readonly permanent = false) {
    super(message)
  }
}

export interface DeadlinePostFn {
  (opts: { channelId: string; text: string }): Promise<void>
}

export interface SweepDeadlinesOpts {
  workspaceId: string
  postFn: DeadlinePostFn
  leadDays?: number
  now?: Date
}

export interface SweepDeadlinesResult {
  scanned: number
  flagged: number
  deduped: number
  failed: number
}

const CLOSED_PROJECT_STATUSES = new Set(['archived', 'cancelled', 'completed', 'delivered', 'on_hold'])

/** Plain-language alert. No source IDs or internal terms. */
export function deadlineAlertText(item: DueWatchItem): string {
  const date = item.dueDate.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' })
  const when = item.daysUntil < 0
    ? `Was due ${date}`
    : item.daysUntil === 0
      ? 'Due today'
      : item.daysUntil === 1
        ? 'Due tomorrow'
        : `Due ${date}`
  const text = item.text
    .replace(/^[\s⚠️🚨]*(?:\d{4}-\d{2}-\d{2}\s*(?:[—–:-]\s*)?)?/u, '')
    .replace(/(?<![@A-Z0-9])(U(?=[A-Z]*\d)[A-Z0-9]{8,})\b/g, '<@$1>')
    .trim()
  return `${item.daysUntil < 0 ? ':rotating_light:' : ':warning:'} *${when}:* ${text || 'see the project schedule'}`
}

/**
 * Post a deadline alert to each open project's channel: once when an item
 * enters the lead window and once if it passes. The kit_actions row is claimed
 * before posting, so a retry never posts the same alert twice.
 */
export async function sweepDeadlines(opts: SweepDeadlinesOpts): Promise<SweepDeadlinesResult> {
  const sb = createAdminClient()
  const { data: rows, error } = await sb
    .from('brains')
    .select('id, project_id, slack_channel, markdown, workspace_id')
    .eq('workspace_id', opts.workspaceId)
  if (error) throw new Error(`brain deadline sweep: ${error.message}`)
  const { data: projects, error: projectError } = await sb
    .from('projects')
    .select('id, status')
    .eq('workspace_id', opts.workspaceId)
  if (projectError) throw new Error(`brain deadline sweep: ${projectError.message}`)
  const open = new Set((projects || [])
    .filter((p) => !CLOSED_PROJECT_STATUSES.has(String(p.status)))
    .map((p) => p.id))

  const result: SweepDeadlinesResult = { scanned: 0, flagged: 0, deduped: 0, failed: 0 }
  for (const row of rows || []) {
    if (!row.slack_channel || !row.markdown || !row.project_id || !open.has(row.project_id)) continue
    result.scanned++
    const brain = parseBrain(row.markdown)
    for (const item of findDueWatchlistItems(brain, { leadDays: opts.leadDays ?? 3, now: opts.now })) {
      const dueDate = dayString(item.dueDate)
      const action = await recordKitAction({
        workspaceId: row.workspace_id,
        projectId: row.project_id,
        type: 'brain_deadline_flag',
        title: `Deadline: ${shortText(item.text, 80)}`,
        description: `Watchlist item due ${dueDate}.`,
        payload: {
          brain_id: row.id,
          section: item.section,
          due_date: dueDate,
          text: item.text,
        },
        confidence: 1.0,
        dedupKey: `${row.id}:${item.itemKey}:${dueDate}:${item.daysUntil < 0 ? 'overdue' : 'upcoming'}`,
      })
      if (action.outcome === 'duplicate') {
        result.deduped++
        continue
      }
      if (action.outcome === 'failed') {
        result.failed++
        continue
      }
      try {
        await opts.postFn({ channelId: row.slack_channel, text: deadlineAlertText(item) })
      } catch (err: any) {
        result.failed++
        console.error('[brain.flagger] deadline post failed:', err?.message || err)
        // After a timeout Slack may still have posted it, so keep the claim.
        if (err instanceof SlackRejectedError) {
          if (err.permanent) await dismissKitAction(action.id)
          else await releaseKitAction(action.id)
        }
        continue
      }
      result.flagged++
    }
  }
  return result
}

function shortText(text: string, max: number): string {
  if (text.length <= max) return text
  return text.slice(0, max - 1).trimEnd() + '…'
}
