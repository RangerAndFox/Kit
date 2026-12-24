import type { WebClient } from '@slack/web-api'
import { createAdminClient } from '../../../src/lib/supabase/admin'
import { resolveUserContext, type UserContext } from '../../../src/lib/inngest/access-control'
import { KIT_COMMANDS, type KitCommandName } from './command-catalog'

/** Resolve the actual bot team, never fall back to an arbitrary workspace. */
export async function commandActor(client: WebClient, userId: string, suppliedTeam: string): Promise<{ teamId: string; user: UserContext }> {
  const auth = await client.auth.test()
  const teamId = auth.team_id
  if (!auth.ok || !teamId || (suppliedTeam && suppliedTeam !== teamId)) throw new Error('Workspace identity could not be verified')
  const { data, error } = await createAdminClient().from('workspaces').select('id').eq('slack_team_id', teamId).maybeSingle()
  if (error || !data) throw new Error('Workspace is not connected to Kit')
  const user = await resolveUserContext(data.id, userId)
  if (!user) throw new Error('Your Kit role is not configured; ask an admin to add you')
  return { teamId, user }
}

export function canUseCommand(tier: UserContext['tier'], command: KitCommandName): boolean {
  const rank = { artist: 0, producer: 1, admin: 2 }
  return rank[tier] >= rank[KIT_COMMANDS[command].tier]
}
