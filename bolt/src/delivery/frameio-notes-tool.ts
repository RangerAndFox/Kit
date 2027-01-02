/** Kit's tool for turning the Frame.io link in a message into a spreadsheet of its review notes. */
import { z } from 'zod'

export const FRAMEIO_NOTES_TOOL = {
  name: 'export_frameio_notes',
  description:
    'Post a spreadsheet of the review notes behind the Frame.io link in the latest message. ' +
    'Use when the person wants the notes, comments or feedback pulled, exported, listed in full or turned into a to-do list, or shares the link for that purpose. ' +
    'Not for a question about the link, such as which version it is, whether comments are open, or what one note says: ask ask_frameio and include the link. ' +
    'Not when they are only sharing the link, or telling you what to do with it instead.',
  input_schema: {
    type: 'object' as const,
    properties: {
      also_asked: { type: 'boolean', description: 'True only if the same message also asks for something else you still need to answer.' },
    },
    required: ['also_asked'],
  },
}

export const frameioNotesSchema = z.object({ also_asked: z.boolean() })
