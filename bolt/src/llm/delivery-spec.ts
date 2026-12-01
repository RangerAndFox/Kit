export const DELIVERY_SPEC_INSTRUCTIONS = `This is a read-only question about a project's delivery requirements, not an instruction to deliver.
Check accessible project sources before answering. For Slack, use the current project channel if known; prioritize actual client instructions or a team confirmation. Cite what you verified. Do not assume the general studio default applies or treat the user's question as evidence.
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
