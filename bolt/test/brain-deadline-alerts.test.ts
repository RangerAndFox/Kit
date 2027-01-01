import { readFileSync } from 'node:fs'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// Use the production CHECK, so a status the database rejects fails here too.
const baseline = readFileSync(new URL('../../supabase/migrations/00000000000000_production_schema_baseline.sql', import.meta.url), 'utf8')
const check = baseline.match(/kit_actions_status_check CHECK \(status = ANY \(ARRAY\[(.*?)\]/)?.[1] || ''
const allowed = [...check.matchAll(/'(\w+)'/g)].map((m) => m[1])

type Row = Record<string, string | null>
type Query = Record<string, (...args: never[]) => unknown>
const db = vi.hoisted(() => ({ tables: {} as Record<string, Record<string, string | null>[]>, insertError: null as string | null }))

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from(table: string) {
      const filters: Array<(r: Row) => boolean> = []
      let patch: Row | null = null
      let remove = false
      let inserted: Row | null = null
      let error: { message: string } | null = null
      const q: Query = {
        select: () => q, limit: () => q,
        eq: (k: string, v: unknown) => (filters.push((r) => r[k] === v), q),
        in: (k: string, v: unknown[]) => (filters.push((r) => v.includes(r[k])), q),
        like: (k: string, v: string) => (filters.push((r) => String(r[k]).endsWith(v.slice(1).replace(/\\(.)/g, '$1'))), q),
        insert: (r: Row) => {
          if (db.insertError) error = { message: db.insertError }
          else if (!allowed.includes(String(r.status))) error = { message: 'kit_actions_status_check' }
          else db.tables[table].push(inserted = { id: `a${db.tables[table].length}`, ...r })
          return q
        },
        update: (p: Row) => (patch = p, q),
        delete: () => (remove = true, q),
        single: async () => ({ data: inserted, error }),
        then: (ok: (v: unknown) => unknown, no: (e: unknown) => unknown) => {
          const data = db.tables[table].filter((r) => filters.every((f) => f(r)))
          if (patch) data.forEach((r) => Object.assign(r, patch))
          if (remove) db.tables[table] = db.tables[table].filter((r) => !data.includes(r))
          return Promise.resolve({ data, error }).then(ok, no)
        },
      }
      return q
    },
  }),
}))

import { type DeadlinePostFn, SlackRejectedError, deadlineAlertText, findDueWatchlistItems, sweepDeadlines } from '../../src/lib/brain/flagger'
import { parseBrain } from '../../src/lib/brain/format'
import { mistakeCatchEnabled } from '../src/brain/handler'

const markdown = (...items: string[]) => `---\nrevision: 1\n---\n\n## Watchlist (deadlines & risks)\n\n${items.map((i) => `- ${i} <!-- src: thread:C1/1.2 conf: 0.9 -->`).join('\n')}\n`
const at = (iso: string) => new Date(iso)

beforeEach(() => {
  db.insertError = null
  db.tables = {
    kit_actions: [],
    projects: [{ id: 'p1', workspace_id: 'w', status: 'active' }, { id: 'p2', workspace_id: 'w', status: 'archived' }],
    brains: [
      { id: 'b1', project_id: 'p1', workspace_id: 'w', slack_channel: 'C1', markdown: markdown('⚠️ 2027-01-15 — final delivery target.') },
      { id: 'b2', project_id: 'p2', workspace_id: 'w', slack_channel: 'C2', markdown: markdown('2027-01-15 — archived work') },
      { id: 'b3', project_id: null, workspace_id: 'w', slack_channel: 'C3', markdown: markdown('2027-01-15 — deleted project') },
    ],
  }
})

