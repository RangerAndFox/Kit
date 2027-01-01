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
  const folderName = folder.folder_path.slice(folder.folder_path.lastIndexOf('/') + 1)
  const count = (n: number) => `${n} ${n === 1 ? 'file' : 'files'}`
  const where = `<${folderDropboxUrl(folder.folder_path)}|${escape(folderName)}>`
  const lines: string[] = []
  if (pending.length) lines.push(`${pending.length} new ${pending.length === 1 ? 'file' : 'files'} for *${escape(label)}*, in ${where}. Send to Frame.io?`)
  const total = complete + active + collisions + blocked
  const progress = [
    active && `${count(active)} on the way`,
    collisions && `${count(collisions)} waiting on a name choice`,
    blocked && `${count(blocked)} may not have arrived. Check Frame.io before sending again`,
  ].filter(Boolean).join('. ')
  if (total) lines.push(`${pending.length ? '' : `*${escape(label)}*, ${where}: `}${complete} of ${total} on Frame.io.${progress ? ` ${progress}.` : ''}`)
  if (!lines.length) lines.push(`*${escape(label)}*, ${where}: nothing waiting to send.`)
  const text = pending.length
    ? `${pending.length} new ${pending.length === 1 ? 'file' : 'files'} for ${label}. Send to Frame.io?`
    : `${label}, ${folderName}: ${total ? `${complete} of ${total} on Frame.io` : 'nothing waiting to send'}`
  const blocks: KnownBlock[] = [{ type: 'section', text: { type: 'mrkdwn', text: lines.join('\n') } }]
  const value = JSON.stringify({ id: folder.id, generation: folder.generation })
  if (pending.length) blocks.push({ type: 'actions', elements: [
    { type: 'button', action_id: 'kit_frame_folder_send', value, text: { type: 'plain_text', text: 'Send' }, style: 'primary' },
    { type: 'button', action_id: 'kit_frame_folder_review', value, text: { type: 'plain_text', text: 'Rename first' } },
    { type: 'overflow', action_id: 'kit_frame_folder_more', options: [{ text: { type: 'plain_text', text: 'Don’t send these' }, value }] },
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
