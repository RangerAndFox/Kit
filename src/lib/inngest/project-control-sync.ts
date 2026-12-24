/**
 * Project Control one-way synchronization — Inngest cron (Vercel-owned).
 *
 * The Master Project List is authoritative. Each run renders the managed
 * Project Control Canvas from the stored template snapshot + the authoritative
 * normalized Sheet row, editing ONLY each binding's persisted canvas_id.
 *
 * Coarse cursor = the workbook Drive file version; fine change detector = a
 * normalized per-row hash (hyperlink-aware). Recovery work (error/orphaned
 * bindings) runs even when the Drive version is unchanged. The cursor advances
 * only when a full pass succeeds AND the version was stable (V1==V2).
 *
 * All boundaries are injected (SyncDeps) so the orchestration is unit-tested
 * with fakes. Gated on PROJECT_CONTROL_SYNC_ENABLED and a configured workbook.
 */

import { studioClosed } from '../time/studio-closure'
import { randomUUID } from 'node:crypto'
import { isOperationalProject } from '../project-control/project-filters'
import { RetryAfterError } from 'inngest'
import { enqueueSyncAlert } from '../control-center/outbox'
import { inngest } from './client'
import {
  workbookConfigFromEnv,
  projectControlSyncEnabled,
  type WorkbookConfig,
} from '../project-control/types'
import { getWorkbookVersion, searchRowMetadata, readRowForSync, createCachedProjectSupplementReader } from '../project-control/sheets'
import {
  createControlCanvas,
  editControlCanvas,
  reconcileControlCanvas,
  setControlCanvasReadOnly,
  setControlCanvasEditable,
  type ControlCanvasAccessLevel,
  controlCanvasTitle,
  projectCanvasTitle,
  ensureProjectRefreshControl,
  type CanvasHandle,
  type CanvasReconcile,
} from '../project-control/canvas'
import {
  normalizeRow,
  sourceRowHash,
  renderProjectControlCanvas,
  MASTER_HEADERS,
  type SheetCell,
} from '../project-control/render'
import {
  listSyncableBindings,
  resolveSyncableProjectIdByCode,
  updateBinding,
  getSyncState,
  claimWorkbookLease,
  renewWorkbookLease,
  releaseWorkbookLease,
  advanceCursor,
  type BindingRow,
  type SyncStateRow,
  listProjectCanvases,
  upsertProjectCanvas,
  updateProjectCanvas,
  type ProjectCanvasType,
  type ProjectCanvasRow,
} from '../project-control/store'
import { PROJECT_VIEW_RENDER_VERSION, projectControlDay, projectViewHash, renderNotesAndFeedbackView, renderOverviewView, renderReferenceView, renderScheduleView, type ProjectSupplement } from '../project-control/views'

export interface SyncSheetsPort {
  getWorkbookVersion(spreadsheetId: string): Promise<string>
  searchRowMetadata(spreadsheetId: string, kitProjectId: string, sheetId: number): Promise<{ metadataId: number; rowIndex: number; sheetId: number } | null>
  readRow(config: WorkbookConfig, rowIndex: number): Promise<SheetCell[]>
  readProjectSupplement?(config: WorkbookConfig, projectNumber: string): Promise<ProjectSupplement>
}
export interface SyncCanvasPort {
  ensureProjectRefreshControl?: typeof ensureProjectRefreshControl
  editControlCanvas(o: { canvasId: string; title: string; markdown: string }): Promise<void>
  createControlCanvas?(o: { channelId: string; title: string; markdown: string; accessLevel?: ControlCanvasAccessLevel }): Promise<CanvasHandle>
  reconcileControlCanvas?(o: { channelId: string; expectedTitle: string }): Promise<CanvasReconcile>
  setControlCanvasReadOnly?(canvasId: string, channelId: string): Promise<void>
  setControlCanvasEditable?(canvasId: string, channelId: string): Promise<void>
}
export interface SyncStorePort {
  listSyncableBindings(spreadsheetId: string): Promise<BindingRow[]>
  resolveSyncableProjectIdByCode?(spreadsheetId: string, projectCode: string): Promise<string | null>
  updateBinding(projectId: string, patch: Partial<BindingRow>): Promise<void>
  getSyncState(spreadsheetId: string): Promise<SyncStateRow | null>
  claimWorkbookLease(spreadsheetId: string, kind: 'creation' | 'sync', holder: string): Promise<boolean>
  renewWorkbookLease(spreadsheetId: string, kind: 'creation' | 'sync', holder: string): Promise<boolean>
  releaseWorkbookLease(spreadsheetId: string, kind: 'creation' | 'sync', holder: string): Promise<void>
  advanceCursor(spreadsheetId: string, driveVersion: string): Promise<void>
  listProjectCanvases?(projectId: string): Promise<ProjectCanvasRow[]>
  upsertProjectCanvas?(input: { projectId: string; canvasType: ProjectCanvasType; canvasId: string; canvasUrl?: string | null }): Promise<void>
  updateProjectCanvas?(projectId: string, canvasType: ProjectCanvasType, patch: Partial<ProjectCanvasRow>): Promise<void>
}
export interface SyncDeps {
  sheets: SyncSheetsPort
  canvas: SyncCanvasPort
  store: SyncStorePort
  enqueueAlert: (projectId: string, key: string, text: string) => Promise<void>
  config: WorkbookConfig | null
  enabled: boolean
  now: () => string
  sleep: (ms: number) => Promise<void>
  perBindingDelayMs: number
}

