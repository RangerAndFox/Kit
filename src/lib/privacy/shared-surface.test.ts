import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  containsSharedSurfaceSensitiveContent,
  guardSharedSlackReply,
  sanitizeTranscriptForSharedSurface,
  SHARED_CHANNEL_PRIVACY_REPLY,
} from './shared-surface'

describe('shared-surface privacy boundary', () => {
  it('detects financials, client contact details, credentials, contracts, and private material', () => {
    for (const value of [
      'The budget is 35,000 dollars.',
      'Email tara@example.com with feedback.',
      'Call the client at 313-555-0199.',
      'The API key is in the notes.',
      'This is a confidential personal matter.',
      'The SOW includes two review rounds.',
    ]) assert.equal(containsSharedSurfaceSensitiveContent(value), true, value)
    assert.equal(containsSharedSurfaceSensitiveContent('The next review is Tuesday afternoon.'), false)
  })

  it('removes sensitive transcript lines and anonymizes speaker names', () => {
    const safe = sanitizeTranscriptForSharedSurface([
      '[00:01] Tara Nadolny: The review is Tuesday at 2.',
      '[00:08] Steve: Budget is $25,000.',
      '[00:12] Tara Nadolny: Email me at tara@example.com.',
      '[00:18] Steve: Tara Nadolny will review Boardomatic V2 next.',
    ].join('\n'))
    assert.equal(safe, '[00:01] Speaker: The review is Tuesday at 2.\n[00:18] Speaker: External attendee will review Boardomatic V2 next.')
    assert.equal(safe.includes('Tara'), false)
    assert.equal(safe.includes('$25,000'), false)
  })

  it('blocks sensitive final Slack output even if an upstream model ignored instructions', () => {
    assert.equal(guardSharedSlackReply('The client budget is $25,000.'), SHARED_CHANNEL_PRIVACY_REPLY)
    assert.equal(guardSharedSlackReply('The next review is Tuesday.'), 'The next review is Tuesday.')
  })
})

describe('production specs in shared channels', () => {
  it('lets technical rates through the whole reply', () => {
    for (const text of [
      'Confirmed for 2653 · Production Control Center → Project Specs\nFrame Rate: 23.976',
      'The frame rate is 24 fps.', 'Sample rate 48k, bit-rate 50 Mbps, framerates match.',
    ]) assert.equal(guardSharedSlackReply(text), text)
  })
  it('still blocks pricing, including beside a technical rate', () => {
    for (const text of [
      'The day rate is 900.', 'Use the rate card.', 'The rate is 900 a day.', 'Our frame rate card is attached.',
      'Frame rate is 24 and the day rate is 900.', 'Frame rate: 24. Budget: 35k.', 'The quote is ready.',
    ]) assert.equal(guardSharedSlackReply(text), SHARED_CHANNEL_PRIVACY_REPLY, text)
  })
})
