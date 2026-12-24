import { extension, validateBatchUploadName, type UploadApproval, type UploadSource } from './upload-approval'

export const folderUploadsEnabled = () => process.env.FRAMEIO_FOLDER_UPLOADS_ENABLED !== 'false'
export type UploadFolder = {
  id: string; workspace_id: string; project_id: string; folder_path: string; generation: number
  manifest: Array<{ id: string; version: number }>; slack_channel_id: string | null; slack_message_ts: string | null
}
export type FolderSlot = { id: string; slack_channel_id: string | null; slack_message_ts: string | null; folder_notice_closed: boolean }
export type FolderContext = {
  folder: UploadFolder; files: UploadApproval[]; slots: FolderSlot[]
  dirty: Array<{ id: string; updated_at: string }>; legacy: UploadApproval[]
}
export type FolderName = { id: string; name: string }

/** One dated/review folder under outgoing, including its video/accessibility children. */
export function uploadFolderPath(path: string): string {
  if (!/^\/production\/\d{4}\/[^/]+\/09_outgoing\/(01_client progress|02_delivery)\/[^/]+/i.test(path)) throw new Error('Unknown outgoing folder.')
  const parts = path.toLowerCase().split('/')
  return parts.slice(0, Math.min(parts.length - 1, 7)).join('/')
}
export function folderDropboxUrl(path: string): string {
  return `https://www.dropbox.com/home${('/Ranger & Fox' + path).split('/').map(encodeURIComponent).join('/')}`
}
export type BatchRename = { prefix: string; suffix: string; find: string; replacement: string }
export const emptyBatchRename = (): BatchRename => ({ prefix: '', suffix: '', find: '', replacement: '' })
export const MAX_BATCH_RENAME_FIELD = 120
export const MAX_FOLDER_REVIEW_FILES = 500
export type RenamePart = { text: string; changed?: true }
export type RenamePreview = { rows: Array<FolderName & { original: string; parts: RenamePart[] }>; error?: string }

const leaf = (path: string) => path.slice(path.lastIndexOf('/') + 1)
const canonical = (name: string) => name.normalize('NFC').toLowerCase()
function originalName(row: UploadApproval): string {
  const observedPath = (row.source_payload as Partial<UploadSource> | null)?.name
  const observed = typeof observedPath === 'string' ? leaf(observedPath) : ''
  const stored = leaf(row.source_path)
  return canonical(observed) === canonical(stored) ? observed : stored
}

/** Plan changes only for the currently awaiting manifest, not arbitrary files on Dropbox. */
export function previewBatchRename(context: FolderContext, edit: BatchRename): RenamePreview {
  const pending = context.files.filter(f => f.state === 'awaiting').sort((a, b) => a.source_path.localeCompare(b.source_path) || a.id.localeCompare(b.id))
  if (!pending.length) return { rows: [], error: 'This folder changed. Reopen its latest card.' }
  if (pending.length > MAX_FOLDER_REVIEW_FILES) return { rows: [], error: 'Split this folder into batches of 500 files or fewer before review.' }
  if (Object.values(edit).some(value => typeof value !== 'string' || value.length > MAX_BATCH_RENAME_FIELD)) return { rows: [], error: 'Each edit must be 120 characters or fewer.' }
  let error = !edit.find && edit.replacement ? 'Enter the text to replace first.' : undefined
  const targets = new Set<string>()
  const sources = new Map(pending.map(row => [canonical(row.source_path), row.id]))
  const rows = pending.map(row => {
    const original = originalName(row)
    const ext = extension(original)
    const stem = original.slice(0, original.length - ext.length)
    const parts: RenamePart[] = []
    if (edit.prefix) parts.push({ text: edit.prefix, changed: true })
    const replace = edit.find && edit.find !== edit.replacement
    const fragments = replace ? stem.split(edit.find) : [stem]
    fragments.forEach((fragment, i) => {
      if (i > 0 && edit.replacement) parts.push({ text: edit.replacement, changed: true })
      if (fragment) parts.push({ text: fragment })
    })
    if (edit.suffix) parts.push({ text: edit.suffix, changed: true })
    if (ext) parts.push({ text: ext })
    const name = parts.map(part => part.text).join('')
    const target = canonical(row.source_path.slice(0, row.source_path.lastIndexOf('/') + 1) + name)
    const sourceOwner = sources.get(target)
    error ||= validateBatchUploadName(name, original) || undefined
    if (targets.has(target) || (sourceOwner && sourceOwner !== row.id)) {
      error ||= 'Two files would share a name, or a rename would take another file’s current name. Adjust the edits before continuing.'
    }
    targets.add(target)
    // Avoid excessive Slack formatting elements for repetitive replacements.
    return { id: row.id, original, name, parts: parts.length <= 16 ? parts : [{ text: name, changed: true as const }] }
  })
  return { rows, error }
}

export function batchFolderNames(context: FolderContext, edits: BatchRename): FolderName[] {
  const { rows, error } = previewBatchRename(context, edits)
  if (error) throw new Error(error)
  return rows.map(({ id, name }) => ({ id, name }))
}
