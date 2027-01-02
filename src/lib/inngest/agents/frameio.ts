/**
 * Frame.io Agent — Review & Approval Expert (v4 API)
 *
 * Migrated from v2 to v4. Key changes:
 *   - Base URL: /v4 instead of /v2
 *   - "teams" → "workspaces", "assets" → "files/folders"
 *   - All paths include account_id prefix
 *   - Responses wrapped in { data: ... }
 *   - Request bodies use { data: { ... } }
 *   - Projects created under workspaces, not teams
 *   - Folders created under parent folders
 */

import { withRetry } from '@/lib/provisioner/retry'
import { frameioHeaders } from '@/lib/frameio/auth'
import { findFrameioProject, readFrameioList } from '@/lib/frameio/project-lookup'
import { detectFrameIoLink, resolveLinkedFile } from '@/lib/frameio/client'
import { countByStatus, listReviewFiles, readComments, type ReviewFile } from '@/lib/frameio/review'
import { normalizeFrameioNextLink, FRAMEIO_API_BASE, frameioProjectUrl } from '@/lib/frameio/url'
import folderStructure from '@/lib/provisioner/folder-structure.json'
import { deriveFrameioBusinessLabel } from '@/lib/provisioner/identifiers'
import type { AgentDefinition, AgentResult } from './types'

const FRAMEIO_API = FRAMEIO_API_BASE

function getAccountId(): string {
  const id = process.env.FRAMEIO_ACCOUNT_ID
  if (!id) throw new Error('FRAMEIO_ACCOUNT_ID is required')
  return id
}

function getWorkspaceId(): string {
  const id = process.env.FRAMEIO_WORKSPACE_ID
  if (!id) throw new Error('FRAMEIO_WORKSPACE_ID is required')
  return id
}

async function frameGet(path: string): Promise<any> {
  return withRetry(async () => {
    const hdrs = await frameioHeaders()
    return fetch(`${FRAMEIO_API}${path}`, {
      headers: hdrs,
      signal: AbortSignal.timeout(15_000),
    }).then(async (r) => {
      if (!r.ok) throw new Error(`${r.status}: ${await r.text()}`)
      return r.json()
    })
  })
}

async function framePost(path: string, body: Record<string, unknown>): Promise<any> {
  return withRetry(async () => {
    const hdrs = await frameioHeaders()
    return fetch(`${FRAMEIO_API}${path}`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    }).then(async (r) => {
      if (!r.ok) throw new Error(`${r.status}: ${await r.text()}`)
      return r.json()
    })
  })
}

/**
 * Single-attempt POST — for non-idempotent creates where a retried timeout
 * whose first attempt actually landed would duplicate the resource (e.g.
 * project creation: two "2628_Crunchyroll_Expo" projects).
 */
async function framePostOnce(path: string, body: Record<string, unknown>): Promise<any> {
  const hdrs = await frameioHeaders()
  const r = await fetch(`${FRAMEIO_API}${path}`, {
    method: 'POST',
    headers: hdrs,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  })
  if (!r.ok) throw new Error(`${r.status}: ${await r.text()}`)
  return r.json()
}

/**
 * PATCH — idempotent, so it keeps `withRetry` (unlike the non-idempotent create).
 * Used to rename an existing project when a Kit project is updated.
 */
async function framePatch(path: string, body: Record<string, unknown>): Promise<any> {
  return withRetry(async () => {
    const hdrs = await frameioHeaders()
    return fetch(`${FRAMEIO_API}${path}`, {
      method: 'PATCH',
      headers: hdrs,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    }).then(async (r) => {
      if (!r.ok) throw new Error(`${r.status}: ${await r.text()}`)
      return r.json()
    })
  })
}

type FrameioDeleteOptions = {
  fetchImpl?: typeof fetch
  maxAttempts?: number
  baseDelayMs?: number
}

export interface FrameioProjectInfo {
  id: string
  name: string
  status: string
  viewUrl: string
}

