import { createHash, randomUUID } from 'node:crypto'
import type { App, BlockAction, ButtonAction, SlackActionMiddlewareArgs } from '@slack/bolt'
import type { WebClient, ChatPostMessageArguments } from '@slack/web-api'
import { KIT_COMMANDS, commandRequestSchema, parseFastCommand } from './command-catalog'
import { dispatchKitCommand, type CommandInvocation } from './command-dispatch'
import { saveCommandRequest, readCommandRequest, claimCommandRequest, finishCommandRequest, type CommandRecord } from './command-store'
import { COMMAND_GUIDES, guidanceRequestSchema } from './command-guidance'
import { clearGuidanceInvitation, consumeGuidanceReply, guidanceReplyIntent } from './guidance-followup'
import { canUseCommand, commandActor } from './command-access'
import { buildUpdateProjectCardForContext } from './interactions'
import { ArchiveNotice, buildArchiveCardForContext } from '../archive/handlers'
import { isUpdateProjectTrigger } from './updateproject-card'

export { canUseCommand, commandActor } from './command-access'

export interface NaturalCommandContext {
  app: App
  userId: string
  teamId: string
  channelId: string
  threadTs?: string
  messageTs?: string
}

export async function handleGuidanceFollowup(context: NaturalCommandContext, text: string): Promise<boolean> {
  const reply = consumeGuidanceReply(context, text)
  if (!reply) {
    // Memory is best-effort and expires. Never let a yes to an expired or
    // restarted guide fall through and confirm an unrelated Harvest entry.
    if (guidanceReplyIntent(text) === null || !context.threadTs || context.threadTs === context.messageTs) return false
    let guidanceThread = false
    let verified = false
    try {
      const history = await context.app.client.conversations.replies({ channel: context.channelId, ts: context.threadTs, limit: 100 })
      guidanceThread = !!history.messages?.some(message => message.blocks?.some(block => block.type === 'actions' && block.elements?.some(element => 'action_id' in element && ['kit_guidance_start', 'kit_guidance_dismiss'].includes(String(element.action_id)))))
      verified = history.ok === true && !history.has_more
    } catch { /* ambiguous reply: use a specific confirmation button instead */ }
    if (!guidanceThread && verified) return false
    const summary = guidanceThread
      ? 'That one has timed out. Tap its Start button, or just ask me again.'
      : 'I’m not sure which message you’re answering. Please tap the button on it instead.'
    if (context.channelId.startsWith('D')) await context.app.client.chat.postMessage({ channel: context.channelId, thread_ts: context.threadTs, text: summary })
    else await context.app.client.chat.postEphemeral({ channel: context.channelId, thread_ts: context.threadTs, user: context.userId, text: summary })
    return true
  }
  const request = COMMAND_GUIDES[reply.command].start
  const summary = reply.start && request
    ? await offerNaturalCommand(context, request)
    : 'No problem.'
  if (!summary) return true
  if (context.channelId.startsWith('D')) {
    await context.app.client.chat.postMessage({ channel: context.channelId, thread_ts: context.threadTs, text: summary })
  } else {
    await context.app.client.chat.postEphemeral({ channel: context.channelId, thread_ts: context.threadTs, user: context.userId, text: summary })
  }
  return true
}

export async function handleNaturalCommandShortcut(context: NaturalCommandContext, text: string): Promise<boolean> {
  const request = parseFastCommand(text) || (isUpdateProjectTrigger(text) ? { command: 'update', args: '' } : null)
  if (!request) return false
  const summary = await offerNaturalCommand(context, request)
  if (!summary) return true
  if (context.channelId.startsWith('D')) {
    await context.app.client.chat.postMessage({ channel: context.channelId, thread_ts: context.threadTs, text: summary })
  } else {
    await context.app.client.chat.postEphemeral({ channel: context.channelId, thread_ts: context.threadTs, user: context.userId, text: summary })
  }
  return true
}

/** Open a private command surface, never apply changes or select actors.
 * An empty reply means the picker itself is the only response. */