describe('deadline sweep', () => {
  const sweep = (now: string, postFn: DeadlinePostFn) => sweepDeadlines({ workspaceId: 'w', now: at(now), postFn })

  it('reads the real status rule', () => expect(allowed).toContain('auto_sent'))

  it('alerts an open project once before the date and once after, not daily', async () => {
    const post = vi.fn(async () => {})
    for (const day of ['11', '12', '13', '14', '15']) await sweep(`2027-01-${day}T15:00:00Z`, post)
    expect(post.mock.calls).toEqual([[{ channelId: 'C1', text: ':warning: *Due Friday, Jan 15:* final delivery target.' }]])
    for (const day of ['16', '17', '18', '25']) await sweep(`2027-01-${day}T15:00:00Z`, post)
    expect(post).toHaveBeenCalledTimes(2)
    expect(post).toHaveBeenLastCalledWith({ channelId: 'C1', text: ':rotating_light: *Was due Friday, Jan 15:* final delivery target.' })
    expect(db.tables.kit_actions.map((a) => a.status)).toEqual(['auto_sent', 'auto_sent'])
  })

  it('reports a failed write instead of calling it a duplicate', async () => {
    db.insertError = 'boom'
    expect(await sweep('2027-01-13T15:00:00Z', vi.fn())).toMatchObject({ failed: 1, deduped: 0, flagged: 0 })
  })

  it('tries again after Slack refuses, but not after a timeout', async () => {
    const refused = vi.fn().mockRejectedValueOnce(new SlackRejectedError('ratelimited')).mockResolvedValue(undefined)
    await sweep('2027-01-13T15:00:00Z', refused)
    expect(await sweep('2027-01-13T16:00:00Z', refused)).toMatchObject({ flagged: 1 })

    db.tables.kit_actions = []
    const timeout = vi.fn().mockRejectedValue(new Error('timeout'))
    await sweep('2027-01-13T15:00:00Z', timeout)
    await sweep('2027-01-13T16:00:00Z', timeout)
    expect(timeout).toHaveBeenCalledTimes(1)
    expect(db.tables.kit_actions.map((a) => a.status)).toEqual(['auto_sent'])
  })

  it('reports an unusable channel once, then leaves it alone', async () => {
    const gone = vi.fn().mockRejectedValue(new SlackRejectedError('is_archived', true))
    expect(await sweep('2027-01-13T15:00:00Z', gone)).toMatchObject({ failed: 1 })
    expect(await sweep('2027-01-13T16:00:00Z', gone)).toMatchObject({ failed: 0, deduped: 1 })
    expect(db.tables.kit_actions.map((a) => a.status)).toEqual(['dismissed'])
  })

  it('mentions people by ID but leaves capitalized words alone', () => {
    const [item] = findDueWatchlistItems(parseBrain(markdown('2027-01-15 — U0B8ZUFKUBG sends UNBRANDED master')), { now: at('2027-01-15T15:00:00Z') })
    expect(deadlineAlertText(item)).toBe(':warning: *Due today:* <@U0B8ZUFKUBG> sends UNBRANDED master')
  })
})

describe('due dates use the studio calendar', () => {
  const days = (now: string, item: string) => findDueWatchlistItems(parseBrain(markdown(item)), { now: at(now) }).map((i) => i.daysUntil)
  it('counts today as today, morning and night', () => {
    expect(days('2027-01-15T15:00:00Z', '2027-01-15 — delivery')).toEqual([0])
    expect(days('2027-01-16T03:30:00Z', '2027-01-15 — delivery')).toEqual([0])
    expect(days('2027-01-16T15:00:00Z', 'Jan 15 — no year given')).toEqual([-1])
    expect(days('2027-01-15T15:00:00Z', '2026-11-06 — old delivery')).toEqual([])
  })
})

describe('in-channel corrections', () => {
  it('are off unless explicitly enabled', () => {
    vi.stubEnv('KIT_BRAIN_MISTAKE_CATCH_ENABLED', '')
    expect(mistakeCatchEnabled()).toBe(false)
    vi.stubEnv('KIT_BRAIN_MISTAKE_CATCH_ENABLED', 'true')
    expect(mistakeCatchEnabled()).toBe(true)
    vi.unstubAllEnvs()
  })
})
