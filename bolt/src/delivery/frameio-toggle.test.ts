/**
 * Run: npx tsx --test bolt/src/delivery/frameio-toggle.test.ts
 */
import { describe, expect, it } from 'vitest'
import { parseFrameioToggleIntent } from './frameio-toggle'

const assert = {
  equal: (actual: unknown, expected: unknown) => expect(actual).toBe(expected),
}

describe('parseFrameioToggleIntent', () => {
  it('"turn off Frame.io upload" → disable', () => {
    assert.equal(parseFrameioToggleIntent('turn off Frame.io upload')?.action, 'disable')
  })

  it('"disable frame upload" → disable', () => {
    assert.equal(parseFrameioToggleIntent('disable frame upload')?.action, 'disable')
  })

  it('ignores ambiguous "no frame for this project" language', () => {
    assert.equal(parseFrameioToggleIntent('no frame for this project'), null)
  })

  it('"skip frame.io" → disable', () => {
    assert.equal(parseFrameioToggleIntent('skip frame.io')?.action, 'disable')
  })

  it('"turn on Frame.io upload" → enable', () => {
    assert.equal(parseFrameioToggleIntent('turn on Frame.io upload')?.action, 'enable')
  })

  it('ignores ambiguous "re-enable frame for this project" language', () => {
    assert.equal(parseFrameioToggleIntent('re-enable frame for this project'), null)
  })

  it('"is frame upload on?" → status', () => {
    assert.equal(parseFrameioToggleIntent('is frame upload on?')?.action, 'status')
  })

  it('"frame.io status" → status', () => {
    assert.equal(parseFrameioToggleIntent('frame.io status')?.action, 'status')
  })

  it('parses a channel reference (DM usage)', () => {
    const r = parseFrameioToggleIntent('turn off frame upload for <#C12345|client-proj>')
    assert.equal(r?.action, 'disable')
    assert.equal(r?.projectRef?.channelId, 'C12345')
  })

  it('parses a project number (DM usage)', () => {
    const r = parseFrameioToggleIntent('disable frame.io upload for project 2654')
    assert.equal(r?.action, 'disable')
    assert.equal(r?.projectRef?.number, '2654')
  })

  it('parses a suffixed project number', () => {
    assert.equal(
      parseFrameioToggleIntent('turn off frame upload for 2612B')?.projectRef?.number,
      '2612B',
    )
  })

  // Real phrasing from production: no "frame" token at all, just "auto upload"
  // plus the project's full safe-name.
  it('"toggle off the auto upload for 2628_Crunchyroll_Rainforest" → disable + 2628', () => {
    const r = parseFrameioToggleIntent(
      'Can you toggle off the auto upload for 2628_Crunchyroll_Rainforest',
    )
    assert.equal(r?.action, 'disable')
    assert.equal(r?.projectRef?.number, '2628')
  })

  it('"disable auto-upload for project 2654" → disable', () => {
    assert.equal(
      parseFrameioToggleIntent('disable auto-upload for project 2654')?.action,
      'disable',
    )
  })

  it('"turn auto-upload back on for 2628" → enable', () => {
    assert.equal(
      parseFrameioToggleIntent('turn auto-upload back on for 2628')?.action,
      'enable',
    )
  })

  it('"is the auto upload on for 2628?" → status (not enable)', () => {
    assert.equal(
      parseFrameioToggleIntent('is the auto upload on for 2628?')?.action,
      'status',
    )
  })

  it('"can you upload the final to 2628 on Friday?" → null (not a toggle)', () => {
    assert.equal(
      parseFrameioToggleIntent('can you upload the final to 2628 on Friday?'),
      null,
    )
  })

  it('vague "turn off the upload please" (no project, no auto) → null', () => {
    assert.equal(parseFrameioToggleIntent('turn off the upload please'), null)
  })

  it('"frame rate is off" → null (avoid editing-chatter false positive)', () => {
    assert.equal(parseFrameioToggleIntent('the frame rate is off on shot 4'), null)
  })

  it('"adjust the keyframe" → null', () => {
    assert.equal(parseFrameioToggleIntent('can you adjust the keyframe timing?'), null)
  })

  it('no toggle/status word → null', () => {
    assert.equal(parseFrameioToggleIntent('the frame.io review looks great'), null)
  })

  // The first one was asked live and got the upload setting back instead of an answer.
  it.each([
    "what's the latest version in Frame.io for project 2651?",
    'did the client add any notes in Frame.io for 2651?',
    'did anyone turn off frame.io upload for 2651?',
    'hey, who disabled the frame.io upload for 2651?',
    'when was the last upload to frame.io for 2651?',
    'is the new cut on Frame.io for 2651?',
    'remove the Frame.io link from the 2651 doc',
    'can you add the Frame.io link for 2651?',
    'start a Frame.io review for 2651',
    'turn on captions and share it to Frame.io for 2651',
    'what is the status of the Frame.io review for 2651?',
  ])('leaves ordinary Frame.io talk to Kit: %s', text => {
    expect(parseFrameioToggleIntent(text)).toBeNull()
  })

  it.each([
    ['is the frame.io upload disabled for 2651?', 'status'],
    ["what's the frame upload status?", 'status'],
    ['is Frame.io still on for 2651?', 'status'],
    ['<@U0AT86B97FA> please stop uploading to Frame.io for 2651', 'disable'],
    ['we want to turn off the Frame.io upload for 2651', 'disable'],
    ['frame upload off for 2651', 'disable'],
    ['Hey Kit, resume Frame.io uploads', 'enable'],
  ])('still understands the setting: %s', (text, action) => {
    expect(parseFrameioToggleIntent(text)?.action).toBe(action)
  })
})
