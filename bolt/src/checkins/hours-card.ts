/**
 * Is a typed "yes" or "redo" about the hours card?
 *
 * It is only when the card is the last thing Kit said. If Kit has asked
 * something else since, "yes" answers that, and must not log hours.
 */

import type { App } from '@slack/bolt'

interface PostedMessage {
  ts?: string
  bot_id?: string
  latest_reply?: string
  blocks?: Array<{ type?: string; elements?: unknown[] }>
}

const HOURS_ACTIONS = new Set(['checkin_confirm', 'checkin_redo'])

const isHoursCard = (message: PostedMessage) =>
  !!message.blocks?.some((block) => block.type === 'actions' &&
    block.elements?.some((element) => HOURS_ACTIONS.has((element as { action_id?: string }).action_id || '')))

export async function answersHoursCard(opts: {
  app: App
  channelId: string
  messageTs: string
  threadTs?: string
}): Promise<boolean> {
  const { app, channelId, messageTs } = opts
  const threadTs = opts.threadTs && opts.threadTs !== messageTs ? opts.threadTs : undefined
  const earlier = (ts?: string) => !!ts && Number(ts) < Number(messageTs)
  try {
    const [history, replies] = await Promise.all([
      app.client.conversations.history({ channel: channelId, latest: messageTs, limit: 30 }),
      threadTs ? app.client.conversations.replies({ channel: channelId, ts: threadTs, latest: messageTs, limit: 200 }) : null,
    ])
    const top = (history.messages || []) as PostedMessage[]
    const posts = [...top, ...((replies?.messages || []) as PostedMessage[])]
      .filter((message) => message.bot_id && earlier(message.ts))
    const card = Math.max(0, ...posts.filter(isHoursCard).map((message) => Number(message.ts)))
    // Kit answers a DM in a thread under it, so activity there counts as Kit speaking too.
    const since = [
      ...posts.filter((message) => !isHoursCard(message)).map((message) => message.ts),
      ...top.filter((message) => message.ts !== threadTs && !isHoursCard(message)).map((message) => message.latest_reply),
    ].filter(earlier)
    return card > 0 && since.every((ts) => Number(ts) < card)
  } catch (err) {
    console.warn('[checkin-confirm] could not read the conversation:', err instanceof Error ? err.message : err)
    return false
  }
}
