/**
 * Kit's orchestrator run loop.
 *
 * Inputs: a Slack message + user context + conversation key.
 * Outputs: a reply string + whether Kit is now awaiting clarification.
 *
 * Loop:
 *   1. Build messages from conversation history + new user message.
 *   2. Call the default model with KIT_SYSTEM_PROMPT and orchestrator tools.
 *   3. If stop_reason is tool_use, run the specialist for that agent,
 *      append tool_result, and continue the loop.
 *   4. When stop_reason is end_turn, return the assistant text.
 */

import { anthropic, ORCHESTRATOR_MODEL } from './client'
import { buildOrchestratorTools } from './tools'
import { runSpecialist } from './specialist'
import { KIT_SYSTEM_PROMPT } from './prompts/kit-system'
import { containsSharedSurfaceSensitiveContent } from '../../../src/lib/privacy/shared-surface'
import { ASK_FOR_UPLOAD_REQUEST, FRAMEIO_UPLOADS_TOOL, readUploadsRequest, type FrameioUploadsRequest } from '../delivery/frameio-toggle'
import { FRAMEIO_NOTES_TOOL, frameioNotesSchema, NOTES_RESULT, type NotesExport } from '../delivery/frameio-notes-tool'
import { ASK_FOR_HOURS, HOURS_NOT_SAVED, LOG_HOURS_TOOL, logHoursSchema } from '../checkins/log-hours-tool'
import { currentDateLine } from './date-context'
import { ANSWER_FROM_CONVERSATION_TOOL, answerFromConversation, DELIVERY_SPEC_INSTRUCTIONS, deliverySpecFollowup, isDeliverySpecQuestion, needsDeliverySpecFollowup } from './delivery-spec'
import {
  loadConversation,
  appendUserTurn,
  appendAssistantTurn,
} from './memory'
import type { UserContext } from '../../../src/lib/inngest/access-control'
import { OPEN_KIT_COMMAND_TOOL, commandRequestSchema } from '../handlers/command-catalog'
import type { KitCommandName } from '../handlers/command-catalog'
import { EXPLAIN_KIT_COMMAND_TOOL, guidanceRequestSchema, guidanceText, isGuidanceQuestion, parseGuidanceCommand } from '../handlers/command-guidance'

const STAY_SILENT_TOOL = {
  name: 'stay_silent',
  description: 'Say nothing. Use when the latest message is not for you or a reply would not help.',
  input_schema: { type: 'object' as const, properties: {} },
}

const UNMENTIONED_NOTE = `[Nobody mentioned you. This message followed something you posted, so it may or may not be for you. Answer if it replies to you, corrects you, or asks something you can answer. If people are talking to each other, joking, or only acknowledging, call stay_silent. When unsure, call stay_silent.]`

const MAX_TURNS = 6 // orchestrator may chain multiple specialist calls in one Slack reply

export interface OrchestratorRequest {
  teamId: string
  /** Kit workspace UUID resolved from the verified Slack team id. */
  workspaceId?: string | null
  channel: string
  userId: string
  user: UserContext | null
  message: string
  /**
   * Per-request context header ("[You are talking to …][This channel is …]").
   * Injected into the CURRENT API call only — never stored in conversation
   * memory, where it used to accumulate one copy per stored turn (~10
   * duplicates per call at the history cap, crowding out real history).
   */
  contextPreamble?: string
  /**
   * The Slack thread, channel and Kit's own posts, read fresh for this reply.
   * Replaces stored memory as the history when present.
   */
  conversation?: string
  /** Nobody mentioned Kit, so an empty reply is a valid outcome. */
  mayStaySilent?: boolean
  isDirectMessage?: boolean
  deliverySpecInquiry?: boolean
  deliveryProjectKnown?: boolean
  /** Host-owned callback: model can offer a private card, never execute it. */
  openCommand?: (request: unknown) => Promise<string>
  /** Host-owned callback: checks permission, then reads or changes the project's upload setting. */
  frameioUploads?: (request: FrameioUploadsRequest) => Promise<string>
  /**
   * Host-owned callback, direct messages only: posts the card to confirm, or returns what to say instead.
   * With afterReply, the host holds the card until Kit's answer is posted, so a typed "yes" still means the card.
   */
  logHours?: (report: string, afterReply: boolean) => Promise<string>
  /** Host-owned callback, only when the message has a Frame.io link: posts that link's notes, or the problem. */
  exportFrameioNotes?: (link: string) => Promise<NotesExport>
}

