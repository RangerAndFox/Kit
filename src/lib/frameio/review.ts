/** Read-only view of a Frame.io project's files, statuses and comments (v4). */

import { readFrameioList, type FetchPage } from './project-lookup'

type Item = Record<string, unknown>

export interface ReviewFile {
  fileId?: string
  name: string
  folder: string
  status: string
  uploadedAt: string
  url?: string
}

const MAX_FOLDERS = 40
const PAGES_PER_FOLDER = 5
const PARALLEL = 5

const object = (value: unknown): Item => value && typeof value === 'object' ? value as Item : {}

/** v4 keeps review status in a select field, returned only with include=metadata. */
function reviewStatus(...sources: Item[]): string {
  for (const source of sources) {
    const fields = Array.isArray(source.metadata) ? source.metadata as Item[] : []
    const value = fields.find((field) => /^status$/i.test(String(field.field_definition_name)))?.value
    const name = Array.isArray(value) ? object(value[0]).display_name : null
    if (name) return String(name)
  }
  return 'No status'
}

function toFile(item: Item, folder: string): ReviewFile {
  // A version stack is one cut; its head version is the current file.
  const head = item.type === 'version_stack' ? object(item.head_version) : item
  return {
    ...(head.id ? { fileId: String(head.id) } : {}),
    name: String(head.name || item.name || 'Untitled'),
    folder,
    status: reviewStatus(head, item),
    uploadedAt: String(head.created_at || item.created_at || ''),
    ...(item.view_url ? { url: String(item.view_url) } : {}),
  }
}

/** All files in the project, newest first. `complete` is false when a cap was hit. */
export async function listReviewFiles(
  account: string, rootFolderId: string, fetchPage: FetchPage,
): Promise<{ files: ReviewFile[]; complete: boolean }> {
  const files: ReviewFile[] = []
  let queue = [{ id: rootFolderId, path: '' }]
  let opened = 0
  let complete = true
  while (queue.length && opened < MAX_FOLDERS) {
    const batch = queue.slice(0, Math.min(PARALLEL, MAX_FOLDERS - opened))
    queue = queue.slice(batch.length)
    opened += batch.length
    const pages = await Promise.all(batch.map((folder) =>
      readFrameioList(`/accounts/${account}/folders/${folder.id}/children`, fetchPage, PAGES_PER_FOLDER, 'include=metadata')))
    pages.forEach((page, index) => {
      if (!page.complete) complete = false
      for (const item of page.items) {
        if (item.type === 'folder') queue.push({ id: String(item.id), path: [batch[index].path, item.name].filter(Boolean).join('/') })
        else files.push(toFile(item, batch[index].path))
      }
    })
  }
  files.sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt))
  return { files, complete: complete && !queue.length }
}

export function countByStatus(files: ReviewFile[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const file of files) counts[file.status] = (counts[file.status] || 0) + 1
  return counts
}

export async function readComments(account: string, fileId: string, fetchPage: FetchPage) {
  const { items, complete } = await readFrameioList(`/accounts/${account}/files/${fileId}/comments`, fetchPage, 20, 'include=owner')
  const comments = items.map((comment) => ({
    id: comment.id,
    text: comment.text,
    author: String(object(comment.owner).name || 'Unknown'),
    timestamp: comment.timestamp,
    createdAt: String(comment.created_at || ''),
    hasAnnotation: !!comment.annotation,
    completed: !!comment.completed_at,
  })).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  return { comments, complete }
}
