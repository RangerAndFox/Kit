/**
 * Per-project Frame.io upload toggle, driven conversationally.
 *
 * Lets anyone @mention or DM Kit to turn the automatic Dropbox->Frame.io
 * delivery mirror off (or on) for a single project — some projects don't use
 * Frame.io for review, and this avoids touching global config.
 *
 *   "@Kit turn off Frame.io upload"          (in a project channel)
 *   "@Kit disable frame upload for #proj"    (DM, channel reference)
 *   "@Kit turn on frame upload for project 2654"
 *   "@Kit is frame upload on?"               (status — read-only)
 *
 * Changing the setting is producer/admin only; checking status is open to all.
 *
 * This runs AFTER the Frame.io *link* fast path in the message handler, so
 * review-link messages are never captured here.
 */

import type { App } from '@slack/bolt'
import { createAdminClient } from '../../../src/lib/supabase/admin'
import {
  getProjectSettings,
  setFrameioUploadEnabled,
} from '../../../src/lib/projects/settings'
import type { UserContext } from '../../../src/lib/inngest/access-control'

export type FrameioToggleAction = 'enable' | 'disable' | 'status'

export interface FrameioToggleIntent {
  action: FrameioToggleAction
  /** Explicit project reference parsed from the text (for DM usage). */
  projectRef: { channelId?: string; number?: string } | null
}

// The setting has to be what the sentence is about, not just a word in it:
// "what's the latest in Frame.io for 2651?" is a question for Kit, and "remove
// the Frame.io link" must never switch a project's uploads off. So each pattern
// captures the phrase around the verb, and only words naming the setting fit it.
const WORD =
  '(?:frame\\s?\\.?\\s?io|frame|auto(?:matic)?|uploads?|uploading|import(?:s|ing)?|mirror(?:ing)?|sync(?:ing)?|the|our|this|that|back|delivery|to)\\b'
const PHRASE = `((?:${WORD}[\\s-]+)*)`
const TAIL = `((?:[\\s-]+${WORD})*)`
// What may follow the setting. A further noun ("link", "review") means the sentence is about that.
const END = '(?=\\s*(?:$|[?.!,]|<#|#?\\d|(?:for|on|in|now|please|again|here|until|from|today)\\b))'

const SWITCH_RE = new RegExp(`\\b(?:turn|toggle|switch|shut)(?:ing)?\\s+${PHRASE}(on|off)\\b${TAIL}${END}`, 'i')
const VERB_RE = new RegExp(
  `\\b(disable|deactivate|stop|skip|remove|no|enable|re-?enable|activate|reactivate|resume|start|add)\\b${TAIL}${END}`,
  'i',
)
const OFF_VERB_RE = /^(?:disable|deactivate|stop|skip|remove|no)$/i
const STATE_RE = new RegExp(
  `^(?:(is|are|what['’]?s|what is|check|show)\\s+)?${PHRASE}(?:(?:still|currently|turned|set)\\s+)*(on|off|active|enabled|disabled|status)\\b${END}`,
  'i',
)

