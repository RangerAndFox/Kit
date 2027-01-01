import { randomUUID } from 'node:crypto'
import type { App } from '@slack/bolt'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createAdminClient } from '../../../src/lib/supabase/admin'
import { uploadReviewers } from '../../../src/lib/delivery/upload-approval'
import { getUploadApproval } from '../../../src/lib/delivery/upload-approval-store'
import { isVideoFilename } from '../../../src/lib/delivery/pairing'
import type { FolderContext } from '../../../src/lib/delivery/upload-folder'
import { folderRpc, prepareUploadFolder } from '../../../src/lib/delivery/upload-folder-store'
import { frameioPublicUrl } from '../../../src/lib/frameio/safe-fetch'
import { deliverSlackOnce } from '../../../src/lib/slack/durable-delivery'
import { collisionCard } from './upload-collision'
import { uploadFolderCard } from './upload-folder-card'

/** One durable Slack receipt and sender lease per outgoing batch folder. */
export async function syncUploadFolderNotices(app: App, requestId?: string): Promise<void> {
  const groups = await folderRpc<Array<{ project_id: string; folder_path: string }>>('list_frame_upload_folder_notices', { p_request: requestId || null })
  for (const group of groups || []) {
    const token = randomUUID()
    let context: FolderContext | undefined, leased = false, success = false
    try {
      context = await prepareUploadFolder(group.project_id, group.folder_path)
      leased = await folderRpc<boolean>('claim_frame_upload_folder_notice', { p_id: context.folder.id, p_token: token })
      if (!leased) continue
      context = await prepareUploadFolder(group.project_id, group.folder_path)
      const { folder } = context
      if (!folder.slack_message_ts && !context.files.some(f => ['awaiting', 'collision'].includes(f.state))) {
        success = true
        continue // Do not replay terminal history as a new notification.
      }
      const admin = createAdminClient()
      const db = admin as unknown as SupabaseClient
      const { data: project, error } = await db.from('projects').select('project_manager_slack_id,external_ids,project_code,name')
        .eq('id', folder.project_id).eq('workspace_id', folder.workspace_id).single()
      if (error || !project) throw new Error('Folder project unavailable')
      const users = uploadReviewers(project)
      if (!users.length) throw new Error('No project reviewers configured')
      const channel = (await app.client.conversations.open({ users: users.join(',') })).channel?.id
      if (!channel || (folder.slack_channel_id && folder.slack_channel_id !== channel) ||
        context.slots.some(s => s.slack_channel_id && s.slack_channel_id !== channel)) throw new Error('Private reviewer group changed')
      const save = async (ts?: string) => {
        if (!await folderRpc<boolean>('save_frame_upload_folder_notice', { p_id: folder.id, p_token: token, p_channel: channel, p_ts: ts || null })) throw new Error('Folder sender lease changed')
      }
      await save()
      const content = uploadFolderCard(context, `${project.project_code} — ${project.name}`)
      let ts = folder.slack_message_ts
      if (ts) await app.client.chat.update({ channel, ts, ...content })
      else ts = await deliverSlackOnce({ key: `frame-upload-folder:${folder.id}`, channel, ...content })
      if (!ts) throw new Error('Missing Slack receipt')
      await save(ts)
      // Close previous individual cards in place. Never delete history or repost them.
      const old = [
        ...context.slots.filter(s => !s.folder_notice_closed),
        ...context.legacy,
      ]
      const edited = new Set<string>()
      let noticesClean = true
      for (const copy of old) {
        if (!copy.slack_channel_id || !copy.slack_message_ts || copy.slack_message_ts === ts) continue
        const key = `${copy.slack_channel_id}:${copy.slack_message_ts}`
        if (edited.has(key)) continue
        await save()
        try {
          await app.client.chat.update({ channel: copy.slack_channel_id, ts: copy.slack_message_ts,
          text: 'Moved to the folder message.', blocks: [{ type: 'section', text: { type: 'plain_text', text: 'This is now part of the message for the whole folder.' } }] })
        } catch {
          noticesClean = false
          console.warn('[upload-folder] Individual card cleanup deferred', copy.id)
        }
        edited.add(key)
      }
      const announced = new Set<string>()
      for (const dirty of context.dirty) {
        const row = await getUploadApproval(dirty.id)
        if (row.project_id !== folder.project_id || row.workspace_id !== folder.workspace_id) throw new Error('Folder outcome scope changed')
        if (row.state === 'complete' && row.approved_at && row.frame_file_id && isVideoFilename(row.source_path)) {
          try {
            // Use the verified transfer's containing folder, not the file URL
            // or the Dropbox folder that grouped the approval.
            const { data: transfer, error } = await admin.from('frameio_delivery_transfers')
              .select('frameio_folder_id,frameio_share_url')
              .eq('project_id', folder.project_id).eq('dropbox_file_id', row.source_file_id).eq('dropbox_rev', row.source_rev)
              .eq('frameio_file_id', row.frame_file_id).eq('state', 'ready').is('retired_at', null).maybeSingle()
            if (error) throw new Error('Ready video transfer could not be read')
            if (transfer?.frameio_share_url && transfer.frameio_folder_id) {
              const url = frameioPublicUrl(transfer.frameio_share_url).href
              if (/[<>|]/.test(url)) throw new Error('Unexpected Frame.io folder URL')
              // Batch rows share an approval timestamp, including after a
              // collision decision. Several videos in one destination need one reply.
              const folderLabel = folder.folder_path.slice(folder.folder_path.lastIndexOf('/') + 1).replace(/[<>|&]/g, ' ').toUpperCase()
              const key = `frame-upload-ready:${folder.id}:${row.approved_at}:${transfer.frameio_folder_id}`
              if (!announced.has(key)) {
                await save(ts)
                await deliverSlackOnce({ key, channel, threadTs: ts,
                  text: `<${url.replace(/&/g, '&amp;')}|${folderLabel}> is on Frame.io.` })
                announced.add(key)
              }
            }
          } catch {
            noticesClean = false
            console.warn('[upload-folder] Frame.io folder link delivery deferred', row.id)
          }
        }
        // Actual same-name conflicts still belong only to the original approver.
        if (row.state !== 'collision' && !row.collision_message_ts) continue
        if (!row.approved_by) throw new Error('Missing collision owner')
        const dm = row.collision_channel_id || (await app.client.conversations.open({ users: row.approved_by })).channel?.id
        if (!dm) throw new Error('Approver DM unavailable')
        const card = collisionCard(row)
        let collisionTs = row.collision_message_ts
        await save()
        if (collisionTs) await app.client.chat.update({ channel: dm, ts: collisionTs, ...card })
        else collisionTs = await deliverSlackOnce({ key: `frame-upload-collision:${row.id}`, channel: dm, ...card })
        const result = await db.from('frame_upload_approvals').update({ collision_channel_id: dm, collision_message_ts: collisionTs })
          .eq('id', row.id).eq('workspace_id', folder.workspace_id).eq('approved_by', row.approved_by)
        if (result.error) throw new Error('Collision receipt checkpoint failed')
      }
      success = noticesClean
    } catch {
      console.warn('[upload-folder] Folder card refresh deferred', group.project_id)
    } finally {
      if (context && leased) await folderRpc('finish_frame_upload_folder_notice', {
        p_id: context.folder.id, p_token: token, p_generation: context.folder.generation, p_success: success, p_seen: context.dirty,
      })
    }
  }
}
