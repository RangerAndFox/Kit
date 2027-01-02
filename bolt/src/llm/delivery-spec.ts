export const DELIVERY_SPEC_INSTRUCTIONS = `This is a read-only question about a project's delivery requirements, not an instruction to deliver.
If a teammate or client already stated the requirement in the Slack conversation above, call answer_from_conversation with that message's exact words. Use the newest message that settles it, never a question, a suggestion or something later changed, and answer only what it states. Otherwise check accessible project sources before answering. For Slack, use the current project channel if known; prioritize actual client instructions or a team confirmation. Cite what you verified. Do not assume the general studio default applies or treat the user's question as evidence.
If you cannot verify the requirement, say so in one short sentence and ask exactly one focused follow-up: identify the project if ambiguous, otherwise ask for the relevant client delivery notes, spec link, or deliverable. End the question with a question mark. Never list every failed lookup or invent a specification.`

export function isDeliverySpecQuestion(text: string): boolean {
  const subject = /\b(?:deliver(?:y|ables?|ed)?|exports?|broadcast|specs?|x[ -]?frames?|alpha(?: frames?)?|frame rate|codec)\b/i
  const requirement = /\b(?:specs?|require(?:d|ments?)?|instruct(?:ed|ions?)|expect(?:ed|ations?)?|asked (?:us|you)|(?:want|wanted) (?:us |you )?to|with or without|include|format|codec|resolution|frame rate|x[ -]?frames?|alpha frames?)\b/i
  const inquiry = /\?|\b(?:what|which|whether|how did|how (?:do|should) we|should (?:i|we)|do (?:i|we) need|can you (?:check|find|figure out|confirm|tell))\b/i
  return subject.test(text) && requirement.test(text) && inquiry.test(text)
}

export function deliverySpecFollowup(projectKnown: boolean): string {
  return projectKnown
    ? 'I couldn’t verify the delivery spec. Can you share the client’s delivery instructions?'
    : 'I couldn’t verify the delivery spec. Which project is this for?'
}

export function needsDeliverySpecFollowup(reply: string): boolean {
  if (reply.trim().endsWith('?')) return (reply.match(/\?/g) || []).length > 1
  return /\b(?:couldn['’]t|could not|can['’]t|cannot|unable to|not able to|don['’]t know|not sure|no (?:record|evidence|confirmed)|wasn['’]t (?:able|documented)|not (?:verified|confirmed|documented)|check with|ask (?:the|your) producer)\b/i.test(reply)
}

/** Lets Kit answer from what someone said, but only by pointing at the message. */
export const ANSWER_FROM_CONVERSATION_TOOL = {
  name: 'answer_from_conversation',
  description: 'Answer a delivery-requirement question that a person already settled in the Slack conversation above. The person\'s message is shown under your answer.',
  input_schema: {
    type: 'object' as const,
    properties: {
      answer: { type: 'string', description: 'One short sentence answering the question, with nothing the quoted message does not state.' },
      quote: { type: 'string', description: 'The words that settle it, copied exactly from one person\'s message.' },
    },
    required: ['answer', 'quote'],
  },
}

const flat = (text: string) => text.replace(/\s*\n {4}\| /g, ' ').replace(/\s+/g, ' ').trim()

/**
 * The reply, when a person in the conversation really wrote the quoted words.
 * Kit's own posts, apps and filenames don't count. Their whole message is shown,
 * so a quote can't drop a "not" and the reader can judge the source.
 */
export function answerFromConversation(input: unknown, conversation: string | undefined): string | null {
  const { answer, quote } = (input || {}) as { answer?: unknown; quote?: unknown }
  if (typeof answer !== 'string' || typeof quote !== 'string' || !conversation) return null
  const words = flat(quote).toLowerCase()
  if (!answer.trim() || words.length < 4) return null
  for (const message of conversation.split(/\n(?! {4}\| )/).reverse()) {
    const found = message.match(/^\[[^\]]*\] (?!Kit \(you\):|App ")([^:\n]+): ([\s\S]*)$/)
    const body = found && flat(found[2].replace(/ ?\[files: [^\n]*/g, ''))
    if (found && body?.toLowerCase().includes(words)) {
      // Repeating "@channel" must not notify everyone again.
      return `${answer.trim()}\n> ${found[1]}: ${body.replace(/<!([^>|^]+)[^>]*>/g, '$1')}`
    }
  }
  return null
}