// What may come before a command: nothing, or a request. Anything else is talk about the setting.
const REQUEST_LEAD_RE =
  /^(?:.*\b(?:please|kit|(?:can|could|would|will) you|(?:want|need|like)(?: you)? to|let['’]?s|go ahead and))?[\s,:]*$/i
const ASKING_RE = /\b(?:did|does|do|has|have|is|are|was|were|who|why|when|what|how|should|if)\b/i

/** Does the captured phrase name the upload setting? A bare "frame" or "upload" is too vague alone. */
function namesUploadSetting(phrase: string, hasProjectRef: boolean): boolean {
  const upload = /\b(?:upload|import|mirror|sync)/i.test(phrase)
  if (/\bframe\s?\.?\s?io\b/i.test(phrase)) return true
  if (upload && /\b(?:frame|auto(?:matic)?)\b/i.test(phrase)) return true
  return upload && hasProjectRef
}

const CHANNEL_MENTION_RE = /<#(C[A-Z0-9]+)(?:\|[^>]+)?>/i

/**
 * Parse the toggle intent out of a free-text message. Returns null when the
 * message isn't clearly a Frame.io / auto-upload toggle/status command.
 */
export function parseFrameioToggleIntent(text: string): FrameioToggleIntent | null {
  if (!text) return null
  if (/\b(?:don['’]t|do not|shouldn['’]t|should not|never)\b/i.test(text) || /^\s*(?:[>"`]|if\b|when\b|someone\b|\w+ said\b)/i.test(text)) return null

  const chan = text.match(CHANNEL_MENTION_RE)
  const number = parseProjectNumber(text)
  const hasProjectRef = !!(chan || number)

  const trimmed = text.replace(/<@[A-Z0-9]+(?:\|[^>]+)?>/gi, ' ').trim()
  const isRequest = (lead: string) => REQUEST_LEAD_RE.test(lead) && !ASKING_RE.test(lead)

  let action: FrameioToggleAction | null = null
  const switched = trimmed.match(SWITCH_RE)
  const verb = trimmed.match(VERB_RE)
  const state = trimmed.match(STATE_RE)
  if (switched && isRequest(trimmed.slice(0, switched.index)) && namesUploadSetting(switched[1] + switched[3], hasProjectRef)) {
    action = switched[2].toLowerCase() === 'off' ? 'disable' : 'enable'
  } else if (verb && isRequest(trimmed.slice(0, verb.index)) && namesUploadSetting(verb[2], hasProjectRef)) {
    action = OFF_VERB_RE.test(verb[1]) ? 'disable' : 'enable'
  } else if (state && namesUploadSetting(state[2], hasProjectRef)) {
    const word = state[3].toLowerCase()
    const bareSwitch = !state[1] && !trimmed.endsWith('?') && (word === 'on' || word === 'off')
    action = bareSwitch ? (word === 'off' ? 'disable' : 'enable') : 'status'
  }
  if (!action) return null

  const projectRef = hasProjectRef ? { channelId: chan?.[1], number } : null
  return { action, projectRef }
}

/** Pull a studio project number out of the text ("project 2654", "#2654"). */
function parseProjectNumber(text: string): string | undefined {
  const explicit = text.match(/\bproject\s+#?(\d{2,6}[A-Za-z]?)\b/i)
  if (explicit) return explicit[1]
  // A bare 4-digit (optionally suffixed) code, e.g. "2654" or "2612B".
  const bare = text.match(/(?:^|[^\d])(\d{4}[A-Za-z]?)(?=$|[^\d])/)
  if (bare) return bare[1]
  return undefined
}

/**
 * Resolve the target project: an explicit reference (DM) wins, otherwise the
 * channel the message was sent in.
 */
async function resolveToggleProject(
  workspaceId: string | null,
  channelId: string,
  ref: FrameioToggleIntent['projectRef'],
): Promise<{ id: string; name: string } | null> {
  const sb = createAdminClient()

  const byChannel = async (chId: string) => {
    let q = sb.from('projects').select('id, name')
    if (workspaceId) q = q.eq('workspace_id', workspaceId)
    const { data } = await q
      .or(
        `external_links->>slack_id.eq.${chId},external_links->>slack_channel_id.eq.${chId},slack_channel_id.eq.${chId}`,
      )
      .limit(1)
      .maybeSingle()
    return data || null
  }

  const byNumber = async (num: string) => {
    const tryPattern = async (pattern: string) => {
      let q = sb.from('projects').select('id, name')
      if (workspaceId) q = q.eq('workspace_id', workspaceId)
      const { data } = await q.ilike('project_code', pattern).limit(1).maybeSingle()
      return data || null
    }
    return (await tryPattern(`${num}%`)) || (await tryPattern(`%${num}%`))
  }

  if (ref?.channelId) {
    const p = await byChannel(ref.channelId)
    if (p) return p
  }
  if (ref?.number) {
    const p = await byNumber(ref.number)
    if (p) return p
  }
  return byChannel(channelId)
}

/**
 * Handle a Frame.io-upload toggle/status message. Returns true if it owned the
 * message (so the caller stops routing), false to fall through to the
 * orchestrator.
 */
export async function handleFrameioToggleMessage(opts: {
  app: App
  channelId: string
  userId: string
  text: string
  threadTs?: string
  workspaceId: string | null
  caller: UserContext | null
}): Promise<boolean> {
  const intent = parseFrameioToggleIntent(opts.text)
  if (!intent) return false

  const post = (text: string) =>
    opts.app.client.chat.postMessage({
      channel: opts.channelId,
      ...(opts.threadTs ? { thread_ts: opts.threadTs } : {}),
      text,
    })

  const project = await resolveToggleProject(opts.workspaceId, opts.channelId, intent.projectRef)
  if (!project) {
    await post(
      "I don't see a project linked to this channel. Try running this in a project channel, or include the project number (e.g. \"turn off frame upload for project 2654\").",
    )
    return true
  }

  const settings = await getProjectSettings(project.id)

  // Status is read-only — anyone can check it.
  if (intent.action === 'status') {
    await post(
      settings.frameio_upload_enabled
        ? `Frame.io upload is *on* for *${project.name}* — new deliveries upload to Frame.io automatically.`
        : `Frame.io upload is *off* for *${project.name}* — delivery files stay in Dropbox only.`,
    )
    return true
  }

  // Changing the setting is producer/admin only.
  const tier = opts.caller?.tier ?? 'artist'
  if (tier !== 'admin' && tier !== 'producer') {
    await post('Ask a producer to change delivery settings.')
    return true
  }

  const desired = intent.action === 'enable'
  if (settings.frameio_upload_enabled === desired) {
    await post(
      desired
        ? `Frame.io upload is already *enabled* for *${project.name}*.`
        : `Frame.io upload is already *disabled* for *${project.name}*.`,
    )
    return true
  }

  try {
    await setFrameioUploadEnabled(project.id, desired, opts.userId)
  } catch (err: any) {
    await post(`Couldn't update that setting: ${err?.message || 'unknown error'}`)
    return true
  }

  await post(
    desired
      ? `:white_check_mark: Frame.io upload re-enabled for *${project.name}*. New deliveries will upload to Frame.io automatically.`
      : `:white_check_mark: Frame.io upload disabled for *${project.name}*. Delivery files will stay in Dropbox only.`,
  )
  return true
}
