/**
 * Find the Frame.io project someone means by "2651", a project name, or just
 * "this project". Kit's own project records hold the exact Frame.io id; Frame.io
 * itself is searched only when no record is linked.
 */

import { studioProjectNumber } from '../project-control/project-identity'
import { createAdminClient } from '../supabase/admin'
import { normalizeFrameioNextLink } from './url'

export type FetchPage = (path: string) => Promise<unknown>

export interface KitProjectRow {
  name: string
  client: string | null
  project_code: string | null
  status: string | null
  slack_channel_id: string | null
  external_links: unknown
  external_ids?: unknown
}

export interface FrameioLookupDeps {
  fetchPage: FetchPage
  loadProjects?: (workspaceId: string) => Promise<KitProjectRow[]>
}

export type FrameioLookup =
  | { ok: true; id: string; note?: string }
  | { ok: false; error: string }

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
// Slack wraps links as <url> or <url|label>, so the id can end at > or |.
const PROVIDER_ID = new RegExp(`(?:^|/project/)(${UUID})(?=$|[/?#>|])`, 'i')
const PAGE_SIZE = 1000

async function loadWorkspaceProjects(workspaceId: string): Promise<KitProjectRow[]> {
  const db = createAdminClient()
  const rows: KitProjectRow[] = []
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await db.from('projects')
      .select('name, client, project_code, status, slack_channel_id, external_links, external_ids')
      .eq('workspace_id', workspaceId).order('id').range(from, from + PAGE_SIZE - 1)
    if (error) throw new Error(`Could not read Kit projects: ${error.message}`)
    rows.push(...(data || []))
    if (!data || data.length < PAGE_SIZE) return rows
  }
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const links = (row: KitProjectRow) => record(row.external_links)

function linkedId(row: KitProjectRow): string | null {
  const { frameio_id, frameio_project_id, frameio, frameio_url } = links(row)
  const ids = record(row.external_ids)
  for (const value of [frameio_id, frameio_project_id, ids.frameio_id, ids.frameio_project_id, frameio, frameio_url]) {
    const id = typeof value === 'string' ? value.trim().match(PROVIDER_ID)?.[1] : null
    if (id) return id.toLowerCase()
  }
  return null
}

const inChannel = (row: KitProjectRow, channelId: string) =>
  !!channelId && [row.slack_channel_id, links(row).slack_id, links(row).slack_channel_id].includes(channelId)

const words = (value: string) => value.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)
const label = (row: KitProjectRow) => [row.project_code, row.name].filter(Boolean).join(' ')
const isOpen = (row: KitProjectRow) => !['archived', 'deleted'].includes(row.status || '')

