/**
 * Per-project Frame.io upload setting, driven conversationally.
 *
 * Lets a producer turn the automatic Dropbox->Frame.io delivery mirror off (or
 * on) for a single project — some projects don't use Frame.io for review, and
 * this avoids touching global config. Checking the setting is open to all.
 *
 * Kit's model decides whether someone is asking about this setting. Keyword
 * matching used to, and it answered "what's the latest version in Frame.io?"
 * with the upload setting. Code here still decides who may change it, which
 * project it applies to, and what Kit says happened.
 */

import { z } from 'zod'
import { createAdminClient } from '../../../src/lib/supabase/admin'
import {
  getProjectSettings,
  setFrameioUploadEnabled,
} from '../../../src/lib/projects/settings'
import type { UserContext } from '../../../src/lib/inngest/access-control'

export const FRAMEIO_UPLOADS_TOOL = {
  name: 'frameio_uploads',
  description:
    'Check or change whether a project\'s new deliveries upload from Dropbox to Frame.io automatically ("auto upload", "frame upload", "mirror"). ' +
    'Use "on" or "off" only when the latest message itself asks you to change that, never because someone mentions, reports or asks about it. Use "status" when they ask whether it is on. ' +
    'Call it before any other tool. Not for questions about versions, comments, links, reviews or a particular file in Frame.io: those go to ask_frameio.',
  input_schema: {
    type: 'object' as const,
    properties: {
      action: { type: 'string', enum: ['status', 'on', 'off'] },
      project: {
        type: 'string',
        description: 'The project number they named, like "2651", or the id of a Slack channel they linked, like "C0123ABCD". Omit for this channel\'s project.',
      },
    },
    required: ['action'],
  },
}

/** Accept the ways a project gets written: "2651", "#2651", "2628_Crunchyroll", "<#C0123ABCD|name>". */
function normalizeProject(value: unknown): unknown {
  if (value === null || value === undefined) return undefined
  if (typeof value !== 'string') return value
  const text = value.trim()
  if (!text) return undefined
  return text.match(/^(?:<#)?(C[A-Z0-9]{6,})(?:\|[^>]*)?>?$/)?.[1]
    ?? text.match(/^(?:project\s+)?#?(\d{2,6}[A-Za-z]?)(?![A-Za-z0-9])/i)?.[1]
    ?? text
}

export const frameioUploadsSchema = z
  .object({
    action: z.enum(['status', 'on', 'off']),
    project: z.preprocess(normalizeProject, z.string().regex(/^(?:\d{2,6}[A-Za-z]?|C[A-Z0-9]{6,})$/).optional()),
  })
  .strict()

const SETTING_RE = /\b(?:frame|auto|upload|mirror|sync|import)/i
const CHANGE_RE = /\b(?:turn|switch|toggle|shut|disabl|deactivat|enabl|re-?enabl|activat|reactivat|stop|start|resum|paus|skip|kill|remov|(?:add|off|no|don['’]?t|keep)\b)/i

/**
 * Did this person's own message ask for the change? Kit also reads what others
 * wrote in the channel, and their words must never change a project through
 * someone else's permission. When unsure, Kit asks instead of changing anything.
 */
export function asksForUploadChange(message: string, request: { project?: string }): boolean {
  return SETTING_RE.test(message) && CHANGE_RE.test(message)
    && (!request.project || message.toLowerCase().includes(request.project.toLowerCase()))
}

export const ASK_FOR_UPLOAD_CHANGE =
  'Nothing changed. To change automatic uploads, tell me in one message, like "turn off Frame.io uploads for project 2651".'

export type FrameioUploadsRequest = z.infer<typeof frameioUploadsSchema>

/**
 * Resolve the target project: the one they named, otherwise the channel the
 * message was sent in. A named project that isn't found never falls back to the
 * channel's, which would change a project nobody mentioned.
 */
async function resolveToggleProject(
  workspaceId: string | null,
  channelId: string,
  ref: { channelId?: string; number?: string } | null,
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

  if (ref?.channelId) return byChannel(ref.channelId)
  if (ref?.number) return byNumber(ref.number)
  return byChannel(channelId)
}

/** Check or change the setting, and return what Kit should say about it. */
export async function frameioUploads(
  request: FrameioUploadsRequest,
  opts: { channelId: string; userId: string; workspaceId: string | null; caller: UserContext | null },
): Promise<string> {
  const named = request.project
  const ref = named ? (/^\d/.test(named) ? { number: named } : { channelId: named }) : null
  const project = await resolveToggleProject(opts.workspaceId, opts.channelId, ref)
  if (!project) {
    return named
      ? "I couldn't find that project, so nothing changed. Ask me again with its project number, like \"turn off Frame.io uploads for project 2651\"."
      : "I don't see a project linked to this channel. Ask me again with the project number, like \"is Frame.io upload on for project 2651?\""
  }

  const settings = await getProjectSettings(project.id)

  // Status is read-only — anyone can check it.
  if (request.action === 'status') {
    return settings.frameio_upload_enabled
      ? `Frame.io upload is *on* for *${project.name}* — new deliveries upload to Frame.io automatically.`
      : `Frame.io upload is *off* for *${project.name}* — delivery files stay in Dropbox only.`
  }

  // Changing the setting is producer/admin only.
  const tier = opts.caller?.tier ?? 'artist'
  if (tier !== 'admin' && tier !== 'producer') return 'Ask a producer to change delivery settings.'

  const desired = request.action === 'on'
  if (settings.frameio_upload_enabled === desired) {
    return `Frame.io upload is already *${desired ? 'on' : 'off'}* for *${project.name}*.`
  }

  try {
    await setFrameioUploadEnabled(project.id, desired, opts.userId)
  } catch (err) {
    console.error('[frameio-uploads] update failed:', err)
    return `I couldn't update that setting for *${project.name}*. Please try again in a minute.`
  }
  return desired
    ? `:white_check_mark: Frame.io upload is back on for *${project.name}*. New deliveries will upload to Frame.io automatically.`
    : `:white_check_mark: Frame.io upload is off for *${project.name}*. Delivery files will stay in Dropbox only.`
}
