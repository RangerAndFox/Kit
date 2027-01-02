/**
 * Bolt Message Handlers
 *
 * Paths (in order):
 *   1. Open daily-hours check-in for this user → check-in reply parser
 *   2. Only a Frame.io link → handleFrameIoLink (direct, no LLM)
 *   3. DM mentions hours → ad-hoc parse + confirmation card
 *   4. Message mentions "onboard" → freelancer onboarding flow
 *   5. Everything else → orchestrator (Claude)
 *
 * Triggers:
 *   - app_mention: any @mention in a channel where Kit is invited
 *   - message (DM): any message in a DM with Kit
 *   - message (channel, no mention): if Kit is awaitingClarification from this
 *     (channel, user), or the message follows something Kit posted: a reply in
 *     a thread Kit is in, or right under Kit's answer to the same person. Those
 *     skip the keyword routes, and the model may decide to stay silent.
 *
 * Reply threading: DM replies (the Assistant / AI-Apps pane) always thread to
 * the conversation root so they stay inside the user's view; channel @mention
 * replies post in the main flow so the whole channel sees them.
 */

import type { App } from '@slack/bolt'
import type { Block, KnownBlock } from '@slack/types'
import { createAdminClient } from '../../../src/lib/supabase/admin'
import { guardSharedSlackReply } from '../../../src/lib/privacy/shared-surface'
import { resolveUserContext } from '../../../src/lib/inngest/access-control'
import { isBareFrameIoLink, handleFrameIoLink } from '../../../src/lib/frameio/slack-handler'
import { handleAdhocHoursEntry } from '../checkins/adhoc'
import { answeredHoursCard } from '../checkins/hours-card'
import { frameIoLinks } from '../../../src/lib/frameio/client'
import { notesExporter } from '../delivery/frameio-notes-tool'
import { ASK_FOR_HOURS, HOURS_NOT_SAVED } from '../checkins/log-hours-tool'
import { handleOnboardKeyword, isOnboardTrigger } from '../onboarding/keyword'
import { getPendingOnboarding } from '../onboarding/state'
import { isNoteTrigger } from '../notes/keyword'
import { handleNoteMessage } from '../notes/handler'
import { handleBrainIngestMessage } from '../brain/handler'
import { handleRoleMessage } from '../roles/handler'
import { frameioUploads } from '../delivery/frameio-toggle'
import { handleSpecIntakeReply } from '../delivery/spec-intake'
import { channelHasOpenSpecIntake } from '../../../src/lib/delivery/spec-intake-store'
import { maybeParticipate } from '../participation/participant'

import { runOrchestrator } from '../llm/orchestrator'
import { conversationContextEnabled, couldBeForKit, isKit, isTypedMessage, loadConversationContext, readThread, type ConversationContext } from '../llm/conversation-context'
import { appendAssistantTurn, hasPendingClarification, hasPendingDeliverySpec } from '../llm/memory'
import { confirmedChannelSpecs, specField } from './confirmed-specs'
import { deliverySpecFollowup, isDeliverySpecQuestion } from '../llm/delivery-spec'
import { hasCheckinReplyIntent, isExactCheckinReply, opensWithHours } from '../checkins/reply-intent'
import { setThinking, clearThinking } from '../llm/status'
import { stashIntake } from '../../../src/lib/storyboard/stash'
import { projectNameFromFilename } from '../../../src/lib/storyboard/parser'
import { isNewProjectTrigger, sendNewProjectIntake } from './newproject-intake'
export { isNewProjectTrigger } from './newproject-intake'
import { buildArchiveCardForContext } from '../archive/handlers'
import { dashboardBaseUrl } from './dashboard-card'
import { isArchiveTrigger } from '../../../src/lib/archive/types'
import { isDeleteProjectTrigger } from '../../../src/lib/project-deletion/types'
import { buildProjectDeletionCardForContext } from '../project-deletion/handlers'
import { handleGuidanceFollowup, handleNaturalCommandShortcut, offerNaturalCommand } from './natural-commands'
import { guidanceBlocks, guidanceCanStart, isGuidanceQuestion } from './command-guidance'
import { clearGuidanceInvitation, pendingGuidance, pendingGuidanceClarification, rememberGuidanceClarification, rememberGuidanceInvitation } from './guidance-followup'
import { isCommandRequest } from './command-catalog'
import {
  findOpenCheckin,
  handleCheckinReply,
  handleParsedCheckinText,
  parseConfirmDecision,
  passOverCheckinReply,
} from '../checkins/reply'

/**
 * The thread ts for ordinary conversation in a DM (Slack Assistant / "Agents & AI Apps"
 * pane). Replies MUST be threaded to the conversation root to appear inside the
 * user's assistant view — a non-threaded reply lands in the main DM flow (the
 * "History" pane) and looks like it "randomly" left the thread.
 *
 * We can't gate on the `assistant_thread` block: Slack doesn't attach it to
 * every message event, so gating on it lets some replies escape. In a DM we
 * always thread to `thread_ts` (falling back to the message's own ts for the
 * rare top-level event). Returns undefined outside DMs — channel @mentions
 * post in the main flow by design so they're visible to the whole channel.
 * Hours messages are the exception: the check-in handlers post in the main DM.
 */
function dmThreadTs(m: any): string | undefined {
  if (m?.channel_type !== 'im') return undefined
  return m.thread_ts || m.ts
}

// Kit's own bot user id, fetched lazily and cached for the process. Used to
// distinguish "this message @mentions Kit" (app_mention will fire — skip
// here) from "this message mentions someone else" (handle it here).
let _botUserId: string | null = null
async function getBotUserId(app: App): Promise<string | null> {
  if (_botUserId) return _botUserId
  try {
    const auth = await app.client.auth.test()
    _botUserId = (auth as any).user_id || null
  } catch (err: any) {
    console.warn('[Bolt] auth.test failed:', err?.message)
  }
  return _botUserId
}

