import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { SDKMessage } from '@cursor/sdk'
import { expect, it, vi } from 'vitest'
import { CodingCliService } from '../../research/tauri-spike/coding/service'
import { HeadlessService } from '../../research/tauri-spike/headless/headless-service'
import type { CodingTurn } from '../../research/tauri-spike/coding/types'

it('runs an authorized Grok Build turn through the Bot workspace and resumes its native agent', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'aio-grok-headless-'))
  const profile = join(cwd, 'coding-sessions.json')
  const run = vi.fn(async (turn: CodingTurn) => {
    const nativeId = turn.nativeId ?? 'agent-fixture'
    turn.onNativeSession?.(nativeId)
    turn.onDelta('fixture reply')
    return { nativeId, text: 'fixture reply', finalText: 'fixture reply' }
  })
  const makeWorkspace = () => {
    const coding = new CodingCliService(profile, async () => cwd, (session) => headless.onCodingSession(session),
      undefined, undefined, (delta) => headless.onCodingDelta(delta))
    const headless = new HeadlessService({
      authorize: async (_projectId, directory) => {
        if (directory !== cwd) throw new Error('Not authorized')
        return cwd
      },
      requireReady: async () => process.execPath,
      startCoding: (provider, directory, prompt, _images, model, resume, onAdmitted) =>
        coding.send({ provider, cwd: directory, prompt, model, sessionId: resume }, onAdmitted, undefined, { run }),
      cancelCoding: (id) => coding.cancel(id),
      startOmp: vi.fn(), cancelOmp: vi.fn(), publish: vi.fn(),
    })
    return { coding, headless }
  }
  const first = makeWorkspace()
  const options = { pluginId: 'grok-build', projectId: 'project-fixture', cwd, prompt: 'First turn', model: 'model-a' }
  try {
    await expect(first.coding.send({ provider: 'grok-build', cwd, prompt: 'direct' })).rejects.toThrow('Bot workspace')
    await expect(first.headless.start({ ...options, cwd: join(cwd, 'other') })).rejects.toThrow('Not authorized')
    const job = await first.headless.start(options)
    await vi.waitFor(() => expect(first.headless.get(job.id)).toMatchObject({ status: 'completed', text: 'fixture reply' }))
    expect(run).toHaveBeenCalledOnce()
    expect(run).toHaveBeenLastCalledWith(expect.objectContaining({ model: 'model-a' }))
    await first.coding.stopAll()
    const second = makeWorkspace()
    try {
      const next = await second.headless.start({ ...options, prompt: 'Second turn', model: 'model-b', resume: first.headless.get(job.id).resume })
      await vi.waitFor(() => expect(second.headless.get(next.id)).toMatchObject({ status: 'completed' }))
      expect(run).toHaveBeenLastCalledWith(expect.objectContaining({ cwd, nativeId: 'agent-fixture', prompt: 'Second turn', model: 'model-b' }))
    } finally { await second.coding.stopAll() }
  } finally {
    await first.coding.stopAll()
    await rm(cwd, { recursive: true, force: true })
  }
})

