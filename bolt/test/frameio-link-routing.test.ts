import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { App } from '@slack/bolt'

const { createMock, runSpecialist, exportNotes, adhoc, pending, onboard } = vi.hoisted(() => ({ adhoc: vi.fn(), pending: vi.fn(), onboard: vi.fn(), createMock: vi.fn(), runSpecialist: vi.fn(), exportNotes: vi.fn() }))
vi.mock('../src/llm/client', () => ({ anthropic: { messages: { create: createMock } }, ORCHESTRATOR_MODEL: 'test', SPECIALIST_MODEL: 'test' }))
vi.mock('../src/llm/specialist', () => ({ runSpecialist }))
vi.mock('../src/checkins/reply', async () => ({ ...await vi.importActual('../src/checkins/reply'), findOpenCheckin: async () => null }))
vi.mock('../src/checkins/adhoc', () => ({ handleAdhocHoursEntry: adhoc }))
vi.mock('../src/onboarding/state', async () => ({ ...await vi.importActual('../src/onboarding/state'), getPendingOnboarding: pending }))
vi.mock('../src/onboarding/keyword', async () => ({ ...await vi.importActual('../src/onboarding/keyword'), handleOnboardKeyword: onboard }))
vi.mock('../../src/lib/frameio/slack-handler', async () => ({ ...await vi.importActual('../../src/lib/frameio/slack-handler'), handleFrameIoLink: exportNotes }))

import { handleConversationalMessage } from '../src/handlers/messages'
import { isBareFrameIoLink } from '../../src/lib/frameio/slack-handler'
import { buildConfirmBlocks, hoursCardText } from '../src/checkins/reply'
import { resetMemoryForTest } from '../src/llm/memory'

const LINK = '<https://f.io/abc123>'
const postMessage = vi.fn()
const app = { client: {
  auth: { test: async () => ({ user_id: 'UKIT' }) },
  chat: { postMessage },
  users: { info: async () => ({ user: { profile: {} } }) },
  assistant: { threads: { setStatus: async () => ({}) } },
  conversations: { history: async () => ({ messages: [] }), replies: async () => ({ messages: [] }) },
} } as unknown as App
const say = (messageText: string, channelType = 'channel') => handleConversationalMessage({
  app, channelId: 'C1', userId: 'U1', teamId: '', messageText, messageTs: '50.0', threadTs: '50.0', channelType, isDirectMention: true,
})
const text = (value: string) => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: value }] })
const use = (name: string, input: object) => ({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: name, name, input }] })
const posted = () => postMessage.mock.calls.map(([message]) => message.text)

beforeEach(() => {
  vi.resetAllMocks()
  resetMemoryForTest()
  postMessage.mockResolvedValue({ ok: true, ts: '99.0' })
  exportNotes.mockResolvedValue(true)
})