// Each staffer's personal one-person Kit channel id (staff.briefing_channel_id).
// New scheduled hours reminders use Kit's DM, but older open reminders and
// manually initiated flows may still live in this private channel. Keep routing
// replies there through the check-in parser; other private-channel messages
// otherwise early-return unhandled. Cache the id (TTL) so this costs a Map hit,
// not a Supabase query, per message.
const personalChannelCache = new Map<string, { channelId: string; at: number }>()
const PERSONAL_CHANNEL_TTL_MS = 10 * 60 * 1000

async function personalKitChannelFor(slackUserId: string): Promise<string | null> {
  const hit = personalChannelCache.get(slackUserId)
  if (hit && Date.now() - hit.at < PERSONAL_CHANNEL_TTL_MS) return hit.channelId
  let channelId: string | null = null
  try {
    const sb = createAdminClient()
    const { data } = await sb
      .from('staff')
      .select('briefing_channel_id')
      .eq('slack_user_id', slackUserId)
      .maybeSingle()
    channelId = data?.briefing_channel_id || null
  } catch (err: any) {
    console.warn('[Bolt] personalKitChannelFor lookup failed:', err?.message || err)
  }
  // Cache only a positive binding. A newly provisioned channel or a transient
  // lookup failure must be visible on the very next message, not hidden behind
  // a ten-minute negative cache that drops the first hours reply.
  if (channelId) personalChannelCache.set(slackUserId, { channelId, at: Date.now() })
  return channelId
}

/**
 * Route a message in a user's personal Kit channel through the same check-in
 * reply path as a DM: an open check-in's reply/skip, then a typed confirm. The
 * check-in flow is channel-agnostic (it posts to the row's dm_channel_id, which
 * for a scheduled reminder is this channel). Returns true iff handled.
 */
async function handlePersonalChannelCheckinReply(opts: {
  app: App
  userId: string
  channelId: string
  teamId: string
  threadTs?: string
  messageText: string
  messageTs: string
}): Promise<boolean> {
  const { app, userId, channelId, messageText, messageTs } = opts
  if (await handleGuidanceFollowup(opts, normalizeDmShortcutText(messageText))) return true
  if (pendingGuidance(opts) || pendingGuidanceClarification(opts)) return false
  if (isDeliverySpecQuestion(messageText) || isGuidanceQuestion(messageText) || isNewProjectTrigger(normalizeDmShortcutText(messageText)) || isCommandRequest(messageText)) return false
  const open = await findOpenCheckin(userId)
  if (open?.dm_channel_id === channelId) {
    const handled = await handleCheckinReply({ app, open, replyText: messageText, replyTs: messageTs })
    if (handled) return true
  }
  return handleParsedCheckinText({
    app,
    slackUserId: userId,
    replyText: messageText,
    responseChannelId: channelId,
  })
}

