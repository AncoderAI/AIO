import { describe, expect, it, vi } from 'vitest'
import { resolve } from 'node:path'

import type { OmpHeadlessOptions } from '../../research/tauri-spike/cli-plugins/omp/headless'
import { OmpHeadlessExecution } from '../../research/tauri-spike/cli-plugins/omp/headless'

const project = resolve('.')
const sessionFile = resolve('package.json')
const runtime = { runtimeId: 'omp-runtime', harness: 'omp' as const, cwd: project, sessionFile, isStreaming: true }

function fixture(overrides: Partial<OmpHeadlessOptions> = {}) {
  const agents = {
    startUnattended: vi.fn(async () => runtime),
    runPromptWithOutcome: vi.fn(async () => ({
      kind: 'success' as const, runtime: { ...runtime, isStreaming: false }, subagentTraces: [],
    })),
    command: vi.fn(async () => ({ result: { content: 'verified OMP answer' } })),
    ompOperation: vi.fn(async (): Promise<Record<string, unknown>> => ({ success: true, data: { goal: null } })),
    stop: vi.fn(async () => true),
    has: vi.fn(() => true),
    list: vi.fn(() => [runtime]),
  }
  const options: OmpHeadlessOptions = {
    smoke: false,
    agents: agents as unknown as OmpHeadlessOptions['agents'],
    requireSessionPath: vi.fn(async (path) => path),
    summaryReader: vi.fn(async () => ({ projectPath: project })),
    publishText: vi.fn(),
    botConfigOverlayPath: resolve('omp-bot-config.yml'),
    ...overrides,
  }
  return { execution: new OmpHeadlessExecution(options), agents, options }
}

