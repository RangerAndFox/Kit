import type { App } from '@slack/bolt'
import type { ModalView } from '@slack/types'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createAdminClient } from '../../../src/lib/supabase/admin'
import { assertUploadReviewer } from '../../../src/lib/delivery/upload-approval-store'
import { batchFolderNames, emptyBatchRename, folderUploadsEnabled, MAX_BATCH_RENAME_FIELD, previewBatchRename, type BatchRename, type FolderContext } from '../../../src/lib/delivery/upload-folder'
import { folderRpc, prepareUploadFolder } from '../../../src/lib/delivery/upload-folder-store'
import { verifyApprovalSource } from './dropbox'
import { folderNamePreview } from './upload-folder-card'
import { syncUploadFolderNotices } from './upload-folder-notices'
import { uploadReviewDiagnostic } from './upload-review-diagnostics'

type Input = { id: string; generation: number; form?: 'batch'; page?: number; edits?: BatchRename; cancel?: boolean }
const simpleView = (title: string, text: string): ModalView => ({ type: 'modal', title: { type: 'plain_text', text: title }, close: { type: 'plain_text', text: 'Close' }, blocks: [{ type: 'section', text: { type: 'plain_text', text } }] })
const fields = [
  ['prefix', 'Prefix', 'e.g. R&F_Microsoft_'],
  ['suffix', 'Suffix', 'e.g. _Final'],
  ['find', 'Replace', 'Exact text to find'],
  ['replacement', 'With', 'Leave blank to remove it'],
] as const
const fieldBlock = (key: keyof BatchRename) => `folder_rename_${key}`
type RenameState = Record<string, Record<string, { value?: string | null }>>
function renameEdits(values: RenameState, changed?: { block_id: string; value?: string | null }): BatchRename {
  const edits = emptyBatchRename()
  for (const [key] of fields) {
    const block = fieldBlock(key)
    edits[key] = (changed?.block_id === block ? changed.value : values[block]?.kit_frame_folder_edit?.value) ?? ''
  }
  return edits
}

async function authorized(input: Input, team: string, user: string): Promise<FolderContext> {
  if (!folderUploadsEnabled()) throw new Error('Folder review is unavailable.')
  const db = createAdminClient() as unknown as SupabaseClient
  const { data: folder, error } = await db.from('frame_upload_folder_reviews').select('id,workspace_id,project_id,folder_path').eq('id', input.id).single()
  const { data: workspace, error: workspaceError } = await db.from('workspaces').select('id').eq('slack_team_id', team).single()
  if (error || workspaceError || !folder || folder.workspace_id !== workspace?.id) throw new Error('Folder request unavailable in this workspace.')
  await assertUploadReviewer(folder, user)
  const context = await prepareUploadFolder(folder.project_id, folder.folder_path)
  if (context.folder.generation !== input.generation || !context.files.some(f => f.state === 'awaiting')) {
    throw new Error('This folder changed or another reviewer already decided it. Open the latest folder card. Nothing new was approved.')
  }
  return context
}
function pageBlocks(preview: ReturnType<typeof previewBatchRename>, page: number): ModalView['blocks'] {
  const size = 20
  const total = preview.rows.length
  if (total <= size) return folderNamePreview(preview)
  const start = size * page
  const nav = [
    ...(start ? [{ text: 'Previous', page: page - 1 }] : []),
    ...(start + size < total ? [{ text: 'Next', page: page + 1 }] : []),
  ]
  return [
    { type: 'section', text: { type: 'plain_text', text: `Files ${start + 1}–${Math.min(start + size, total)} of ${total}. Changes and approval apply to all ${total} files.` } },
    ...folderNamePreview({ ...preview, rows: preview.rows.slice(start, start + size) }),
    { type: 'actions', elements: nav.map(n => ({ type: 'button' as const, action_id: 'kit_frame_folder_page_' + n.text.toLowerCase(), text: { type: 'plain_text' as const, text: n.text }, value: String(n.page) })) },
  ]
}
export function folderReviewModal(context: FolderContext, edits = emptyBatchRename(), page = 0): ModalView {
  const preview = previewBatchRename(context, edits)
  return {
    type: 'modal', callback_id: 'kit_frame_folder_preview', private_metadata: JSON.stringify({ id: context.folder.id, generation: context.folder.generation, form: 'batch', page }),
    title: { type: 'plain_text', text: 'Rename files' }, submit: { type: 'plain_text', text: 'Continue' }, close: { type: 'plain_text', text: 'Cancel' },
    blocks: [
      { type: 'section', text: { type: 'plain_text', text: 'Fill in only what you want to change.' } },
      ...fields.map(([key, label, placeholder]) => ({
        type: 'input' as const, block_id: fieldBlock(key), optional: true, dispatch_action: true,
        label: { type: 'plain_text' as const, text: label },
        element: { type: 'plain_text_input' as const, action_id: 'kit_frame_folder_edit', max_length: MAX_BATCH_RENAME_FIELD,
          placeholder: { type: 'plain_text' as const, text: placeholder },
          dispatch_action_config: { trigger_actions_on: ['on_character_entered' as const] },
          ...(edits[key] && edits[key].length <= MAX_BATCH_RENAME_FIELD ? { initial_value: edits[key] } : {}) },
      })),
      { type: 'section', text: { type: 'plain_text', text: `Filename preview · ${preview.rows.length} files · 🟢 changed` } },
      ...pageBlocks(preview, page),
    ],
  }
}
function confirmation(context: FolderContext, input: Input): ModalView {
  const waiting = context.files.filter(f => f.state === 'awaiting').length
  const view = simpleView(input.cancel ? 'Don’t send' : 'Send to Frame.io', input.cancel
    ? `Leave ${waiting === 1 ? 'this file' : `these ${waiting} files`} in Dropbox and off Frame.io?`
    : `Send ${waiting === 1 ? 'this file' : `these ${waiting} files`} to ${context.folder.folder_path.split('/').slice(5).join(' / ')}? Make sure they’ve finished rendering first.`)
  const preview = input.cancel ? [] : pageBlocks(previewBatchRename(context, requireEdits(input)), input.page ?? 0)
  return { ...view, callback_id: 'kit_frame_folder_confirm', private_metadata: JSON.stringify(input), submit: { type: 'plain_text', text: input.cancel ? 'Don’t send' : 'Send' },
    blocks: [...view.blocks, ...preview, ...(!input.cancel ? [{ type: 'actions' as const, elements: [{ type: 'button' as const, action_id: 'kit_frame_folder_back', text: { type: 'plain_text' as const, text: 'Rename' } }] }] : [])] }
}
function requireEdits(input: Input): BatchRename {
  if (!input.edits || fields.some(([key]) => typeof input.edits?.[key] !== 'string')) {
    throw new Error('The naming form changed. Reopen the latest folder card; nothing new was approved.')
  }
  return input.edits
}

