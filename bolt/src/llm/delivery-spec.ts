export const DELIVERY_SPEC_INSTRUCTIONS = `This is a read-only question about a project's delivery requirements, not an instruction to deliver.
If a teammate or client already stated the requirement in the Slack conversation above, that is your evidence: answer from the newest such message and say who said it, without searching. Otherwise check accessible project sources before answering. For Slack, use the current project channel if known; prioritize actual client instructions or a team confirmation. Cite what you verified. Do not assume the general studio default applies or treat the user's question as evidence.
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

const SPEC_TERMS = /\b(?:\d{2}\.\d{2,3}|\d{2}(?=\s*(?:fps|frames per second)\b)|\d{3,4}\s*x\s*\d{3,4}|\d{3,4}[pi]|\d{1,2}k|uhd|prores(?:\s*(?:4444|422)(?:\s*(?:xq|hq|lt|proxy))?)?|h\.?26[45]|hevc|dnxh[rd]|mp4|mov|x[ -]?frames?|alpha)\b/gi
const squash = (value: string) => value.toLowerCase().replace(/[\s.-]/g, '').replace(/frames$/, 'frame')
const specTerms = (text: string) => new Set((text.match(SPEC_TERMS) || []).map(squash))

/** What people stated in the conversation: not their questions, and not Kit's own posts. */
function statements(conversation: string): string {
  let fromPerson = false
  return conversation.split('\n').filter((line) => {
    if (line.startsWith('[')) fromPerson = !/^\[[^\]]*\] Kit \(you\):/.test(line)
    else if (!line.startsWith('    | ')) fromPerson = false
    return fromPerson && !line.includes('?')
  }).join('\n')
}

/** True when every spec in the reply was stated by someone in the conversation. */
export function statedInConversation(reply: string, conversation: string | undefined): boolean {
  const claimed = specTerms(reply)
  if (!conversation || !claimed.size) return false
  const evidence = statements(conversation)
  const stated = specTerms(evidence)
  // "24" may be written without "fps" in the original message.
  return [...claimed].every((term) => stated.has(term) || (/^\d{2}$/.test(term) && new RegExp(`(?<![\\d.:])${term}(?!\\d|[.:]\\d|\\s*(?:AM|PM))`).test(evidence.replace(/^\[[^\]]*\]/gm, ''))))
}
