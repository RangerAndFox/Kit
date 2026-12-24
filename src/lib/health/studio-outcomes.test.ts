import { it } from 'node:test'
import assert from 'node:assert/strict'
import { projectNumber, voiceBlocker } from './studio-outcomes'

it('never includes project names, provider IDs or messages in outcome alerts', () => {
  assert.equal(projectNumber({ projects: { project_code: '2652-Private' } }), '2652')
  assert.equal(projectNumber({ projects: [{ project_code: '<@U1>' }] }), 'unidentified project')
})
it('a heartbeat is not proof of browser readiness', () => {
  const now = Date.now()
  const worker = (status: string, age: number) => ({ status, last_seen_at: new Date(now - age).toISOString() })
  assert.match(voiceBlocker([worker('needs_login', 0), worker('idle', 310000)], now), /without a ready/)
  assert.match(voiceBlocker([worker('working', 0)], now), /Check the worker queue/)
})
