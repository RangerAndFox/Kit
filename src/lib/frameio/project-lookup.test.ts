import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { findFrameioProject, readFrameioList, type KitProjectRow } from './project-lookup'
import { countByStatus, listReviewFiles, readComments } from './review'

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const row = (code: string, name: string, frame: number | null, extra: Partial<KitProjectRow> = {}): KitProjectRow => ({
  project_code: code, name, client: code.split('-')[1] || null, status: 'active', slack_channel_id: null,
  external_links: frame == null ? { slack_id: `C${code}` } : { slack_id: `C${code}`, frameio_id: id(frame), frameio: `https://next.frame.io/project/${id(frame)}` },
  ...extra,
})
const ROWS = [
  row('2651-Microsoft', 'Work IQ: Agentic Retail', 51), row('2652-Microsoft', 'Biz Apps Work IQ', 52),
  row('2635-Riot', 'Valorant Exploration', 35), row('2635-RIOT', 'Pitch for Valorant', 35),
  row('2701', '10th Year', null), row('2701-SilentHouse', 'Stadium', 71),
  row('2630A-Internal', 'Marshmallow Man', 30), row('2630B', 'Halloween', 31),
  row('2642-Microsoft', 'CS Teams', 42), row('2642b-Microsoft', 'Customer Service Sizzle', 43),
  row('2640-Microsoft', 'Sales Sizzle', null), row('2501-Old', 'Legacy', null, { external_ids: { frameio_project_id: id(25) } }),
]
function find(payload: Record<string, unknown>, remote: Array<Record<string, unknown>> = []) {
  let searched = false
  const result = findFrameioProject({ workspaceId: 'w', requesterTier: 'producer', ...payload }, '/projects', {
    loadProjects: async () => ROWS,
    fetchPage: async () => { searched = true; return { data: remote } },
  })
  return result.then((value) => ({ value, searched }))
}
const found = async (payload: Record<string, unknown>) => {
  const { value } = await find(payload)
  assert.ok(value.ok, JSON.stringify(value))
  return value
}

describe('findFrameioProject', () => {
  it('finds a project from its number however it is written', async () => {
    for (const project of ['2651', '#2651', 'project 2651', '2651-Microsoft', '2651_Microsoft_Work_IQ']) {
      assert.equal((await found({ project })).id, id(51), project)
    }
    assert.equal((await found({ projectId: '2651' })).id, id(51))
    assert.equal((await found({ project: '2501' })).id, id(25))
    assert.equal((await found({ project: 2651 })).id, id(51))
  })
  it('keeps lettered numbers apart and lists them when the letter is missing', async () => {
    assert.equal((await found({ project: '2642' })).id, id(42))
    assert.equal((await found({ project: '2642B' })).id, id(43))
    const { value } = await find({ project: '2630' })
    assert.ok(!value.ok && /Marshmallow Man.*Halloween/.test(value.error))
  })
  it('treats two records of one Frame.io project as one match', async () => {
    assert.equal((await found({ project: '2635' })).id, id(35))
  })
  it('names a second project that shares the number but is not linked', async () => {
    const value = await found({ project: '2701' })
    assert.equal(value.id, id(71))
    assert.match(value.note || '', /10th Year/)
  })
  it('finds by name, and asks when a name is ambiguous', async () => {
    assert.equal((await found({ project: 'agentic retail' })).id, id(51))
    const { value } = await find({ project: 'work iq' })
    assert.ok(!value.ok && /2651.*2652/.test(value.error))
  })
  it('uses the channel when no project is named', async () => {
    assert.equal((await found({ channelId: 'C2651-Microsoft' })).id, id(51))
    assert.equal((await find({ channelId: 'Cnone' })).value.ok, false)
  })
  it('accepts a Frame.io id or link unchanged', async () => {
    assert.equal((await found({ projectId: id(9) })).id, id(9))
    assert.equal((await found({ project: `https://next.frame.io/project/${id(9)}` })).id, id(9))
  })
  it('limits artists to the project of the channel they are in', async () => {
    assert.equal((await find({ requesterTier: 'artist', project: '2652', channelId: 'C2651-Microsoft' })).value.ok, false)
    assert.equal((await found({ requesterTier: 'artist', project: '2651', channelId: 'C2651-Microsoft' })).id, id(51))
    const unlinked = await find({ requesterTier: 'artist', channelId: 'C2640-Microsoft' })
    assert.equal(unlinked.searched, false)
  })
  it('searches Frame.io only for unlinked projects and never returns another project\'s', async () => {
    assert.equal((await find({ project: '2651' })).searched, false)
    const hit = await find({ project: '2640' }, [{ id: id(40), name: '2640_Microsoft_Sales' }, { id: id(51), name: '2640 wrong link' }])
    assert.ok(hit.value.ok && hit.value.id === id(40))
    const miss = await find({ project: '1999' }, [{ id: id(2), name: '2001_Other' }])
    assert.ok(!miss.value.ok && /No project matches/.test(miss.value.error))
  })
})

describe('Frame.io v4 review reads', () => {
  const status = (name: string) => [{ field_definition_name: 'Status', field_type: 'select', value: [{ id: 's', display_name: name }] }]
  it('reads files inside folders and version stacks with their real status', async () => {
    const pages: Record<string, unknown> = {
      '/accounts/a/folders/root/children?include=metadata': { data: [{ type: 'folder', id: 'f', name: '04_EXPORTS' }] },
      '/accounts/a/folders/f/children?include=metadata': {
        data: [{ type: 'file', id: '1', name: 'v1.mp4', created_at: '2026-01-01', metadata: status('Approved') }],
        links: { next: '/v4/accounts/a/folders/f/children?after=x' },
      },
      '/accounts/a/folders/f/children?after=x&include=metadata': {
        data: [{ type: 'version_stack', id: 's', name: 'stack', created_at: '2026-01-01', head_version: { id: '2', name: 'v2.mp4', created_at: '2026-02-01' }, metadata: status('In Progress') }],
      },
    }
    const { files, complete } = await listReviewFiles('a', 'root', async (path) => {
      if (!pages[path]) throw new Error(`unexpected ${path}`)
      return pages[path]
    })
    assert.equal(complete, true)
    assert.deepEqual(files.map((file) => [file.fileId, file.name, file.folder, file.status]), [
      ['2', 'v2.mp4', '04_EXPORTS', 'In Progress'], ['1', 'v1.mp4', '04_EXPORTS', 'Approved'],
    ])
    assert.deepEqual(countByStatus(files), { 'In Progress': 1, Approved: 1 })
  })
  it('names comment authors and reads completion, newest first', async () => {
    const { comments } = await readComments('a', '1', async (path) => {
      assert.match(path, /include=owner/)
      return { data: [
        { id: 'a', text: 'old', created_at: '2026-01-01', completed_at: '2026-01-02', owner: { name: 'Sara' } },
        { id: 'b', text: 'new', created_at: '2026-01-03' },
      ] }
    })
    assert.deepEqual(comments.map((c) => [c.text, c.author, c.completed]), [['new', 'Unknown', false], ['old', 'Sara', true]])
  })
  it('reports a partial list when the page cap is reached', async () => {
    const list = await readFrameioList('/x', async () => ({ data: [{}], links: { next: '/x?after=1' } }), 2)
    assert.deepEqual([list.items.length, list.complete], [2, false])
  })
})
