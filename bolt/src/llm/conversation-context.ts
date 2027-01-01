/**
 * What Kit can see of the conversation it is answering.
 *
 * Slack is the record: the thread, the recent channel (or DM) messages and
 * Kit's own posts are read fresh for every reply, so Kit knows what "this",
 * "these files" or "new version" refers to. Nothing here is stored, and it only
 * ever reads the conversation the reply will be posted in.
 */

import type { App } from '@slack/bolt'
import { checkinTimezone } from '../checkins/date'
import { loadTeamRoster, type RosterMember } from '../participation/context'

const CHANNEL_LIMIT = 30
const THREAD_KEEP = 40
const THREAD_PAGES = 3
const MESSAGE_CHARS = 1200
const BLOCK_CHARS = 16_000
const READABLE_SUBTYPES = new Set(['thread_broadcast', 'bot_message', 'file_share', 'me_message'])

export interface SlackMessage {
  ts?: string
  thread_ts?: string
  user?: string
  bot_id?: string
  username?: string
  bot_profile?: { name?: string }
  subtype?: string
  text?: string
  files?: Array<{ name?: string; title?: string }>
  blocks?: unknown[]
  attachments?: unknown[]
  reply_count?: number
}

/** In a DM each answer sits in a thread under its question, so open the latest few. */
const DM_THREADS = 4
const ROSTER_TTL_MS = 10 * 60 * 1000
let rosterCache: { members: RosterMember[]; at: number } | null = null

async function roster(): Promise<RosterMember[]> {
  if (rosterCache && Date.now() - rosterCache.at < ROSTER_TTL_MS) return rosterCache.members
  const members = await loadTeamRoster()
  if (members.length) rosterCache = { members, at: Date.now() }
  return members
}

export interface ConversationContext {
  /** Rendered record for the model. Empty when this is the first message. */
  text: string
  /** The channel message directly above this one. */
  previousTs?: string
}

export function conversationContextEnabled(): boolean {
  return process.env.KIT_CONVERSATION_CONTEXT_ENABLED !== 'false'
}

/** Visible words inside Block Kit, for cards posted without useful fallback text. */
function blockText(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) value.forEach((item) => blockText(item, out))
  else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if ((key === 'text' || key === 'fallback') && typeof item === 'string') out.push(item)
      else if (typeof item === 'object') blockText(item, out)
    }
  }
  return out
}

/** Cut without leaving half an emoji, which the model API rejects. */
const clip = (value: string, max: number) => value.slice(0, max).replace(/[\uD800-\uDBFF]$/, '')

