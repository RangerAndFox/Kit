import type { KnownBlock, RichTextSection } from '@slack/types'
import { folderDropboxUrl, type FolderContext, type RenamePreview } from '../../../src/lib/delivery/upload-folder'

const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
export function uploadFolderCard(context: FolderContext, label: string): { text: string; blocks: KnownBlock[] } {
  const { folder, files } = context
  const pending = files.filter(f => f.state === 'awaiting')
  const active = files.filter(f => ['approved', 'uploading'].includes(f.state)).length
  const collisions = files.filter(f => f.state === 'collision').length
  const complete = files.filter(f => f.state === 'complete').length
  const blocked = files.filter(f => ['needs_review', 'failed'].includes(f.state)).length
  const text = pending.length ? `Files were added to Dropbox — ${label}` : `Folder upload — ${label}: ${blocked ? 'verification needed' : active ? 'uploading' : collisions ? 'duplicate review needed' : 'review complete'}`
  const lines = [`*${escape(label)}*`, `Files were added to <${folderDropboxUrl(folder.folder_path)}|Dropbox>.`]
  if (pending.length) {
    lines.push(`${pending.length} file${pending.length === 1 ? '' : 's'} ready for review.`)
    lines.push('Keep the filenames or batch rename them before uploading.')
  }
  const total = complete + active + collisions + blocked
  if (total) lines.push(`${complete}/${total} uploaded · ${active} in progress`)
  if (collisions) lines.push(`${collisions} awaiting a duplicate decision.`)
  if (blocked) lines.push(`${blocked} need verification. Check Frame before retrying.`)
  const blocks: KnownBlock[] = [{ type: 'section', text: { type: 'mrkdwn', text: lines.join('\n') } }]
  if (pending.length) blocks.push({ type: 'actions', elements: [
    { type: 'button', action_id: 'kit_frame_folder_review', value: JSON.stringify({ id: folder.id, generation: folder.generation }), text: { type: 'plain_text', text: 'UPLOAD TO FRAME' }, style: 'primary' },
    { type: 'button', action_id: 'kit_frame_folder_cancel', value: JSON.stringify({ id: folder.id, generation: folder.generation }), text: { type: 'plain_text', text: 'CANCEL UPLOAD' } },
  ] })
  return { text, blocks }
}
export function folderNamePreview(preview: RenamePreview): KnownBlock[] {
  const sections = preview.rows.map(({ original, name, parts }): RichTextSection => {
    if (name === original) return { type: 'rich_text_section', elements: [{ type: 'text', text: original }] }
    return {
      type: 'rich_text_section',
      elements: [
        { type: 'emoji', name: 'green_circle' },
        { type: 'text', text: ` ${original} → ` },
        ...(!name || name.length > 240 ? [{ type: 'text' as const, text: name ? `${name.slice(0, 240)}…` : '(empty filename)' }]
          : parts.map(part => ({ type: 'text' as const, text: part.text, ...(part.changed ? { style: { bold: true } } : {}) }))),
      ],
    }
  })
  // Use literal rich text (not mrkdwn) so filenames cannot create Slack mentions or links.
  const blocks: KnownBlock[] = []
  if (preview.error) blocks.push({ type: 'section', text: { type: 'plain_text', text: preview.error } })
  for (let i = 0; i < sections.length; i += 10) {
    blocks.push({ type: 'rich_text', elements: [{ type: 'rich_text_list', style: 'bullet', elements: sections.slice(i, i + 10) }] })
  }
  return blocks
}
