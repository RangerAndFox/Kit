import { beforeEach, describe, expect, it, vi } from 'vitest'

const { rows, getSettings, setEnabled } = vi.hoisted(() => ({
  rows: { value: [] as Array<{ id: string; name: string; project_code: string; slack_channel_id: string }> },
  getSettings: vi.fn(),
  setEnabled: vi.fn(),
}))
vi.mock('../../../src/lib/projects/settings', () => ({ getProjectSettings: getSettings, setFrameioUploadEnabled: setEnabled }))
vi.mock('../../../src/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: () => {
      let found = rows.value
      const query = {
        select: () => query,
        eq: () => query,
        limit: () => query,
        then: (done: (result: unknown) => void) => done({ data: found }),
        or: (filter: string) => { found = found.filter((row) => filter.includes(`slack_channel_id.eq.${row.slack_channel_id}`)); return query },
        ilike: (_: string, pattern: string) => { found = found.filter((row) => row.project_code.startsWith(pattern.replace(/%/g, ''))); return query },
        maybeSingle: async () => ({ data: found[0] || null }),
      }
      return query
    },
  }),
}))

import { frameioUploads } from './frameio-toggle'
import type { UserContext } from '../../../src/lib/inngest/access-control'

const as = (tier: string) => ({ channelId: 'CHERE123', userId: 'U1', workspaceId: 'w1', caller: { tier } as unknown as UserContext })

beforeEach(() => {
  vi.clearAllMocks()
  rows.value = [
    { id: 'here', name: 'This Channel', project_code: '2600', slack_channel_id: 'CHERE123' },
    { id: 'retail', name: 'Retail', project_code: '2651', slack_channel_id: 'CRETAIL1' },
  ]
  getSettings.mockResolvedValue({ frameio_upload_enabled: true })
})

describe('frameioUploads', () => {
  it.each([[{ action: 'off', project: '2651' }, 'retail'], [{ action: 'off', project: 'CRETAIL1' }, 'retail'], [{ action: 'off' }, 'here']] as const)(
    'changes the named project, or this channel\'s: %o', async (request, id) => {
      expect(await frameioUploads(request, as('producer'))).toContain('upload is off')
      expect(setEnabled).toHaveBeenCalledWith(id, false, 'U1')
    })

  it('never falls back to this channel when the named project is unknown', async () => {
    expect(await frameioUploads({ action: 'off', project: '9999' }, as('producer'))).toContain('nothing changed')
    expect(setEnabled).not.toHaveBeenCalled()
  })

  it.each([['2612', 'plain'], ['2612B', 'letter']])('matches the exact project number %s', async (project, id) => {
    rows.value.push({ id: 'letter', name: 'B', project_code: '2612B-retail', slack_channel_id: 'C1' }, { id: 'plain', name: 'A', project_code: '2612', slack_channel_id: 'C2' })
    await frameioUploads({ action: 'off', project }, as('producer'))
    expect(setEnabled).toHaveBeenCalledWith(id, false, 'U1')
  })

  it('changes nothing when two projects share the number', async () => {
    rows.value.push({ id: 'other', name: 'Other', project_code: '2651-other', slack_channel_id: 'C1' })
    expect(await frameioUploads({ action: 'off', project: '2651' }, as('producer'))).toContain('nothing changed')
    expect(setEnabled).not.toHaveBeenCalled()
  })

  it('lets an artist check the setting but not change it', async () => {
    expect(await frameioUploads({ action: 'status' }, as('artist'))).toContain('*on* for *This Channel*')
    expect(await frameioUploads({ action: 'off' }, as('artist'))).toBe('Ask a producer to change delivery settings.')
    expect(setEnabled).not.toHaveBeenCalled()
  })

  it('reports an unchanged setting and a failed save truthfully', async () => {
    expect(await frameioUploads({ action: 'on' }, as('admin'))).toContain('already *on*')
    setEnabled.mockRejectedValueOnce(new Error('db'))
    expect(await frameioUploads({ action: 'off' }, as('admin'))).toContain("couldn't update")
  })
})