describe('OMP plugin headless execution', () => {
  it('uses the validated path for a one-shot operation and closes only its own runtime', async () => {
    const { execution, agents } = fixture({ requireSessionPath: async () => sessionFile })
    agents.list.mockReturnValue([])
    await expect(execution.operation(project, 'alias', 'goal get')).resolves.toEqual({ text: '{"goal":null}', resume: sessionFile })
    expect(agents.startUnattended).toHaveBeenCalledWith({ cwd: project, sessionPath: sessionFile }, 'write',
      { evictIdle: false, promptOnly: true, noTitle: true })
    expect(agents.ompOperation).toHaveBeenCalledWith(runtime.runtimeId, sessionFile, 'goal get')
    expect(agents.stop).toHaveBeenCalledOnce()
    expect(agents.runPromptWithOutcome).not.toHaveBeenCalled()
    agents.ompOperation.mockResolvedValueOnce({ success: false, error: 'unsupported version' })
    await expect(execution.operation(project, sessionFile, 'get_tree')).rejects.toThrow('unsupported version')
    expect(agents.stop).toHaveBeenCalledTimes(2)
  })

  it('only returns public native fields for discovery, last text and compaction', async () => {
    const { execution, agents } = fixture()
    agents.list.mockReturnValue([])
    const model = { provider: 'local', id: 'demo', name: 'Demo' }
    for (const [input, data, expected] of [
      ['get_last_assistant_text', { text: 'answer', thinking: 'private' }, { text: 'answer' }],
      ['get_last_assistant_text', { text: null }, { text: null }],
      ['get_available_models', { models: [{ ...model, headers: { secret: true } }, { id: {} }] }, { models: [model] }],
      ['get_available_thinking_levels', { levels: ['off', 'high', {}, 'private'] }, { levels: ['off', 'high'] }],
      ['compact', { summary: 'private', details: {} }, { compacted: true }],
    ] as const) {
      agents.ompOperation.mockResolvedValueOnce({ success: true, data })
      const result = await execution.operation(project, sessionFile, input)
      expect(JSON.parse(result.text)).toEqual(expected)
    }
    expect(agents.runPromptWithOutcome).not.toHaveBeenCalled()
  })

  it('rejects unsafe operations, missing or foreign sessions and offline subagent controls before launch', async () => {
    const { execution, agents } = fixture()
    agents.list.mockReturnValue([])
    for (const input of ['prompt hello', 'get_tree extra', 'goal create task', 'goal resume', 'goal get extra',
      'compact extra', 'get_available_models {}', 'get_available_thinking_levels extra', 'get_last_assistant_text extra',
      'set_model local demo', 'set_thinking_level high', 'get_messages',
      'cancel_subagent ../path', 'steer_subagent id', 'cancel_subagent id extra', '{"type":"bash"}']) {
      await expect(execution.operation(project, sessionFile, input)).rejects.toThrow('Unsupported')
    }
    await expect(execution.operation(project, undefined, 'get_session_stats')).rejects.toThrow('existing')
    await expect(execution.operation(resolve('research'), sessionFile, 'get_tree')).rejects.toThrow('different project')
    await expect(execution.operation(project, sessionFile, 'cancel_subagent child')).rejects.toThrow('live')
    await expect(execution.operation(project, sessionFile, 'goal pause', AbortSignal.abort())).rejects.toThrow()
    expect(agents.startUnattended).not.toHaveBeenCalled()
    expect(agents.ompOperation).not.toHaveBeenCalled()
  })

  it('uses the live runtime without stopping it and strips transcript content from the tree', async () => {
    const { execution, agents } = fixture()
    agents.ompOperation.mockResolvedValueOnce({ success: true, data: { leafId: 'b', tree: [
      { entry: { id: 'a', message: 'private' }, children: [{ entry: { id: 'b', parentId: 'a', thinking: 'hidden' } }] },
    ] } })
    const result = await execution.operation(project, sessionFile, 'get_tree')
    expect(JSON.parse(result.text)).toEqual({ leafId: 'b', entries: [{ id: 'a' }, { id: 'b', parentId: 'a' }] })
    await execution.operation(project, sessionFile, 'steer_subagent child hello')
    expect(agents.ompOperation).toHaveBeenLastCalledWith(runtime.runtimeId, sessionFile, 'steer_subagent child hello')
    expect(agents.startUnattended).not.toHaveBeenCalled()
    expect(agents.stop).not.toHaveBeenCalled()
  })

  it('routes only the named runtime to its watchdog and detaches when finished', async () => {
    const { execution, agents, options } = fixture()
    const progress = vi.fn()
    const event = { type: 'tool_execution_start' as const, toolName: 'read', toolCallId: 'a' }
    agents.runPromptWithOutcome.mockImplementationOnce(async () => {
      execution.onEvent({ runtimeId: runtime.runtimeId, event })
      execution.onEvent({ runtimeId: 'other', event })
      return { kind: 'success', runtime: { ...runtime, isStreaming: false }, subagentTraces: [] }
    })
    const receipt = await execution.start(project, 'inspect', undefined, undefined, undefined, undefined, undefined, undefined, progress)
    await receipt.done
    execution.onEvent({ runtimeId: runtime.runtimeId, event })
    expect(progress).toHaveBeenCalledExactlyOnceWith({ kind: 'tool', tool: { id: 'a', name: 'read', status: 'running' } })
    expect(options.publishText).toHaveBeenCalledTimes(2)
  })

  it('publishes reply text and file paths without raw thinking, extra arguments, or tool output', () => {
    const { execution, options } = fixture()
    const runtimeId = runtime.runtimeId
    const tool = { toolCallId: 'call-1', toolName: 'read' }
    execution.onEvent({ runtimeId, event: { type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'internal' } } })
    execution.onEvent({ runtimeId, event: { type: 'tool_execution_start', ...tool, args: { path: 'src/example.ts', extra: 'private' } } })
    execution.onEvent({ runtimeId, event: { type: 'tool_execution_update', ...tool, partialResult: 'raw output' } })
    execution.onEvent({ runtimeId, event: { type: 'tool_execution_end', ...tool, isError: true, result: 'raw error' } })
    execution.onEvent({ runtimeId, event: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Answer' } } })
    expect(vi.mocked(options.publishText).mock.calls).toEqual([
      [runtimeId, { kind: 'tool', tool: { id: 'call-1', name: 'read', status: 'running', filePaths: ['src/example.ts'] } }],
      [runtimeId, { kind: 'tool', tool: { id: 'call-1', name: 'read', status: 'failed' } }],
      [runtimeId, { kind: 'append', text: 'Answer' }],
    ])
  })

  it('sends supplemental context only to an active streaming runtime', async () => {
    const { execution, agents } = fixture()
    await expect(execution.steer('missing-runtime', 'supplement')).resolves.toBe(false)
    expect(agents.command).not.toHaveBeenCalled()
    const images = [{ type: 'image' as const, mimeType: 'image/png' as const, data: 'iVBORw==' }]
    await expect(execution.steer(runtime.runtimeId, 'supplement', images)).resolves.toBe(true)
    expect(agents.command).toHaveBeenCalledExactlyOnceWith(runtime.runtimeId, { type: 'steer', message: 'supplement', images })
    expect(agents.stop).not.toHaveBeenCalled()
  })

  it('gives parallel smoke jobs distinct sessions and only resumes within the project', async () => {
    const { execution } = fixture({ smoke: true })
    const [first, second] = await Promise.all([execution.start(project, 'first'), execution.start(project, 'second')])
    await Promise.all([first.done, second.done])
    const firstSession = first.runtime.sessionFile
    expect(firstSession).toBeDefined()
    expect(firstSession).not.toBe(second.runtime.sessionFile)
    const resumed = await execution.start(project, 'follow-up', undefined, undefined, firstSession)
    expect(resumed.runtime.sessionFile).toBe(firstSession)
    await resumed.done
    await expect(execution.start(resolve(project, 'research'), 'other project', undefined, undefined, firstSession)).rejects.toThrow('different project')
  })

  it('streams smoke replies when skill instructions precede the user task', async () => {
    const marker = '\n\nUser task:\n'
    const prefix = 'Follow-up system prompt' + marker
    const { execution } = fixture({ smoke: true, smokePromptPrefix: prefix })
    const receipt = await execution.start(project, 'Follow-up system prompt\n\nExtra skill instructions' + marker + 'AIO smoke stream')
    await expect(receipt.done).resolves.toMatchObject({ text: 'AIO smoke streamed reply' })
  })

  it('leaves a supplement queued during compaction and accepts it once streaming resumes', async () => {
    let compacting = true
    const { execution, agents } = fixture()
    agents.list.mockImplementation(() => [{ ...runtime, isCompacting: compacting }])
    await expect(execution.steer(runtime.runtimeId, 'include the follow-up')).resolves.toBe(false)
    expect(agents.command).not.toHaveBeenCalled()
    compacting = false
    await expect(execution.steer(runtime.runtimeId, 'include the follow-up')).resolves.toBe(true)
    expect(agents.command).toHaveBeenCalledExactlyOnceWith(runtime.runtimeId, { type: 'steer', message: 'include the follow-up' })
  })

  it('validates the native resume owner and maps the final assistant text', async () => {
    const { execution, agents, options } = fixture()
    const receipt = await execution.start(project, 'inspect', undefined, undefined, sessionFile)
    await expect(receipt.done).resolves.toMatchObject({
      outcome: { kind: 'success' }, text: 'verified OMP answer',
    })
    expect(options.requireSessionPath).toHaveBeenCalledWith(sessionFile)
    expect(agents.startUnattended).toHaveBeenCalledWith(
      { cwd: project, sessionPath: sessionFile }, 'yolo', { evictIdle: false, promptOnly: true },
    )
    expect(agents.command).toHaveBeenCalledWith('omp-runtime', { type: 'get_last_assistant_text' })
    expect(agents.stop).toHaveBeenCalledWith('omp-runtime')
  })

  it('passes images through the validated OMP prompt command', async () => {
    const { execution, agents } = fixture()
    const images = [{ type: 'image' as const, mimeType: 'image/png', data: 'iVBORw0KGgo=' }]
    const receipt = await execution.start(project, 'inspect image', images)
    await receipt.done
    expect(agents.runPromptWithOutcome).toHaveBeenCalledWith('omp-runtime', {
      type: 'prompt', message: 'inspect image', images,
    })
  })

  it('rejects a resume from another project before starting OMP', async () => {
    const { execution, agents } = fixture({
      summaryReader: vi.fn(async () => ({ projectPath: resolve('research') })),
    })
    await expect(execution.start(project, 'inspect', undefined, undefined, sessionFile))
      .rejects.toThrow('different project')
    expect(agents.startUnattended).not.toHaveBeenCalled()
  })

  it('routes cancellation through the OMP plugin RPC port', async () => {
    const { execution, agents } = fixture()
    await expect(execution.cancel('omp-runtime')).resolves.toBe(true)
    expect(agents.command).toHaveBeenCalledWith('omp-runtime', { type: 'abort' })
  })

  it('passes trusted Bot environment only through the unattended internal start', async () => {
    const { execution, agents } = fixture()
    const environment = { AIO_BOT_CAPABILITY: 'secret' }
    const receipt = await execution.start(project, 'inspect', undefined, undefined, undefined, environment)
    await receipt.done
    expect(agents.startUnattended).toHaveBeenCalledWith(
      { cwd: project, sessionPath: undefined }, 'yolo', {
        evictIdle: false, promptOnly: true, environment, configOverlayPath: resolve('omp-bot-config.yml'),
      },
    )
  })

  it('retries a Bot start without the optional config overlay for older OMP releases', async () => {
    const { execution, agents } = fixture()
    agents.startUnattended.mockRejectedValueOnce(new Error('OMP RPC exited (1)'))
    const environment = { AIO_BOT_CAPABILITY: 'secret' }
    const receipt = await execution.start(project, 'inspect', undefined, undefined, undefined, environment)
    await receipt.done
    expect(agents.startUnattended).toHaveBeenCalledTimes(2)
    expect(agents.startUnattended).toHaveBeenNthCalledWith(1,
      { cwd: project, sessionPath: undefined }, 'yolo', expect.objectContaining({ configOverlayPath: resolve('omp-bot-config.yml') }))
    expect(agents.startUnattended).toHaveBeenNthCalledWith(2,
      { cwd: project, sessionPath: undefined }, 'yolo', { evictIdle: false, promptOnly: true, environment })
  })

  it('does not hide unrelated Bot start failures behind the compatibility fallback', async () => {
    const { execution, agents } = fixture()
    agents.startUnattended.mockRejectedValueOnce(new Error('Access denied'))
    await expect(execution.start(project, 'inspect', undefined, undefined, undefined, { AIO_BOT_CAPABILITY: 'secret' }))
      .rejects.toThrow('Access denied')
    expect(agents.startUnattended).toHaveBeenCalledOnce()
  })

  it('decodes native OMP deltas and completed assistant messages inside the plugin', () => {
    const publishText = vi.fn()
    const { execution } = fixture({ publishText })
    execution.onEvent({
      runtimeId: 'omp-runtime',
      event: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'partial' } },
    })
    execution.onEvent({
      runtimeId: 'omp-runtime',
      event: { type: 'message_end', message: { role: 'assistant', content: 'complete' } },
    })
    execution.onEvent({
      runtimeId: 'omp-runtime',
      event: { type: 'message_end', message: { role: 'assistant', content: [
        { type: 'thinking', thinking: 'hidden' },
        { type: 'text', text: 'Visible answer' },
      ] } },
    })
    expect(publishText).toHaveBeenNthCalledWith(1, 'omp-runtime', { kind: 'append', text: 'partial' })
    expect(publishText).toHaveBeenNthCalledWith(2, 'omp-runtime', { kind: 'complete', text: 'complete' })
    expect(publishText).toHaveBeenNthCalledWith(3, 'omp-runtime', { kind: 'complete', text: 'Visible answer' })
  })
})