export async function getFrameioProjectInfo(projectId: string, fetchImpl: typeof fetch = fetch): Promise<FrameioProjectInfo | null> {
  const acct = getAccountId()
  const response = await fetchImpl(`${FRAMEIO_API}/accounts/${acct}/projects/${encodeURIComponent(projectId)}`, {
    headers: await frameioHeaders(),
    signal: AbortSignal.timeout(15_000),
  })
  if (response.status === 404 || response.status === 410) return null
  if (!response.ok) throw new Error(`Frame.io GET project ${projectId}: ${response.status}: ${await response.text()}`)
  const payload = await response.json().catch(() => null)
  const project = payload?.data || payload
  if (!project?.id) throw new Error(`Frame.io GET project ${projectId} returned no project data`)
  return {
    id: String(project.id),
    name: String(project.name || projectId),
    status: String(project.status || 'present'),
    viewUrl: String(project.view_url || frameioProjectUrl(projectId)),
  }
}

export async function verifyFrameioProjectDeleted(projectId: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  const project = await getFrameioProjectInfo(projectId, fetchImpl)
  if (!project || ['deleted', 'trashed'].includes(project.status.toLowerCase())) return
  throw new Error(`Frame.io project ${projectId} still exists with status ${project.status}`)
}

/**
 * Delete an exact Frame.io v4 project id and prove that it is gone.
 *
 * Frame.io currently returns two materially different 404s for this flow:
 *   - the project GET returns 404 because the project is absent (success);
 *   - the documented DELETE route itself returns a router-level 404 while the
 *     project remains active (failure).
 *
 * Treating every DELETE 404 as "already clean" caused false-success deletion
 * audits. The authoritative success signal is now a follow-up project GET.
 */
export async function deleteFrameioProject(projectId: string, options: FrameioDeleteOptions = {}): Promise<void> {
  if (!projectId) return
  const acct = getAccountId()
  const ws = getWorkspaceId()
  const fetchImpl = options.fetchImpl || fetch
  await withRetry(async () => {
    const headers = await frameioHeaders()
    const response = await fetchImpl(
      `${FRAMEIO_API}/accounts/${acct}/workspaces/${ws}/projects/${encodeURIComponent(projectId)}`,
      {
        method: 'DELETE',
        headers,
        signal: AbortSignal.timeout(15_000),
      },
    )
    if (!response.ok && response.status !== 404) {
      throw new Error(`Frame.io DELETE project ${projectId}: ${response.status}: ${await response.text()}`)
    }

    const project = await getFrameioProjectInfo(projectId, fetchImpl)
    if (!project || ['deleted', 'trashed'].includes(project.status.toLowerCase())) return
    const deleteDetail = response.status === 404 ? ` DELETE route returned 404: ${await response.text()}` : ''
    throw new Error(`Frame.io project ${projectId} still exists with status ${project.status} after deletion.${deleteDetail}`)
  }, {
    maxAttempts: options.maxAttempts ?? 2,
    baseDelayMs: options.baseDelayMs ?? 750,
    maxDelayMs: 2_000,
  })
}

/**
 * Stable Kit-identity marker embedded in the Frame.io project label. Business
 * fields (number/client/name) are NOT an identity — intentional Kit duplicates
 * share them — so reconciliation keys on this marker (the canonical Kit UUID).
 */
export function frameioKitMarker(kitProjectId: string): string {
  return `[kit:${kitProjectId}]`
}

/**
 * Visible Frame.io names must contain business information only.  Kit may use a
 * marker briefly while a create is still uncommitted, but a separate durable
 * step removes it by exact provider id before provisioning is complete.
 */
export function stripFrameioKitMarker(name: string): string {
  return String(name || '').replace(/\s+\[kit:[^\]]+\]\s*$/, '').trim()
}

function markerInFrameioName(name: string): string | null {
  return String(name || '').match(/\[kit:([^\]]+)\]\s*$/)?.[1] || null
}

/**
 * The terminal result for a Kit-marker collision (2+ Frame.io projects carry the
 * same marker). Reconciling by guessing would mutate an arbitrary project, so
 * both provision and rename refuse permanently. One builder so the error code and
 * shape can't drift between the two call sites.
 */