export function registerMessageHandlers(app: App) {
  // ─── @mentions ────────────────────────────────────────────
  app.event('app_mention', async ({ event }) => {
    if (event.bot_id || (event as any).subtype === 'bot_message') return

    const ev = event as any
    const channelId = ev.channel
    // Preserve role/birthday targets; remove only Kit's own mention.
    const kitId = await getBotUserId(app)
    const messageText = kitId
      ? (ev.text || '').replace(new RegExp(`<@${kitId}(?:\\|[^>]+)?>`, 'g'), '').trim()
      : (ev.text || '').trim()
    const userId = ev.user
    const teamId = ev.team || ''

    // A top-level @mention replies in the main channel flow (visible to
    // everyone). But an @mention made INSIDE an existing thread must stay in
    // that thread — otherwise Kit's answer jumps out to the channel root and
    // looks like it "left the thread". thread_ts is set (and differs from the
    // message's own ts) only for messages that live inside a thread.
    const inThread = Boolean(ev.thread_ts && ev.thread_ts !== ev.ts)
    await handleConversationalMessage({
      app,
      channelId,
      userId,
      teamId,
      messageText,
      messageTs: ev.ts,
      threadTs: ev.thread_ts || ev.ts,
      isDirectMention: true,
      assistantThreadTs: inThread ? ev.thread_ts : undefined,
    })
  })

  // ─── DMs and channel-with-pending-clarification ───────────
  app.event('message', async ({ event }) => {
    const msgEvent = event as any

    // Skip bot messages always
    if (msgEvent.bot_id) return

    // ── Storyboard file drop (DM only) ────────────────────
    // file_share carries subtype: 'file_share' and a files[] array.
    // We special-case this BEFORE the generic subtype skip so .docx/.txt
    // uploads trigger the storyboard intake card.
    if (
      msgEvent.subtype === 'file_share' &&
      msgEvent.channel_type === 'im' &&
      Array.isArray(msgEvent.files) &&
      msgEvent.files.length > 0
    ) {
      const scriptFile = msgEvent.files.find(isStoryboardScriptFile)
      if (scriptFile) {
        const assistantThreadTs = dmThreadTs(msgEvent)
        await handleStoryboardFileDrop({
          app,
          file: scriptFile,
          channelId: msgEvent.channel,
          userId: msgEvent.user,
          assistantThreadTs,
        })
        return
      }
    }

    // ── Delivery spec intake (reply in a specs-prompt thread) ──
    // Runs BEFORE the subtype skip so file_share replies (PDF/screenshot)
    // are caught too. Returns false (and we continue) when the thread isn't
    // an open delivery prompt. channelHasOpenSpecIntake is a cached Set
    // lookup — without it every threaded message in every channel paid a
    // Supabase query.
    if (
      msgEvent.thread_ts &&
      msgEvent.channel &&
      msgEvent.user &&
      (await channelHasOpenSpecIntake(msgEvent.channel))
    ) {
      try {
        const handled = await handleSpecIntakeReply({
          app,
          channelId: msgEvent.channel,
          threadTs: msgEvent.thread_ts,
          userId: msgEvent.user,
          text: msgEvent.text || '',
          files: Array.isArray(msgEvent.files) ? msgEvent.files : [],
        })
        if (handled) return
      } catch (err: any) {
        console.error('[Bolt] spec intake reply failed:', err.message || err)
      }
    }

    // Skip other system/edit/delete subtypes, and files dropped without words
    if (!isTypedMessage(msgEvent)) return

    const isDM = msgEvent.channel_type === 'im'
    const userId = msgEvent.user
    const channelId = msgEvent.channel
    const teamId = msgEvent.team || ''

    // ── Daily-hours reminder reply (personal Kit channel) ──
    // Older hours reminders may remain open in the recipient's private
    // one-person Kit channel. A reply there must reach the check-in parser, but
    // unrelated private-channel messages still return below. Gate cheaply: only
    // private channels (not public 'channel', not DMs)
    // whose id matches this user's cached personal Kit channel. Runs BEFORE
    // brain ingest so a hours reply isn't also fed to the brain.
    if (
      !isDM &&
      userId &&
      channelId &&
      msgEvent.channel_type !== 'channel' &&
      (msgEvent.text || '').trim().length > 0
    ) {
      const personal = await personalKitChannelFor(userId)
      if (personal && personal === channelId) {
        try {
          const handled = await handlePersonalChannelCheckinReply({
            app,
            userId,
            channelId,
            teamId,
            threadTs: msgEvent.thread_ts,
            messageText: (msgEvent.text || '').trim(),
            messageTs: msgEvent.ts,
          })
          if (handled) return
        } catch (err: any) {
          console.error('[Bolt] personal-channel check-in reply failed:', err?.message || err)
        }
      }
    }

    // ── Brain ingest (channel messages only) ──────────────
    // Fire-and-forget: every non-bot, non-subtype channel message goes
    // through the brain writer if this channel has a brain. The writer
    // applies a cheap classifier first so most chatter never reaches
    // Claude. We deliberately run this BEFORE the early-return below
    // so non-@mention messages still feed the brain.
    const guidanceScope = { teamId, channelId, userId, threadTs: msgEvent.thread_ts }
    const hasGuidanceContext = !!pendingGuidance(guidanceScope) || pendingGuidanceClarification(guidanceScope)
    const expectingReply = hasPendingClarification(teamId, channelId, userId) || !!getPendingOnboarding(channelId, userId) || hasGuidanceContext
    const followup = isDM || expectingReply ? null : await findFollowup(app, msgEvent)
    // Files shared in a channel are usually for the team, so they stay out of both.
    if (!isDM && !msgEvent.subtype && (msgEvent.text || '').trim().length > 0 && !isGuidanceQuestion(msgEvent.text || '') && !hasGuidanceContext) {
      handleBrainIngestMessage({
        app,
        channelId,
        userId,
        messageText: msgEvent.text || '',
        messageTs: msgEvent.ts,
        threadTs: msgEvent.thread_ts,
      }).catch((err) => console.error('[Bolt] brain ingest failed:', err.message || err))

      // ── Channel participation (unprompted, high-precision) ──
      // Kit answers channel questions it can ground in the knowledge base,
      // shares project assets, or routes to the right teammate — without
      // being @mentioned. Heavily gated (prefilter → retrieval → confidence
      // floors → cooldowns) so it stays quiet unless it's sure. Skipped when
      // this message is about to be handled conversationally anyway.
      if (!expectingReply && !followup) {
        resolveWorkspaceId(teamId)
          .then((wsId) =>
            wsId
              ? maybeParticipate({
                  app,
                  workspaceId: wsId,
                  channelId,
                  userId,
                  messageText: msgEvent.text || '',
                  messageTs: msgEvent.ts,
                  threadTs: msgEvent.thread_ts,
                })
              : undefined,
          )
          .catch((err) => console.warn('[Bolt] participation failed:', err?.message || err))
      }
    }

    // ── Structured keyword shortcuts (DM only) ───────────
    if (isDM && await handleDmShortcut(app, {
      channelId,
      userId,
      teamId,
      text: (msgEvent.text || '').trim(),
      messageTs: msgEvent.ts,
      threadTs: dmThreadTs(msgEvent),
    })) {
      return
    }

    // For non-DM messages without @mention, only act if Kit is awaiting
    // clarification from the orchestrator OR has an active onboarding flow
    // for this user (so they can answer "what's the email?" without @mention).
    // A reply to something Kit posted also counts, and Kit may stay silent.
    if (!isDM && !expectingReply && !followup) return

    // (app_mention handles the @Kit path; ignore only messages that mention
    // KIT here to avoid double-fire. A clarification answer that mentions
    // someone ELSE — "it's <@UJARED>'s project" — must still be handled,
    // since app_mention never fires for it.)
    if (!isDM && (msgEvent.text || '').includes('<@')) {
      const botId = await getBotUserId(app)
      if (!botId || (msgEvent.text || '').includes(`<@${botId}>`)) return
    }

    // For DMs (the Slack Assistant / Agents & AI Apps pane) always thread the
    // reply to the conversation root so it appears inside the user's view.
    // We deliberately don't gate on the `assistant_thread` block — Slack omits
    // it on some events, which used to drop replies into the main DM flow.
    // In a channel, a message that arrived inside a thread (clarification /
    // onboarding answer) must be answered in that same thread, not the root.
    const assistantThreadTs =
      dmThreadTs(msgEvent) ||
      (msgEvent.thread_ts && msgEvent.thread_ts !== msgEvent.ts
        ? msgEvent.thread_ts
        : undefined)

    await handleConversationalMessage({
      app,
      channelId,
      userId,
      teamId,
      messageText: (msgEvent.text || '').trim(),
      messageTs: msgEvent.ts,
      threadTs: msgEvent.thread_ts || msgEvent.ts,
      isDirectMention: false,
      channelType: msgEvent.channel_type,
      assistantThreadTs,
      followup: followup || undefined,
    })
  })
}

// Kit's latest top-level answer to each person in each channel.
const channelAnswers = new Map<string, { ts: string; at: number }>()
const FOLLOWUP_WINDOW_MS = 10 * 60 * 1000

