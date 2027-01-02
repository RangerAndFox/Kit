export const DELIVERY_SPEC_INSTRUCTIONS = `This is a read-only question about a project's delivery requirements, not an instruction to deliver.
If a teammate or client already stated the requirement in the Slack conversation above, that is your evidence: answer from the newest such message and say who said it, without searching. Otherwise check accessible project sources before answering. For Slack, use the current project channel if known; prioritize actual client instructions or a team confirmation. Cite what you verified. Do not assume the general studio default applies or treat the user's question as evidence.
If you cannot verify the requirement, say so in one short sentence and ask exactly one focused follow-up: identify the project if ambiguous, otherwise ask for the relevant client delivery notes, spec link, or deliverable. End the question with a question mark. Never list every failed lookup or invent a specification.`

const INQUIRY = /\?|\b(?:what|which|whether|how did|how (?:do|should) we|should (?:i|we)|do (?:i|we) need|can you (?:check|find|figure out|confirm|tell))\b/i

export function isDeliverySpecQuestion(text: string): boolean {
  const subject = /\b(?:deliver(?:y|ables?|ed)?|exports?|broadcast|specs?|x[ -]?frames?|alpha(?: frames?)?|frame rate|codec)\b/i
  const requirement = /\b(?:specs?|require(?:d|ments?)?|instruct(?:ed|ions?)|expect(?:ed|ations?)?|asked (?:us|you)|(?:want|wanted) (?:us |you )?to|with or without|include|format|codec|resolution|frame rate|x[ -]?frames?|alpha frames?)\b/i
  return subject.test(text) && requirement.test(text) && INQUIRY.test(text)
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

/** Doubtful or negated wording can't be matched to a claim by its words alone. */
const UNSURE = /\b(?:no|not|never|without|instead|maybe|probably|might|i think|guess|tbd|unless|if)\b|n['’]t\b/i
const SPEC_WORDS = /\b(?:prores|hq|xq|lt|proxy|hevc|dnxh[rd]|mp4|mov|mxf|uhd|hd|hdr|sdr|srgb|interlaced|progressive|stereo|mono|surround|lkfs|lufs|db(?:fs|tp)?|rec|[km]bps|khz|bit|aac|wav|pcm|square|vertical|horizontal|portrait|landscape|captions?|subtitles?|slate|textless)\b/g
const NUMBERS = /\d+(?:[.:x]\d+)*[a-z]*/g
const RATES = /\b(\d{2}(?:\.\d{1,3})?)fps\b|\bframe ?rate\W+(?:(?:is|was|of|at|to|should be)\W+)*(\d{2}(?:\.\d{1,3})?)(?![\d.:]*\d)|\b(23\.9\d{1,2}|29\.97|59\.94)\b/g

/** "24 fps" and "1920 x 1080" as single words, in lower case. */
const tidy = (text: string) => text.toLowerCase().replace(/×/g, 'x')
  .replace(/(\d)\s*(?:fps|frames per second)\b/g, '$1fps').replace(/(\d)\s*x\s*(?=\d)/g, '$1x').replace(/(\d)\s+([kpi])\b/g, '$1$2')
const numbers = (text: string) => (text.match(NUMBERS) || []).map((value) => value.replace(/fps$/, ''))
const specWords = (text: string): string[] => text.match(SPEC_WORDS) || []
const rates = (text: string) => [...text.matchAll(RATES)].map((match) => match[1] || match[2] || match[3])

/** What people plainly stated, one entry per message: no questions, apps, filenames or Kit posts. */
function statements(conversation: string): string[] {
  return conversation.split(/\n(?! {4}\| )/).flatMap((message) => {
    const body = message.match(/^\[[^\]]*\] (?!Kit \(you\):|App ")[^:\n]+: ([\s\S]*)$/)?.[1].replace(/ ?\[files: [^\n]*/g, '')
    return body && !INQUIRY.test(body) && !UNSURE.test(body) ? [tidy(body)] : []
  })
}

/**
 * True when people in the conversation stated everything the reply specifies.
 * One unmatched number or format makes it false, and the normal checks apply.
 */
export function statedInConversation(reply: string, conversation: string | undefined): boolean {
  const claim = tidy(reply
    .replace(/<[^>]*>/g, ' ')
    .replace(/\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? \d{1,2}(?:st|nd|rd|th)?\b|\b\d{1,2}:\d{2}\s*[ap]m\b/gi, ' '))
  // Whether a frame or channel is wanted is a yes or no, which word matching can't confirm.
  if (!conversation || /\b(?:x[ -]?frames?|alpha)\b/.test(claim)) return false
  const claimed = [...numbers(claim), ...specWords(claim)]
  if (!claimed.length) return false
  const said = statements(conversation)
  const stated = new Set(said.flatMap((body) => [...numbers(body), ...specWords(body)]))
  // People change their minds, so only the newest stated frame rate counts.
  const newestRates = said.map(rates).filter((found) => found.length).at(-1) || []
  return claimed.every((term) => stated.has(term)) && rates(claim).every((rate) => newestRates.includes(rate))
}