function frameioAmbiguousMarkerError(
  action: 'provision' | 'rename',
  matches: Array<{ id: string }>,
): AgentResult {
  return {
    agent: 'frameio',
    action,
    success: false,
    terminal: true,
    error: `ambiguous_frameio_projects: ${matches.map((m) => m.id).join(',')} share kit marker`,
  }
}

/**
 * Extract a recognizable project array from a v4 list response, or null when the
 * payload is NOT a list Kit can trust (a bare array or `{ data: [...] }` are the
 * only accepted shapes). Returning null is a deliberate fail-closed signal — a
 * malformed page must never be read as "zero projects" and green-light a create.
 */
function extractProjectList(resp: unknown): Array<Record<string, unknown>> | null {
  if (Array.isArray(resp)) return resp as Array<Record<string, unknown>>
  if (resp && typeof resp === 'object' && Array.isArray((resp as { data?: unknown }).data)) {
    return (resp as { data: Array<Record<string, unknown>> }).data
  }
  return null
}

/** Page cap; more than this many project pages in one workspace is anomalous. */
const FRAMEIO_PROJECT_PAGE_CAP = 50

/**
 * Reconcile by the embedded Kit UUID marker within the workspace, enumerating
 * EVERY page before concluding. Returns ALL matches so the caller can treat
 * 0 / 1 / multiple explicitly (0 = absence PROVEN → create; 1 = reuse; ≥2 = an
 * actionable ambiguity, never silently picked).
 *
 * Fails closed (throws) rather than under-reporting when the listing cannot be
 * fully + unambiguously enumerated, so absence is never concluded — and a
 * duplicate never created — off an incompletely-read list:
 *   - a page payload that is not a recognizable project array (list ambiguity);
 *   - more pages indicated but not safely followable: a malformed `links.next`,
 *     a next link to a different host, a pagination cycle, or the page cap hit
 *     while a next link still remains (pagination ambiguity).
 *
 * `fetchPage` is injected (defaults to the real `frameGet`) so the pagination /
 * fail-closed behavior is unit-tested without the network.
 */
export async function findFrameioProjectsByKitId(
  acct: string,
  ws: string,
  kitProjectId: string,
  fetchPage: (path: string) => Promise<unknown> = frameGet,
): Promise<Array<{ id: string; rootFolderId?: string }>> {
  if (!kitProjectId) return []
  const marker = frameioKitMarker(kitProjectId)
  const matches: Array<{ id: string; rootFolderId?: string }> = []

  let path: string | null = `/accounts/${acct}/workspaces/${ws}/projects`
  let budget = FRAMEIO_PROJECT_PAGE_CAP
  const visited = new Set<string>()

  while (path) {
    if (budget-- <= 0) {
      throw new Error('frameio_pagination_ambiguous: project page cap reached before list end')
    }
    if (visited.has(path)) {
      throw new Error('frameio_pagination_ambiguous: pagination cycle detected')
    }
    visited.add(path)

    const resp = await fetchPage(path)
    const projects = extractProjectList(resp)
    if (projects === null) {
      throw new Error('frameio_list_ambiguous: unrecognized projects list payload')
    }
    for (const p of projects) {
      if (String(p?.name || '').includes(marker)) {
        matches.push({
          id: String(p.id),
          rootFolderId: (p.root_folder_id || p.root_asset_id) as string | undefined,
        })
      }
    }

    // v4 list responses carry links.next (absolute URL or relative path) when
    // there are more pages; its ABSENCE is the normal terminal signal. A present
    // but unusable next link is pagination ambiguity → fail closed.
    const next: unknown = (resp as { links?: { next?: unknown; next_page?: unknown } })?.links?.next
      ?? (resp as { links?: { next?: unknown; next_page?: unknown } })?.links?.next_page
    if (next == null) {
      path = null
      continue
    }
    // Canonicalize to a base-relative rooted path (strips a leading "/v4" so
    // frameGet does not re-prepend it → the /v4/v4 404). Fails closed on
    // malformed / cross-host links, preserving the reconcile's no-partial-read
    // guarantee.
    path = normalizeFrameioNextLink(next)
  }

  return matches
}

