/** Run: npx tsx --test src/lib/inngest/agents/frameio.link.test.ts */
import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { frameioAgent } from './frameio'
import { detectFrameIoLink } from '@/lib/frameio/client'

const realFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = realFetch })

describe('comments from a Frame.io link', () => {
  it('reads the file the link points to, and names it', async () => {
    process.env.FRAMEIO_ACCOUNT_ID = 'ACC'
    process.env.FRAMEIO_TOKEN = 'test'
    const paths: string[] = []
    globalThis.fetch = (async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname
      paths.push(path)
      return Response.json({ data: path.endsWith('/comments')
        ? [{ id: 'c1', text: 'Trim the open', created_at: '2027-01-01', completed_at: null }]
        : { id: 'abc-1', name: 'hero_V3.mp4', type: 'file' } })
    }) as typeof fetch
    const result = await frameioAgent.handler('get_comments', { link: '<https://app.frame.io/player/abc-1>' })
    assert.equal(result.success, true, result.error)
    assert.equal(result.message, '1 comments on hero_V3.mp4')
    assert.deepEqual(paths, ['/v4/accounts/ACC/files/abc-1', '/v4/accounts/ACC/files/abc-1/comments'])
  })
  it('reads the links Kit posts itself', () => {
    const file = '11111111-2222-3333-4444-555555555555'
    assert.equal(detectFrameIoLink(`<https://next.frame.io/project/aaaa-1/view/${file}>`)?.id, file)
    assert.equal(detectFrameIoLink(`https://next.frame.io/share/${file}/`)?.type, 'review')
    // A whole project is not a file, so it is looked up as a project instead.
    assert.equal(detectFrameIoLink('https://next.frame.io/project/aaaa-1'), null)
  })
  it('says so when the link can’t be read', async () => {
    const result = await frameioAgent.handler('get_comments', { link: 'https://example.com/a' })
    assert.equal(result.success, false)
    assert.match(result.error || '', /isn’t a Frame.io/)
  })
})