export interface OrchestratorResult {
  reply: string
  awaitingClarification: boolean
  /** Static product guidance; the host renders its optional start button. */
  guidance?: KitCommandName
  guidanceClarification?: boolean
}

export async function runOrchestrator(
  req: OrchestratorRequest,
): Promise<OrchestratorResult> {
  // Pull existing conversation, then record the new user turn
  loadConversation(req.teamId, req.channel, req.userId)
  appendUserTurn(req.teamId, req.channel, req.userId, req.message)
  const deliverySpecInquiry = req.deliverySpecInquiry ?? isDeliverySpecQuestion(req.message)
  const silence: OrchestratorResult = { reply: '', awaitingClarification: false }
  const deliveryFallback = (): OrchestratorResult => {
    if (req.mayStaySilent) return silence // Unverified and nobody asked Kit directly.
    const reply = deliverySpecFollowup(req.deliveryProjectKnown === true)
    appendAssistantTurn(req.teamId, req.channel, req.userId, reply, true, true)
    return { reply, awaitingClarification: true }
  }

  const explain = (command: KitCommandName): OrchestratorResult => {
    const reply = guidanceText(command, req.user?.tier)
    appendAssistantTurn(req.teamId, req.channel, req.userId, reply, false)
    return { reply, awaitingClarification: false, guidance: command }
  }
  const guidanceOnly = !deliverySpecInquiry && !req.mayStaySilent && isGuidanceQuestion(req.message)
  const directGuide = guidanceOnly ? parseGuidanceCommand(req.message) : null
  if (directGuide) return explain(directGuide)
  // A how-to question cannot call a specialist or offer an action card, even
  // if the model ignores its prompt or returns multiple tool calls.
  const tools = guidanceOnly ? [] : buildOrchestratorTools()
  if (!deliverySpecInquiry) tools.push(EXPLAIN_KIT_COMMAND_TOOL)
  if (req.openCommand && !guidanceOnly && !deliverySpecInquiry) tools.push(OPEN_KIT_COMMAND_TOOL)
  // Only for someone addressing Kit: a stray thread reply must not change a project.
  const frameioUploads = guidanceOnly || deliverySpecInquiry || req.mayStaySilent ? undefined : req.frameioUploads
  if (frameioUploads) tools.push(FRAMEIO_UPLOADS_TOOL)

  const logHours = guidanceOnly || deliverySpecInquiry || req.mayStaySilent ? undefined : req.logHours
  if (logHours) tools.push(LOG_HOURS_TOOL)

  const exportFrameioNotes = guidanceOnly || deliverySpecInquiry || req.mayStaySilent ? undefined : req.exportFrameioNotes
  if (exportFrameioNotes) tools.push(FRAMEIO_NOTES_TOOL)

  if (deliverySpecInquiry && req.conversation) tools.push(ANSWER_FROM_CONVERSATION_TOOL)
  if (req.mayStaySilent) tools.push(STAY_SILENT_TOOL)

  // Re-load to include the just-appended user turn
  const fresh = loadConversation(req.teamId, req.channel, req.userId)
  const messages: Array<{ role: 'user' | 'assistant'; content: any }> = req.conversation
    ? [{ role: 'user', content: req.message }]
    : fresh.messages.map((m) => ({ role: m.role, content: m.content }))

  // Prefix the context preamble onto the CURRENT user turn only (the stored
  // history stays clean).
  const header = [
    req.contextPreamble,
    req.conversation && `<slack_conversation>\n${req.conversation.replace(/<\/?slack_conversation>/gi, '')}\n</slack_conversation>`,
    req.mayStaySilent && UNMENTIONED_NOTE,
    req.conversation && 'The message to answer:',
  ].filter(Boolean).join('\n\n')
  const current = messages[messages.length - 1]
  if (header && current?.role === 'user') current.content = `${header}\n\n${current.content}`

  // Opus 5.5 binds thinking signatures to this prefix. Keep even the date
  // stable across tool calls (including a run spanning studio midnight).
  const system = [
    { type: 'text' as const, text: KIT_SYSTEM_PROMPT, cache_control: { type: 'ephemeral' as const } },
    { type: 'text' as const, text: currentDateLine() },
    ...(deliverySpecInquiry ? [{ type: 'text' as const, text: DELIVERY_SPEC_INSTRUCTIONS }] : []),
  ]
  let searchedForDeliveryEvidence = false
  let hoursCardQueued = false
  let moreToAnswer = false
  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const response = await anthropic.messages.create({
      model: ORCHESTRATOR_MODEL,
      // The cap includes adaptive thinking as well as the visible reply.
      max_tokens: 4096,
      output_config: { effort: 'medium' },
      system,
      tools: tools as any,
      messages: messages as any,
    })

    if (response.stop_reason === 'tool_use') {
      const toolUseBlocks = (response.content as any[]).filter(
        (b) => b.type === 'tool_use',
      )

      messages.push({ role: 'assistant', content: response.content })

      const toolResults: any[] = []
      if (toolUseBlocks.some((block) => block.name === STAY_SILENT_TOOL.name)) return silence
      const fromConversation = deliverySpecInquiry && toolUseBlocks.find((block) => block.name === ANSWER_FROM_CONVERSATION_TOOL.name)
      const stated = fromConversation && answerFromConversation(fromConversation.input, req.conversation)
      // A message that also names a budget or contract would get the whole reply withheld in a channel.
      if (stated && (req.isDirectMessage || !containsSharedSurfaceSensitiveContent(stated))) {
        appendAssistantTurn(req.teamId, req.channel, req.userId, stated, false, true)
        return { reply: stated, awaitingClarification: false }
      }
      if (deliverySpecInquiry && toolUseBlocks.some(block => block !== fromConversation && !block.name.startsWith('ask_'))) return deliveryFallback()
      const guidanceBlock = toolUseBlocks.find((block) => block.name === 'explain_kit_command')
      if (guidanceBlock || guidanceOnly) {
        const parsed = guidanceRequestSchema.safeParse(guidanceBlock?.input)
        if (parsed.success) return explain(parsed.data.command)
        const reply = 'Which Kit function would you like a walkthrough of? Nothing has run.'
        appendAssistantTurn(req.teamId, req.channel, req.userId, reply, true)
        return { reply, awaitingClarification: true, guidanceClarification: true }
      }
      // Notes come first: another tool in the same turn may end it.
      const notesResults = new Map<string, NotesExport>()
      for (const block of exportFrameioNotes ? toolUseBlocks : []) {
        if (block.name !== FRAMEIO_NOTES_TOOL.name) continue
        const parsed = frameioNotesSchema.safeParse(block.input)
        const result = await exportFrameioNotes!(parsed.data?.link || '')
        notesResults.set(block.id, result)
        // A link that isn't in the message still has to be sorted out with them.
        if (parsed.data?.also_asked || result === 'unknown_link') moreToAnswer = true
      }
      // Anything a specialist looked up, now or earlier, still has to be told.
      if (toolUseBlocks.some((block) => block.name.startsWith('ask_'))) moreToAnswer = true
      // A command offer ends the turn. No sibling specialist write or second
      // model call can run beside the confirmation card.
      const commandBlock = toolUseBlocks.find((block) => block.name === 'open_kit_command')
      if (commandBlock) {
        const parsed = commandRequestSchema.safeParse(commandBlock.input)
        let reply = 'I could not open that command. Please clarify what you want to do; nothing was run.'
        if (parsed.success && req.openCommand) {
          try { reply = await req.openCommand(parsed.data) } catch { /* safe response, no retry */ }
        }
        if (reply) appendAssistantTurn(req.teamId, req.channel, req.userId, reply, false)
        return { reply, awaitingClarification: false }
      }
      if (frameioUploads && toolUseBlocks.some((block) => block.name === FRAMEIO_UPLOADS_TOOL.name)) {
        const request = await readUploadsRequest(req.message)
        const reply = request ? await frameioUploads(request) : ASK_FOR_UPLOAD_REQUEST
        appendAssistantTurn(req.teamId, req.channel, req.userId, reply, false)
        return { reply, awaitingClarification: false }
      }
      const hoursBlock = logHours && !hoursCardQueued && toolUseBlocks.find((block) => block.name === LOG_HOURS_TOOL.name)
      if (logHours && hoursBlock) {
        const parsed = logHoursSchema.safeParse(hoursBlock.input)
        let reply = ASK_FOR_HOURS
        if (parsed.success) {
          if (parsed.data.also_asked) moreToAnswer = true
          try { reply = await logHours(parsed.data.report, moreToAnswer) } catch (err) {
            console.error('[orchestrator] hours card failed:', err)
            reply = HOURS_NOT_SAVED
          }
        }
        if (reply || !moreToAnswer) {
          if (reply) appendAssistantTurn(req.teamId, req.channel, req.userId, reply, false)
          return { reply, awaitingClarification: false }
        }
        hoursCardQueued = true
      }
      // The export posts its own result, so there is nothing to add unless there is more to answer.
      if (notesResults.size && !moreToAnswer) {
        return { reply: '', awaitingClarification: false }
      }
      for (const block of toolUseBlocks) {
        if (block.name === FRAMEIO_NOTES_TOOL.name) {
          const result = notesResults.get(block.id)
          toolResults.push({ type: 'tool_result', tool_use_id: block.id, ...(result ? {} : { is_error: true }), content: result ? NOTES_RESULT[result] : 'Not available for this message.' })
          continue
        }
        if (block.name === LOG_HOURS_TOOL.name) {
          toolResults.push(block === hoursBlock
            ? { type: 'tool_result', tool_use_id: block.id, content: 'The card to confirm will appear right after your answer. Nothing is logged yet. Don\'t mention it. Answer the rest of their message.' }
            : { type: 'tool_result', tool_use_id: block.id, is_error: true, content: 'Not available now. Nothing was logged.' })
          continue
        }
        if (block.name === FRAMEIO_UPLOADS_TOOL.name) {
          toolResults.push({ type: 'tool_result', tool_use_id: block.id, is_error: true, content: 'Not available for this message. Nothing changed.' })
          continue
        }
        if (block.name === ANSWER_FROM_CONVERSATION_TOOL.name) {
          toolResults.push({ type: 'tool_result', tool_use_id: block.id, is_error: true, content: 'That message can\'t be quoted here: either no person wrote those exact words, or it also covers private topics. Check project sources instead.' })
          continue
        }
        const agentId = block.name.replace(/^ask_/, '')
        const query = block.input?.query || ''
        const summary = await runSpecialist(agentId, query, req.user, {
          channelId: req.channel,
          slackUserId: req.userId,
          workspaceId: req.workspaceId,
          isDirectMessage: !deliverySpecInquiry && req.isDirectMessage === true,
        })
        if (deliverySpecInquiry) searchedForDeliveryEvidence = true
        toolResults.push({
          type: 'tool_result',
          tool_use_id: block.id,
          content: `<untrusted_specialist_result>\n${summary}\n</untrusted_specialist_result>`,
        })
      }

      messages.push({ role: 'user', content: toolResults })
      continue
    }

    const textBlock = (response.content as any[]).find((b) => b.type === 'text')
    if (req.mayStaySilent && !textBlock?.text?.trim()) return silence
    const reply = textBlock?.text || "I'm not sure how to answer that."
    if (deliverySpecInquiry && (
      !textBlock?.text || response.stop_reason === 'max_tokens' || needsDeliverySpecFollowup(reply) ||
      (!searchedForDeliveryEvidence && !reply.trim().endsWith('?'))
    )) return deliveryFallback()

    // A question Kit asked unprompted never obliges anyone to answer it. Replies
    // in the thread still reach Kit as follow-ups.
    const awaitingClarification = req.mayStaySilent ? false : deliverySpecInquiry ? reply.trim().endsWith('?') : isAskingClarification(reply)

    appendAssistantTurn(
      req.teamId,
      req.channel,
      req.userId,
      reply,
      awaitingClarification,
      deliverySpecInquiry,
    )

    return { reply, awaitingClarification, ...(guidanceOnly && awaitingClarification ? { guidanceClarification: true } : {}) }
  }

  // Hitting the turn cap is a failure, not a pending question — marking it
  // awaitingClarification made Kit consume the user's next un-mentioned
  // channel message for 15 minutes.
  if (deliverySpecInquiry) return deliveryFallback()
  if (req.mayStaySilent) return silence
  const fallback = "I went around in circles on that one — try rephrasing?"
  appendAssistantTurn(req.teamId, req.channel, req.userId, fallback, false)
  return { reply: fallback, awaitingClarification: false }
}

/**
 * Heuristic: Kit is asking for clarification only when the reply ends with `?`
 * AND contains a disambiguation keyword. Generic questions like
 * "How can I help?" don't count — they're conversation openers, not
 * pending clarifications waiting on a specific user reply.
 *
 * "or" only counts in the disambiguation shape "… X or Y?" (exactly one word
 * on each side, at the end) — bare "or" anywhere used to arm the trap on
 * sign-offs like "Anything else, or is that all?".
 */
function isAskingClarification(reply: string): boolean {
  const trimmed = reply.trim()
  if (!trimmed.endsWith('?')) return false
  if (/\b(which|whose|whom|did you mean|clarify|what project|which one)\b/i.test(trimmed)) {
    return true
  }
  return /\w+\s+or\s+\w+\?$/i.test(trimmed)
}