/** Existing child folders (name → id) under a parent, for find-or-create. */
async function existingChildFolders(acct: string, parentId: string): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  try {
    const resp = await frameGet(`/accounts/${acct}/folders/${parentId}/children`)
    const children = (resp.data || resp || []) as Array<Record<string, unknown>>
    for (const c of children) {
      const t = c?.type || c?.resource_type
      if ((t === 'folder' || t === undefined) && c?.name && c?.id) out.set(String(c.name), String(c.id))
    }
  } catch {
    /* treat as none */
  }
  return out
}

/** Find-or-create a single child folder by name; returns its id (or undefined). */
async function findOrCreateChildFolder(
  acct: string,
  parentId: string,
  name: string,
  existing?: Map<string, string>,
): Promise<string | undefined> {
  const known = existing ?? (await existingChildFolders(acct, parentId))
  const hit = known.get(name)
  if (hit) return hit
  const resp = await framePost(`/accounts/${acct}/folders/${parentId}/folders`, { data: { name } })
  const created = resp.data || resp
  return created?.id
}

/**
 * Recursively mirror a Frame.io folder tree, structure only.
 * Walks every folder under `sourceFolderId` and creates an equivalent under
 * `destFolderId` in the new project. Files, comments, and shares are not
 * copied — just the folder names + hierarchy.
 *
 * Bounded by MAX_DEPTH so a pathological template can't run away.
 */
const MAX_TEMPLATE_DEPTH = 8

export async function copyFrameioFolderTree(
  acct: string,
  sourceFolderId: string,
  destFolderId: string,
  depth: number,
): Promise<{ created: number; total: number }> {
  if (depth > MAX_TEMPLATE_DEPTH) return { created: 0, total: 0 }

  const childrenResp = await frameGet(`/accounts/${acct}/folders/${sourceFolderId}/children`)
  const children = childrenResp.data || childrenResp.items || childrenResp || []
  const folderChildren = (Array.isArray(children) ? children : []).filter((c: any) => {
    const t = c.type || c.resource_type
    return t === 'folder'
  })

  let created = 0
  let total = folderChildren.length

  // Find-or-create each destination child (resume-safe: a re-run reuses folders a
  // prior attempt created and recurses INTO the existing folder rather than
  // duplicating it).
  const destExisting = await existingChildFolders(acct, destFolderId)
  for (const child of folderChildren) {
    try {
      const preexisting = destExisting.has(child.name)
      const newFolderId = await findOrCreateChildFolder(acct, destFolderId, child.name, destExisting)
      if (!preexisting) created++

      if (newFolderId) {
        const sub = await copyFrameioFolderTree(acct, child.id, newFolderId, depth + 1)
        created += sub.created
        total += sub.total
      }
    } catch (err: any) {
      console.warn(`[frameio] could not copy folder "${child.name}":`, err.message)
    }
  }

  return { created, total }
}

// ─── Action Handlers ───────────────────────────────────────

