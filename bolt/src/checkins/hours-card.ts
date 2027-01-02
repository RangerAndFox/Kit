/**
 * Which hours card is a typed "yes" or "redo" about?
 *
 * Only a card that is the last thing Kit said. If Kit has asked something
 * else since, "yes" answers that, and must not log hours.
 */

import type { App } from '@slack/bolt'

interface PostedMessage {
  ts?: string
  text?: string
  bot_id?: string
  latest_reply?: string
  blocks?: Array<{ type?: string; elements?: unknown[] }>
}

const HOURS_ACTIONS = new Set(['checkin_confirm', 'checkin_redo'])

/** The check-in a card is for, from its buttons. */
const hoursCardId = (message: PostedMessage) => message.blocks
  ?.flatMap((block) => block.type === 'actions' ? (block.elements || []) as Array<{ action_id?: string; value?: string }> : [])
  .find((element) => HOURS_ACTIONS.has(element.action_id || ''))?.value

/** Returns the check-in id of the card being answered, or null. */
export async function answeredHoursCard(opts: {
  app: App
  channelId: string
  messageTs: string
  /** The thread the reply is in, when known. */
  threadTs?: string
  /** A thread the reply may be in, when it isn't known. */
  checkThread?: string
}): Promise<string | null> {
  const { app, channelId, messageTs, threadTs, checkThread } = opts
  const earlier = (ts?: string) => !!ts && Number(ts) < Number(messageTs)
  try {
    const history = await app.client.conversations.history({ channel: channelId, latest: messageTs, limit: 30 })
    const top = ((history.messages || []) as PostedMessage[]).filter((message) => earlier(message.ts))
    // A thread's latest_reply hides what came before it, so read any thread active since this message.
    const threads = new Set(top.filter((message) => message.latest_reply && !earlier(message.latest_reply)).map((message) => message.ts as string))
    for (const ts of [threadTs, checkThread]) if (ts && ts !== messageTs) threads.add(ts)
    const replies = await Promise.all([...threads].map(async (ts) => {
      const page = await app.client.conversations.replies({ channel: channelId, ts, latest: messageTs, inclusive: true, limit: 200 })
      return { ts, messages: (page.messages || []) as PostedMessage[] }
    }))
    // A reply right under Kit's question in a thread answers that, even if a card was posted elsewhere since.
    const own = replies.find(({ ts, messages }) => ts === threadTs || messages.some((message) => message.ts === messageTs))
    const above = own?.messages.filter((message) => earlier(message.ts)).sort((a, b) => Number(b.ts) - Number(a.ts))[0]
    const asks = !!above?.text?.replace(/<[^>]*>|https?:\/\/\S+/g, '').includes('?')
    if (above?.bot_id && asks && !hoursCardId(above)) return null
    const posts = [...top, ...replies.flatMap(({ messages }) => messages)]
      .filter((message) => message.bot_id && earlier(message.ts))
      .sort((a, b) => Number(b.ts) - Number(a.ts))
    const card = posts[0] && hoursCardId(posts[0])
    if (!card) return null
    // Kit answers a DM in a thread under it, so activity there counts as Kit speaking too.
    const spokeSince = top.some((message) => !threads.has(message.ts as string) && earlier(message.latest_reply) &&
      Number(message.latest_reply) > Number(posts[0].ts))
    return spokeSince ? null : card
  } catch (err) {
    console.warn('[checkin-confirm] could not read the conversation:', err instanceof Error ? err.message : err)
    return null
  }
}