describe('Kit reads what someone wants done with a Frame.io link', () => {
  it('exports the notes for a link on its own, without the model', async () => {
    await say(LINK)
    expect(exportNotes).toHaveBeenCalledOnce()
    expect(createMock).not.toHaveBeenCalled()
  })
  it('exports the notes when asked, and adds nothing', async () => {
    createMock.mockResolvedValueOnce(use('export_frameio_notes', { link: 'https://f.io/abc123', also_asked: false }))
    await say(`pull the notes from ${LINK}`)
    expect(exportNotes).toHaveBeenCalledWith(expect.objectContaining({ channelId: 'C1', threadTs: '50.0', text: 'https://f.io/abc123' }))
    expect(posted()).toEqual([])
  })
  it('answers a question about the link without exporting', async () => {
    createMock.mockResolvedValueOnce(use('ask_frameio', { query: `name of ${LINK}` })).mockResolvedValueOnce(text('That’s V3.'))
    runSpecialist.mockResolvedValue('hero_V3.mp4')
    await say(`which version is ${LINK}?`)
    expect(exportNotes).not.toHaveBeenCalled()
    expect(posted()).toEqual(['That’s V3.'])
  })
  it('exports once and still answers the rest', async () => {
    createMock.mockResolvedValueOnce(use('export_frameio_notes', { link: 'https://f.io/abc123', also_asked: true }))
      .mockResolvedValueOnce(use('export_frameio_notes', { link: 'https://f.io/abc123', also_asked: true })).mockResolvedValueOnce(text('Lock is Friday.'))
    await say(`export notes from ${LINK}, and when do we lock?`)
    expect(exportNotes).toHaveBeenCalledOnce()
    expect(posted()).toEqual(['Lock is Friday.'])
  })
  it('exports the notes even when hours in the same turn would end it', async () => {
    adhoc.mockResolvedValue(true)
    createMock.mockResolvedValueOnce({ stop_reason: 'tool_use', content: [
      ...use('log_hours', { report: '3h on hero', also_asked: false }).content,
      ...use('export_frameio_notes', { link: 'https://f.io/abc123', also_asked: false }).content,
    ] })
    await say(`3h on the hero cut, pull the notes ${LINK}`, 'im')
    expect(exportNotes).toHaveBeenCalledOnce()
    expect(adhoc).toHaveBeenCalledOnce()
    expect(createMock).toHaveBeenCalledOnce()
  })
  it('still tells them what it looked up before exporting', async () => {
    createMock.mockResolvedValueOnce(use('ask_frameio', { query: LINK }))
      .mockResolvedValueOnce(use('export_frameio_notes', { link: 'https://f.io/abc123', also_asked: false })).mockResolvedValueOnce(text('That’s V3.'))
    runSpecialist.mockResolvedValue('hero_V3.mp4')
    await say(`which version is this, and send me the notes ${LINK}`)
    expect(posted()).toEqual(['That’s V3.'])
  })
  it('exports the link they meant, and never one they did not send', async () => {
    createMock.mockResolvedValueOnce(use('export_frameio_notes', { link: 'https://f.io/other', also_asked: false }))
      .mockResolvedValueOnce(use('export_frameio_notes', { link: 'https://f.io/bbb', also_asked: false }))
    await say('v2 <https://f.io/aaa> and v3 <https://f.io/bbb|v3>, pull the notes on v3')
    expect(exportNotes.mock.calls.map(([call]) => call.text)).toEqual(['https://f.io/bbb'])
  })
  it('does not take a link as an onboarding answer', async () => {
    pending.mockReturnValue({})
    createMock.mockResolvedValueOnce(text('Got it.'))
    await say(`feedback on the Rayfin cut ${LINK}`)
    expect(onboard).not.toHaveBeenCalled()
    expect(posted()).toEqual(['Got it.'])
  })
  it('is offered only when the message has a link', async () => {
    createMock.mockResolvedValueOnce(text('Which cut?'))
    await say('pull the notes')
    expect(createMock.mock.calls[0][0].tools.map((tool: { name: string }) => tool.name)).not.toContain('export_frameio_notes')
  })
  it('knows a link with nothing said about it', () => {
    for (const bare of [LINK, `<@UKIT> ${LINK}`, `${LINK} 👀`, 'https://f.io/abc123']) expect(isBareFrameIoLink(bare)).toBe(true)
    for (const said of [`notes ${LINK}`, `${LINK} is V3`, 'no link here', '<https://example.com/a>']) expect(isBareFrameIoLink(said)).toBe(false)
  })
})

it('never calls an hours card “confirm” when it has no confirm button', () => {
  const entry = { hours: 2, projectQuery: 'Zebra' } as Parameters<typeof hoursCardText>[0][number]
  for (const resolution of ['matched', 'unmatched', 'ambiguous'] as const) {
    const entries = [{ ...entry, resolution }] as Parameters<typeof hoursCardText>[0]
    const canConfirm = JSON.stringify(buildConfirmBlocks({ checkinId: 'c1', entries })).includes('checkin_confirm')
    expect(hoursCardText(entries) === 'Confirm hours').toBe(canConfirm)
  }
})
