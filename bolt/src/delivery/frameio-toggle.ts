/**
 * Per-project Frame.io upload setting, driven conversationally.
 *
 * Lets a producer turn the automatic Dropbox->Frame.io delivery mirror off (or
 * on) for a single project — some projects don't use Frame.io for review, and
 * this avoids touching global config. Checking the setting is open to all.
 *
 * Kit's model decides whether someone is asking about this setting. Keyword
 * matching used to, and it answered "what's the latest version in Frame.io?"
 * with the upload setting. Code here still decides who may change it and what
 * Kit says happened.
 */

import { z } from 'zod'
import { anthropic, ORCHESTRATOR_MODEL } from '../llm/client'
import { projectCodeMatches } from '../../../src/lib/project-control/project-identity'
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
    'Use only when the latest message itself asks to check that setting, or to turn it on or off. The details are read from that message, so there is nothing to pass. ' +
    'Not for questions about versions, comments, links, reviews or a particular file in Frame.io: those go to ask_frameio.',
  input_schema: { type: 'object' as const, properties: {} },
}

export interface FrameioUploadsRequest {
  action: 'status' | 'on' | 'off'
  /** A project number or Slack channel id. Omitted means the channel's own project. */
  project?: string
}

export const ASK_FOR_UPLOAD_REQUEST =
  'Nothing changed. To check or change automatic uploads, tell me in one message, like "turn off Frame.io uploads for project 2651".'

const READ_REQUEST_PROMPT = `You read one Slack message sent to Kit, a studio assistant, and report what it asks about one setting: whether a project's new deliveries upload from Dropbox to Frame.io automatically (also called auto upload, frame upload, mirroring or syncing).
action: "off" if the sender asks Kit to turn that off now. "on" if they ask Kit to turn it on now. "status" if they ask whether it is on. "none" for anything else, including a report, a complaint, a condition, a negation, something quoted from someone else, one particular file or upload, or anything unclear.
project: the project they name, copied exactly as written: its number, name or linked channel. Empty if they name none or say "this project".`

const readSchema = z.object({ action: z.enum(['status', 'on', 'off', 'none']), project: z.string() })

/**
 * What the sender's own message asks for, or null if it isn't clearly a request.
 *
 * Kit's main conversation also holds what other people wrote, and their words
 * must never change a project through the sender's permission. So this is a
 * separate reading that sees the sender's message and nothing else.
 */
export async function readUploadsRequest(message: string): Promise<FrameioUploadsRequest | null> {
  const response = await anthropic.messages.create({
    model: ORCHESTRATOR_MODEL,
    max_tokens: 2048,
    output_config: {
      effort: 'low',
      format: {
        type: 'json_schema',
        schema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['status', 'on', 'off', 'none'] },
            project: { type: 'string' },
          },
          required: ['action', 'project'],
          additionalProperties: false,
        },
      },
    },
    system: READ_REQUEST_PROMPT,
    messages: [{ role: 'user', content: message }],
  })
  if (response.stop_reason !== 'end_turn') return null
  const text = response.content.find((block) => block.type === 'text')
  let json: unknown
  try { json = JSON.parse(text?.type === 'text' ? text.text : '') } catch { return null }
  const read = readSchema.safeParse(json)
  if (!read.success || read.data.action === 'none') return null

  const project = read.data.project.trim()
  // Any project they wrote is binding. It is never dropped in favour of this
  // channel's, and a name Kit can't turn into a number is a reason to ask.
  const written = projectRefs(message)
  if (!project) return written.length ? null : { action: read.data.action }
  const bare = (text = '') => text.replace(/^<?#|>$/g, '').split('|')[0].toLowerCase()
  const channel = [...message.matchAll(CHANNEL_LINK_RE)].find(([, id, label]) => [id, label].some((name) => name && bare(name) === bare(project)))
  const named = channel?.[1] ?? projectRefs(project)[0]
  return named && written.includes(named) ? { action: read.data.action, project: named } : null
}

const CHANNEL_LINK_RE = /<#(C[A-Z0-9]+)(?:\|([^>]*))?>/g

/** Channel ids and studio project numbers ("2651", "2612B") in the text. */
function projectRefs(text: string): string[] {
  const channels = [...text.matchAll(CHANNEL_LINK_RE)].map((match) => match[1])
  const numbers = [...text.replace(/<[^>]*>/g, ' ').matchAll(/(?<![A-Za-z0-9])\d{4,5}[A-Za-z]?(?![A-Za-z0-9])/g)].map((match) => match[0].toUpperCase())
  return [...channels, ...numbers]
}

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

  // Anything but one project with exactly this number changes nothing.
  const byNumber = async (num: string) => {
    let q = sb.from('projects').select('id, name, project_code')
    if (workspaceId) q = q.eq('workspace_id', workspaceId)
    const { data } = await q.ilike('project_code', `${num}%`).limit(50)
    const matches = (data || []).filter((row) => projectCodeMatches(row.project_code, num))
    return matches.length === 1 ? matches[0] : null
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
      ? "I couldn't match that to one project, so nothing changed. Ask me again with its project number, like \"turn off Frame.io uploads for project 2651\"."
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
