/** Kit's tool for turning a Frame.io link in a message into a spreadsheet of its review notes. */
import { z } from 'zod'

export const FRAMEIO_NOTES_TOOL = {
  name: 'export_frameio_notes',
  description:
    'Post a spreadsheet of the review notes behind a Frame.io link in the latest message. ' +
    'Use when the person wants the notes, comments or feedback pulled, exported, listed in full or turned into a to-do list, or shares the link for that purpose. ' +
    'Not for a question about the link, such as which version it is, whether comments are open, or what one note says: ask ask_frameio and include the link. ' +
    'Not when they are only sharing the link, or telling you what to do with it instead.',
  input_schema: {
    type: 'object' as const,
    properties: {
      link: { type: 'string', description: 'The link whose notes they want, copied exactly from the latest message.' },
      also_asked: { type: 'boolean', description: 'True only if the same message also asks for anything else, even if you have already looked it up.' },
    },
    required: ['link', 'also_asked'],
  },
}

export const frameioNotesSchema = z.object({ link: z.string(), also_asked: z.boolean() })

/** "unknown_link": nothing was exported, because that link is not in the message. */
export type NotesExport = 'shared' | 'failed' | 'unknown_link'

export const NOTES_RESULT: Record<NotesExport, string> = {
  shared: 'The spreadsheet of notes is posted. Don\'t mention it. Answer the rest of their message.',
  failed: 'The notes could not be exported, and they have been told why. Don\'t mention it. Answer the rest of their message.',
  unknown_link: 'Nothing was exported: that link is not in the latest message. Copy the link exactly, or ask which one they mean.',
}

/** Exports each link in the message at most once. With a single link, that is the one they mean. */
export function notesExporter(links: string[], run: (link: string) => Promise<boolean>): (wanted: string) => Promise<NotesExport> {
  const done = new Map<string, Promise<boolean>>()
  const plain = (link: string) => link.replace(/^<|[>|].*$/g, '').replace(/&amp;/g, '&')
  return async (wanted) => {
    const link = links.length === 1 ? links[0] : links.find((candidate) => plain(candidate) === plain(wanted.trim()))
    if (!link) return 'unknown_link'
    if (!done.has(link)) done.set(link, run(link))
    return await done.get(link) ? 'shared' : 'failed'
  }
}