/** The conversation, when an unmentioned channel message follows a Kit post. */
async function findFollowup(
  app: App,
  event: { channel: string; user: string; ts: string; thread_ts?: string; text?: string },
): Promise<ConversationContext | null> {
  const text = event.text || ''
  const inThread = event.thread_ts && event.thread_ts !== event.ts
  if (!conversationContextEnabled() || !couldBeForKit(text)) return null
  const answer = channelAnswers.get(`${event.channel}:${event.user}`)
  if (!inThread && !(answer && Date.now() - answer.at < FOLLOWUP_WINDOW_MS)) return null
  const kitId = await getBotUserId(app)
  // An @mention of Kit arrives separately as app_mention.
  if (!kitId || text.includes(`<@${kitId}`)) return null
  const read = { app, channelId: event.channel, messageTs: event.ts, kitId, timeZone: await lookupTimeZone(app, event.user) }
  if (!inThread) {
    const context = await loadConversationContext(read)
    return context?.previousTs === answer?.ts ? context : null
  }
  // One read settles most threads: Kit isn't in them.
  const thread = await readThread(app, event.channel, event.thread_ts!).catch(() => [])
  if (!thread.some((message) => message.ts !== event.ts && isKit(message, kitId))) return null
  return loadConversationContext({ ...read, threadTs: event.thread_ts, thread })
}

// ─── Shared handler ────────────────────────────────────────
export interface HandlerArgs {
  app: App
  channelId: string
  userId: string
  teamId: string
  messageText: string
  messageTs: string
  threadTs: string
  isDirectMention: boolean
  /** Slack channel type — 'im' for DMs */
  channelType?: string
  /**
   * If set, the message arrived inside a Slack Assistant thread
   * (Agents & AI Apps). Replies must be threaded with this ts to
   * appear inside the assistant conversation the user is viewing.
   */
  assistantThreadTs?: string
  /**
   * Set when nobody mentioned Kit but the message follows a Kit post. Goes
   * straight to the model, never through the keyword routes.
   */
  followup?: ConversationContext
}