async function provision(payload: Record<string, unknown>): Promise<AgentResult> {
  // Accept `client` or `clientName` — modal flow sends both, NL specialists vary.
  const client = (payload.client as string) || (payload.clientName as string) || ''
  const projectName = (payload.projectName as string) || ''
  const projectNumber = (payload.projectNumber as string) || ''

  // Business label + embedded Kit UUID marker. The marker (not the business
  // fields, which intentional duplicates share) is the reconciliation identity.
  const kitProjectId = (payload.projectId as string) || ''
  const businessLabel = deriveFrameioBusinessLabel(projectNumber, client, projectName)
  const projectLabel = kitProjectId ? `${businessLabel} ${frameioKitMarker(kitProjectId)}` : businessLabel

  if (!businessLabel) {
    return {
      agent: 'frameio',
      action: 'provision',
      success: false,
      error: 'Frame.io provision needs at least one of projectNumber, client, projectName',
    }
  }

  try {
    const acct = getAccountId()
    const ws = getWorkspaceId()

    // Reconcile FIRST by the Kit UUID marker. Treat 0 / 1 / multiple explicitly:
    //   1 → reuse; 0 → create (absence proven); ≥2 → actionable ambiguity, fail
    //   closed as a TERMINAL step (never silently pick one).
    let project: { id: string; root_folder_id?: string; root_asset_id?: string }
    const matches = kitProjectId ? await findFrameioProjectsByKitId(acct, ws, kitProjectId) : []
    if (matches.length > 1) {
      return frameioAmbiguousMarkerError('provision', matches)
    }
    if (matches.length === 1) {
      project = { id: matches[0].id, root_folder_id: matches[0].rootFolderId }
    } else {
      // v4: POST /v4/accounts/{account_id}/workspaces/{workspace_id}/projects
      // Single attempt — a retried timeout that actually landed would create a
      // second project; the marker lets the next resume reconcile it instead.
      const resp = await framePostOnce(`/accounts/${acct}/workspaces/${ws}/projects`, {
        data: { name: projectLabel },
      })
      project = resp.data || resp
    }

    // Determine the project's root folder ID. v4 sometimes returns it on the
    // create response (root_folder_id or root_asset_id); when it doesn't, fetch
    // the project detail to get it.
    let parentId: string | undefined = project.root_folder_id || project.root_asset_id

    if (!parentId) {
      const projDetail = await frameGet(`/accounts/${acct}/projects/${project.id}`)
      const projData = projDetail.data || projDetail
      parentId = projData.root_folder_id || projData.root_asset_id
    }

    if (!parentId) throw new Error('Could not determine project root folder ID')

    // If a template project is configured, mirror its folder structure
    // (recursively, folders only — files/comments are not duplicated).
    // Falls back to folder-structure.json frameio list when env var is unset.
    const templateProjectId = process.env.FRAMEIO_TEMPLATE_PROJECT_ID
    let foldersCreated = 0
    let foldersTotal = 0
    let mode: 'template' | 'static' = 'static'

    if (templateProjectId) {
      mode = 'template'
      try {
        const tmplResp = await frameGet(`/accounts/${acct}/projects/${templateProjectId}`)
        const tmpl = tmplResp.data || tmplResp
        const tmplRootId: string | undefined = tmpl.root_folder_id || tmpl.root_asset_id
        if (!tmplRootId) {
          throw new Error('template project has no root_folder_id')
        }
        const result = await copyFrameioFolderTree(acct, tmplRootId, parentId, 0)
        foldersCreated = result.created
        foldersTotal = result.total
      } catch (err: any) {
        console.error('[frameio] template folder mirror failed:', err.message)
        // Fall through to static fallback
        mode = 'static'
      }
    }

    if (mode === 'static') {
      const folders = folderStructure.frameio || []
      foldersTotal = folders.length
      // Find-or-create each root folder (resume-safe: a reused/resumed project
      // keeps the folders a prior attempt created; only missing ones are made).
      const existing = await existingChildFolders(acct, parentId)
      const toCreate = folders.filter((name: string) => !existing.has(name))
      const results = await Promise.allSettled(
        toCreate.map((name: string) => findOrCreateChildFolder(acct, parentId, name, existing)),
      )
      foldersCreated = results.filter((r) => r.status === 'fulfilled').length
    }

    return {
      agent: 'frameio',
      action: 'provision',
      success: true,
      url: frameioProjectUrl(project.id),
      id: project.id,
      message: `Created Frame.io project "${businessLabel}" with ${foldersCreated}/${foldersTotal} folders (${mode})`,
      data: { rootFolderId: parentId, foldersCreated, foldersTotal, mode, businessLabel },
    }
  } catch (err: any) {
    return { agent: 'frameio', action: 'provision', success: false, error: err.message }
  }
}

/**
 * Remove the transient reconciliation marker after the durable provisioning
 * ledger has stored the exact Frame.io project id.  The ownership check fails
 * closed if that provider object carries a marker for a different Kit project.
 */