const LINE_BREAKS = /[\r\n\v\f\u0085\u2028\u2029]+/g
/** Only Kit's renderer may start a line, so a message can't forge another speaker. */
const oneLine = (value: string) => value.replace(LINE_BREAKS, ' ')
/** Apps and people choose their own names, so drop anything that could end the label or read as "Kit (you)". */
const plainName = (value: string) => clip(oneLine(value).replace(/[[\]():："]+/g, ' ').replace(/\s+/g, ' ').trim(), 60)
const indented = (value: string) => value.replace(LINE_BREAKS, '\n    | ')

function fileNames(message: SlackMessage | undefined): string {
  const names = (message?.files || []).map((file) => file.name || file.title).filter(Boolean)
  return names.length ? ` [files: ${oneLine(names.join(', '))}]` : ''
}

/**
 * Is this something a person typed? Slack marks any message with an attachment
 * as file_share, so "can you find these?" plus a file still counts. A file
 * dropped with no words, and every edit or system notice, does not.
 */
export const isTypedMessage = (message: SlackMessage) =>
  !message.subtype || (message.subtype === 'file_share' && !!message.text?.trim())

export const isKit = (message: SlackMessage, kitId: string | null) => !!kitId && message.user === kitId

/** Oldest first, one entry per message. Pure, so real exchanges can be replayed in tests. */
export function renderMessages(
  messages: SlackMessage[],
  opts: { kitId: string | null; names: Map<string, string>; excludeTs?: string; timeZone?: string },
): string[] {
  return messages.flatMap((message) => {
    if (message.ts === opts.excludeTs) return []
    if (message.subtype && !READABLE_SUBTYPES.has(message.subtype)) return []
    const raw = message.text?.trim() || blockText([message.blocks, message.attachments]).join(' ').trim()
    const body = raw.length > MESSAGE_CHARS ? `${clip(raw, MESSAGE_CHARS)}…` : raw
    const files = fileNames(message)
    if (!body && !files) return []
    const who = isKit(message, opts.kitId)
      ? 'Kit (you)'
      : message.bot_id
        ? `App "${plainName(message.username || message.bot_profile?.name || '') || 'unnamed'}"`
        : plainName(opts.names.get(message.user || '') || '') || `<@${message.user}>`
    const when = new Date(Number(message.ts) * 1000).toLocaleString('en-US', {
      timeZone: opts.timeZone || checkinTimezone(), weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
    })
    const replies = message.reply_count ? ` (${message.reply_count} replies in its thread)` : ''
    return [`[${when}] ${who}: ${indented(body)}${files}${replies}`]
  })
}

/** Keep the newest entries that fit. */
function fit(lines: string[], budget: number): string {
  const kept: string[] = []
  let used = 0
  for (const line of [...lines].reverse()) {
    used += line.length + 1
    if (used > budget) break
    kept.unshift(line)
  }
  return kept.join('\n')
}

export async function readThread(app: App, channel: string, ts: string): Promise<SlackMessage[]> {
  const all: SlackMessage[] = []
  let cursor: string | undefined
  for (let page = 0; page < THREAD_PAGES; page++) {
    const res = await app.client.conversations.replies({ channel, ts, limit: 200, ...(cursor ? { cursor } : {}) })
    all.push(...((res.messages || []) as SlackMessage[]))
    cursor = res.response_metadata?.next_cursor || undefined
    if (!cursor) break
  }
  return all
}

/** Null when Slack could not be read; the caller then falls back to memory. */
export async function loadConversationContext(opts: {
  app: App
  channelId: string
  messageTs: string
  /** Set only when the message is inside a thread. */
  threadTs?: string
  /** The thread, when the caller has already read it. */
  thread?: SlackMessage[]
  kitId: string | null
  /** The time zone of the person Kit is answering. */
  timeZone?: string
}): Promise<ConversationContext | null> {
  if (!conversationContextEnabled()) return null
  const { app, channelId, messageTs, kitId } = opts
  const threadTs = opts.threadTs && opts.threadTs !== messageTs ? opts.threadTs : undefined
  try {
    const [history, threadRead, members] = await Promise.all([
      app.client.conversations.history({ channel: channelId, latest: messageTs, inclusive: true, limit: CHANNEL_LIMIT }),
      opts.thread ?? (threadTs ? readThread(app, channelId, threadTs) : []),
      roster(),
    ])
    const top = ((history.messages || []) as SlackMessage[]).slice().reverse()
    const answered = channelId.startsWith('D')
      ? top.filter((message) => message.reply_count && message.ts !== threadTs && message.ts !== messageTs).slice(-DM_THREADS)
      : []
    const answers = await Promise.all(answered.map((message) => readThread(app, channelId, message.ts!)))
    const channel = [...top, ...answers.flatMap((messages) => messages.slice(1))]
      .filter((message) => Number(message.ts) <= Number(messageTs))
      .sort((a, b) => Number(a.ts) - Number(b.ts))
    // Never show replies that arrived after the message being answered.
    const thread = threadRead.filter((message) => Number(message.ts) <= Number(messageTs))
    const names = new Map(members.map((member) => [member.slackId, member.name]))
    const render = (messages: SlackMessage[]) => renderMessages(messages, { kitId, names, excludeTs: messageTs, timeZone: opts.timeZone })

    // The thread's first message says what it is about, so it always stays.
    const [root] = render(thread.slice(0, 1))
    const replies = fit(render(thread.slice(1).slice(-THREAD_KEEP)), BLOCK_CHARS / 2)
    const threadText = [root, replies].filter(Boolean).join('\n')
    const channelText = fit(
      render(channel.filter((message) => !threadTs || message.ts !== threadTs)),
      BLOCK_CHARS - threadText.length,
    )
    const shown = `${threadText}\n${channelText}`
    const people = members
      .filter((member) => shown.includes(member.slackId) || shown.includes(member.name))
      .map((member) => `${member.name} = <@${member.slackId}>`)
    const files = fileNames([...thread, ...channel].find((message) => message.ts === messageTs))

    const sections = [
      channelText && `Recent messages in this ${channelId.startsWith('D') ? 'direct message' : 'channel'}, oldest first:\n${channelText}`,
      threadText && `The thread this message is in, oldest first:\n${threadText}`,
      people.length > 0 && `People: ${people.join(', ')}`,
      files && `Attached to the message you are answering:${files}`,
    ].filter((section): section is string => !!section)

    return {
      text: sections.join('\n\n'),
      previousTs: top.filter((message) => message.ts !== messageTs).at(-1)?.ts,
    }
  } catch (err) {
    console.warn('[conversation] could not read Slack history:', err instanceof Error ? err.message : err)
    return null
  }
}

/**
 * Might a channel message without an @mention still be talking to Kit? Only
 * decides whether to look; the model decides whether to answer.
 */
export function couldBeForKit(text: string): boolean {
  // Claude's Slack connector signs messages with its own tag, which isn't who they are for.
  const value = text.replace(/\s*\*?_?Sent using_?\*?\s*<@[^>]+>\s*$/i, '').trim()
  if (!value) return false
  // Addressed to a teammate, unless it also names Kit.
  return !/<@[UW][A-Z0-9]+/.test(value) || /\bkit\b/i.test(value)
}