export async function handleConversationalMessage(args: HandlerArgs): Promise<void> {
  const {
    app,
    channelId,
    userId,
    teamId,
    messageText,
    messageTs,
    threadTs,
    channelType,
    assistantThreadTs,
    followup,
  } = args

  // Determine where the reply should land (set by the caller):
  //  - DM / Assistant thread: thread to the conversation root.
  //  - Channel message already inside a thread: stay in that thread.
  //  - Top-level channel @mention: assistantThreadTs is undefined → post in
  //    the main flow so the answer is visible to the whole channel.
  const replyThreadTs = assistantThreadTs

  const postReply = async (text: string) => {
    const safeText = channelType === 'im' ? text : guardSharedSlackReply(text)
    const sent = await app.client.chat.postMessage({
      channel: channelId,
      text: safeText,
      ...(replyThreadTs ? { thread_ts: replyThreadTs } : {}),
    })
    if (sent?.ts && !replyThreadTs) channelAnswers.set(`${channelId}:${userId}`, { ts: sent.ts, at: Date.now() })
    return sent
  }

  if (!messageText) {
    await postReply("Hey! What can I help you with?")
    return
  }

  const guidanceScope = { teamId, channelId, userId, threadTs: replyThreadTs }
  const clarifyingGuide = !followup && pendingGuidanceClarification(guidanceScope)
  if (clarifyingGuide) {
    clearGuidanceInvitation(guidanceScope)
    if (/^(?:no(?: thanks)?|cancel|not now|nevermind|never mind)[.!?]*$/i.test(messageText.trim())) {
      await postReply('No problem — nothing has run.')
      return
    }
  }
  const guidanceInput = clarifyingGuide ? `Explain how to ${messageText}` : messageText
  const commandRequest = isCommandRequest(messageText)
  const field = !clarifyingGuide && channelType !== 'im' ? specField(messageText) : null
  const deliverySpecInquiry = !clarifyingGuide && (field !== null || isDeliverySpecQuestion(messageText) ||
    // A new question is not the answer Kit was waiting for ("what day do we lock?").
    // A pasted link is, even with a "?" in its address.
    (!followup && !commandRequest && !messageText.replace(/<[^>]*>|https?:\/\/\S+/g, '').includes('?') && !isGuidanceQuestion(guidanceInput) && hasPendingDeliverySpec(teamId, channelId, userId) &&
      !(channelType === 'im' && (hasCheckinReplyIntent(messageText, 0) || parseConfirmDecision(messageText)))))
  const guidanceQuestion = !followup && !deliverySpecInquiry && isGuidanceQuestion(guidanceInput)
  if (!followup && await handleGuidanceFollowup({ app, userId, channelId, teamId, threadTs: replyThreadTs, messageTs }, normalizeDmShortcutText(messageText))) return

  // Creation always uses the current private form, including channel/MPIM
  // mentions and old four-field replies. Run BEFORE any hours interception.
  if (!followup && !guidanceQuestion && !deliverySpecInquiry && isNewProjectTrigger(normalizeDmShortcutText(messageText))) {
    await sendNewProjectIntake({ client: app.client, userId, channelId, threadTs: replyThreadTs })
    return
  }
  if (!followup && !guidanceQuestion && !deliverySpecInquiry && await handleNaturalCommandShortcut({ app, userId, channelId, teamId, threadTs: replyThreadTs, messageTs }, normalizeDmShortcutText(messageText))) return

  // ── Daily-hours check-in ─────────────────────────────────
  // Only replies that can't mean anything else are handled here: a skip, one
  // number per suggested project, or a yes/redo straight after the hours card.
  // Kit reads everything else and decides whether it reports hours.
  // A channel thread is NOT a DM, even when it has a reply-thread timestamp.
  let openCheckin: Awaited<ReturnType<typeof findOpenCheckin>> = null
  if (channelType === 'im' && !guidanceQuestion && !deliverySpecInquiry) {
    const open = await findOpenCheckin(userId)
    if (open?.dm_channel_id === channelId) openCheckin = open
    if (openCheckin && isExactCheckinReply(messageText, openCheckin.candidate_projects?.length ?? 0)) {
      if (await handleCheckinReply({ app, open: openCheckin, replyText: messageText, replyTs: messageTs })) return
    }
    const answeredCard = parseConfirmDecision(messageText) && await answeredHoursCard({ app, channelId, messageTs, threadTs: replyThreadTs })
    if (answeredCard && await handleParsedCheckinText({
      app, slackUserId: userId, replyText: messageText, responseChannelId: channelId, expectedCheckinId: answeredCard,
    })) return
  }

  // Resolve workspace + user context. Workspace id and the user's email are
  // effectively constant — cached with a TTL so every message doesn't pay a
  // Supabase query + a Slack users.info round-trip before any routing.
  const workspaceId = await resolveWorkspaceId(teamId)
  const userEmail = await lookupUserEmail(app, userId)

  // User context + channel→project resolution are independent — run them in
  // parallel instead of serially.
  const [user, channelProject] = await Promise.all([
    workspaceId ? resolveUserContext(workspaceId, userId, userEmail) : Promise.resolve(null),
    workspaceId ? resolveProjectFromChannel(workspaceId, channelId) : Promise.resolve(null),
  ])

  if (field && channelProject && user) {
    const answer = await confirmedChannelSpecs(channelId, channelProject, field).catch(() => null)
    // Unasked, Kit only volunteers a confirmed spec. Otherwise the model looks.
    if (!followup || answer?.startsWith('Confirmed for ')) {
      await postReply(answer || deliverySpecFollowup(true))
      return
    }
  }

  const reviewLinks = frameIoLinks(messageText)
  const exportFrameioNotes = notesExporter(reviewLinks, (link) => handleFrameIoLink({ text: link, channelId, threadTs, messageTs, userId, workspaceId: workspaceId || '' }))

  // Instruction questions must bypass ALL action handlers, including a
  // pending onboarding flow or notes/hour parsers from an earlier turn.
  if (!followup && !guidanceQuestion && !deliverySpecInquiry) {
    // ── Fast path 1: a Frame.io link and nothing else ────────
    // With any words beside it, Kit reads what they want done with the link.
    if (isBareFrameIoLink(messageText)) {
      for (const link of reviewLinks) await exportFrameioNotes(link)
      return
    }

    // ── Fast path 2: Freelancer onboarding ──────────────────
    // Triggers when:
    //  - "@Kit onboard …" (or "onboard …" in a DM) is mentioned, OR
    //  - This user has a pending onboarding flow in this channel (they're
    //    answering an earlier "what's the email?" question without @Kit).
    //
    // Reply threading: thread only inside a DM Assistant thread; channel
    // @mentions post in main channel flow.
    const hasPendingOnboard = !!getPendingOnboarding(channelId, userId)
    // "2h onboarding Sam" is hours, so Kit reads it.
    const mayReportHours = channelType === 'im' && opensWithHours(messageText)
    // A link is rarely the answer onboarding was waiting for.
    if (!mayReportHours && (isOnboardTrigger(messageText) || (hasPendingOnboard && !reviewLinks.length))) {
      const handled = await handleOnboardKeyword({
        app,
        channelId,
        threadTs: assistantThreadTs,
        userId,
        text: messageText,
      })
      if (handled) return
    }

    // ── Fast path 3: Role management ──────────────────────
    // Admin says "make @X a producer" / "@X role" in chat. Slash commands
    // aren't available in the Assistant/DM pane, so we handle it here.
    // Non-admins / non-matches fall through (handler returns false).
    try {
      const handledRole = await handleRoleMessage({
        app,
        channelId,
        userId,
        text: messageText,
        threadTs: assistantThreadTs,
      })
      if (handledRole) {
        await clearThinking(app, channelId, replyThreadTs || threadTs)
        return
      }
    } catch (err: any) {
      console.error('[Bolt] role handler failed:', err.message || err)
    }

    // ── Fast path 4: Notes capture ───────────────────────────
    if (!reviewLinks.length && isNoteTrigger(messageText)) {
      try {
        const handled = await handleNoteMessage({
          app,
          channelId,
          userId,
          text: messageText,
        })
        if (handled) {
          await clearThinking(app, channelId, replyThreadTs || threadTs)
          return
        }
      } catch (err: any) {
        console.error('[Bolt] note handler failed:', err.message || err)
        // fall through to orchestrator
      }
    }
  }
  // ── Path 6: Orchestrator ────────────────────────────────
  // No indicator for an unmentioned message: Kit may decide to say nothing.
  if (!followup) await setThinking(app, channelId, replyThreadTs || threadTs, 'thinking…')

  let postingReply = false
  let reportedHours = false
  let hoursAfterReply: string | null = null
  const showHoursCard = async (report: string) => {
    const handled = openCheckin
      ? await handleCheckinReply({ app, open: openCheckin, replyText: report, replyTs: messageTs, readByKit: true })
      : await handleAdhocHoursEntry({ app, slackUserId: userId, channelId, messageText: report, messageTs })
    return handled ? '' : ASK_FOR_HOURS
  }
  try {
    // Build a context preamble Kit always sees:
    //  - Who's talking (Slack user ID, name, tier when known)
    //  - Which project this channel belongs to (when known)
    // This means Kit never has to ask "who are you?" or "which project?"
    // when the answer is already in the request metadata.
    const contextLines: string[] = []
    contextLines.push(
      user
        ? `[You are talking to ${user.name} — Slack user <@${userId}>, ${user.tier} tier]`
        : `[You are talking to Slack user <@${userId}> (no team-member record found)]`,
    )
    if (channelProject) {
      contextLines.push(
        `[This conversation is in the Slack channel for project "${channelProject.name}"` +
          (channelProject.client ? ` (client: ${channelProject.client})` : '') +
          (channelProject.code ? `, code ${channelProject.code}` : '') +
          `. When the user says "this project" or omits a project, they mean this one.]`,
      )
    }
    if (openCheckin) {
      contextLines.push(`[You asked this person for their hours for ${openCheckin.check_in_date} and they haven't answered yet. This message may or may not be about that.]`)
    }
    if (channelType !== 'im') {
      // guardSharedSlackReply withholds the whole reply, so a harmless answer
      // that only names these topics ("I can look up budgets") would be lost.
      contextLines.push(
        '[This is a shared channel. A reply that mentions money, pricing, contracts, credentials or client contact details is withheld completely, even if it only says you can or cannot help with them. Leave those topics out. If that is what they asked about, say only that you can go into it in a DM.]',
      )
    }
    // Preamble travels separately: it's injected into the current API call
    // only, so conversation memory stores clean turns (it used to bake one
    // copy of this header into every stored message).
    const conversation = followup || await loadConversationContext({
      app, channelId, messageTs, threadTs: replyThreadTs, kitId: await getBotUserId(app), timeZone: await lookupTimeZone(app, userId),
    })
    const { reply, guidance, guidanceClarification } = await runOrchestrator({
      teamId,
      workspaceId,
      channel: channelId,
      userId,
      user,
      message: guidanceInput,
      deliverySpecInquiry,
      deliveryProjectKnown: Boolean(channelProject),
      contextPreamble: contextLines.join('\n'),
      conversation: conversation?.text,
      mayStaySilent: !!followup,
      isDirectMessage: channelType === 'im',
      frameioUploads: (request) => frameioUploads(request, { channelId, userId, workspaceId, caller: user }),
      openCommand: (request) => offerNaturalCommand({ app, userId, teamId, channelId, threadTs: replyThreadTs, messageTs }, request),
      exportFrameioNotes: reviewLinks.length ? exportFrameioNotes : undefined,
      logHours: channelType !== 'im' ? undefined : async (report, afterReply) => {
        reportedHours = true
        if (!afterReply) return showHoursCard(report)
        hoursAfterReply = report
        return ''
      },
    })
    if (openCheckin && !reportedHours && hasCheckinReplyIntent(messageText, 0)) {
      await passOverCheckinReply(openCheckin, messageTs).catch((err) => console.warn('[Bolt] check-in pass-over failed:', err?.message || err))
    }

    if (!reply) return // Kit chose silence, or a command surface (e.g. the update picker) already replied.
    postingReply = true
    if (guidance) {
      const sent = await app.client.chat.postMessage({ channel: channelId, thread_ts: replyThreadTs, text: reply, blocks: guidanceBlocks(guidance, user?.tier) })
      if (sent.ok && guidanceCanStart(guidance, user?.tier)) rememberGuidanceInvitation({ teamId, channelId, userId, threadTs: replyThreadTs || sent.ts }, guidance)
    } else {
      const sent = await postReply(reply)
      if (sent.ok && guidanceClarification) rememberGuidanceClarification({ teamId, channelId, userId, threadTs: replyThreadTs || sent.ts })
    }
  } catch (err: any) {
    console.error('[Bolt] orchestrator error:', err)
    if (followup) return // Nobody asked Kit directly, so don't post an error.
    if (deliverySpecInquiry) {
      // If Slack times out on the first post, we don't know whether it landed.
      if (postingReply) return
      const followup = deliverySpecFollowup(Boolean(channelProject))
      appendAssistantTurn(teamId, channelId, userId, followup, true, true)
      await postReply(followup)
      return
    }
    await postReply('Something went wrong on my end, so I don’t have an answer. Please ask me again in a minute.')
  } finally {
    // Runs even if Kit's answer failed, so reported hours are never dropped.
    if (hoursAfterReply) {
      const problem = await showHoursCard(hoursAfterReply).catch((err) => {
        console.error('[Bolt] hours card failed:', err?.message || err)
        return HOURS_NOT_SAVED
      })
      if (problem) await postReply(problem)
    }
    if (!followup) await clearThinking(app, channelId, replyThreadTs || threadTs)
  }
}

