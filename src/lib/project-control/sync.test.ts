/**
 * runProjectControlSync tests via injected fake ports.
 *
 * Run: npx tsx --test src/lib/project-control/sync.test.ts
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { runProjectControlSync, projectControlSync, projectControlSyncOnEdit, type SyncDeps } from '../inngest/project-control-sync'
import { MASTER_HEADERS, normalizeRow, sourceRowHash, type SheetCell } from './render'
import type { WorkbookConfig } from './types'
import type { BindingRow, ProjectCanvasRow, SyncStateRow } from './store'
import { PROJECT_VIEW_RENDER_VERSION } from './views'

const CONFIG: WorkbookConfig = { spreadsheetId: 'sid', sheetId: 0, headerRow: 3, templateChannelId: 'C0' }
const TEMPLATE = '# 🎬 2xxx Client Project\n\n| ### **Client** |  |\n'

function cells(): SheetCell[] {
  return MASTER_HEADERS.map((h) => {
    if (h === 'Project Number') return { formattedValue: '2601', effectiveValue: { stringValue: '2601' } }
    if (h === 'Client') return { formattedValue: 'Nike', effectiveValue: { stringValue: 'Nike' } }
    if (h === 'Project Name') return { formattedValue: 'S', effectiveValue: { stringValue: 'S' } }
    return {}
  })
}
const ROW_HASH = sourceRowHash(normalizeRow(MASTER_HEADERS, cells()))

function binding(over: Partial<BindingRow> = {}): BindingRow {
  return {
    id: 'b', project_id: 'p1', spreadsheet_id: 'sid', sheet_id: 0,
    row_metadata_id: 1, source_template_file_id: 'F', source_template_hash: 'h',
    template_markdown: TEMPLATE, canvas_id: 'C1', canvas_url: null,
    creation_state: 'connected', sync_status: 'synced', last_row_hash: ROW_HASH,
    last_synced_at: null, error: null, error_notified_key: null,
    created_at: 't', updated_at: 't', ...over,
  }
}

interface FakeSyncStore {
  bindings: BindingRow[]
  state: SyncStateRow
  notified: Map<string, string>
  advanced: string | null
  claimHolders: string[]
  releaseHolders: string[]
  listSyncableBindings(): Promise<BindingRow[]>
  updateBinding(pid: string, patch: Partial<BindingRow>): Promise<void>
  getSyncState(): Promise<SyncStateRow | null>
  claimWorkbookLease(s: string, k: 'creation' | 'sync', holder: string): Promise<boolean>
  renewWorkbookLease(s: string, k: 'creation' | 'sync', holder: string): Promise<boolean>
  releaseWorkbookLease(s: string, k: 'creation' | 'sync', holder: string): Promise<void>
  advanceCursor(s: string, v: string): Promise<void>
  claimNotification(pid: string, key: string): Promise<boolean>
}

function syncState(driveVersion: string | null): SyncStateRow {
  return {
    spreadsheet_id: 'sid', drive_version: driveVersion, cursor_advanced_at: null,
    creation_lease_holder: null, creation_lease_expires_at: null, creation_fence: 0,
    sync_lease_holder: null, sync_lease_expires_at: null, sync_fence: 0,
  }
}

function makeDeps(over: { bindings?: BindingRow[]; cursor?: string | null; versions?: string[]; metaMissing?: boolean; metaWrongSheet?: boolean; readThrows?: boolean; editThrows?: boolean } = {}): { deps: SyncDeps; edits: string[]; posts: string[]; store: FakeSyncStore } {
  const edits: string[] = []
  const posts: string[] = []
  const versionQueue = [...(over.versions ?? ['v2', 'v2'])]
  const store: FakeSyncStore = {
    bindings: over.bindings ?? [binding({ last_row_hash: 'old' })],
    state: syncState(over.cursor ?? 'v1'),
    notified: new Map<string, string>(),
    advanced: null,
    claimHolders: [],
    releaseHolders: [],
    async listSyncableBindings() { return this.bindings },
    async updateBinding(pid: string, patch: Partial<BindingRow>) { const b = this.bindings.find((x) => x.project_id === pid); if (b) Object.assign(b, patch) },
    async getSyncState() { return this.state },
    async claimWorkbookLease(_s: string, _k: 'creation' | 'sync', holder: string) { this.claimHolders.push(holder); return true },
    async renewWorkbookLease(_s: string, _k: 'creation' | 'sync', _holder: string) { return true },
    async releaseWorkbookLease(_s: string, _k: 'creation' | 'sync', holder: string) { this.releaseHolders.push(holder) },
    async advanceCursor(_s: string, v: string) { this.advanced = v },
    async claimNotification(pid: string, key: string) { if (this.notified.get(pid) === key) return false; this.notified.set(pid, key); return true },
  }
  const deps: SyncDeps = {
    sheets: {
      getWorkbookVersion: async () => versionQueue.shift() ?? 'v2',
      // The real searchRowMetadata THROWS when the id matches only on another
      // sheet; the fake models that. metaMissing → null (genuinely unbound).
      searchRowMetadata: async (_s: string, _p: string, sheetId: number) => {
        if (over.metaWrongSheet) throw new Error(`row metadata for p1 found on sheet(s) 999, not the configured sheet ${sheetId}`)
        return over.metaMissing ? null : { metadataId: 1, rowIndex: 5, sheetId }
      },
      readRow: async () => { if (over.readThrows) throw new Error('configured sheet 0 not found'); return cells() },
    },
    canvas: { editControlCanvas: async (o) => { if (over.editThrows) throw new Error('edit failed'); edits.push(o.canvasId) } },
    store,
    enqueueAlert: async (pid, key, t) => { if (await store.claimNotification(pid, key)) posts.push(t) },
    config: CONFIG,
    enabled: true,
    now: () => '2026-10-09T20:11:00Z',
    sleep: async () => {},
    perBindingDelayMs: 0,
  }
  return { deps, edits, posts, store }
}

describe('runProjectControlSync', () => {
  it('rolls assignments over at Pacific midnight without a sheet edit and stays quiet within the day', async () => {
    const { deps, store } = makeDeps()
    let now = '2026-10-10T06:59:00Z'
    const writes: string[] = []
    deps.now = () => now
    deps.sheets.readProjectSupplement = async () => ({ specs: {}, workback: [], links: [], deliverables: [], assignments: [
      { Date: '2026-10-09', Person: 'Ted', 'Daily Assignment': 'Friday design' },
      { Date: '2026-10-10', Person: 'Ted', 'Daily Assignment': 'Saturday design' },
    ] })
    deps.canvas.editControlCanvas = async input => { writes.push(input.markdown) }
    assert.equal((await runProjectControlSync(deps)).updated, 1)
    assert.match(writes[0], /Friday design/)
    assert.doesNotMatch(writes[0], /Saturday design/)
    store.state.drive_version = store.advanced
    now = '2026-10-10T06:59:30Z'
    assert.equal((await runProjectControlSync(deps)).reason, 'no_change')
    assert.equal(writes.length, 1)
    now = '2026-10-10T07:00:00Z'
    assert.equal((await runProjectControlSync(deps)).updated, 1)
    assert.match(writes[1], /Saturday design/)
    assert.doesNotMatch(writes[1], /Friday design/)
    store.state.drive_version = store.advanced
    now = '2026-10-10T08:00:00Z'
    assert.equal((await runProjectControlSync(deps)).reason, 'no_change')
    assert.equal(writes.length, 2)
    now = '2026-10-11T07:00:00Z'
    assert.equal((await runProjectControlSync(deps)).updated, 1)
    assert.match(writes[2], /No assignments for today/)
  })

  it('keeps a midnight-crossing pass coherent and catches up on the next tick', async () => {
    const { deps, store } = makeDeps()
    let now = '2026-10-10T06:59:59Z'
    let markdown = ''
    deps.now = () => now
    deps.sheets.readProjectSupplement = async () => {
      now = '2026-10-10T07:00:01Z'
      return { specs: {}, workback: [], links: [], deliverables: [], assignments: [
        { Date: '2026-10-09', Person: 'Ted', 'Daily Assignment': 'Friday design' },
      ] }
    }
    deps.canvas.editControlCanvas = async input => { markdown = input.markdown }
    assert.equal((await runProjectControlSync(deps)).updated, 1)
    assert.match(markdown, /Friday design/)
    assert.match(store.advanced || '', /day:2026-10-09$/)
    store.state.drive_version = store.advanced
    assert.equal((await runProjectControlSync(deps)).updated, 1)
    assert.match(markdown, /No assignments for today/)
    assert.match(store.advanced || '', /day:2026-10-10$/)
  })

  it('installs a missing refresh control even after provisioning saved an unchanged source hash', async () => {
    const { deps, store } = makeDeps()
    const active = cells()
    active[MASTER_HEADERS.indexOf('Status')] = { formattedValue: 'Active' }
    deps.sheets.readRow = async () => active
    deps.sheets.readProjectSupplement = async () => ({ specs: {}, workback: [], links: [{ 'Link Type': 'Slack Channel', URL: 'https://slack.com/app_redirect?channel=CTEST' }], deliverables: [], assignments: [] })
    await runProjectControlSync(deps, { force: true })
    let controls = 0
    deps.canvas.ensureProjectRefreshControl = async () => { controls++; return {channelId:'CTEST',ts:'123.456',url:'https://studio.slack.com/archives/CTEST/p123456'} }
    assert.equal((await runProjectControlSync(deps, { force: true })).updated, 1)
    assert.equal(controls, 1)
    assert.match(store.bindings[0].refresh_message_url || '', /p123456$/)
    assert.equal((await runProjectControlSync(deps, { force: true })).unchanged, 1)
    assert.equal(controls, 1)
  })
  it('an explicit refresh republishes unchanged data without advancing the workbook cursor', async () => {
    const { deps, edits, store } = makeDeps({ bindings: [binding()] })
    const result = await runProjectControlSync(deps, { force: true, refresh: true, projectId: 'p1' })
    assert.equal(result.updated, 1)
    assert.deepEqual(edits, ['C1'])
    assert.equal(store.advanced, null)
  })

  it('does not write partial views while the Slack link is missing; recovers on repair', async () => {
    const { deps, edits } = makeDeps()
    const links: Record<string,string>[] = []
    deps.sheets.readProjectSupplement = async () => ({ specs: {}, workback: [], links, deliverables: [], assignments: [] })
    deps.store.listProjectCanvases = async () => ['overview', 'reference', 'schedule', 'notesAndFeedback'].map(type => ({canvas_type:type,canvas_id:type}) as ProjectCanvasRow)
    deps.store.updateProjectCanvas = async () => {}
    assert.equal((await runProjectControlSync(deps, { force: true })).errored, 1)
    assert.deepEqual(edits, [])
    links.push({ 'Link Type': 'Slack Channel', URL: 'https://slack.com/app_redirect?channel=CTEST' })
    assert.equal((await runProjectControlSync(deps, { force: true })).updated, 1)
    assert.deepEqual(edits, ['reference', 'schedule', 'C1'])
  })

  it('does not publish a successful Overview timestamp if Schedule fails', async () => {
    const { deps, edits, store } = makeDeps()
    deps.sheets.readProjectSupplement = async () => ({ specs: {}, workback: [], links: [{ 'Link Type': 'Slack Channel', URL: 'https://slack.com/app_redirect?channel=CTEST' }], deliverables: [], assignments: [] })
    deps.store.listProjectCanvases = async () => ['overview', 'reference', 'schedule', 'notesAndFeedback'].map(type => ({canvas_type:type,canvas_id:type}) as ProjectCanvasRow)
    deps.store.updateProjectCanvas = async () => {}
    deps.canvas.editControlCanvas = async input => { if (input.canvasId === 'schedule') throw new Error('outage'); edits.push(input.canvasId) }
    assert.equal((await runProjectControlSync(deps, { force: true })).errored, 1)
    assert.deepEqual(edits, ['reference'])
    assert.equal(store.bindings[0].last_synced_at, null)
  })
  it('stamps the Overview from the sync clock without rewriting unchanged snapshots', async () => {
    const { deps, store } = makeDeps()
    let now = '2026-10-09T20:11:00Z'
    let markdown = ''
    let writes = 0
    deps.now = () => now
    deps.sheets.readProjectSupplement = async () => ({ specs: {}, workback: [], links: [], deliverables: [], assignments: [] })
    deps.canvas.editControlCanvas = async (input) => { markdown = input.markdown; writes++ }
    assert.equal((await runProjectControlSync(deps, { force: true })).updated, 1)
    assert.match(markdown, /Last synced:\*\* Oct 9, 2026, 1:11 PM PDT/)
    assert.equal(store.bindings[0].last_synced_at, now)
    now = '2026-10-09T20:21:00Z'
    assert.equal((await runProjectControlSync(deps, { force: true })).unchanged, 1)
    assert.equal(writes, 1)
    assert.equal(store.bindings[0].last_synced_at, '2026-10-09T20:11:00Z')
    assert.match(markdown, /1:11 PM PDT/)
  })

  it('does not starve later projects when a recovery notification cannot be persisted', async () => {
    const { deps, edits, store } = makeDeps({ bindings: [
      binding({project_id:'broken',canvas_id:'Cbroken',sync_status:'error',last_row_hash:'old'}),
      binding({project_id:'later',canvas_id:'Clater',last_row_hash:'old'}),
    ] })
    deps.enqueueAlert = async () => { throw new Error('outbox unavailable') }
    const result = await runProjectControlSync(deps, {force:true})
    assert.deepEqual(edits, ['Cbroken','Clater'])
    assert.equal(store.bindings[0].sync_status, 'error')
    assert.equal(store.bindings[1].sync_status, 'synced')
    assert.equal(result.errored, 1)
    assert.equal(result.cursorAdvanced, false)
    assert.equal(store.notified.size, 0)
    assert.equal(store.releaseHolders.length, 1)
  })

  it('continues after a provider failure even when its alert also fails', async () => {
    const { deps, edits, store } = makeDeps({bindings:[
      binding({project_id:'broken',canvas_id:'Cbroken',last_row_hash:'old'}),
      binding({project_id:'later',canvas_id:'Clater',last_row_hash:'old'}),
    ]})
    deps.canvas.editControlCanvas = async o => {
      if(o.canvasId==='Cbroken')throw new Error('provider unavailable')
      edits.push(o.canvasId)
    }
    deps.enqueueAlert = async () => { throw new Error('outbox unavailable') }
    const result=await runProjectControlSync(deps,{force:true})
    assert.deepEqual(edits,['Clater'])
    assert.equal(store.bindings[0].error,'sync_failed: provider unavailable')
    assert.equal(store.bindings[1].sync_status,'synced')
    assert.equal(result.cursorAdvanced,false)
  })
  it('never widens a missing immutable admin target into a workbook-wide refresh', async () => {
    const { deps, edits } = makeDeps()
    const result = await runProjectControlSync(deps, { force: true, projectId: 'missing' })
    assert.equal(result.reason, 'project_binding_missing')
    assert.deepEqual(edits, [])
  })

  it('forces an authenticated edit pass even before the Drive version advances', async () => {
    const { deps, edits } = makeDeps({
      cursor: `v2|project-views:${PROJECT_VIEW_RENDER_VERSION}|day:2026-10-09`,
      versions: ['v2', 'v2'],
      bindings: [binding({ last_row_hash: 'old' })],
    })
    await runProjectControlSync(deps, { force: true })
    assert.deepEqual(edits, ['C1'])
  })

  it('targets one resolved project and does not advance the full-workbook cursor', async () => {
    const { deps, edits, store } = makeDeps({
      bindings: [
        binding({ project_id: 'p1', canvas_id: 'C1', last_row_hash: 'old' }),
        binding({ project_id: 'p2', canvas_id: 'C2', last_row_hash: 'old' }),
      ],
    })
    deps.store.resolveSyncableProjectIdByCode = async (_sheet, code) => code === '2629' ? 'p2' : null
    const result = await runProjectControlSync(deps, { force: true, projectCode: '2629' })
    assert.deepEqual(edits, ['C2'])
    assert.equal(result.considered, 1)
    assert.equal(store.advanced, null)
  })

  it('edits only the changed row’s bound canvas', async () => {
    const { deps, edits, store } = makeDeps({
      bindings: [binding({ project_id: 'p1', canvas_id: 'C1', last_row_hash: 'old' }), binding({ project_id: 'p2', canvas_id: 'C2', last_row_hash: ROW_HASH })],
    })
    await runProjectControlSync(deps)
    assert.deepEqual(edits, ['C1'])
    assert.equal(store.advanced, `v2|project-views:${PROJECT_VIEW_RENDER_VERSION}|day:2026-10-09`)
  })

  it('unchanged hash produces no canvas write', async () => {
    const { deps, edits } = makeDeps({ cursor: 'old', versions: ['v2', 'v2'], bindings: [binding({ last_row_hash: ROW_HASH })] })
    const r = await runProjectControlSync(deps)
    assert.deepEqual(edits, [])
    assert.equal(r.unchanged, 1)
  })

  it('takes the cheap no-change exit when both workbook and view version match', async () => {
    const { deps, edits } = makeDeps({
      cursor: `v2|project-views:${PROJECT_VIEW_RENDER_VERSION}|day:2026-10-09`,
      versions: ['v2'],
      bindings: [binding({ last_row_hash: ROW_HASH })],
    })
    const result = await runProjectControlSync(deps)
    assert.deepEqual(edits, [])
    assert.equal(result.reason, 'no_change')
  })

  it('processes an error binding even when the Drive version is unchanged', async () => {
    const { deps, edits } = makeDeps({ cursor: 'v1', versions: ['v1', 'v1'], bindings: [binding({ sync_status: 'error', last_row_hash: 'old' })] })
    await runProjectControlSync(deps)
    assert.deepEqual(edits, ['C1'])
  })

  it('processes recovery bindings before healthy bindings', async () => {
    const { deps, edits } = makeDeps({
      bindings: [
        binding({ project_id: 'healthy', canvas_id: 'C1', sync_status: 'synced', last_row_hash: 'old' }),
        binding({ project_id: 'recovery', canvas_id: 'C2', sync_status: 'error', last_row_hash: 'old' }),
      ],
    })
    await runProjectControlSync(deps)
    assert.deepEqual(edits, ['C2', 'C1'])
  })

  it('syncs generated RF Production views without a legacy template snapshot', async () => {
    const { deps, edits, store } = makeDeps({
      bindings: [binding({ template_markdown: null, source_template_file_id: null, source_template_hash: null, last_row_hash: 'old' })],
    })
    deps.config = { ...CONFIG, layout: 'rf-production-v1' }
    deps.sheets.readProjectSupplement = async () => ({
      scheduleStatus: 'Draft', specs: {}, workback: [], links: [], deliverables: [], assignments: [],
    })

    const result = await runProjectControlSync(deps)

    assert.deepEqual(edits, ['C1'])
    assert.equal(result.updated, 1)
    assert.equal(store.bindings[0].sync_status, 'synced')
    assert.equal(store.bindings[0].error, null)
  })

  it('backfills the missing NotesAndFeedback canvas by exact project channel and persists it', async () => {
    const { deps, edits } = makeDeps({
      bindings: [binding({ template_markdown: null, source_template_file_id: null, source_template_hash: null, last_row_hash: 'old' })],
    })
    deps.config = { ...CONFIG, layout: 'rf-production-v1' }
    deps.sheets.readProjectSupplement = async () => ({
      scheduleStatus: 'Draft', specs: {}, workback: [], deliverables: [], assignments: [], statusLog: [],
      links: [{ 'Link Type': 'Slack Channel', URL: 'https://slack.com/app_redirect?channel=CTEST' }],
    })
    const canvases: ProjectCanvasRow[] = [
      { id: 'o', project_id: 'p1', canvas_type: 'overview', canvas_id: 'C1', canvas_url: null, source_template_file_id: null, source_template_hash: null, template_markdown: null, last_source_hash: null, last_synced_at: null, sync_status: 'synced', error: null },
      { id: 'r', project_id: 'p1', canvas_type: 'reference', canvas_id: 'CR', canvas_url: null, source_template_file_id: null, source_template_hash: null, template_markdown: null, last_source_hash: null, last_synced_at: null, sync_status: 'synced', error: null },
      { id: 's', project_id: 'p1', canvas_type: 'schedule', canvas_id: 'CS', canvas_url: null, source_template_file_id: null, source_template_hash: null, template_markdown: null, last_source_hash: null, last_synced_at: null, sync_status: 'synced', error: null },
    ]
    const created: Array<{ channelId: string; title: string; accessLevel?: string }> = []
    const saved: string[] = []
    deps.store.listProjectCanvases = async () => canvases
    deps.store.upsertProjectCanvas = async (input) => { saved.push(input.canvasType) }
    deps.store.updateProjectCanvas = async () => {}
    deps.canvas.createControlCanvas = async ({ channelId, title, accessLevel }) => {
      created.push({ channelId, title, accessLevel })
      return { canvasId: 'CN', canvasUrl: 'https://slack.com/canvas/CN' }
    }
    deps.canvas.reconcileControlCanvas = async () => ({ status: 'absent' })

    const result = await runProjectControlSync(deps)

    assert.equal(result.updated, 1)
    assert.deepEqual(created, [{ channelId: 'CTEST', title: '2601_NotesAndFeedback', accessLevel: 'write' }])
    assert.deepEqual(saved, ['notesAndFeedback'])
    assert.deepEqual(edits, ['CR', 'CS', 'C1'])
  })

  it('makes an existing NotesAndFeedback canvas editable without replacing its contents', async () => {
    const { deps, edits } = makeDeps({
      bindings: [binding({ template_markdown: null, source_template_file_id: null, source_template_hash: null, last_row_hash: 'old' })],
    })
    deps.config = { ...CONFIG, layout: 'rf-production-v1' }
    deps.sheets.readProjectSupplement = async () => ({
      scheduleStatus: 'Draft', specs: {}, workback: [], deliverables: [], assignments: [], statusLog: [],
      links: [{ 'Link Type': 'Slack Channel', URL: 'https://slack.com/app_redirect?channel=CTEST' }],
    })
    deps.store.listProjectCanvases = async () => [
      { id: 'o', project_id: 'p1', canvas_type: 'overview', canvas_id: 'C1', canvas_url: null, source_template_file_id: null, source_template_hash: null, template_markdown: null, last_source_hash: null, last_synced_at: null, sync_status: 'synced', error: null },
      { id: 'r', project_id: 'p1', canvas_type: 'reference', canvas_id: 'CR', canvas_url: null, source_template_file_id: null, source_template_hash: null, template_markdown: null, last_source_hash: null, last_synced_at: null, sync_status: 'synced', error: null },
      { id: 's', project_id: 'p1', canvas_type: 'schedule', canvas_id: 'CS', canvas_url: null, source_template_file_id: null, source_template_hash: null, template_markdown: null, last_source_hash: null, last_synced_at: null, sync_status: 'synced', error: null },
      { id: 'n', project_id: 'p1', canvas_type: 'notesAndFeedback', canvas_id: 'CN', canvas_url: null, source_template_file_id: null, source_template_hash: null, template_markdown: null, last_source_hash: null, last_synced_at: null, sync_status: 'synced', error: null },
    ]
    deps.store.updateProjectCanvas = async () => {}
    const access: Array<{ canvasId: string; channelId: string }> = []
    deps.canvas.setControlCanvasEditable = async (canvasId, channelId) => { access.push({ canvasId, channelId }) }

    await runProjectControlSync(deps)

    assert.deepEqual(edits, ['CR', 'CS', 'C1'], 'Notes body is never replaced; Overview success is last')
    assert.deepEqual(access, [{ canvasId: 'CN', channelId: 'CTEST' }])
  })

  it('does not advance the cursor when a binding fails', async () => {
    const { deps, store } = makeDeps({ editThrows: true })
    await runProjectControlSync(deps)
    assert.equal(store.advanced, null)
  })

  it('does not advance the cursor when V1 != V2', async () => {
    const { deps, store } = makeDeps({ versions: ['v2', 'v3'] })
    await runProjectControlSync(deps)
    assert.equal(store.advanced, null)
  })

  it('marks a binding orphaned when its metadata row is missing', async () => {
    const { deps, store, posts } = makeDeps({ metaMissing: true })
    await runProjectControlSync(deps)
    assert.equal(store.bindings[0].sync_status, 'orphaned')
    assert.equal(store.advanced, null)
    assert.equal(posts.length, 1)
  })

  it('rejects metadata found on ANOTHER sheet: error, no canvas edit, cursor not advanced', async () => {
    const { deps, edits, store, posts } = makeDeps({ metaWrongSheet: true })
    await runProjectControlSync(deps)
    assert.deepEqual(edits, []) // never renders a row from the wrong tab
    assert.equal(store.bindings[0].sync_status, 'error')
    assert.match(store.bindings[0].error || '', /not the configured sheet/)
    assert.equal(store.advanced, null)
    assert.equal(posts.length, 1) // surfaced visibly
  })

  it('makes no canvas edit when the configured-sheet row read fails closed', async () => {
    const { deps, edits, store } = makeDeps({ readThrows: true })
    await runProjectControlSync(deps)
    assert.deepEqual(edits, [])
    assert.equal(store.bindings[0].sync_status, 'error')
    assert.equal(store.advanced, null)
  })

  it('emits an error notification only once across runs (deduped)', async () => {
    const { deps, posts } = makeDeps({ editThrows: true })
    await runProjectControlSync(deps)
    await runProjectControlSync(deps)
    assert.equal(posts.length, 1)
  })

  it('emits a recovery notification once when a broken binding syncs', async () => {
    const { deps, posts, store } = makeDeps({ cursor: 'v1', versions: ['v1', 'v1'], bindings: [binding({ sync_status: 'error', last_row_hash: 'old' })] })
    await runProjectControlSync(deps)
    assert.equal(store.bindings[0].sync_status, 'synced')
    assert.equal(posts.filter((p) => p.includes('recovered')).length, 1)
  })

  it('uses a unique sync lease holder per run, retained for release', async () => {
    const { deps, store } = makeDeps()
    await runProjectControlSync(deps)
    await runProjectControlSync(deps)
    assert.equal(store.claimHolders.length, 2)
    assert.notEqual(store.claimHolders[0], store.claimHolders[1]) // unique per run
    assert.ok(store.claimHolders[0].startsWith('sync:'))
    assert.deepEqual(store.claimHolders, store.releaseHolders) // exact token released
  })
})

describe('projectControlSync functions — cron + event share ONE core', () => {
  const cron = projectControlSync as unknown as { opts: any; fn: (...a: any[]) => Promise<unknown> }
  const onEdit = projectControlSyncOnEdit as unknown as { opts: any; fn: (...a: any[]) => Promise<unknown> }

  it('cron is a weekday 10-minute Eastern schedule', () => {
    assert.equal(cron.opts.id, 'project-control-sync')
    assert.deepEqual(cron.opts.triggers, [{ cron: 'TZ=America/Detroit */10 * * * 1-5' }])
  })

  it('on-edit is triggered by the named event, debounced per target AND idempotent per request', () => {
    assert.equal(onEdit.opts.id, 'project-control-sync-on-edit')
    assert.deepEqual(onEdit.opts.triggers, [{ event: 'project-control/sheet.edited' }])
    // Debounce (trailing edge) coalesces DISTINCT bursts but never drops the
    // final edit. Keyed on the authenticated target key.
    assert.equal(onEdit.opts.debounce.key, 'event.data.debounce_key')
    assert.equal(onEdit.opts.debounce.period, '5s')
    // Function-level idempotency dedupes REPLAYED notifications — the event-level
    // `id` does NOT dedupe a debounced function, so this is what actually
    // collapses a retried requestId to one run.
    assert.equal(onEdit.opts.idempotency, 'event.data.request_id')
  })

  it('the edit handler forces the shared core and accepts a project target', () => {
    assert.match(onEdit.fn.toString(), /force:\s*true/)
    assert.match(onEdit.fn.toString(), /project_code/)
  })

  it('both delegate their work to a single step.run("sync", …)', async () => {
    for (const f of [cron, onEdit]) {
      const ids: string[] = []
      // A fake step that records the id and does NOT execute the callback, so the
      // real (DB-backed) core never runs here — we only prove the wrapper shape.
      const step = { run: (id: string, _cb: () => unknown) => { ids.push(id); return 'SENTINEL' } }
      const out = await f.fn({ event: { data: { project_code: '2629' } }, step } as any)
      assert.equal(out, 'SENTINEL')
      assert.deepEqual(ids, ['sync'])
    }
  })
})