async function finalizeName(payload: Record<string, unknown>): Promise<AgentResult> {
  try {
    const frameioProjectId = String(payload.frameioProjectId || '')
    const kitProjectId = String(payload.projectId || '')
    const businessLabel = deriveFrameioBusinessLabel(
      String(payload.projectNumber || ''),
      String(payload.client || payload.clientName || ''),
      String(payload.projectName || ''),
    )
    if (!frameioProjectId || !kitProjectId || !businessLabel) {
      return {
        agent: 'frameio', action: 'finalize_name', success: false,
        error: 'Frame.io name finalization needs frameioProjectId, projectId, and a business label',
      }
    }

    const current = await getFrameioProjectInfo(frameioProjectId)
    if (!current) {
      return { agent: 'frameio', action: 'finalize_name', success: false, terminal: true, error: `Frame.io project ${frameioProjectId} no longer exists` }
    }
    const owner = markerInFrameioName(current.name)
    if (owner && owner !== kitProjectId) {
      return {
        agent: 'frameio', action: 'finalize_name', success: false, terminal: true,
        error: `Frame.io project ${frameioProjectId} belongs to a different Kit project; name was not changed`,
      }
    }
    if (current.name !== businessLabel) {
      await framePatch(`/accounts/${getAccountId()}/projects/${frameioProjectId}`, { data: { name: businessLabel } })
    }
    return {
      agent: 'frameio', action: 'finalize_name', success: true,
      message: `Finalized Frame.io project name as "${businessLabel}"`,
      data: { name: businessLabel },
    }
  } catch (err: unknown) {
    return { agent: 'frameio', action: 'finalize_name', success: false, error: err instanceof Error ? err.message : String(err) }
  }
}

async function rename(payload: Record<string, unknown>): Promise<AgentResult> {
  try {
    const client = (payload.client as string) || (payload.clientName as string) || ''
    const projectName = (payload.projectName as string) || ''
    const projectNumber = (payload.projectNumber as string) || ''
    const kitProjectId = (payload.projectId as string) || ''
    if (!kitProjectId) {
      return { agent: 'frameio', action: 'rename', success: false, terminal: true, error: 'rename needs projectId (Kit id) to reconcile the Frame.io project' }
    }
    const businessLabel = deriveFrameioBusinessLabel(projectNumber, client, projectName)
    if (!businessLabel) {
      return { agent: 'frameio', action: 'rename', success: false, error: 'Frame.io rename needs at least one of projectNumber, client, projectName' }
    }
    const acct = getAccountId()
    const ws = getWorkspaceId()
    // Normal path: use the exact provider id Kit persisted at creation/sync.
    // Legacy fallback: older projects can still be found by their visible marker
    // once, then the clean rename permanently removes it.
    let projectId = String(payload.frameioProjectId || '')
    if (projectId) {
      const current = await getFrameioProjectInfo(projectId)
      if (!current) {
        return { agent: 'frameio', action: 'rename', success: false, terminal: true, error: `Frame.io project ${projectId} no longer exists` }
      }
      const owner = markerInFrameioName(current.name)
      if (owner && owner !== kitProjectId) {
        return { agent: 'frameio', action: 'rename', success: false, terminal: true, error: `Frame.io project ${projectId} belongs to a different Kit project; name was not changed` }
      }
    } else {
      const matches = await findFrameioProjectsByKitId(acct, ws, kitProjectId)
      if (matches.length === 0) {
        return { agent: 'frameio', action: 'rename', success: false, terminal: true, error: `No stored Frame.io id or legacy Kit marker was found for ${kitProjectId}; nothing to rename` }
      }
      if (matches.length > 1) return frameioAmbiguousMarkerError('rename', matches)
      projectId = matches[0].id
    }
    const newLabel = businessLabel
    const resp = await framePatch(`/accounts/${acct}/projects/${projectId}`, { data: { name: newLabel } })
    const project = resp.data || resp
    return {
      agent: 'frameio',
      action: 'rename',
      success: true,
      url: frameioProjectUrl(projectId),
      id: projectId,
      message: `Renamed Frame.io project to "${newLabel}"`,
      data: { name: project?.name || newLabel },
    }
  } catch (err: any) {
    return { agent: 'frameio', action: 'rename', success: false, error: err.message }
  }
}

const fail = (action: string, error: string): AgentResult => ({ agent: 'frameio', action, success: false, error })