// ─── Helpers ────────────────────────────────────────────────

/**
 * Look up the project that owns this Slack channel, if any.
 *
 * The provisioner writes the channel id into `external_links.slack_id`
 * (see interactions.ts → projects.update({ external_links })). Older or
 * manually-linked rows may instead use `external_links.slack_channel_id`
 * or the top-level `slack_channel_id` column, so we match any of the
 * three — same resolution order the notes + brain paths use.
 *
 * (Previously this queried a `service_links` column that doesn't exist,
 * so it always threw → returned null → the "this is project X" context
 * line never reached the orchestrator and "this project" was ungrounded.)
 */
async function resolveProjectFromChannel(
  workspaceId: string,
  channelId: string,
): Promise<{ id: string; name: string; client: string | null; code: string | null } | null> {
  if (!workspaceId || !channelId) return null
  try {
    const supabase = createAdminClient()
    const { data } = await supabase
      .from('projects')
      .select('id, name, client, project_code')
      .eq('workspace_id', workspaceId)
      .or(
        `external_links->>slack_id.eq.${channelId},external_links->>slack_channel_id.eq.${channelId},slack_channel_id.eq.${channelId}`,
      )
      .limit(2)
      .maybeSingle()

    if (data?.name) {
      return {
        id: data.id,
        name: data.name,
        client: (data as any).client || null,
        code: (data as any).project_code || null,
      }
    }
    return null
  } catch (err: any) {
    console.warn('[Bolt] resolveProjectFromChannel failed:', err?.message)
    return null
  }
}

// ─── Storyboard intake helpers ─────────────────────────────

/**
 * Detect a Slack file that looks like a storyboard script source.
 * We accept .docx and plain text.
 */
export function isStoryboardScriptFile(f: any): boolean {
  const ft = String(f?.filetype || '').toLowerCase()
  const mt = String(f?.mimetype || '').toLowerCase()
  const name = String(f?.name || '').toLowerCase()
  if (ft === 'docx' || mt.includes('officedocument.wordprocessingml')) return true
  if (ft === 'text' || ft === 'txt' || mt.startsWith('text/')) return true
  if (name.endsWith('.docx') || name.endsWith('.txt')) return true
  return false
}

/**
 * Strict DM shortcut for the founder Control Center. Keeping this matcher
 * narrow prevents ordinary questions that happen to mention a dashboard from
 * bypassing the conversational orchestrator.
 */