export function defaultSyncDeps(): SyncDeps {
  return {
    sheets: { getWorkbookVersion, searchRowMetadata, readRow: readRowForSync, readProjectSupplement: createCachedProjectSupplementReader() },
    canvas: { createControlCanvas, editControlCanvas, reconcileControlCanvas, setControlCanvasReadOnly, setControlCanvasEditable, ensureProjectRefreshControl },
    store: {
      listSyncableBindings, updateBinding, getSyncState, claimWorkbookLease,
      resolveSyncableProjectIdByCode,
      renewWorkbookLease, releaseWorkbookLease, advanceCursor,
      listProjectCanvases, upsertProjectCanvas, updateProjectCanvas,
    },
    enqueueAlert: enqueueSyncAlert,
    config: workbookConfigFromEnv(),
    enabled: projectControlSyncEnabled(),
    now: () => new Date().toISOString(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    // The invocation-scoped supplement snapshot reduces each additional
    // project to two Sheet reads (metadata + project row).
    // Three seconds keeps the full pass below Google's 60 reads/user/minute
    // quota while finishing comfortably inside the function runtime.
    perBindingDelayMs: 3_000,
  }
}

function slackChannelId(extra: ProjectSupplement): string | null {
  const slack = extra.links.find((link) => /slack/i.test(link['Link Type'] || ''))?.URL
  if (!slack) return null
  try {
    const parsed = new URL(slack)
    return parsed.searchParams.get('channel') || parsed.pathname.match(/\/archives\/([^/]+)/)?.[1] || null
  } catch {
    return slack.match(/[?&]channel=([^&]+)/)?.[1] || null
  }
}

export interface SyncSummary {
  ran: boolean
  reason?: string
  considered: number
  updated: number
  unchanged: number
  orphaned: number
  errored: number
  cursorAdvanced: boolean
}

export interface SyncOptions {
  /** Explicit operator refresh also repairs drift when source hashes match. */
  refresh?: boolean
  /** An authenticated human edit must inspect row hashes even if Drive's coarse
   * file version has not advanced yet. */
  force?: boolean
  /** Limit an edit-triggered pass to one project when it can be resolved safely. */
  projectCode?: string
  /** Admin requests already have immutable identity; never widen a missing target to all projects. */
  projectId?: string
}

export async function runProjectControlSync(
  deps: SyncDeps = defaultSyncDeps(),
  options: SyncOptions = {},
): Promise<SyncSummary> {
  const empty: SyncSummary = {
    ran: false, considered: 0, updated: 0, unchanged: 0, orphaned: 0, errored: 0, cursorAdvanced: false,
  }
  if (!deps.enabled) return { ...empty, reason: 'disabled' }
  const config = deps.config
  if (!config) return { ...empty, reason: 'workbook_not_configured' }

  /** Notify once per transition (persisted dedupe on the binding). */
  const notifyOnce = async (projectId: string, key: string, text: string): Promise<void> => {
    await deps.enqueueAlert(projectId, key, text)
  }

  // Unique holder PER ACQUISITION (observable prefix + random suffix), never a
  // timestamp-only token — so a stale sync worker cannot release a newer holder.
  const holder = `sync:${randomUUID()}`
  if (!(await deps.store.claimWorkbookLease(config.spreadsheetId, 'sync', holder))) {
    return { ...empty, reason: 'sync_lease_unavailable' }
  }

  try {
    const v1 = await deps.sheets.getWorkbookVersion(config.spreadsheetId)
    const state = await deps.store.getSyncState(config.spreadsheetId)
    const cursorVersion = state?.drive_version || null
    // An unchanged workbook still needs convergence when "today" changes.
    // Freeze one Pacific day for the pass so its hashes and renders agree even
    // if provider calls cross midnight. The next tick picks up the new day.
    const assignmentDay = projectControlDay(deps.now())
    if (!assignmentDay) throw new Error('invalid_project_control_clock')
    const cursorVersionKey = `${v1}|project-views:${PROJECT_VIEW_RENDER_VERSION}|day:${assignmentDay}`

    const allBindings = await deps.store.listSyncableBindings(config.spreadsheetId)
    let bindings = allBindings
    let targeted = false
    if (options.projectId) {
      bindings = allBindings.filter(binding => binding.project_id === options.projectId)
      if (bindings.length !== 1) return { ...empty, reason: 'project_binding_missing' }
      targeted = true
    } else if (options.projectCode && deps.store.resolveSyncableProjectIdByCode) {
      const projectId = await deps.store.resolveSyncableProjectIdByCode(config.spreadsheetId, options.projectCode)
      if (projectId) {
        const match = allBindings.filter((binding) => binding.project_id === projectId)
        if (match.length === 1) {
          bindings = match
          targeted = true
        }
      }
    }
    const needsRecovery = bindings.filter((b) => b.sync_status !== 'synced')

    // Coarse gate: unchanged workbook AND nothing to recover ⇒ cheap exit.
    if (!options.force && !options.refresh && cursorVersionKey === cursorVersion && needsRecovery.length === 0) {
      return { ...empty, ran: true, reason: 'no_change', considered: bindings.length }
    }

    let updated = 0, unchanged = 0, orphaned = 0, errored = 0
    let allOk = true
    let leaseLost = false

    // Recover known failures first. A provider slowdown or function deadline
    // must never make healthy/unchanged projects consume the entire pass while
    // stale canvases remain at the end of an unspecified database order.
    const orderedBindings = [
      ...needsRecovery,
      ...bindings.filter((b) => b.sync_status === 'synced'),
    ]
    for (let bindingIndex = 0; bindingIndex < orderedBindings.length; bindingIndex++) {
      const b = orderedBindings[bindingIndex]
      if (bindingIndex > 0 && deps.perBindingDelayMs > 0) {
        await deps.sleep(deps.perBindingDelayMs)
      }
      // Renew between bindings: a long pass must not outlive its lease and let a
      // reclaiming worker edit canvases concurrently. If we lost ownership, stop
      // the pass (do not advance the cursor) — the new holder owns the rest.
      if (!(await deps.store.renewWorkbookLease(config.spreadsheetId, 'sync', holder))) {
        leaseLost = true
        allOk = false
        break
      }
      try {
        // Sheet-aware: returns a match ONLY on the configured sheet; a match on
        // another tab THROWS (caught below → sync_status='error', no canvas edit)
        // and truly-missing metadata is null → orphaned. Never reads a row number
        // from the wrong tab.
        const meta = await deps.sheets.searchRowMetadata(config.spreadsheetId, b.project_id, config.sheetId)
        if (!meta) {
          orphaned++
          allOk = false
          await deps.store.updateBinding(b.project_id, { sync_status: 'orphaned', error: 'row_metadata_missing' })
          await notifyOnce(b.project_id, 'orphaned', `:warning: Project Control: bound Sheet row for project \`${b.project_id}\` is missing — Canvas may be stale.`)
          continue
        }

        const cells = await deps.sheets.readRow(config, meta.rowIndex)
        const row = normalizeRow(MASTER_HEADERS, cells)
        let extra: ProjectSupplement | null = null
        let hash = sourceRowHash(row)
        if (deps.sheets.readProjectSupplement) {
          extra = await deps.sheets.readProjectSupplement(config, row['Project Number']?.display || '')
          hash = projectViewHash(row, extra, assignmentDay)
        }

        let canvases: ProjectCanvasRow[] = []
        let missingGeneratedView = false
        if (extra && deps.store.listProjectCanvases) {
          canvases = await deps.store.listProjectCanvases(b.project_id)
          const present = new Set(canvases.filter((view) => view.canvas_id).map((view) => view.canvas_type))
          missingGeneratedView = (['overview', 'reference', 'schedule', 'notesAndFeedback'] as ProjectCanvasType[])
            .some((type) => !present.has(type))
        }

        const refreshChannel = extra ? slackChannelId(extra) : null
        const missingRefreshControl = Boolean(!studioClosed(Date.parse(deps.now())) && extra && deps.canvas.ensureProjectRefreshControl && refreshChannel
          && isOperationalProject(row['Project Number']?.display || '', row.Status?.display || '')
          && (!b.refresh_message_url || b.refresh_channel_id !== refreshChannel))
        if (!options.refresh && hash === b.last_row_hash && b.sync_status === 'synced' && !missingGeneratedView && !missingRefreshControl) {
          unchanged++
          continue
        }

        // Normalized RF Production projects render their four canvases from
        // the workbook tables and intentionally have no legacy Slack template
        // snapshot. A template is required only for the legacy single-canvas
        // renderer; the persisted overview canvas is required in both modes.
        if (!b.canvas_id || (!extra && !b.template_markdown)) {
          errored++
          allOk = false
          await deps.store.updateBinding(b.project_id, { sync_status: 'error', error: 'binding_incomplete' })
          await notifyOnce(b.project_id, 'error:binding_incomplete', `:red_circle: Project Control: binding for \`${b.project_id}\` is incomplete (no canvas/template).`)
          continue
        }

        // All four views depend on the channel for editable Notes. Re-read
        // Links each pass, but never rewrite the other views while it is missing.
        if (extra && deps.store.listProjectCanvases && deps.store.updateProjectCanvas && !refreshChannel) {
          throw new Error('notesAndFeedback_canvas_channel_unresolved')
        }

        const projectNumber = row['Project Number']?.display || 'Project'
        const title = controlCanvasTitle(projectNumber)
        let refreshUrl = b.refresh_message_url
        if (!studioClosed(Date.parse(deps.now())) && extra && deps.canvas.ensureProjectRefreshControl && isOperationalProject(projectNumber, row.Status?.display || '')) {
          const channelId = slackChannelId(extra)
          if (channelId && (!refreshUrl || b.refresh_channel_id !== channelId)) {
            const startedAt = b.refresh_started_at || deps.now()
            await deps.store.updateBinding(b.project_id, { refresh_started_at: startedAt })
            const control = await deps.canvas.ensureProjectRefreshControl({ projectId: b.project_id, projectNumber, channelId, startedAt })
            refreshUrl = control.url
            await deps.store.updateBinding(b.project_id, { refresh_channel_id: channelId, refresh_message_ts: control.ts, refresh_message_url: control.url })
          }
        }
        // Ownership check immediately before the irreversible Canvas edit.
        if (!(await deps.store.renewWorkbookLease(config.spreadsheetId, 'sync', holder))) {
          leaseLost = true
          allOk = false
          break
        }

        // Reference and Schedule remain deterministic workbook projections.
        // NotesAndFeedback is seeded once, then owned by the Slack channel: sync
        // may repair its access but must never replace its human-authored body.
        if (extra && deps.store.listProjectCanvases && deps.store.updateProjectCanvas) {
          const viewHash = projectViewHash(row, extra, assignmentDay)
          const desired = [
            { type: 'reference' as const, markdown: renderReferenceView(row, extra), editable: false },
            { type: 'schedule' as const, markdown: renderScheduleView(row, extra), editable: false },
            { type: 'notesAndFeedback' as const, markdown: renderNotesAndFeedbackView(row, extra), editable: true },
          ]
          for (const target of desired) {
            const viewTitle = projectCanvasTitle(projectNumber, target.type)
            let view = canvases.find((candidate) => candidate.canvas_type === target.type && candidate.canvas_id)
            if (!view?.canvas_id) {
              const channelId = slackChannelId(extra)
              if (!channelId || !deps.canvas.createControlCanvas || !deps.canvas.reconcileControlCanvas || !deps.store.upsertProjectCanvas) {
                throw new Error(`${target.type}_canvas_missing_and_channel_unresolved`)
              }
              let handle: CanvasHandle
              try {
                handle = await deps.canvas.createControlCanvas({ channelId, title: viewTitle, markdown: target.markdown, accessLevel: target.editable ? 'write' : 'read' })
              } catch (createError) {
                const reconciled = await deps.canvas.reconcileControlCanvas({ channelId, expectedTitle: viewTitle })
                if (reconciled.status === 'found') {
                  if (!target.editable) await deps.canvas.editControlCanvas({ canvasId: reconciled.canvasId, title: viewTitle, markdown: target.markdown })
                  if (target.editable) await deps.canvas.setControlCanvasEditable?.(reconciled.canvasId, channelId)
                  else await deps.canvas.setControlCanvasReadOnly?.(reconciled.canvasId, channelId)
                  handle = { canvasId: reconciled.canvasId, canvasUrl: null }
                } else if (reconciled.status === 'ambiguous') {
                  throw new Error(`${target.type}_canvas_ambiguous: ${reconciled.canvasIds.join(',')}`)
                } else {
                  throw createError
                }
              }
              await deps.store.upsertProjectCanvas({ projectId: b.project_id, canvasType: target.type, canvasId: handle.canvasId, canvasUrl: handle.canvasUrl })
              view = { canvas_id: handle.canvasId } as ProjectCanvasRow
            } else {
              if (!target.editable) await deps.canvas.editControlCanvas({ canvasId: view.canvas_id, title: viewTitle, markdown: target.markdown })
              if (target.editable) {
                const channelId = slackChannelId(extra)
                if (!channelId) throw new Error('notesAndFeedback_canvas_channel_unresolved')
                await deps.canvas.setControlCanvasEditable?.(view.canvas_id, channelId)
              }
            }
            await deps.store.updateProjectCanvas(b.project_id, target.type, { sync_status: 'synced', last_source_hash: viewHash, last_synced_at: deps.now(), error: null })
          }
        }

        // Publish the success timestamp LAST, only after the other generated
        // tabs succeeded. A failed Schedule refresh must not look fully synced.
        if (!(await deps.store.renewWorkbookLease(config.spreadsheetId, 'sync', holder))) {
          leaseLost = true
          allOk = false
          break
        }
        const completedAt = deps.now()
        const markdown = extra
          ? renderOverviewView(row, extra, completedAt, refreshUrl, assignmentDay)
          : renderProjectControlCanvas(b.template_markdown!, row)
        await deps.canvas.editControlCanvas({ canvasId: b.canvas_id, title, markdown })
        if (extra && canvases.some(view => view.canvas_type === 'overview') && deps.store.updateProjectCanvas) {
          await deps.store.updateProjectCanvas(b.project_id, 'overview', {
            sync_status: 'synced', last_source_hash: hash, last_synced_at: completedAt, error: null,
          })
        }

        const wasBroken = b.sync_status === 'error' || b.sync_status === 'orphaned'
        await deps.store.updateBinding(b.project_id, {
          sync_status: 'synced',
          last_row_hash: hash,
          last_synced_at: completedAt,
          error: null,
        })
        updated++
        if (wasBroken) await notifyOnce(b.project_id, `ok:${hash}`, `:large_green_circle: Project Control: \`${b.project_id}\` recovered and is in sync.`)
      } catch (err) {
        errored++
        allOk = false
        await deps.store.updateBinding(b.project_id, { sync_status: 'error', error: `sync_failed: ${(err as Error).message}` }).catch(() => {})
        // The binding remains in error and the cursor stays put, so the next
        // pass retries both recovery and its durable alert. An unavailable
        // alert outbox must not terminate the workbook loop and starve every
        // later project. Never mark an unqueued notification acknowledged.
        try {
          await notifyOnce(b.project_id, `error:${String((err as Error).message).slice(0, 40)}`, `:red_circle: Project Control sync failed for \`${b.project_id}\`. An administrator can inspect the private control center for details.`)
        } catch {
          console.error('[project-control-sync] Alert enqueue failed; project remains retryable')
        }
      }
    }

    // Advance the cursor only if EVERYTHING succeeded and the workbook version
    // was stable across the pass.
    const v2 = await deps.sheets.getWorkbookVersion(config.spreadsheetId)
    let cursorAdvanced = false
    if (!targeted && allOk && v1 === v2) {
      await deps.store.advanceCursor(config.spreadsheetId, cursorVersionKey)
      cursorAdvanced = true
    }

    return {
      ran: true,
      ...(leaseLost ? { reason: 'sync_lease_lost' } : {}),
      considered: bindings.length, updated, unchanged, orphaned, errored, cursorAdvanced,
    }
  } finally {
    // Holder-qualified release: never clears a newer holder's lease. Skipped when
    // we already detected the lease was lost (the new holder owns it now).
    await deps.store.releaseWorkbookLease(config.spreadsheetId, 'sync', holder).catch(() => {})
  }
}

export const projectControlSync = inngest.createFunction(
  {
    id: 'project-control-sync',
    name: 'Project Control — Sheet→Canvas sync',
    retries: 6,
    concurrency: { limit: 1, key: "'project-control-workbook'", scope: 'env' },
    triggers: [{ cron: 'TZ=America/Detroit */10 * * * 1-5' }],
  },
  async ({ step }: { step: { run: <T>(id: string, fn: () => Promise<T> | T) => Promise<T> } }) => {
    return step.run('sync', async () => retryIncompleteSync(await runProjectControlSync()))
  },
)

/**
 * Event-driven refresh: a human edit to the Master Project List (delivered by
 * the authenticated Sheet-edit webhook → `project-control/sheet.edited`) runs
 * the SAME canonical `runProjectControlSync` core — no second sync
 * implementation, same lease, row-hash, cursor, Canvas identity, and edit path.
 *
 * Two independent protections (the event-level `id` is not relied upon here —
 * dedupe is enforced at the function level):
 *   - `idempotency` (function-level), keyed on `event.data.request_id`: a
 *     replayed/retried notification carrying the same Apps Script requestId
 *     collapses to a single run within the idempotency window.
 *   - `debounce`, keyed on the project when known (otherwise the workbook): a
 *     burst of DISTINCT quick edits coalesces into ONE trailing run, so the
 *     FINAL Sheet state always reaches the Canvas (trailing edge — never
 *     suppresses the last edit) without fanning out one run per keystroke.
 *
 * These are belt-and-suspenders over the core's own safety: the workbook lease
 * + per-row hash already make repeated runs harmless (an unchanged row is a
 * no-op). A missed/dropped event is still corrected by the 10-minute cron,
 * which stays enabled as the convergence/recovery mechanism.
 */
export const projectControlSyncOnEdit = inngest.createFunction(
  {
    id: 'project-control-sync-on-edit',
    name: 'Project Control — Sheet edit refresh',
    retries: 6,
    concurrency: { limit: 1, key: "'project-control-workbook'", scope: 'env' },
    idempotency: 'event.data.request_id',
    // A producer commonly fills several cells in one new row. Five seconds is
    // long enough to collapse that burst while keeping the Canvas refresh
    // perceptibly live; the previous 20-second window made a healthy update
    // look broken before the sync had even started.
    debounce: { period: '5s', key: 'event.data.debounce_key' },
    triggers: [{ event: 'project-control/sheet.edited' }],
  },
  async ({ event, step }: {
    event: { data: { project_code?: string } }
    step: { run: <T>(id: string, fn: () => Promise<T> | T) => Promise<T> }
  }) => {
    return step.run('sync', async () => retryIncompleteSync(await runProjectControlSync(defaultSyncDeps(), {
      force: true,
      projectCode: event.data.project_code,
    })))
  },
)

/** A busy lease is retryable work, never a successfully consumed edit. */
export function retryIncompleteSync(result: SyncSummary): SyncSummary {
  if (result.reason === 'sync_lease_unavailable' || result.reason === 'sync_lease_lost' || result.errored > 0 || result.orphaned > 0) {
    throw new RetryAfterError('Project sync incomplete; retrying safely', '15s')
  }
  return result
}

export function requireCompletedSync(result: SyncSummary): SyncSummary {
  retryIncompleteSync(result)
  if (!result.ran || result.considered === 0) throw new Error('No project synchronization was performed')
  return result
}