/** The Frame.io project named by id, studio number, name or the current channel. */
async function openProject(payload: Record<string, unknown>) {
  const acct = getAccountId()
  const found = await findFrameioProject(payload, `/accounts/${acct}/workspaces/${getWorkspaceId()}/projects`, { fetchPage: frameGet })
  if (!found.ok) return found
  const resp = await frameGet(`/accounts/${acct}/projects/${found.id}`)
  const project = resp.data || resp
  return {
    ok: true as const,
    acct,
    note: found.note,
    url: frameioProjectUrl(project.id),
    id: String(project.id),
    name: stripFrameioKitMarker(project.name),
    rootFolderId: String(project.root_folder_id || project.root_asset_id),
    createdAt: project.created_at,
  }
}

const MAX_LISTED = 25

async function getComments(payload: Record<string, unknown>): Promise<AgentResult> {
  const action = 'get_comments'
  try {
    let fileId = String(payload.fileId || payload.assetId || '')
    let file: ReviewFile | undefined
    let projectName: string | undefined
    let linkedName: string | undefined
    const link = String(payload.link || '')
    if (!fileId && link && !detectFrameIoLink(link)) {
      // Not a file or review. A project link names the project; otherwise use what else was given.
      if (/frame\.io\/project\//i.test(link)) payload = { ...payload, project: link }
      else if (!payload.project) return fail(action, 'That link isn’t a Frame.io file, review or project link.')
    } else if (!fileId && link) {
      const linked = await resolveLinkedFile(link)
      fileId = linked.id
      linkedName = linked.name
    }
    if (!fileId) {
      const project = await openProject(payload)
      if (!project.ok) return fail(action, project.error)
      projectName = project.name
      const wanted = String(payload.fileName || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
      const { files, complete } = await listReviewFiles(project.acct, project.rootFolderId, frameGet)
      file = files.find((item) => item.fileId && wanted.every((word) => item.name.toLowerCase().includes(word)))
      if (!file?.fileId) {
        return fail(action, `${wanted.length ? `No file named "${payload.fileName}"` : 'No files'} in ${project.name}${complete ? '' : ' among the files that could be checked'}.`)
      }
      fileId = file.fileId
    }
    const { comments, complete } = await readComments(getAccountId(), fileId, frameGet)
    return {
      agent: 'frameio',
      action,
      success: true,
      ...(file?.url ? { url: file.url } : {}),
      message: `${complete ? '' : 'At least '}${comments.length} comments on ${file?.name || linkedName || 'file'}`,
      data: {
        fileId, file, fileName: file?.name || linkedName, projectName, total: comments.length, complete,
        open: comments.filter((comment) => !comment.completed).length,
        comments: comments.slice(0, MAX_LISTED),
      },
    }
  } catch (err: any) {
    return fail(action, err.message)
  }
}

async function getProject(payload: Record<string, unknown>): Promise<AgentResult> {
  const action = 'get_project'
  try {
    const project = await openProject(payload)
    if (!project.ok) return fail(action, project.error)
    const { id, name, rootFolderId, createdAt, note, url } = project
    return { agent: 'frameio', action, success: true, url, message: `Project: ${name}`, data: { id, name, rootFolderId, createdAt, note } }
  } catch (err: any) {
    return fail(action, err.message)
  }
}

async function listAssets(payload: Record<string, unknown>): Promise<AgentResult> {
  const action = 'list_assets'
  try {
    let folderId = String(payload.folderId || payload.parentId || '')
    if (!folderId) {
      const project = await openProject(payload)
      if (!project.ok) return fail(action, project.error)
      folderId = project.rootFolderId
    }
    const { items, complete } = await readFrameioList(`/accounts/${getAccountId()}/folders/${folderId}/children`, frameGet, 5)
    return {
      agent: 'frameio',
      action,
      success: true,
      message: `${complete ? '' : 'At least '}${items.length} items found`,
      data: { assets: items.map((item) => ({ id: item.id, name: item.name, type: item.type, createdAt: item.created_at, url: item.view_url })) },
    }
  } catch (err: any) {
    return fail(action, err.message)
  }
}

async function getReviewStatus(payload: Record<string, unknown>): Promise<AgentResult> {
  const action = 'get_review_status'
  try {
    const project = await openProject(payload)
    if (!project.ok) return fail(action, project.error)
    const { files, complete } = await listReviewFiles(project.acct, project.rootFolderId, frameGet)
    return {
      agent: 'frameio',
      action,
      success: true,
      url: project.url,
      message: `${project.name}: ${complete ? '' : 'at least '}${files.length} files`,
      data: {
        projectId: project.id, projectName: project.name, note: project.note,
        totalFiles: files.length, complete, byStatus: countByStatus(files), newestFiles: files.slice(0, 10),
      },
    }
  } catch (err: any) {
    return fail(action, err.message)
  }
}

// ─── Agent Definition ──────────────────────────────────────

export const frameioAgent: AgentDefinition = {
  id: 'frameio',
  name: 'Frame.io Agent',
  domain: 'Frame.io',
  expertise:
    'Video review and approval workflows, client feedback, frame-accurate comments, asset versions, and review status tracking. Finds a project by its number (such as 2651), its name, or the current channel. Ask me about the latest files, review comments, approval status, what feedback the client left, or to set up a new review project.',
  requiredEnvVars: [
    'FRAMEIO_ADOBE_CLIENT_ID',
    'FRAMEIO_ADOBE_CLIENT_SECRET',
    'FRAMEIO_ADOBE_REFRESH_TOKEN',
    'FRAMEIO_ACCOUNT_ID',
    'FRAMEIO_WORKSPACE_ID',
  ],
  capabilities: [
    {
      action: 'provision',
      description: 'Create a new Frame.io project with standard review folder structure',
      inputDescription:
        'projectName (required), client (required), projectNumber (the project ID, e.g. "2654" — REQUIRED for proper {number}_{client}_{project} naming)',
      mutates: true,
    },
    {
      action: 'rename',
      description: 'Rename an existing Frame.io project by its stored provider id, with a one-time legacy marker fallback. The visible name stays clean.',
      inputDescription: 'projectId (required, Kit id), frameioProjectId (preferred exact provider id), projectName (new), client (new), projectNumber',
      mutates: true,
    },
    {
      action: 'finalize_name',
      description: 'Remove Kit\'s transient create marker from a Frame.io project after its exact provider id is stored',
      inputDescription: 'frameioProjectId, projectId (Kit id), projectName, client, projectNumber',
      mutates: true,
    },
    {
      action: 'get_comments',
      description: 'Get the name of and review comments on a file, from its link or id, or on the newest file in a project',
      inputDescription: 'link (a Frame.io link, exactly as given), or fileId (Frame.io file UUID, if known), or project (a studio number such as "2651", a name, or a Frame.io project id, as the person gave it; leave out for the current channel\'s project) with optional fileName',
      mutates: false,
    },
    {
      action: 'get_project',
      description: 'Get details of a Frame.io project',
      inputDescription: 'project (a studio number such as "2651", a name, or a Frame.io project id, as the person gave it; leave out for the current channel\'s project)',
      mutates: false,
    },
    {
      action: 'list_assets',
      description: 'List all files/folders inside a parent folder or project root',
      inputDescription: 'folderId (UUID of the parent folder), or project (a studio number such as "2651", a name, or a Frame.io project id, as the person gave it; leave out for the current channel\'s project)',
      mutates: false,
    },
    {
      action: 'get_review_status',
      description: 'Get the newest files in a project and the review status of all its files',
      inputDescription: 'project (a studio number such as "2651", a name, or a Frame.io project id, as the person gave it; leave out for the current channel\'s project)',
      mutates: false,
    },
  ],
  handler: async (action, payload) => {
    switch (action) {
      case 'provision':
        return provision(payload)
      case 'rename':
        return rename(payload)
      case 'finalize_name':
        return finalizeName(payload)
      case 'get_comments':
        return getComments(payload)
      case 'get_project':
        return getProject(payload)
      case 'list_assets':
        return listAssets(payload)
      case 'get_review_status':
        return getReviewStatus(payload)
      default:
        return { agent: 'frameio', action, success: false, error: `Unknown action: ${action}` }
    }
  },
}
