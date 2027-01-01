import type { SupabaseClient } from '@supabase/supabase-js'
import { createAdminClient } from '../supabase/admin'
import { runHealthProbe } from './probe'
import type { CheckResult } from './diff'

type Row = Record<string, unknown>
type Read = PromiseLike<{ data: unknown; error: unknown }>
async function rows(query: Read): Promise<Row[]> {
  const result = await query
  if (result.error || !Array.isArray(result.data)) throw new Error('Outcome data unavailable')
  return result.data
}

export function projectNumber(row: Row): string {
  const project = Array.isArray(row.projects) ? row.projects[0] : row.projects
  return String(project?.project_code || '').match(/^\d{4,6}\b/)?.[0] || 'unidentified project'
}

export function voiceBlocker(workers: Row[], now: number) {
  const ready = workers.some(w => {
    const age = now - Date.parse(String(w.last_seen_at))
    return age >= -60_000 && age <= 300_000 && ['working', 'idle'].includes(String(w.status))
  })
  return ready ? 'Voice work waiting over 30 min. Check the worker queue.'
    : 'Voice work waiting over 30 min without a ready worker. Review backlog before signing in.'
}

/** True when several briefings in a row were attempted and none arrived. */
export function briefingsStoppedArriving(latest: Row[]): boolean {
  return latest.length >= 3 && latest.every(row => row.status !== 'sent')
}

export function studioOutcomeProbes(now = Date.now()): Promise<CheckResult>[] {
  const before = (minutes: number) => new Date(now - minutes * 60_000).toISOString()
  const db = () => createAdminClient() as unknown as SupabaseClient
  const check = (key: string, label: string, inspect: (signal: AbortSignal) => Promise<string | null>) =>
    runHealthProbe(key, label, async signal => {
      const issue = await inspect(signal)
      if (issue) throw new Error(issue)
      return 'No overdue work detected'
    }).then(result => result.detail === 'Outcome data unavailable' ? { ...result, unknown: true } : result)
  return [
    check('project-sync', 'Project sync', async signal => {
      const [incident] = await rows(db().from('project_sync_incidents').select('projects(project_code)')
        .is('resolved_at', null).gte('failure_count', 3).lt('first_failed_at', before(15))
        .order('first_failed_at').limit(1).abortSignal(signal))
      return incident ? `${projectNumber(incident)}: repeated sync failures. Check the binding and Slack link in Project Control.` : null
    }),
    check('briefing-receipts', 'Meeting briefing receipts', async signal => {
      const [stalled] = await rows(db().from('meeting_briefing_deliveries').select('status')
        .gte('created_at', before(1440))
        .or(`and(status.in.(claimed,posting),lease_expires_at.lt.${before(5)}),and(status.in.(failed,unconfirmed,pending),updated_at.lt.${before(10)})`)
        .limit(1).abortSignal(signal))
      if (stalled) return 'Missing briefing receipt in the last day. Verify the private DM route; do not replay past meetings.'
      // A briefing can also fail before it has any delivery row.
      const [missed] = await rows(db().from('meeting_briefings').select('status')
        .in('status', ['pending', 'failed']).gte('meeting_start_time', before(1440)).lt('meeting_start_time', before(0))
        .limit(1).abortSignal(signal))
      if (missed) return 'A meeting in the last day started without its briefing. Check the briefing run.'
      // A one-day window goes green over any quiet day. Stay down until one lands.
      const latest = await rows(db().from('meeting_briefing_deliveries').select('status')
        .gte('created_at', before(14 * 1440)).order('created_at', { ascending: false }).limit(5).abortSignal(signal))
      return briefingsStoppedArriving(latest)
        ? 'None of the latest briefings reached anyone. This clears when one is delivered.' : null
    }),
    check('voice-queue', 'Voice drafts', async signal => {
      const [job] = await rows(db().from('elevenlabs_studio_jobs').select('id')
        .eq('status', 'queued').lt('created_at', before(30)).limit(1).abortSignal(signal))
      if (!job) return null
      const workers = await rows(db().from('elevenlabs_workers').select('status,last_seen_at')
        .in('status', ['idle', 'working']).order('last_seen_at', { ascending: false }).limit(10).abortSignal(signal))
      return voiceBlocker(workers, now)
    }),
    check('upload-routing', 'Upload approval routing', async signal => {
      // Notice retries update the folder timestamp. Age the request itself,
      // not the retry, and never include filenames in an operational alert.
      const folders = await rows(db().from('frame_upload_folder_reviews')
        .select('project_id,first:manifest->0->>id,projects(project_code)')
        .eq('notice_dirty', true).is('slack_message_ts', null).limit(51).abortSignal(signal))
      const ids = folders.map(f => f.first).filter((id): id is string => typeof id === 'string')
      if (ids.length) {
        const [request] = await rows(db().from('frame_upload_approvals').select('id,project_id')
          .in('id', ids).eq('state', 'awaiting').lt('created_at', before(20))
          .order('created_at').limit(1).abortSignal(signal))
        const folder = request && folders.find(f => f.first === request.id && f.project_id === request.project_id)
        if (folder) return `${projectNumber(folder)}: no private upload card after 20 min. Verify producer and CD assignments.`
      }
      if (folders.length > 50) throw new Error('Outcome data unavailable')
      return null
    }),
  ]
}