export function isDashboardTrigger(text: string): boolean {
  if (!text) return false
  const t = text.toLowerCase().trim().replace(/[.!?]+$/, '')
  if (t.length > 40) return false
  return new Set([
    'dashboard',
    'kit dashboard',
    '/kit dashboard',
    'control center',
    'kit control center',
    '/kit control',
  ]).has(t)
}

export function isStoryboardTrigger(text: string): boolean {
  if (!text) return false
  const t = text.toLowerCase().trim()
  if (t.length > 60) return false // long messages go to the orchestrator
  const exact = new Set([
    'storyboard',
    '/storyboard',
    'new storyboard',
    'make a storyboard',
    'create a storyboard',
    'create storyboard',
    'make storyboard',
    'start a storyboard',
    'script to storyboard',
    'script',
    'new script',
  ])
  if (exact.has(t)) return true
  // Common multi-word phrasings.
  return /^(new|make|create|start)\s+(a\s+)?storyboard(\s+please)?\.?$/i.test(t)
}

export interface DmShortcutContext {
  channelId: string
  userId: string
  teamId: string
  text: string
  threadTs?: string
  messageTs?: string
}

/**
 * Slack can append a relay attribution when a message is sent into Kit from
 * another Slack AI app (for example, "Sent using @ChatGPT"). That annotation
 * is transport metadata, not part of the user's command. Keep the strict
 * shortcut matchers strict, but remove only this narrow trailing shape before
 * asking the registry to match it.
 */
export function normalizeDmShortcutText(text: string): string {
  let normalized = String(text || '').trim()
  if (!normalized) return ''

  const mention = '<@[A-Z0-9]+(?:\\|[^>]+)?>'
  const sentUsing = `(?:[_*~]*\\s*sent\\s+using\\s*[_*~]*\\s*)${mention}`

  // Slack may serialize the attribution on its own line or directly after the
  // visible command. Requiring the suffix to end in a Slack user/app mention
  // prevents ordinary prose such as "new project for Steve" from matching.
  normalized = normalized.replace(new RegExp(`\\s+${sentUsing}\\s*$`, 'i'), '').trim()
  normalized = normalized.replace(new RegExp(`\\n\\s*${mention}\\s*$`, 'i'), '').trim()

  return normalized
}

type DmShortcut = {
  id: 'dashboard' | 'storyboard' | 'new-project' | 'archive-project' | 'delete-project'
  matches: (text: string) => boolean
  run: (app: App, context: DmShortcutContext) => Promise<void>
}

/**
 * Canonical ordered registry for strict DM card shortcuts. Both Slack inbound
 * paths call handleDmShortcut, so adding an entry here makes it available in
 * Assistant threads and in the plain-message fallback at the same time.
 */
export const DM_SHORTCUT_REGISTRY: readonly DmShortcut[] = [
  {
    id: 'dashboard',
    matches: isDashboardTrigger,
    run: async (app, context) => {
      const post = async (message: { text: string; blocks?: (KnownBlock | Block)[] }) => {
        await app.client.chat.postMessage({
          channel: context.channelId,
          ...(context.threadTs ? { thread_ts: context.threadTs } : {}),
          ...message,
        })
      }
      const workspaceId =
        (await resolveWorkspaceId(context.teamId)) ||
        process.env.KIT_DEFAULT_WORKSPACE_ID ||
        ''
      if (!workspaceId) {
        await post({ text: ':warning: Kit’s workspace has not been configured yet.' })
        return
      }
      const email = await lookupUserEmail(app, context.userId)
      const user = await resolveUserContext(workspaceId, context.userId, email)
      if (user?.tier !== 'admin') {
        await post({ text: ':lock: The Kit Control Center is currently founder/admin only.' })
        return
      }
      const baseUrl = dashboardBaseUrl()
      await post({
        text: 'Open the live Kit Control Center.',
        blocks: [
          {
            type: 'section',
            text: {
              type: 'mrkdwn',
              text: '*Kit Control Center*\nLive health, queues, usage, workers and project operations.',
            },
          },
          {
            type: 'actions',
            elements: [
              {
                type: 'button',
                style: 'primary',
                text: { type: 'plain_text', text: 'Open dashboard' },
                url: `${baseUrl}/control-center`,
              },
            ],
          },
        ],
      })
    },
  },
  {
    id: 'storyboard',
    matches: isStoryboardTrigger,
    run: async (app, context) => handleStoryboardKeyword({
      app,
      channelId: context.channelId,
      userId: context.userId,
      assistantThreadTs: context.threadTs,
    }),
  },
  {
    id: 'new-project',
    matches: isNewProjectTrigger,
    run: async (app, context) => {
      await sendNewProjectIntake({ client: app.client, userId: context.userId, channelId: context.channelId, threadTs: context.threadTs })
    },
  },
  {
    id: 'archive-project',
    matches: isArchiveTrigger,
    run: async (app, context) => {
      const card = await buildArchiveCardForContext({
        teamId: context.teamId,
        channelId: context.channelId,
        userId: context.userId,
        client: app.client,
      })
      await app.client.chat.postMessage({
        channel: context.channelId,
        ...(context.threadTs ? { thread_ts: context.threadTs } : {}),
        ...card,
      })
    },
  },
  {
    id: 'delete-project',
    matches: isDeleteProjectTrigger,
    run: async (app, context) => {
      try {
        const card = await buildProjectDeletionCardForContext({
          teamId: context.teamId,
          userId: context.userId,
          client: app.client,
        })
        await app.client.chat.postMessage({
          channel: context.channelId,
          ...(context.threadTs ? { thread_ts: context.threadTs } : {}),
          ...card,
        })
      } catch (error: unknown) {
        await app.client.chat.postMessage({
          channel: context.channelId,
          ...(context.threadTs ? { thread_ts: context.threadTs } : {}),
          text: `:lock: ${error instanceof Error ? error.message : String(error)}`,
        })
      }
    },
  },
]