it('isolates SQLite event tails, deletes both logs and recovers abandoned runs including same-worker failures', async () => {
  const { JsonlLocalAgentStore } = await vi.importActual<typeof import('@cursor/sdk')>('@cursor/sdk')
  const profile = await mkdtemp(join(tmpdir(), 'aio-grok-resume-'))
  const directory = join(profile, 'grok-build-sdk')
  const store = new JsonlLocalAgentStore(directory)
  type Options = { local: { store: typeof store }, model: { id: string } }
  const agentId = 'agent-11111111-1111-1111-1111-111111111111'
  const timestamps = { createdAt: 100, updatedAt: 200 }
  const agent = { agentId, cwd: profile, status: 'running' as const, activeRunId: 'old', ...timestamps }
  const old = { agentId, runId: 'old', status: 'running' as const, turnNumber: 1, endedAt: null, ...timestamps }
  const busy = 'Agent ' + agentId + ' already has active run'
  const ids = { agent_id: agentId, run_id: 'new' }
  const run = {
    id: 'new',
    status: 'running',
    async *stream(): AsyncGenerator<SDKMessage, void> {
      yield { ...ids, type: 'status', status: 'RUNNING', message: 'Searching' }
      yield { ...ids, type: 'thinking', text: 'checking', thinking_duration_ms: 20 }
      yield { ...ids, type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'answer' }] } }
    },
    wait: vi.fn(async (): Promise<{ status: string; result: string; model?: { id: string }; error?: { message: string } }> => ({ status: 'finished', result: '' })),
    cancel: vi.fn(async () => undefined),
  }
  const send = vi.fn(async (_prompt: unknown, _options: { model: { id: string } }) => {
    if ((await store.agents.get({ agentId }))?.activeRunId) throw new Error(busy + '\nAuthorization: private')
    return run
  })
  const handle = { agentId, send, close: vi.fn() }
  const resume = vi.fn(async (_id: string, _options: Options) => handle)
  const create = vi.fn(async (_options: Options) => handle)
  const ipc = new EventEmitter()
  const messages: Array<{ id: number; event: string; value: unknown }> = []
  const inspect = vi.fn(async () => ({ stdout: 'clear' }))
  const load = vi.fn(async (): Promise<{ apiKey: string }> => ({ apiKey: 'fixture' }))
  const kill = vi.fn(() => true)
  vi.doMock('node:child_process', async (original) => ({
    ...await original<typeof import('node:child_process')>(),
    execFile: Object.assign(vi.fn(), { [promisify.custom]: inspect }),
  }))
  vi.doMock('@cursor/sdk', () => ({
    JsonlLocalAgentStore: function (path: string) { return path === directory ? store : new JsonlLocalAgentStore(path) },
    Agent: { create, resume },
  }))
  vi.doMock('../../research/tauri-spike/cli-plugins/grok-build/credential-store', () => ({
    GrokBuildCredentialStore: class { load = load },
  }))
  vi.stubGlobal('process', Object.create(process, {
    argv: { value: [process.execPath, 'worker', profile] }, platform: { value: 'win32' },
    connected: { value: true }, on: { value: ipc.on.bind(ipc) }, kill: { value: kill }, disconnect: { value: vi.fn() },
    send: { value: (message: typeof messages[number]) => messages.push(message) },
  }))
  async function request(id: number, nativeId?: string, model?: string) {
    ipc.emit('message', { id, method: 'run', turn: { cwd: profile, prompt: 'fixture', nativeId, model } })
    return vi.waitFor(() => {
      const reply = messages.find((m) => m.id === id && (m.event === 'result' || m.event === 'error'))
      if (!reply) throw new Error('Waiting for worker')
      return reply
    }, { timeout: 10_000 })
  }
  try {
    await import('../../research/tauri-spike/cli-plugins/grok-build/worker')
    await store.runEvents.append({ runId: 'old', eventType: 'legacy', payload: 'previous' })
    const legacyFile = join(directory, 'run_events.ndjson')
    const before = await readFile(legacyFile, 'utf8')
    const bindings = join(profile, 'grok-build-sessions')
    await mkdir(bindings, { recursive: true })
    await writeFile(join(bindings, agentId + '.json'), JSON.stringify({
      cwd: (await realpath(profile)).toLowerCase(), account: createHash('sha256').update('key:fixture').digest('hex'),
    }))
    expect(await request(1, agentId)).toMatchObject({ event: 'result', value: { text: 'answer', finalText: 'answer' } })
    const guarded = resume.mock.calls[0][1].local as unknown as {
      resourceProviderOptions: { shellCoreWrapper: unknown; writeFileMutationGuard: unknown }
      subagentInherit: { resourceProviderOptions: unknown }
    }
    expect(guarded.resourceProviderOptions.shellCoreWrapper).toBeTypeOf('function')
    expect(guarded.subagentInherit.resourceProviderOptions).toBe(guarded.resourceProviderOptions)
    const events = resume.mock.calls[0][1].local.store.runEvents
    for (let index = 0; index < 60; index++) {
      await events.append({ runId: 'new', eventType: index < 58 ? 'tool_call' : 'assistant', payload: { index } })
    }
    expect(await readFile(legacyFile, 'utf8')).toBe(before)
    const legacyList = vi.spyOn(store.runEvents, 'list')
    expect((await events.list({ runId: 'new', afterOffset: '60' })).items).toEqual([])
    expect(legacyList).not.toHaveBeenCalled()
    expect((await events.list({ runId: 'old' })).items[0].payload).toBe('previous')
    expect(legacyList).toHaveBeenCalledOnce()
    expect((await events.list({ runId: 'new', afterOffset: '58' })).items.map((item) => item.payload))
      .toEqual([{ index: 58 }, { index: 59 }])
    await events.delete({ filter: { runIds: ['old', 'new'] } })
    expect((await store.runEvents.list({ runId: 'old' })).items).toEqual([])
    expect((await events.list({ runId: 'new' })).items).toEqual([])
    expect(messages.filter((m) => m.event === 'delta').map((m) => m.value)).toEqual(['answer'])
    expect(messages.filter((m) => m.event === 'activity').map((m) => m.value)).toMatchObject([
      { type: 'upsert', activity: { name: 'Searching', status: 'running' } },
      { type: 'reasoning-delta', delta: 'checking' },
    ])
    await store.agents.create({ agent })
    await store.runs.create({ run: old })
    const other = { ...agent, agentId: 'other' }
    await store.agents.create({ agent: other })
    expect(await request(2, agentId)).toMatchObject({ event: 'result' })
    expect(inspect).toHaveBeenCalledOnce()
    expect(await store.runs.get({ agentId, runId: 'old' })).toMatchObject({ status: 'cancelled', endedAt: expect.any(Number) })
    expect(await store.agents.get({ agentId: 'other' })).toEqual(other)

    // A conflict first visible at send gets exactly one guarded retry.
    send.mockClear().mockImplementationOnce(async () => {
      await store.runs.update({ run: old })
      await store.agents.update({ agent })
      throw new Error(busy)
    })
    expect(await request(3, agentId)).toMatchObject({ event: 'result' })
    expect(send).toHaveBeenCalledTimes(2)

    await store.runs.update({ run: old })
    await store.agents.update({ agent })
    const otherPid = process.pid + 1
    await writeFile(join(directory, agentId + '.owner'), JSON.stringify({ runId: 'old', pid: otherPid, host: hostname() }))
    send.mockClear()
    expect(await request(4, agentId)).toMatchObject({
      event: 'error', value: 'Grok Build SDK failed while submitting the request: ' + busy + '.',
    })
    expect(kill).toHaveBeenCalledWith(otherPid, 0)
    expect(send).toHaveBeenCalledOnce()
    expect(await store.runs.get({ agentId, runId: 'old' })).toEqual(old)
    kill.mockImplementationOnce(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }) })
    expect(await request(5, agentId)).toMatchObject({ event: 'result' })
    expect(await store.runs.get({ agentId, runId: 'old' })).toMatchObject({ status: 'cancelled' })
    load.mockRejectedValueOnce(new Error('Grok Build internal private data'))
    expect(await request(6)).toMatchObject({ event: 'error', value: 'Grok Build worker request failed.' })

    run.wait.mockImplementationOnce(async () => {
      await store.runs.update({ run: old })
      await store.agents.update({ agent })
      await writeFile(join(directory, agentId + '.owner'), JSON.stringify({ runId: 'old', pid: process.pid, host: hostname() }))
      throw new Error('wait failed')
    })
    run.cancel.mockRejectedValueOnce(new Error('cancel failed'))
    expect(await request(8, agentId)).toMatchObject({ event: 'error', value: expect.stringContaining('wait failed') })
    expect(run.cancel).toHaveBeenCalledOnce()
    kill.mockClear()
    send.mockClear()
    expect(await request(9, agentId)).toMatchObject({ event: 'result' })
    expect(send).toHaveBeenCalledOnce()
    expect(kill).not.toHaveBeenCalled()
    expect(await store.runs.get({ agentId, runId: 'old' })).toMatchObject({ status: 'cancelled' })

    // Recover the exact terminal receipt, never replay the task to obtain one.
    await store.runs.create({ run: { ...old, runId: 'receipt-id', status: 'finished', endedAt: 400, result: 'saved result' } })
    const receipt = async (id: number, runId: string) => {
      ipc.emit('message', { id, method: 'receipt', cwd: profile, nativeId: agentId, runId })
      return vi.waitFor(() => {
        const reply = messages.find(item => item.id === id)
        if (!reply) throw new Error('Waiting for receipt')
        return reply
      })
    }
    send.mockClear()
    expect(await receipt(9101, 'receipt-id')).toMatchObject({ event: 'result', value: { text: 'saved result' } })
    expect(await receipt(9102, 'missing')).toMatchObject({ event: 'error' })
    expect(send).not.toHaveBeenCalled()

    // SDK reports a tool failure to the model. A single refusal must leave it able to adapt.
    const originalStream = run.stream
    let attempts = 1
    run.stream = async function* () {
      const options = resume.mock.calls.at(-1)![1].local as unknown as {
        resourceProviderOptions: ReturnType<typeof import('../../research/tauri-spike/platform/agent-safety').createAgentGuard>
      }
      const execute = vi.fn(async function* () { yield 'ok' })
      const shell = options.resourceProviderOptions.shellCoreWrapper({ execute, getCwd: () => profile })
      for (let attempt = 0; attempt < attempts; attempt++) {
        try {
          for await (const _ of shell.execute({}, { command: 'Stop-Process -Id 42712' })) { /* never run */ }
        } catch { /* emulate the SDK reporting a rejected tool */ }
      }
      expect(execute).not.toHaveBeenCalled()
      yield* originalStream()
    }
    expect(await request(9103, agentId)).toMatchObject({ event: 'result', value: { text: 'answer' } })
    attempts = 3
    expect(await request(9104, agentId)).toMatchObject({ event: 'error', value: expect.stringContaining('AIO blocked') })
    run.stream = originalStream

    // A failed transport before submission can retry the same session, never the user prompt twice.
    send.mockClear()
    resume.mockRejectedValueOnce(new Error('Connection stalled repeatedly'))
    expect(await request(9105, agentId)).toMatchObject({ event: 'result' })
    expect(send).toHaveBeenCalledOnce()
    send.mockClear()
    run.wait.mockRejectedValueOnce(new Error('Connection stalled repeatedly'))
    expect(await request(9106, agentId)).toMatchObject({ event: 'error' })
    expect(send).toHaveBeenCalledOnce()

    // A terminal network error with no output or tool side effects permits one same-session retry.
    const failedId = 'retryable-run'
    await store.runs.create({ run: { ...old, runId: failedId, status: 'error', endedAt: 500, error: 'Connection stalled repeatedly' } })
    const silent = {
      ...run, id: failedId, status: 'error',
      async *stream(): AsyncGenerator<SDKMessage, void> {
        yield { ...ids, run_id: failedId, type: 'status', status: 'ERROR', message: 'Connection stalled repeatedly' }
      },
      wait: vi.fn(async () => ({ status: 'error', result: '', error: { message: 'Connection stalled repeatedly' } })),
    }
    send.mockClear().mockResolvedValueOnce(silent)
    expect(await request(9107, agentId)).toMatchObject({ event: 'result', value: { nativeId: agentId, text: 'answer' } })
    expect(send).toHaveBeenCalledTimes(2)
    send.mockClear().mockResolvedValueOnce(silent).mockResolvedValueOnce(silent)
    expect(await request(9108, agentId)).toMatchObject({ event: 'error' })
    expect(send).toHaveBeenCalledTimes(2)
    send.mockClear().mockResolvedValueOnce({ ...silent, stream: originalStream })
    expect(await request(9109, agentId)).toMatchObject({ event: 'error' })
    expect(send).toHaveBeenCalledOnce()

    const queuedId = 'agent-22222222-2222-2222-2222-222222222222'
    create.mockImplementationOnce(async ({ local }) => {
      const shared = local.store
      await shared.agents.create({ agent: { ...agent, agentId: queuedId, status: 'idle', activeRunId: 'queued' } })
      await shared.runs.create({ run: { ...old, agentId: queuedId, runId: 'queued', status: 'queued' } })
      ipc.emit('message', { id: 11, method: 'cancel', runId: 10 })
      return { ...handle, agentId: queuedId }
    })
    send.mockClear()
    expect(await request(10)).toMatchObject({ event: 'error', value: 'Grok Build run cancelled.' })
    expect(send).not.toHaveBeenCalled()
    const bindingsFor = async (id: string) => JSON.parse(await readFile(join(bindings, id + '.json'), 'utf8'))
    const sessions = join(directory, 'sessions')
    const queuedStore = new JsonlLocalAgentStore(join(sessions, (await bindingsFor(queuedId)).storeId))
    expect(await queuedStore.runs.get({ agentId: queuedId, runId: 'queued' })).toMatchObject({ status: 'cancelled' })

    const { SqliteLocalAgentStore } = await import('@cursor/sdk/sqlite')
    async function concurrentSessions(count: number, offset: number) {
      let started = 0
      let release!: () => void
      const allStarted = new Promise<void>(resolve => { release = resolve })
      create.mockImplementation(async ({ local, model }) => {
        expect(model.id).toBe('grok-4.7')
        started++
        const id = 'agent-' + String(offset + started).padStart(8, '0') + '-1111-1111-1111-111111111111'
        if (started === count) release()
        await allStarted
        await local.store.agents.create({ agent: { ...agent, agentId: id, activeRunId: null, status: 'idle' } })
        await local.store.checkpoints.create({ agentId: id, blobId: 'shared-key', data: Buffer.from(id) })
        await local.store.runEvents.append({ runId: 'same-run', eventType: 'assistant', payload: id })
        return { ...handle, agentId: id }
      })
      const replies = await Promise.all(Array.from({ length: count }, (_, i) => request(offset + i, undefined, 'grok-4.7')))
      const roots = new Set<string>()
      const returnedIds: string[] = []
      for (const reply of replies) {
        expect(reply).toMatchObject({ event: 'result', value: { nativeId: expect.any(String) } })
        const id = (reply.value as { nativeId: string }).nativeId
        returnedIds.push(id)
        const saved = await bindingsFor(id)
        roots.add(saved.storeId)
        const root = join(sessions, saved.storeId)
        expect(await readdir(root)).toEqual(expect.arrayContaining([
          'catalog.lock', id + '.lock', 'events', 'agents.ndjson', 'checkpoints.ndjson',
        ]))
        const isolated = new JsonlLocalAgentStore(root)
        expect((await isolated.agents.list()).items.map(item => item.agentId)).toEqual([id])
        const checkpoint = await isolated.checkpoints.get({ agentId: id, blobId: 'shared-key' })
        expect(new TextDecoder().decode(checkpoint ?? undefined)).toBe(id)
        const log = await SqliteLocalAgentStore.open({ workspaceRef: profile, stateRoot: join(root, 'events') })
        try {
          expect((await log.runEvents.list({ runId: 'same-run' })).items.map(event => event.payload)).toEqual([id])
        } finally { await log.dispose() }
      }
      expect(roots.size).toBe(count)
      return returnedIds[0]
    }
    await concurrentSessions(4, 20)
    const restored = await concurrentSessions(10, 40)
    resume.mockImplementationOnce(async (id, options) => {
      expect(await options.local.store.agents.get({ agentId: id })).toMatchObject({ agentId: restored })
      return { ...handle, agentId: restored }
    })
    expect(await request(30, restored)).toMatchObject({ event: 'result', value: { nativeId: restored } })
    const beforeFailure = await readdir(sessions)
    create.mockRejectedValueOnce(new Error('create failed'))
    expect(await request(31)).toMatchObject({ event: 'error', value: expect.stringContaining('create failed') })
    expect(await readdir(sessions)).toEqual(beforeFailure)
    run.wait.mockResolvedValueOnce({ status: 'error', result: '', error: { message: 'Composer 2 is retired' } })
    expect(await request(32, agentId, 'composer-2')).toMatchObject({
      event: 'error', value: 'Grok Build SDK failed while waiting for the result: Composer 2 is retired.',
    })
    expect(resume.mock.calls.at(-1)?.[1].model.id).toBe('composer-2')
    for (const [index, model] of ['claude-opus-5-6', 'claude-sonnet-5-6'].entries()) {
      const nativeId = 'agent-0000000' + index + '-2222-1111-1111-111111111111'
      const id = 60 + index * 10
      create.mockResolvedValueOnce({ ...handle, agentId: nativeId })
      resume.mockImplementation(async current => ({ ...handle, agentId: current }))
      run.wait.mockResolvedValueOnce({ status: 'finished', result: 'answer', model: { id: model } })
      expect(await request(id, undefined, model)).toMatchObject({ event: 'result', value: { nativeId, actualModel: model } })
      expect(create.mock.calls.at(-1)?.[0]).toMatchObject({ apiKey: 'fixture', model: { id: model } })
      expect(send).toHaveBeenLastCalledWith('fixture', { model: { id: model } })

      const region = 'This model provider is not supported in your region.'
      run.wait.mockResolvedValueOnce({ status: 'error', result: '', error: { message: region + ' Authorization: secret' } })
      expect(await request(id + 1, nativeId, model)).toMatchObject({
        event: 'error', value: 'Grok Build SDK failed while waiting for the result: ' + region,
      })
      expect(resume).toHaveBeenLastCalledWith(nativeId, expect.objectContaining({ apiKey: 'fixture', model: { id: model } }))
      run.wait.mockResolvedValueOnce({ status: 'finished', result: 'other', model: { id: 'deepseek' } })
      expect(await request(id + 2, nativeId, model)).toMatchObject({ event: 'error', value: expect.stringContaining('different model') })
      expect(await request(id + 3, nativeId, model)).toMatchObject({ event: 'error', value: expect.stringContaining('did not confirm') })
    }
  } finally {
    try {
      if (ipc.emit('message', { id: 7, method: 'close' })) {
        await vi.waitFor(() => expect(messages).toContainEqual(expect.objectContaining({ id: 7, event: 'result' })))
      }
    } finally {
      vi.unstubAllGlobals()
      vi.doUnmock('@cursor/sdk')
      vi.doUnmock('node:child_process')
      vi.doUnmock('../../research/tauri-spike/cli-plugins/grok-build/credential-store')
      await rm(profile, { recursive: true, force: true })
    }
  }
}, 30_000)