/** "#2651", "project 2651" and "2651_Microsoft" all name project 2651. */
const cleanReference = (value: string) =>
  value.trim().replace(/^(?:project|job)\b\s*(?:number\b|no\.)?\s*/i, '').replace(/^#\s*/, '')

/** Strictest reading first: exact code, number, number with a letter, then words. */
function matching<T>(items: T[], reference: string, code: (item: T) => string, text: (item: T) => string): T[] {
  const number = studioProjectNumber(reference)
  const exact = items.filter((item) => code(item).toLowerCase() === reference.toLowerCase())
  // A bare number can be one project's whole code and the start of another's.
  if (exact.length && number !== reference.toUpperCase()) return exact
  if (number) {
    const same = items.filter((item) => studioProjectNumber(code(item)) === number)
    // Words after the number ("2701 Stadium") choose between projects that share it.
    const wanted = words(reference)
    const narrowed = same.filter((item) => wanted.every((word) => words(text(item)).includes(word)))
    if (same.length) return narrowed.length ? narrowed : same
    return /[a-z]$/i.test(number) ? [] : items.filter((item) => studioProjectNumber(code(item))?.replace(/[A-Z]$/, '') === number)
  }
  const wanted = words(reference)
  return wanted.length ? items.filter((item) => wanted.every((word) => words(text(item)).includes(word))) : []
}

/** Every item of a v4 list, or as many as the page cap allows. */
export async function readFrameioList(
  start: string, fetchPage: FetchPage, maxPages: number, query = '',
): Promise<{ items: Array<Record<string, unknown>>; complete: boolean }> {
  const items: Array<Record<string, unknown>> = []
  // v4 next links carry only the cursor, so the original query is added again.
  const withQuery = (path: string) => query ? `${path}${path.includes('?') ? '&' : '?'}${query}` : path
  let path: string | null = start
  for (let page = 0; path && page < maxPages; page++) {
    const response = await fetchPage(withQuery(path)) as { data?: unknown; links?: { next?: unknown } } | null
    if (!Array.isArray(response?.data)) throw new Error('Frame.io returned an unreadable list')
    items.push(...response.data as Array<Record<string, unknown>>)
    path = response.links?.next == null ? null : normalizeFrameioNextLink(response.links.next)
  }
  return { items, complete: path === null }
}

export async function findFrameioProject(
  payload: Record<string, unknown>, projectsPath: string, deps: FrameioLookupDeps,
): Promise<FrameioLookup> {
  const raw = String(payload.project ?? payload.projectNumber ?? payload.projectId ?? '').trim()
  const direct = raw.match(PROVIDER_ID)?.[1]
  if (direct) return { ok: true, id: direct }

  const workspaceId = String(payload.workspaceId || '')
  if (!workspaceId) return { ok: false, error: 'A workspace is required to look up a project.' }
  const channelId = String(payload.channelId || '')
  const reference = cleanReference(raw)
  const all = await (deps.loadProjects || loadWorkspaceProjects)(workspaceId)
  const here = all.filter((row) => inChannel(row, channelId))

  // Artists can look up the project whose channel they are in, not the whole studio.
  const artist = payload.requesterTier === 'artist'
  let found = reference
    ? matching(artist ? here : all, reference, (row) => row.project_code || '', (row) => `${row.project_code || ''} ${row.client || ''} ${row.name}`)
    : here
  if (artist && !found.length) return { ok: false, error: 'Please ask about this project in its own Slack channel.' }
  if (!reference && !found.length) return { ok: false, error: 'This channel has no project. Give a project number or name.' }

  if (found.some(isOpen)) found = found.filter(isOpen)
  const current = found.filter((row) => here.includes(row))
  if (current.length) found = current

  const ids = new Set(found.flatMap((row) => linkedId(row) || []))
  if (ids.size > 1) {
    return { ok: false, error: `Several projects match "${raw}": ${found.filter(linkedId).slice(0, 8).map(label).join('; ')}. Which one?` }
  }
  if (ids.size === 1) {
    const unlinked = found.filter((row) => !linkedId(row)).map(label)
    return { ok: true, id: [...ids][0], ...(unlinked.length ? { note: `Also matches, but has no Frame.io project linked: ${unlinked.join('; ')}` } : {}) }
  }
  if (artist) return { ok: false, error: 'This project has no Frame.io project linked in Kit.' }

  // No linked record. Never offer a Frame.io project that belongs to another one.
  const taken = new Set(all.flatMap((row) => linkedId(row) || []))
  const listed = await readFrameioList(projectsPath, deps.fetchPage, 20)
  const name = (item: Record<string, unknown>) => String(item.name || '')
  const searchFor = reference || studioProjectNumber(found[0]?.project_code) || found[0]?.name || ''
  const remote = matching(listed.items.filter((item) => !taken.has(String(item.id).toLowerCase())), searchFor, name, name)
  if (remote.length === 1 && listed.complete) return { ok: true, id: String(remote[0].id), note: 'Found by name in Frame.io; not linked in Kit.' }
  if (remote.length) return { ok: false, error: `Possible Frame.io matches for "${searchFor}": ${remote.slice(0, 8).map(name).join('; ')}. Which one?` }
  const known = found.length ? `${label(found[0])} is in Kit but has no Frame.io project linked` : `No project matches "${raw}"`
  return { ok: false, error: `${known}${listed.complete ? ', and none was found in Frame.io' : '. Frame.io has more projects than could be checked'}.` }
}