export async function handleDmShortcut(
  app: App,
  context: DmShortcutContext,
): Promise<boolean> {
  const shortcutText = normalizeDmShortcutText(context.text)
  if (pendingGuidanceClarification(context)) return false
  if (isDeliverySpecQuestion(shortcutText)) return false
  if (await handleGuidanceFollowup({ app, ...context }, shortcutText)) return true
  if (isGuidanceQuestion(shortcutText)) return false
  if (!isNewProjectTrigger(shortcutText) && await handleNaturalCommandShortcut({ app, ...context }, shortcutText)) return true
  const shortcut = DM_SHORTCUT_REGISTRY.find((candidate) =>
    candidate.matches(shortcutText),
  )
  if (!shortcut) return false
  await shortcut.run(app, context)
  return true
}

/**
 * A user dropped a .docx/.txt in our DM. Stash a reference to the file
 * and post a card with a button that opens the settings modal pre-filled.
 * We don't download the file here — that happens at view-submit so we
 * don't waste bytes if the user abandons the modal.
 */
/** Wrapper for the Assistant-thread caller (app.ts). */
export async function handleStoryboardFileDropFromAssistant(
  app: App,
  opts: {
    file: any
    channelId: string
    userId: string
    assistantThreadTs?: string
  },
): Promise<void> {
  return handleStoryboardFileDrop({ app, ...opts })
}

async function handleStoryboardFileDrop(opts: {
  app: App
  file: any
  channelId: string
  userId: string
  assistantThreadTs?: string
}) {
  const { app, file, channelId, userId, assistantThreadTs } = opts
  const stashToken = await stashIntake({
    channelId,
    userId,
    assistantThreadTs,
    suggestedName: projectNameFromFilename(file.name || ''),
    file: {
      id: file.id,
      url_private: file.url_private,
      name: file.name,
      filetype: file.filetype,
      mimetype: file.mimetype,
    },
  })

  await app.client.chat.postMessage({
    channel: channelId,
    ...(assistantThreadTs ? { thread_ts: assistantThreadTs } : {}),
    text: `Got *${file.name}* — open the storyboard settings to continue.`,
    blocks: [
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text:
            `:page_facing_up: Got *${file.name || 'your script'}*. ` +
            `Click below to set up the storyboard — I'll parse the script and create it in Boords.`,
        },
      },
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            style: 'primary',
            text: { type: 'plain_text', text: 'Open storyboard settings' },
            action_id: 'kit_open_storyboard_modal',
            value: stashToken,
          },
          {
            type: 'button',
            text: { type: 'plain_text', text: 'Cancel' },
            action_id: 'kit_cancel_storyboard',
            value: stashToken,
          },
        ],
      },
    ],
  })
}

/**
 * A user typed a storyboard trigger phrase. Post the same card we'd post
 * for a file drop, minus the file ref — they'll paste a script into the
 * modal (or pick blank).
 */
async function handleStoryboardKeyword(opts: {
  app: App
  channelId: string
  userId: string
  assistantThreadTs?: string
}) {
  const { app, channelId, userId, assistantThreadTs } = opts
  const stashToken = await stashIntake({ channelId, userId, assistantThreadTs })

  await app.client.chat.postMessage({
    channel: channelId,
    ...(assistantThreadTs ? { thread_ts: assistantThreadTs } : {}),
    text: 'Storyboard — pick your settings to start.',
    blocks: [
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text:
            ':clapper: *New storyboard.* Pick your settings — you can paste a script ' +
            'into the next step, or leave it empty for a blank storyboard.',
        },
      },
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            style: 'primary',
            text: { type: 'plain_text', text: 'Open storyboard settings' },
            action_id: 'kit_open_storyboard_modal',
            value: stashToken,
          },
          {
            type: 'button',
            text: { type: 'plain_text', text: 'Cancel' },
            action_id: 'kit_cancel_storyboard',
            value: stashToken,
          },
        ],
      },
    ],
  })
}

// Workspace ids never change at runtime and there's exactly one workspace in
// practice — cache per team so the hot path skips a Supabase query per
// message. (1h TTL just so a manually-added workspace is picked up.)
const WORKSPACE_CACHE_TTL_MS = 60 * 60 * 1000
const workspaceCache = new Map<string, { id: string; at: number }>()

async function resolveWorkspaceId(teamId: string): Promise<string> {
  if (!teamId) return ''
  const hit = workspaceCache.get(teamId)
  if (hit && Date.now() - hit.at < WORKSPACE_CACHE_TTL_MS) return hit.id
  try {
    const supabase = createAdminClient()
    const { data, error } = await supabase
      .from('workspaces')
      .select('id, slack_team_id')
      .eq('slack_team_id', teamId)
      .maybeSingle()

    // Unknown, ambiguous, or unavailable team mapping must never borrow a tenant.
    const id = error ? '' : data?.id || ''
    if (id) workspaceCache.set(teamId, { id, at: Date.now() })
    return id
  } catch {
    return ''
  }
}

// Slack emails effectively never change mid-session — cache per user so the
// hot path skips a users.info round-trip per message. Failures are cached
// briefly too (missing users.read scope shouldn't hammer the API).
const EMAIL_CACHE_TTL_MS = 6 * 60 * 60 * 1000
const slackUserCache = new Map<string, { email?: string; timeZone?: string; at: number }>()

async function lookupUserEmail(app: App, userId: string): Promise<string | undefined> {
  return (await lookupSlackUser(app, userId)).email
}

/** The reader's own time zone, so Kit quotes message times as they see them. */
async function lookupTimeZone(app: App, userId: string): Promise<string | undefined> {
  return (await lookupSlackUser(app, userId)).timeZone
}

async function lookupSlackUser(app: App, userId: string): Promise<{ email?: string; timeZone?: string }> {
  const hit = slackUserCache.get(userId)
  if (hit && Date.now() - hit.at < EMAIL_CACHE_TTL_MS) return hit
  let email: string | undefined
  let timeZone: string | undefined
  try {
    const info = await app.client.users.info({ user: userId })
    email = info.user?.profile?.email || undefined
    timeZone = info.user?.tz || undefined
  } catch (err) {
    console.warn('[Bolt] users.info lookup failed:', (err as any)?.message)
  }
  const found = { email, timeZone, at: Date.now() }
  slackUserCache.set(userId, found)
  return found
}