export async function offerNaturalCommand(context: NaturalCommandContext, input: unknown): Promise<string> {
  const parsed = commandRequestSchema.safeParse(input)
  if (!parsed.success) return 'I’m not sure what you’d like me to do. Can you say it another way?'
  const { command, args } = parsed.data
  const { app, userId, channelId, threadTs } = context
  try {
    const { teamId, user } = await commandActor(app.client, userId, context.teamId)
    if (!canUseCommand(user.tier, command)) return KIT_COMMANDS[command].tier === 'admin' ? 'That one’s restricted to admins.' : 'That one’s restricted to producers and admins.'
    const opened = await app.client.conversations.open({ users: userId })
    const dm = opened.channel?.id
    if (!opened.ok || !dm?.startsWith('D')) throw new Error('Private DM unavailable')
    const key = createHash('sha256').update([teamId, userId, channelId, context.messageTs || randomUUID()].join(':')).digest('hex')
    const record = await saveCommandRequest({ request_key: key, workspace_id: user.workspaceId, team_id: teamId, user_id: userId, source_channel: channelId, dm_channel: dm, thread_ts: channelId === dm ? threadTs : null, command, args: command === 'update' || command === 'archive' ? '' : args })
    if (command === 'update' || command === 'archive') {
      // The first meaningful decision is choosing a project. Use the same
      // durable message guard, but don't ask for a click just to show a picker.
      if (!record || !await claimCommandRequest(record)) return ''
      try {
        // Start from the project whose channel they asked in. The card stays private.
        const picker = command === 'update'
          ? await buildUpdateProjectCardForContext({
            teamId, workspaceId: user.workspaceId, channelId: dm, sourceChannelId: channelId, threadTs: record.thread_ts || undefined, client: app.client,
          })
          : { ...await buildArchiveCardForContext({ teamId, channelId, userId, client: app.client }),
            channel: dm, ...(record.thread_ts ? { thread_ts: record.thread_ts } : {}) }
        const result = await app.client.chat.postMessage(picker)
        if (!result.ok) throw new Error('Picker delivery failed')
      } catch (error) {
        await finishCommandRequest(record.id, 'review').catch(() => {})
        if (error instanceof ArchiveNotice) return error.message
        throw new Error('Picker delivery could not be confirmed')
      }
      await finishCommandRequest(record.id, 'complete').catch(() => { /* original event stays claimed */ })
      return channelId === dm ? '' : 'I’ve sent it to your Kit DM.'
    }
    if (!record) return 'That’s already waiting in your Kit DM.'
    const result = await app.client.chat.postMessage({
      channel: dm, ...(record.thread_ts ? { thread_ts: record.thread_ts } : {}),
      text: 'Ready to go: ' + command,
      blocks: [
        { type: 'section', text: { type: 'plain_text', text: COMMAND_GUIDES[command].title + '?' + (args ? '\n' + args : '')
          + (/\bapply\b/i.test(args) ? '\nThis makes the changes. It isn’t a preview.' : '') } },
        { type: 'actions', elements: [
          { type: 'button', action_id: 'kit_command_continue', style: 'primary', text: { type: 'plain_text', text: 'Continue' }, value: record.id },
          { type: 'button', action_id: 'kit_command_cancel', text: { type: 'plain_text', text: 'Cancel' }, value: record.id },
        ] },
      ], unfurl_links: false, unfurl_media: false,
    })
    if (!result.ok) throw new Error('Card delivery failed')
    if (channelId === dm) return 'It’s here in this Kit DM' + (record.thread_ts ? ' thread' : '') + '. Tap Continue when you’re ready.'
    return 'I’ve sent it to your Kit DM. Tap Continue there when you’re ready.'
  } catch {
    // No raw provider error or input values enter a shared reply/model context.
    if (command === 'update' || command === 'archive') return 'I couldn’t open that. Try “' + command + ' project” in your Kit DM.'
    return 'I couldn’t open that, so nothing happened. Please try again in your Kit DM.'
  }
}

/** Keep ordinary command output private while retaining SOURCE channel context. */
export function privateCommandClient(client: WebClient, record: CommandRecord): WebClient {
  const chat = new Proxy(client.chat, { get(target, key) {
    if (key === 'postMessage') return (message: ChatPostMessageArguments) => client.chat.postMessage({ ...message, channel: record.dm_channel, reply_broadcast: false, thread_ts: record.thread_ts || undefined })
    return Reflect.get(target, key)
  } })
  return new Proxy(client, { get(target, key) { return key === 'chat' ? chat : Reflect.get(target, key) } })
}

