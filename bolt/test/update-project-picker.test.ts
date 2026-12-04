import { describe, expect, it, vi } from 'vitest'
import type { App } from '@slack/bolt'

const { actor, database } = vi.hoisted(() => ({ actor: vi.fn(), database: vi.fn() }))
vi.mock('../src/handlers/command-access', async importOriginal => ({
  ...await importOriginal<typeof import('../src/handlers/command-access')>(),
  commandActor: actor,
}))
vi.mock('../../src/lib/supabase/admin', () => ({ createAdminClient: database }))
import { registerInteractionHandlers } from '../src/handlers/interactions'

describe('update project picker permissions', () => {
  it('blocks a selection after producer access was removed, before reading or adopting a project', async () => {
    const postEphemeral = vi.fn()
    const open = vi.fn()
    const client = { chat: { postEphemeral }, views: { open } }
    const actions = new Map<string, (input: unknown) => Promise<void>>()
    registerInteractionHandlers({ client, action: actions.set.bind(actions), view: vi.fn() } as unknown as App)
    actor.mockResolvedValueOnce({ user: { workspaceId: 'workspace', tier: 'artist' } })
    const ack = vi.fn()
    await actions.get('kit_pick_update_project')!({
      ack,
      client,
      body: { user: { id: 'U1' }, team: { id: 'T1' }, channel: { id: 'D1' },
        trigger_id: 'fresh-click', actions: [{ selected_option: { value: JSON.stringify({ p: 'project2647' }) } }] },
    })
    expect(ack).toHaveBeenCalledOnce()
    expect(actor).toHaveBeenCalledWith(client, 'U1', 'T1')
    expect(open).not.toHaveBeenCalled()
    expect(database).not.toHaveBeenCalled()
    expect(postEphemeral).toHaveBeenCalledWith(expect.objectContaining({ channel: 'D1', user: 'U1' }))
  })
})
