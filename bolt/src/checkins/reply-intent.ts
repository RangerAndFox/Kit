// These are whole replies, not keywords that could occur in a project question.
const SKIP_REPLY = /^(?:skip(?: (?:my |this |today's )?(?:hours|check[ -]?in)| today| please)?|please skip(?: (?:my |this )?(?:hours|check[ -]?in)| today)?|(?:i(?:'m| am) )?off(?: today)?|day off|no work(?: today)?|(?:i )?didn't work(?: today)?|(?:on )?pto(?: today)?)[.!\s]*$/i
const HOURS = /\b(?:\d+(?:\.\d+)?\s*(?:h|hr|hrs|hour|hours|m|min|mins|minute|minutes)|half\s*(?:an?\s+)?(?:hour|hr)|quarter\s*(?:of\s+an?\s+)?(?:hour|hr))\b/i
const POSITIONAL_HOURS = /^\d+(?:\.\d+)?(?:[\s,]+\d+(?:\.\d+)?)*$/

export function isExplicitCheckinSkip(text: string): boolean {
  return SKIP_REPLY.test(text.trim().replaceAll('’', "'"))
}

export function looksLikeHoursIntent(text: string): boolean {
  return HOURS.test(text)
}

export function hasCheckinReplyIntent(text: string, candidateCount: number): boolean {
  return looksLikeHoursIntent(text) || isExactCheckinReply(text, candidateCount)
}

/** "3h on …": opens with an amount in hours, so a link or the word onboarding is just what it was for. */
export function opensWithHours(text: string): boolean {
  return /^\s*(?:(?:i|log|logged|add|did|worked|spent)\s+){0,2}\d+(?:\.\d+)?\s*(?:h|hrs?|hours?)\b/i.test(text)
}

/** The whole message is a skip, or one number per suggested project. Anything else needs reading. */
export function isExactCheckinReply(text: string, candidateCount: number): boolean {
  const reply = text.trim()
  if (isExplicitCheckinSkip(reply)) return true
  if (!candidateCount || !POSITIONAL_HOURS.test(reply)) return false
  const hours = reply.split(/[\s,]+/).map(Number)
  const total = hours.reduce((sum, value) => sum + value, 0)
  return hours.length === candidateCount && total > 0 && total <= 24
}
