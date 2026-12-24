import { expect, it } from 'vitest'
import { specField, specReply } from '../src/handlers/confirmed-specs'

it('only routes direct current project questions to structured specs', () => {
  expect(specField("What's the frame rate?")).toBe('Frame Rate')
  expect(specField("What are the specs?")).toBe('all')
  expect(specField("What are the specs for 2635?")).toBeNull()
  expect(specField("What are the specs with or without X frame?")).toBeNull()
})
it('cites the source and only includes populated shareable fields', () => {
  const answer = specReply('2652', 'all', { Dimensions: '1920x1080', Notes: 'Private', Duration: '<@U111>', 'Frame Rate': 'TBD' })
  expect(answer).toContain('Project Specs')
  expect(answer).toContain('1920x1080')
  expect(answer).not.toMatch(/Private|U111|TBD/)
})
it('does not fill missing requirements with defaults or guesses', () => {
  expect(specReply('2652', 'Frame Rate', { Dimensions: '4K' })).toMatch(/can’t verify.*\?$/)
  expect(specReply('2652', 'all', null)).toMatch(/can’t verify.*\?$/)
})
