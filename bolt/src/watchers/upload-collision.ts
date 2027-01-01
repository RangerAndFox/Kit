import type { ModalView, KnownBlock } from '@slack/types'
import { distinctUploadName, type UploadApproval } from '../../../src/lib/delivery/upload-approval'

type Child = { id: string; name: string; type: string }
export type CollisionChoice = { decision: string; name: string; conflict?: { id: string; type: string } }

export function assertCollisionOwner(row: UploadApproval, user: string, version?: number): void {
  if (row.state !== 'collision' || (version !== undefined && version !== row.approval_version)) {
    throw new Error('This duplicate-name request has changed or was already resolved. Open the latest card.')
  }
  if (!row.approved_by || row.approved_by !== user) throw new Error('Only the person who approved this upload can resolve its duplicate filename.')
}

export function collisionChoices(row: UploadApproval, children: Child[]): CollisionChoice[] {
  if (!row.approved_name) throw new Error('The approved filename is missing.')
  const name = row.approved_name
  const matches = children.filter(c => c.name.toLowerCase() === name.toLowerCase())
  if (!matches.length) return [{ decision: 'new', name }, { decision: 'skip', name }]
  const choices: CollisionChoice[] = []
  if (matches.length === 1 && ['file','version_stack'].includes(matches[0].type)) {
    choices.push({ decision: 'replace', name, conflict: { id: matches[0].id, type: matches[0].type } })
  }
  choices.push({ decision: 'keep_both', name: distinctUploadName(name, children.map(c => c.name)) }, { decision: 'skip', name })
  return choices
}

const labels: Record<string,string> = { replace: 'Add as a new version', keep_both: 'Keep both', skip: 'Don’t send it', new: 'Send it' }
export function collisionModal(row: UploadApproval, children: Child[]): ModalView {
  const choices = collisionChoices(row, children)
  const duplicate = !choices.some(c => c.decision === 'new')
  const numbered = choices.find(c => c.decision === 'keep_both')
  return {
    type: 'modal', callback_id: 'kit_frame_collision_choose', private_metadata: JSON.stringify({ id: row.id, version: row.approval_version }),
    title: { type: 'plain_text', text: 'Duplicate filename' }, submit: { type: 'plain_text', text: 'Continue' }, close: { type: 'plain_text', text: 'Cancel' },
    blocks: [
      { type: 'section', text: { type: 'plain_text', text: `${duplicate ? `${row.approved_name} has the same name as a file already on Frame.io.` : `${row.approved_name} is free to use now.`}${numbered ? `\nKeep both will name yours ${numbered.name}.` : ''}${duplicate && !choices.some(c => c.decision === 'replace') ? '\nI can’t tell which file to replace, so that isn’t an option here.' : ''}` } },
      { type: 'input', block_id: 'collision', label: { type: 'plain_text', text: 'What should I do?' }, element: { type: 'static_select', action_id: 'value', options: choices.map(c => ({ value: c.decision, text: { type: 'plain_text', text: labels[c.decision] } })) } },
    ],
  }
}

/** What became of the file once the duplicate name was settled. */
const outcomes: Record<string,string> = {
  approved: 'is on its way to Frame.io.', uploading: 'is on its way to Frame.io.', complete: 'is on Frame.io.',
  skipped: 'wasn’t sent.', superseded: 'was replaced by a newer file, so this one wasn’t sent.',
  needs_review: 'may not have uploaded properly. Check Frame.io before sending it again.',
}

export function collisionCard(row: UploadApproval): { text: string; blocks: KnownBlock[] } {
  const waiting = row.state === 'collision'
  const text = waiting
    ? `${row.approved_name} has the same name as a file already on Frame.io. Add it as a new version, or keep both?`
    : `${row.approved_name} ${outcomes[row.state] || 'no longer needs a choice from you.'}`
  const blocks: KnownBlock[] = [{ type: 'section', text: { type: 'plain_text', text } }]
  if (waiting) blocks.push({ type: 'actions', elements: [{ type: 'button', action_id: 'kit_frame_collision_review', value: row.id, text: { type: 'plain_text', text: 'Choose' }, style: 'primary' }] })
  return { text, blocks }
}