export async function executeNaturalCommand(app: App, record: CommandRecord, triggerId: string): Promise<void> {
  const client = privateCommandClient(app.client, record)
  // Brain/pilot/note operate on a channel. All other form progress is private;
  // project pickers make the target explicit rather than inferring the wrong one.
  const sourceContext = ['brain', 'pilot', 'note', 'refresh'].includes(record.command)
  const command = {
    command: record.command === 'storyboard' ? '/storyboard' : '/kit',
    text: record.command === 'storyboard' ? record.args : record.command + (record.args ? ' ' + record.args : ''),
    user_id: record.user_id, team_id: record.team_id,
    channel_id: sourceContext ? record.source_channel : record.dm_channel,
    trigger_id: triggerId,
  } as CommandInvocation['command']
  await dispatchKitCommand(app, command.command as '/kit' | '/storyboard', {
    command, client, ack: async () => {},
    respond: async (message) => {
      const { response_type: _type, replace_original: _replace, delete_original: _delete, ...content } = typeof message === 'string' ? { text: message } : message
      // Response-URL controls do not apply to private Web API replies.
      void _type; void _replace; void _delete
      return await client.chat.postMessage({ ...content, text: content.text || 'Kit command response', channel: record.dm_channel, reply_broadcast: false, thread_ts: record.thread_ts || undefined })
    },
  })
}

export function registerNaturalCommandHandlers(app: App): void {
  // Generic how-to buttons carry only a catalog key. The clicker's real
  // identity is resolved afresh before offering the existing private review.
  const guidanceAction = (start: boolean) => async ({ ack, body, client }: SlackActionMiddlewareArgs<BlockAction<ButtonAction>> & { client: WebClient }) => {
    await ack()
    const parsed = guidanceRequestSchema.safeParse({ command: body.actions?.[0]?.value })
    if (!parsed.success || !body.user?.id || !body.team?.id || !body.channel?.id || !body.message?.ts) return
    const context = { app, userId: body.user.id, teamId: body.team.id, channelId: body.channel.id, threadTs: body.message?.thread_ts || body.message?.ts, messageTs: `guidance:${body.message?.ts}:${parsed.data.command}` }
    clearGuidanceInvitation(context)
    const request = COMMAND_GUIDES[parsed.data.command].start
    const summary = start && request ? await offerNaturalCommand(context, request) : 'No problem.'
    if (summary) await client.chat.postEphemeral({ channel: context.channelId, thread_ts: context.threadTs, user: context.userId, text: summary })
  }
  app.action('kit_guidance_start', guidanceAction(true))
  app.action('kit_guidance_dismiss', guidanceAction(false))
  const handle = (cancel: boolean) => async ({ ack, body, client }: SlackActionMiddlewareArgs<BlockAction<ButtonAction>> & { client: WebClient }) => {
    await ack()
    const actor = body.user?.id
    const dm = body.channel?.id
    const team = body.team?.id
    const id = body.actions?.[0]?.value
    if (!actor || !team || !dm?.startsWith('D') || !id || !/^[0-9a-f-]{36}$/i.test(id)) return
    const reply = (text: string) => client.chat.postEphemeral({ channel: dm, user: actor, text })
    let claimed: CommandRecord | null = null
    try {
      const record = await readCommandRequest(id, actor, team, dm)
      if (!record || record.status !== 'pending' || Date.parse(record.expires_at) <= Date.now()) {
        await reply('That one has expired or was already used. Just ask me again.')
        return
      }
      const { user } = await commandActor(client, actor, team)
      const parsed = commandRequestSchema.safeParse({ command: record.command, args: record.args })
      if (!parsed.success || user.workspaceId !== record.workspace_id || (!cancel && !canUseCommand(user.tier, record.command))) {
        await reply('You don’t have access to do that, so nothing happened.')
        return
      }
      if (!cancel && !body.trigger_id) { await reply('That didn’t go through. Please ask me again.'); return }
      if (!await claimCommandRequest(record, cancel)) { await reply('That’s already been done.'); return }
      if (cancel) { await reply('Cancelled.'); return }
      claimed = record
      await executeNaturalCommand(app, record, body.trigger_id)
      await finishCommandRequest(record.id, 'complete')
      // The canonical handler reports its own outcome; do not invent success.
    } catch {
      if (claimed) {
        try { await finishCommandRequest(claimed.id, 'review') } catch { /* stays running; never replay */ }
      }
      await reply(claimed ? 'I’m not sure that finished. Please check before asking me again.' : 'That didn’t go through, so nothing happened. Please ask me again.')
    }
  }
  app.action('kit_command_continue', handle(false))
  app.action('kit_command_cancel', handle(true))
}