export function registerUploadFolderHandlers(app: App): void {
  const previewPending = new Map<string, symbol>()
  app.action(/^kit_frame_folder_(send|review|cancel|more)$/, async ({ ack, body, action, client }) => {
    await ack()
    let viewId: string | undefined
    try {
      const value = action.type === 'overflow' ? action.selected_option.value : 'value' in action ? action.value : undefined
      if (!value || !('trigger_id' in body)) throw new Error('Please use the latest upload message.')
      viewId = (await client.views.open({ trigger_id: body.trigger_id, view: simpleView('Folder upload', 'Loading folder…') })).view?.id
      if (!viewId) throw new Error('Slack could not open the folder review.')
      const input = JSON.parse(value) as Input
      const context = await authorized(input, body.team?.id || '', body.user.id)
      const pressed = 'action_id' in action ? action.action_id : ''
      if (pressed === 'kit_frame_folder_send') {
        // Names stay as they are, so go straight to the final check.
        const send: Input = { ...input, form: 'batch', edits: emptyBatchRename(), page: 0 }
        const preview = previewBatchRename(context, emptyBatchRename())
        await client.views.update({ view_id: viewId, view: preview.error ? folderReviewModal(context) : confirmation(context, send) })
      } else if (pressed === 'kit_frame_folder_cancel' || pressed === 'kit_frame_folder_more') {
        await client.views.update({ view_id: viewId, view: confirmation(context, { ...input, cancel: true }) })
      } else {
        await client.views.update({ view_id: viewId, view: folderReviewModal(context) })
      }
    } catch (error) {
      uploadReviewDiagnostic('folder_form_failed', { actor: body.user.id, error })
      const text = error instanceof Error ? error.message : 'Could not open folder review.'
      if (viewId) await client.views.update({ view_id: viewId, view: simpleView('Not sent yet', text) })
      else await client.chat.postMessage({ channel: body.user.id, text })
    }
  })
  app.action('kit_frame_folder_edit', async ({ ack, action, body, client }) => {
    await ack()
    if (!('view' in body) || body.view?.callback_id !== 'kit_frame_folder_preview' || !body.view.hash) return
    if (action.type !== 'plain_text_input' || !fields.some(([key]) => fieldBlock(key) === action.block_id)) return
    const view = body.view
    const pending = Symbol()
    previewPending.set(view.id, pending)
    try {
      // Coalesce fast typing and use Slack's hash so an older result cannot
      // replace the confirmation after the reviewer clicks Continue.
      await new Promise(resolve => setTimeout(resolve, 350))
      if (previewPending.get(view.id) !== pending) return
      const input = JSON.parse(view.private_metadata) as Input
      const context = await authorized(input, body.team?.id || '', body.user.id)
      if (previewPending.get(view.id) !== pending) return
      const edits = renameEdits(view.state?.values ?? {}, action)
      await client.views.update({ view_id: view.id, hash: view.hash, view: folderReviewModal(context, edits, input.page) })
    } catch {
      // The authoritative validation runs on Continue. A stale hash or a
      // failed refresh must never interrupt editing or change upload state.
    } finally {
      if (previewPending.get(view.id) === pending) previewPending.delete(view.id)
    }
  })
  app.action(/^kit_frame_folder_page_(next|previous)$/, async ({ ack, body, action, client }) => {
    await ack()
    if (!('view' in body) || !body.view?.hash || !('value' in action)) return
    const view = body.view
    previewPending.delete(view.id)
    try {
      const input = JSON.parse(view.private_metadata || '') as Input
      const context = await authorized(input, body.team?.id || '', body.user.id)
      const page = Number(action.value)
      if (!Number.isInteger(page) || page < 0 || page * 20 >= context.files.filter(f => f.state === 'awaiting').length) return
      const next = view.callback_id === 'kit_frame_folder_preview'
        ? folderReviewModal(context, renameEdits(view.state?.values ?? {}), page)
        : confirmation(context, { ...input, page })
      await client.views.update({ view_id: view.id, hash: view.hash, view: next })
    } catch { console.warn('[upload-folder] Preview page deferred') }
  })
  app.view('kit_frame_folder_preview', async ({ ack, body, view, client }) => {
    previewPending.delete(view.id)
    await ack({ response_action: 'update', view: simpleView('Folder upload', 'Preparing filenames…') })
    try {
      const input = JSON.parse(view.private_metadata) as Input
      const context = await authorized(input, body.team?.id || '', body.user.id)
      if (input.form !== 'batch') throw new Error('The naming form changed. Open the latest folder card.')
      input.edits = renameEdits(view.state.values)
      input.page = 0
      const preview = previewBatchRename(context, input.edits)
      await client.views.update({ view_id: view.id, view: preview.error ? folderReviewModal(context, input.edits) : confirmation(context, input) })
    } catch (error) {
      await client.views.update({ view_id: view.id, view: simpleView('Not sent yet', error instanceof Error ? error.message : 'Could not prepare filenames.') })
    }
  })
  app.action('kit_frame_folder_back', async ({ ack, body, client }) => {
    await ack()
    if (!('view' in body) || !body.view) return
    try {
      const input = JSON.parse(body.view.private_metadata || '') as Input
      const context = await authorized(input, body.team?.id || '', body.user.id)
      await client.views.update({ view_id: body.view.id, view: folderReviewModal(context, requireEdits(input)) })
    } catch (error) {
      await client.views.update({ view_id: body.view.id, view: simpleView('Not sent yet', error instanceof Error ? error.message : 'Folder changed.') })
    }
  })
  app.view('kit_frame_folder_confirm', async ({ ack, body, view, client }) => {
    await ack({ response_action: 'update', view: simpleView('Folder upload', 'Checking the files…') })
    try {
      const input = JSON.parse(view.private_metadata) as Input
      const context = await authorized(input, body.team?.id || '', body.user.id)
      const names = input.cancel ? [] : batchFolderNames(context, requireEdits(input))
      if (!input.cancel) {
        const files = context.files.filter(f => f.state === 'awaiting')
        for (let start = 0; start < files.length; start += 4) {
          const verified = await Promise.all(files.slice(start, start + 4).map(async row => {
            try { return await verifyApprovalSource(row) } catch { return false }
          }))
          if (verified.some(ok => !ok)) throw new Error('A Dropbox file moved or changed. Open the latest folder request; nothing new was approved.')
        }
      }
      const won = await folderRpc<boolean>('decide_frame_upload_folder', {
        p_id: context.folder.id, p_workspace: context.folder.workspace_id, p_actor: body.user.id,
        p_generation: input.generation, p_names: names, p_cancel: input.cancel === true,
      })
      if (!won) throw new Error('Another reviewer decided this folder, or its files changed. Nothing new was approved by this submission.')
      await client.views.update({ view_id: view.id, view: simpleView(input.cancel ? 'Not sent' : 'On the way', input.cancel
        ? 'Those files stay in Dropbox.'
        : `${names.length === 1 ? 'Your file is' : `${names.length} files are`} on the way to Frame.io. If a name is already taken, I’ll ask you what to do.`) })
      try { await syncUploadFolderNotices(app, context.files.find(f => f.state === 'awaiting')?.id) }
      catch { console.warn('[upload-folder] Decision card refresh deferred') }
    } catch (error) {
      await client.views.update({ view_id: view.id, view: simpleView('Not sent yet', error instanceof Error ? error.message : 'Could not confirm folder upload.') })
    }
  })
}
