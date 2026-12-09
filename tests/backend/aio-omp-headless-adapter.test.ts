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
