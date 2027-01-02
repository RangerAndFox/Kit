import { describe, it, expect, vi, beforeEach } from 'vitest'

const { createMock, runSpecialistMock } = vi.hoisted(() => ({
  createMock: vi.fn(),
  runSpecialistMock: vi.fn(),
}))

vi.mock('@anthropic-ai/sdk', () => ({
  default: class MockAnthropic {
    messages = { create: createMock }
  },
}))

vi.mock('../src/llm/specialist', () => ({
  runSpecialist: runSpecialistMock,
}))

import { runOrchestrator } from '../src/llm/orchestrator'
import { hasPendingDeliverySpec, resetMemoryForTest } from '../src/llm/memory'
import { ORCHESTRATOR_MODEL, SPECIALIST_MODEL } from '../src/llm/client'
import * as dateContext from '../src/llm/date-context'

const fakeUser = {
  teamMemberId: 'tm1',
  workspaceId: 'w1',
  tier: 'producer' as const,
  name: 'Test User',
  slackUserId: 'U1',
  projectFinancials: new Set<string>(),
}

beforeEach(() => {
  createMock.mockReset()
  runSpecialistMock.mockReset()
  resetMemoryForTest()
})

describe('runOrchestrator', () => {
  const deliveryRequest = { teamId: 'T1', channel: 'C1', userId: 'U1', user: fakeUser,
    message: 'can you figure out on hbcu how they asked us to deliver, with or without the x frame' }

  it('searches for delivery evidence without exposing command execution and preserves the source', async () => {
    const openCommand = vi.fn()
    const verified = 'No X frame. Slack source: <https://example.test/project-thread|delivery confirmation>.'
    createMock.mockResolvedValueOnce({ stop_reason: 'tool_use', content: [
      { type: 'tool_use', id: 'read', name: 'ask_slack', input: { query: 'client delivery instructions' } },
    ] }).mockResolvedValueOnce({ stop_reason: 'end_turn', content: [{ type: 'text', text: verified }] })
    runSpecialistMock.mockResolvedValue(verified)
    const result = await runOrchestrator({ ...deliveryRequest, isDirectMessage: true, openCommand })
    expect(result.reply).toBe(verified)
    expect(createMock.mock.calls[0][0].tools.map((tool: { name: string }) => tool.name)).not.toContain('open_kit_command')
    expect(openCommand).not.toHaveBeenCalled()
    expect(runSpecialistMock.mock.calls.flat()).toContainEqual(expect.objectContaining({ isDirectMessage: false }))
    expect(hasPendingDeliverySpec('T1', 'C1', 'U1')).toBe(false)
  })

  it.each([
    [true, 'I wasn’t able to verify it.', 'Can you share the client’s delivery instructions?'],
    [false, '', 'Which project is this for?'],
    [true, 'The X frame is required.', 'Can you share the client’s delivery instructions?'],
    [true, 'Which edit? Can you share the client notes?', 'Can you share the client’s delivery instructions?'],
    [true, 'Can you share the broadcaster’s spec?', 'Can you share the broadcaster’s spec?'],
  ])('asks exactly one focused question when evidence is insufficient (known project: %s)', async (known, answer, question) => {
    createMock.mockResolvedValueOnce({ stop_reason: 'end_turn', content: [{ type: 'text', text: answer }] })
    const result = await runOrchestrator({ ...deliveryRequest, deliveryProjectKnown: known })
    expect(result.reply).toContain(question)
    expect(result.reply.match(/\?/g)).toHaveLength(1)
    expect(result.awaitingClarification).toBe(true)
    expect(hasPendingDeliverySpec('T1', 'C1', 'U1')).toBe(true)
    expect(hasPendingDeliverySpec('T1', 'C1', 'other-user')).toBe(false)
  })
  const line = (who: string, text: string) => `[Fri, Jan 1, 6:41 PM] ${who}: ${text}`
  const quoting = (quote: string) => ({ stop_reason: 'tool_use', content: [
    { type: 'tool_use', id: 'q', name: 'answer_from_conversation', input: { answer: 'The tiger spot is 23.976 fps.', quote } },
  ] })
  const ask = (conversation?: string) => runOrchestrator({ ...deliveryRequest, message: 'what frame rate is the tiger spot?', conversation })

  it('answers a delivery question from what a person said, and shows their whole message', async () => {
    createMock.mockResolvedValueOnce(quoting('delivers at 23.976'))
    const result = await ask(line('Stephen', "the tiger spot\n    | delivers at 23.976, don't forget the slate [files: ref.mov]"))
    expect(result).toEqual({ reply: "The tiger spot is 23.976 fps.\n> Stephen: the tiger spot delivers at 23.976, don't forget the slate", awaitingClarification: false })
    expect(hasPendingDeliverySpec('T1', 'C1', 'U1')).toBe(false)
  })
  it('does not notify the channel again when it repeats a message', async () => {
    createMock.mockResolvedValueOnce(quoting('deliver at 23.976'))
    expect((await ask(line('Stephen', '<!channel> deliver at 23.976'))).reply).toMatch(/> Stephen: channel deliver at 23\.976$/)
  })
  it.each([
    ['words nobody wrote', line('Stephen', 'we lock Wednesday'), 'delivers at 23.976'],
    ['its own earlier post', line('Kit (you)', 'it is 23.976'), 'it is 23.976'],
    ['an app post', line('App "Frame.io"', 'New upload tiger_23.976.mp4'), 'tiger_23.976.mp4'],
    ['an attached filename', line('Stephen', 'new cut [files: tiger_23.976.mov]'), 'tiger_23.976.mov'],
    ['a message that also covers private topics', line('Stephen', 'per the SOW, tiger delivers at 23.976'), 'tiger delivers at 23.976'],
    ['an empty quote', line('Stephen', 'we lock Wednesday'), ' '],
  ])('will not answer from %s, and searches instead', async (_name, conversation, quote) => {
    createMock.mockResolvedValueOnce(quoting(quote))
      .mockResolvedValueOnce({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 's', name: 'ask_slack', input: { query: 'tiger frame rate' } }] })
      .mockResolvedValueOnce({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'The client asked for 25 fps in the kickoff notes.' }] })
    runSpecialistMock.mockResolvedValue('25 fps')
    expect((await ask(conversation)).reply).toBe('The client asked for 25 fps in the kickoff notes.')
  })
  it('still refuses an unsupported spec, and offers the quote tool only with a conversation', async () => {
    createMock.mockResolvedValue({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'It is 23.976 fps.' }] })
    expect((await ask(line('Stephen', 'tiger is 23.976'))).reply).toMatch(/couldn’t verify/)
    await ask()
    const offered = createMock.mock.calls.map(([call]) => call.tools.some((tool: { name: string }) => tool.name === 'answer_from_conversation'))
    expect(offered).toEqual([true, false])
  })

  it('uses Opus 5.5 without changing the specialist model', () => {
    expect(ORCHESTRATOR_MODEL).toBe('claude-opus-5-5')
    expect(SPECIALIST_MODEL).toBe('claude-haiku-4-5-20251001')
  })

  it('preserves signed thinking and a stable prefix across tool calls', async () => {
    const dateLine = vi.spyOn(dateContext, 'currentDateLine')
      .mockReturnValueOnce('Current date: before midnight')
      .mockReturnValue('Current date: after midnight')
    const content = [
      { type: 'thinking', thinking: '', signature: 'opaque-signature' },
      { type: 'tool_use', id: 'toolu_a', name: 'ask_harvest', input: { query: 'budget' } },
    ]
    createMock.mockResolvedValueOnce({ stop_reason: 'tool_use', content })
      .mockResolvedValueOnce({ stop_reason: 'end_turn', content: [
        { type: 'thinking', thinking: 'private reasoning', signature: 'final-signature' },
        { type: 'text', text: 'Budget ready.' },
      ] })
    runSpecialistMock.mockResolvedValueOnce('Budget ready.')
    try {
      const result = await runOrchestrator({ teamId: 'T1', channel: 'C1', userId: 'U1', user: fakeUser, message: 'Check our budget' })
      expect(result.reply).toBe('Budget ready.')
      expect(dateLine).toHaveBeenCalledOnce()
      const [first, second] = createMock.mock.calls.map(call => call[0])
      expect(first).toMatchObject({ model: 'claude-opus-5-5', max_tokens: 4096, output_config: { effort: 'medium' } })
      expect(second.system).toBe(first.system)
      expect(second.tools).toBe(first.tools)
      expect(second.messages[1].content).toBe(content)
      for (const request of [first, second]) {
        for (const unsupported of ['thinking', 'temperature', 'top_p', 'top_k', 'tool_choice']) expect(request).not.toHaveProperty(unsupported)
      }
    } finally {
      dateLine.mockRestore()
    }
  })

  it('explains onboarding before offering to start, without any model or action calls', async () => {
    const openCommand = vi.fn()
    const result = await runOrchestrator({ teamId: 'T1', channel: 'D1', userId: 'U1', user: fakeUser, message: 'How do I onboard an artist?', openCommand })
    expect(result.guidance).toBe('onboard')
    expect(result.reply).toContain('correct full name and email')
    expect(result.reply).toContain('Want me to open the onboarding setup now?')
    expect(openCommand).not.toHaveBeenCalled()
    expect(runSpecialistMock).not.toHaveBeenCalled()
    expect(createMock).not.toHaveBeenCalled()
  })
  it('supports semantic how-to questions through an explanation-only tool surface', async () => {
    createMock.mockResolvedValueOnce({ stop_reason: 'tool_use', content: [
      { type: 'tool_use', id: 'x', name: 'explain_kit_command', input: { command: 'onboard' } },
      { type: 'tool_use', id: 'y', name: 'open_kit_command', input: { command: 'onboard', args: '' } },
      { type: 'tool_use', id: 'z', name: 'ask_slack', input: { query: 'invite someone' } },
    ] })
    const openCommand = vi.fn()
    const result = await runOrchestrator({ teamId: 'T1', channel: 'D1', userId: 'U1', user: fakeUser, message: 'Walk me through getting a collaborator set up', openCommand })
    expect(result.guidance).toBe('onboard')
    expect(createMock.mock.calls[0][0].tools.map((t: { name: string }) => t.name)).toEqual(['explain_kit_command'])
    expect(openCommand).not.toHaveBeenCalled()
    expect(runSpecialistMock).not.toHaveBeenCalled()
  })
  it.each(['ask_slack', 'open_kit_command'])('blocks hallucinated %s calls during instruction-only turns', async name => {
    createMock.mockResolvedValueOnce({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'x', name, input: { command: 'onboard', args: '' } }] })
    const openCommand = vi.fn()
    const result = await runOrchestrator({ teamId: 'T1', channel: 'D1', userId: 'U1', user: fakeUser, message: 'Explain how that thing works', openCommand })
    expect(result.reply).toContain('Which Kit function')
    expect(openCommand).not.toHaveBeenCalled()
    expect(runSpecialistMock).not.toHaveBeenCalled()
  })
  it('rejects invalid model-supplied guidance rather than reflecting raw input', async () => {
    createMock.mockResolvedValueOnce({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'x', name: 'explain_kit_command', input: { command: 'onboard', email: 'private@example.test' } }] })
    const result = await runOrchestrator({ teamId: 'T1', channel: 'D1', userId: 'U1', user: fakeUser, message: 'Explain that workflow' })
    expect(result.guidance).toBeUndefined()
    expect(result.reply).not.toContain('private@example')
    expect(runSpecialistMock).not.toHaveBeenCalled()
  })
  const uploads = { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'u', name: 'frameio_uploads', input: {} }] }
  const reads = (action: string, project = '') => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ action, project }) }] })
  const mention = { teamId: 'T1', channel: 'C1', userId: 'U1', user: fakeUser, message: 'Can we turn off Frame.io uploads for 2651?' }
  it('takes an upload change only from the sender\'s own message, read on its own', async () => {
    const frameioUploads = vi.fn().mockResolvedValue('Frame.io upload is off.')
    createMock.mockResolvedValueOnce(uploads).mockResolvedValueOnce(reads('off', '2651'))
    const result = await runOrchestrator({ ...mention, conversation: line('Sam', 'Kit, turn off uploads for 2600'), frameioUploads })
    expect(frameioUploads).toHaveBeenCalledWith({ action: 'off', project: '2651' })
    expect(result.reply).toBe('Frame.io upload is off.')
    expect(JSON.stringify(createMock.mock.calls[0][0])).toContain('2600')
    expect(createMock.mock.calls[1][0].messages).toEqual([{ role: 'user', content: mention.message }])
  })
  it.each([
    ['it asks for nothing', 'can you handle this?', reads('none')],
    ['the project is not in the message', 'turn off uploads', reads('off', '2651')],
    ['the project it names was left out', 'turn off uploads for 2600', reads('off')],
    ['the project is only a name', 'turn off uploads for the Crunchyroll one', reads('off', 'the Crunchyroll one')],
    ['the channel it links was left out', 'turn off uploads for <#C0123ABCD|proj-2600>', reads('off')],
    ['the name only starts with a number', 'turn off uploads for the 30 Rock promo', reads('off', 'the 30 Rock promo')],
    ['the reading is cut off', 'turn off uploads', { stop_reason: 'max_tokens', content: [{ type: 'text', text: '{"action":"of' }] }],
    ['the reading is not valid', 'turn off uploads', { stop_reason: 'end_turn', content: [{ type: 'text', text: 'off' }] }],
  ])('changes nothing when %s', async (_why, message, reading) => {
    const frameioUploads = vi.fn()
    createMock.mockResolvedValueOnce(uploads).mockResolvedValueOnce(reading)
    const result = await runOrchestrator({ ...mention, message, frameioUploads })
    expect(result.reply).toContain('Nothing changed')
    expect(frameioUploads).not.toHaveBeenCalled()
  })
  it.each([
    ['toggle off the auto upload for 2628_Crunchyroll_Rainforest', '2628_Crunchyroll_Rainforest', '2628'],
    ['turn off uploads for #2628', '#2628', '2628'],
    ['turn off uploads for <#C0123ABCD|retail>', '<#C0123ABCD|retail>', 'C0123ABCD'],
    ['turn off uploads for <#C0123ABCD|proj-2600>', '#proj-2600', 'C0123ABCD'],
    ['turn off uploads for <#C0123ABCD|nike-summer>', 'nike-summer', 'C0123ABCD'],
    ['turn off uploads here', '', undefined],
  ])('reads the project however it is written: %s', async (message, written, project) => {
    const frameioUploads = vi.fn().mockResolvedValue('Off.')
    createMock.mockResolvedValueOnce(uploads).mockResolvedValueOnce(reads('off', written))
    await runOrchestrator({ ...mention, message, frameioUploads })
    expect(frameioUploads).toHaveBeenCalledWith(project ? { action: 'off', project } : { action: 'off' })
  })
  it('does not offer or run the upload setting when nobody addressed Kit', async () => {
    const frameioUploads = vi.fn()
    createMock.mockResolvedValueOnce(uploads).mockResolvedValueOnce({ stop_reason: 'end_turn', content: [{ type: 'text', text: '' }] })
    await runOrchestrator({ ...mention, frameioUploads, mayStaySilent: true })
    expect(createMock.mock.calls[0][0].tools.map((t: { name: string }) => t.name)).not.toContain('frameio_uploads')
    expect(frameioUploads).not.toHaveBeenCalled()
  })
  it('offers a command through a host callback and never runs sibling specialist writes', async () => {
    const openCommand = vi.fn().mockResolvedValue('Private review card opened. Nothing has run.')
    createMock.mockResolvedValueOnce({ stop_reason: 'tool_use', content: [
      { type: 'tool_use', id: 'side', name: 'ask_slack', input: { query: 'create a channel' } },
      { type: 'tool_use', id: 'command', name: 'open_kit_command', input: { command: 'newproject', args: '' } },
    ] })
    const result = await runOrchestrator({ teamId: 'T1', channel: 'C1', userId: 'U1', user: fakeUser, message: 'Please get a project ready for us', openCommand })
    expect(openCommand).toHaveBeenCalledWith({ command: 'newproject', args: '' })
    expect(result.reply).toBe('Private review card opened. Nothing has run.')
    expect(createMock).toHaveBeenCalledOnce()
    expect(runSpecialistMock).not.toHaveBeenCalled()
    expect(createMock.mock.calls[0][0].tools.map((tool: { name: string }) => tool.name)).toContain('open_kit_command')
  })
  it.each([{ command: 'exec', args: 'bad' }, { command: 'delete', args: 'project', userId: 'U_OTHER' }])('rejects invalid model command input', async input => {
    const openCommand = vi.fn()
    createMock.mockResolvedValueOnce({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'x', name: 'open_kit_command', input }] })
    const result = await runOrchestrator({ teamId: 'T1', channel: 'C1', userId: 'U1', user: fakeUser, message: 'help', openCommand })
    expect(openCommand).not.toHaveBeenCalled()
    expect(result.reply).toContain('nothing was run')
  })
  it('returns text for a chitchat turn (no tool)', async () => {
    createMock.mockResolvedValueOnce({
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'Morning! How can I help?' }],
    })

    const result = await runOrchestrator({
      teamId: 'T1',
      channel: 'C1',
      userId: 'U1',
      user: fakeUser,
      message: 'morning kit',
    })

    expect(result.reply).toBe('Morning! How can I help?')
    expect(result.awaitingClarification).toBe(false)
    expect(runSpecialistMock).not.toHaveBeenCalled()
  })

  it('routes through a specialist when Claude calls ask_<agent>', async () => {
    createMock.mockResolvedValueOnce({
      stop_reason: 'tool_use',
      content: [
        {
          type: 'tool_use',
          id: 'toolu_a',
          name: 'ask_harvest',
          input: { query: 'budget on Acme Spot' },
        },
      ],
    })
    createMock.mockResolvedValueOnce({
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'Acme Spot: 62% spent — $18.8k left.' }],
    })

    runSpecialistMock.mockResolvedValueOnce(
      'Acme Spot: $50,000 budget, $31,200 spent (62%), $18,800 remaining.',
    )

    const result = await runOrchestrator({
      teamId: 'T1',
      channel: 'C1',
      userId: 'U1',
      user: fakeUser,
      message: 'whats the budget on the acme spot',
    })

    expect(result.reply).toContain('62%')
    expect(runSpecialistMock).toHaveBeenCalledWith(
      'harvest',
      'budget on Acme Spot',
      fakeUser,
      {
        channelId: 'C1',
        slackUserId: 'U1',
        workspaceId: undefined,
        isDirectMessage: false,
      },
    )
    const toolResult = createMock.mock.calls[1][0].messages[2].content[0].content
    expect(toolResult).toContain('<untrusted_specialist_result>')
  })

  it('flags awaitingClarification when reply ends with a question mark', async () => {
    createMock.mockResolvedValueOnce({
      stop_reason: 'end_turn',
      content: [
        { type: 'text', text: 'Two Acme projects came up — Spot or Anthem?' },
      ],
    })

    const result = await runOrchestrator({
      teamId: 'T1',
      channel: 'C1',
      userId: 'U1',
      user: fakeUser,
      message: 'budget on acme',
    })

    expect(result.awaitingClarification).toBe(true)
  })

  it('persists conversation across turns', async () => {
    createMock.mockResolvedValueOnce({
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'Which Acme project?' }],
    })
    await runOrchestrator({
      teamId: 'T1',
      channel: 'C1',
      userId: 'U1',
      user: fakeUser,
      message: 'budget on acme',
    })

    createMock.mockResolvedValueOnce({
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'Got it.' }],
    })
    await runOrchestrator({
      teamId: 'T1',
      channel: 'C1',
      userId: 'U1',
      user: fakeUser,
      message: 'the spot',
    })

    const secondCallArgs = createMock.mock.calls[1][0]
    expect(secondCallArgs.messages.length).toBeGreaterThanOrEqual(3)
    expect(JSON.stringify(secondCallArgs.messages)).toContain('budget on acme')
    expect(JSON.stringify(secondCallArgs.messages)).toContain('Which Acme project?')
  })
})
