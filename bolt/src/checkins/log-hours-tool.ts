import { z } from 'zod'

/** Kit decides that someone is reporting hours. They still confirm on a card before anything is logged. */
export const LOG_HOURS_TOOL = {
  name: 'log_hours',
  description: 'Show this person a card with the hours they say they worked, so they can confirm it. Nothing is logged until they do. Use it only when they are telling you time THEY worked, in any wording, including a short answer to your hours check-in or to a question you asked about their hours. Never use it for the length of a video or cut, a deadline, an estimate, a plan, someone else\'s time, or a question about hours. If the amount or the project is missing and the conversation doesn\'t settle it, ask instead.',
  input_schema: {
    type: 'object' as const,
    properties: {
      report: { type: 'string', description: 'What they worked, like "tuesday: 4h on Rayfin (edit), 2h on IQ Sizzle". Keep their project names, notes and day words as they wrote them. Write amounts as numbers. Never turn a day into a calendar date or add hours they did not state.' },
      also_asked: { type: 'boolean', description: 'True only if the same message also asks for something else. Answer that next; the card follows your answer.' },
    },
    required: ['report', 'also_asked'],
  },
}

export const logHoursSchema = z.object({ report: z.string().trim().min(1).max(4000), also_asked: z.boolean() })

export const ASK_FOR_HOURS = 'I didn’t catch which project or how long. Something like “4h on Rayfin” works.'
export const HOURS_NOT_SAVED = 'Those hours didn’t save. Please send them once more.'
