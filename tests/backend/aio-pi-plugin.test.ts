import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { detectPi, runPi } from '../../research/tauri-spike/cli-plugins/pi/adapter'
import { CodingCliService } from '../../research/tauri-spike/coding/service'
import { isAgentWorktreeInput } from '../../research/tauri-spike/worktrees/agent-worktrees'
import type { AgentWorktreeRecord, HeadlessJob, HeadlessSession, HeadlessSessionSummary, ProjectRecord, PromptImage } from '../../src/types/api'
import type { CodingSession } from '../../src/types/coding'

let cwd: string
let executable: string

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'aio-pi-rpc-'))
  executable = join(cwd, 'fixture.cjs')
  await writeFile(executable, `
    const { createInterface } = require('node:readline')
    const lines = createInterface({ input: process.stdin })
    const emit = (record) => process.stdout.write(JSON.stringify(record) + '\\n')
    let cleared = false
    let level
    lines.on('line', (line) => {
      const command = JSON.parse(line)
      const respond = (data) => emit({ type: 'response', id: command.id, success: true, data })
      if (command.type === 'get_state') respond({ sessionId: 'pi-session' })
      if (command.type === 'set_session_name') return respond(command)
      const entry = { id: 'b', type: 'message', parentId: 'a', message: { text: 'private' } }
      if (command.type === 'get_entries') return respond({ entries: [entry], leafId: command.since || 'b' })
      if (command.type === 'get_tree') return respond({ tree: [{ entry: { id: 'a' }, children: [{ entry }] }], leafId: 'b' })
      if (command.type === 'get_available_models') {
        emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'secret' } })
        return respond({ models: [
          { provider: 'fixture', id: 'org/model:1', headers: { Authorization: 'secret' }, apiKey: 'secret' },
          { provider: 'fixture', id: 'https://secret' }, { provider: 'fixture', id: 'bad?key=secret' }, null,
        ] })
      }
      if (command.id === 'operation') respond({ received: command.type, instructions: command.customInstructions })
      if (command.type === 'set_thinking_level') {
        if (command.level === 'low') return emit({ type: 'response', id: command.id, success: false, error: 'unsupported level' })
        return setTimeout(() => { level = command.level; respond() }, 20)
      }
      if (command.type === 'prompt') {
        respond({ disposition: 'started' })
        if (command.message === 'wait') {
          emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'started' } })
          return
        }
        emit({ type: 'tool_execution_start', toolName: 'read', toolCallId: 'a', args: { secret: true } })
        emit({ type: 'tool_execution_end', toolName: 'read', toolCallId: 'a', result: 'private' })
        emit({ type: 'agent_end' })
        const args = process.argv.slice(2)
        const text = level ? level + ':' + command.message : args.includes('--session') && args.at(-1) === 'pi-session' ? 'resumed' : 'fresh'
        emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: text } })
        emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } })
        emit({ type: 'agent_settled', aborted: false })
      }
      if (command.type === 'clear_queue') { cleared = true; respond() }
      if (command.type === 'abort' && cleared) emit({ type: 'agent_settled', aborted: true })
    })
  `)
})

afterEach(async () => { if (cwd) await rm(cwd, { recursive: true, force: true }) })

async function startWorkbench(profile: string, agent: string) {
  const sidecar = resolve('research/tauri-spike/sidecar/workbench-service.cjs')
  const child = spawn(process.execPath, [sidecar, profile, cwd], {
    env: { ...process.env, PI_CODING_AGENT_DIR: agent },
    windowsHide: true,
  })
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-2000) })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  async function read<T>(matches: (message: { id?: number; event?: string }) => boolean): Promise<T> {
    for (;;) {
      const line = await lines.next()
      if (line.done) throw new Error(`AIO workbench exited early. ${stderr}`)
      const message = JSON.parse(line.value)
      if (!matches(message)) continue
      if (message.error) throw new Error(message.error)
      return message.result
    }
  }
  await read((message) => message.event === 'workbench:ready')
  let sequence = 0
  return {
    request<T>(channel: string, ...args: unknown[]): Promise<T> {
      const id = ++sequence
      child.stdin.write(`${JSON.stringify({ id, channel, args })}\n`)
      return read((message) => message.id === id)
    },
    async close() {
      if (child.exitCode !== null) return
      const done = once(child, 'exit')
      child.stdin.end()
      expect((await done)[0]).toBe(0)
    },
  }
}

describe('PI RPC adapter', () => {
  function session() {
    return { cwd, executable, prompt: 'unused', nativeId: 'pi-session', signal: new AbortController().signal, onDelta: vi.fn() }
  }

  it('returns only provider-qualified model IDs', async () => {
    const turn = session()
    const result = await runPi(turn, 'get_available_models')
    expect(JSON.parse(result.text)).toEqual({ models: ['fixture/org/model:1'] })
    expect(result.finalText).toBe(result.text)
    expect(turn.onDelta).not.toHaveBeenCalled()
  })

  it('passes compact instructions as a single string', async () => {
    const result = await runPi(session(), 'compact keep goals\nand tests')
    expect(JSON.parse(result.text)).toEqual({ received: 'compact', instructions: 'keep goals\nand tests' })
  })

  it('waits for thinking level acknowledgement before streaming the decorated prompt', async () => {
    const turn = { ...session(), onActivity: vi.fn() }
    const result = await runPi(turn, 'think high solve\nthis', (body) => `wrapped ${body}`)
    expect(result.text).toBe('high:wrapped solve\nthis')
    expect(turn.onDelta).toHaveBeenCalledWith(result.text)
    expect(turn.onActivity.mock.calls).toEqual(['running', 'completed'].map(status => [
      { type: 'upsert', activity: { id: 'a', kind: 'tool', name: 'read', status } },
    ]))
    await expect(runPi(session(), 'think low stop')).rejects.toThrow('unsupported level')
  })

  it.each([
    ['set_session_name  Release notes  ', { type: 'set_session_name', name: 'Release notes' }],
    ['get_entries', { type: 'get_entries' }],
    ['get_entries a12bc345', { type: 'get_entries', since: 'a12bc345' }],
  ] as const)('scopes %s to the checked native session', async (command, payload) => {
    const turn = { ...session(), onNativeSession: vi.fn() }
    const result = await runPi(turn, command)
    expect(JSON.parse(result.text)).toEqual(payload.type === 'get_entries'
      ? { entries: [{ id: 'b', type: 'message', parentId: 'a' }], leafId: 'since' in payload ? payload.since : 'b' }
      : { id: 'operation', ...payload })
    expect(result.nativeId).toBe(turn.nativeId)
    expect(turn.onNativeSession).not.toHaveBeenCalled()
    expect(turn.onDelta).not.toHaveBeenCalled()
    await expect(runPi({ ...turn, nativeId: undefined }, command)).rejects.toThrow('existing session')
    await expect(runPi({ ...turn, nativeId: 'other' }, command)).rejects.toThrow('unexpected session identity')
  })

  it('rejects invalid arguments and unscoped commands', async () => {
    for (const command of ['think high', 'think unknown hello', 'set_thinking_level high', 'get_available_models extra',
      'set_session_name   ', 'set_session_name title\nfork abc', 'get_entries a b', 'get_entries {"type":"bash"}',
      'get_tree abc', 'fork abc', 'clone', 'switch_session other', 'new_session', 'navigate_tree abc']) {
      await expect(runPi(session(), command)).rejects.toThrow('existing session')
    }
    await expect(runPi({ ...session(), nativeId: undefined }, 'think high hello')).resolves.toMatchObject({ text: 'high:hello' })
  })

  it.each(['get_session_stats', 'get_commands', 'get_tree', 'get_fork_messages',
    'get_last_assistant_text', 'get_available_thinking_levels', 'compact'])('sends %s directly after checking the session', async (command) => {
    const turn = { cwd, executable, prompt: 'unused', signal: new AbortController().signal, onDelta: vi.fn() }
    const result = await runPi({ ...turn, nativeId: 'pi-session' }, command)
    expect(JSON.parse(result.text)).toEqual(command === 'get_tree'
      ? { tree: [{ id: 'a', parentId: null }, { id: 'b', type: 'message', parentId: 'a' }], leafId: 'b' }
      : { received: command })
    expect(turn.onDelta).not.toHaveBeenCalled()
    await expect(runPi(turn, command)).rejects.toThrow('existing session')
  })

  it('rejects arbitrary PI RPC operations and mismatched sessions', async () => {
    const turn = { cwd, executable, prompt: 'unused', nativeId: 'other', signal: new AbortController().signal, onDelta: vi.fn() }
    await expect(runPi(turn, 'bash')).rejects.toThrow('existing session')
    await expect(runPi(turn, 'compact')).rejects.toThrow('unexpected session identity')
  })

  it('streams through agent_settled and resumes the exact native session', async () => {
    const signal = new AbortController().signal
    const seen: string[] = []
    const options = { cwd, executable, prompt: 'hello', signal, onDelta: (text: string) => seen.push(text) }
    const result = await runPi(options)
    expect(result).toEqual({ nativeId: 'pi-session', text: 'fresh', finalText: 'fresh' })
    await expect(runPi({ ...options, nativeId: result.nativeId })).resolves.toMatchObject({ text: 'resumed' })
    expect(seen).toEqual(['fresh', 'resumed'])
  })

  it('clears the queue before aborting an active turn', async () => {
    const controller = new AbortController()
    await expect(runPi({
      cwd, executable, prompt: 'wait', signal: controller.signal, onDelta: () => controller.abort(),
    })).rejects.toThrow('PI run cancelled')
  }, process.platform === 'win32' ? 15_000 : 2500)

  it('keeps the PI session across turns and reopens it from the saved AIO profile', async () => {
    const sessions: CodingSession[] = []
    const file = join(cwd, 'coding.json')
    const make = () => new CodingCliService(file, async (path) => path, (session) => sessions.push(session))
    const options = { role: 'bot' as const, run: runPi }
    let service = make()
    try {
      const send = async (prompt: string, sessionId?: string) => {
        sessions.length = 0
        const admitted = await service.send({ cwd, provider: 'pi', prompt, sessionId }, undefined, executable, options)
        // A fresh PI subprocess starts for each turn, including after reopening the profile.
        await vi.waitFor(() => expect(sessions.at(-1)?.status).toBe('idle'), { timeout: 10_000 })
        return admitted.id
      }
      const id = await send('first')
      expect(await send('second', id)).toBe(id)
      await service.stopAll()
      service = make()
      const history = await service.readHeadlessHistory('pi-project', id, async (path) => path === cwd)
      expect(history?.messages.map(({ text }) => text)).toEqual(['first', 'fresh', 'second', 'resumed'])
      expect(history?.resume).toBe(id)
      expect(await send('third', history?.resume)).toBe(id)
      expect(sessions.at(-1)?.messages.at(-1)?.text).toBe('resumed')
    } finally {
      await service.stopAll()
    }
  })

  it('accepts PI worktree options in the headless workspace', () => {
    expect(isAgentWorktreeInput({ kind: 'headless', agent: 'pi', role: 'bot' })).toBe(true)
    expect(isAgentWorktreeInput({ kind: 'headless', agent: 'pi' })).toBe(true)
    expect(isAgentWorktreeInput({ kind: 'terminal', agent: 'pi', role: 'bot' })).toBe(false)
  })

  it.skipIf(process.env.AIO_TEST_LIVE_PI !== '1')('restores real PI context in its Git worktree after AIO services restart', async () => {
    const pi = await detectPi()
    expect(pi).toBeDefined()
    const project = join(cwd, 'project')
    const profile = join(cwd, 'profile')
    const agent = join(cwd, 'pi-agent')
    await Promise.all([mkdir(project), mkdir(profile), mkdir(agent)])
    const git = (...args: string[]) => execFileSync('git', args, { cwd: project, windowsHide: true, encoding: 'utf8' })
    git('init', '-q')
    git('-c', 'user.name=AIO Test', '-c', 'user.email=aio@example.invalid', 'commit', '--allow-empty', '-qm', 'initial')

    const requests: unknown[] = []
    const server = createServer(async (request, response) => {
      let body = ''
      for await (const part of request) body += part
      const { messages } = JSON.parse(body)
      requests.push(messages.filter((message: { role: string }) => message.role === 'user'))
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      for (const delta of [{ role: 'assistant' }, { content: `fixture reply ${requests.length}` }, {}]) {
        const finish_reason = Object.keys(delta).length ? null : 'stop'
        response.write(`data: ${JSON.stringify({
          id: 'completion', object: 'chat.completion.chunk', created: 1, model: 'local-pi',
          choices: [{ index: 0, delta, finish_reason }],
        })}\n\n`)
      }
      response.end('data: [DONE]\n\n')
    })
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Fixture did not allocate a loopback port')
    let service: Awaited<ReturnType<typeof startWorkbench>> | undefined
    try {
      await writeFile(join(agent, 'models.json'), JSON.stringify({ providers: { fixture: {
        api: 'openai-completions', baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'dummy', models: [{ id: 'local-pi', input: ['text', 'image'] }],
      } } }))
      service = await startWorkbench(profile, agent)
      await service.request('coding-plugins:set', 'pi', 'install')
      const owner = await service.request<ProjectRecord>('projects:add-selected', project)
      const worktree = await service.request<AgentWorktreeRecord>('projects:create-agent-worktree', owner.primaryFolder,
        { kind: 'headless', agent: 'pi', role: 'bot' })
      expect(git('worktree', 'list', '--porcelain')).toContain(worktree.branch)
      expect(worktree.cwd).not.toBe(project)
      const send = async (bridge: Awaited<ReturnType<typeof startWorkbench>>, prompt: string, resume?: string, images?: PromptImage[]) => {
        let job = await bridge.request<HeadlessJob>('headless:start', {
          pluginId: 'pi', projectId: worktree.projectId, cwd: worktree.cwd, role: 'bot', prompt, resume, images, model: 'fixture/local-pi',
        })
        await vi.waitFor(async () => {
          job = await bridge.request<HeadlessJob>('headless:get', job.id)
          if (job.status === 'running') throw new Error('Waiting for PI response')
        }, { timeout: 30_000 })
        expect(job).toMatchObject({ status: 'idle', cwd: worktree.cwd })
        return job
      }
      const first = await send(service, 'pi-marker-first')
      expect(first.resume).toBeTruthy()
      const data = 'iVBORw0KGgoAAAANSUhEUgAAAAwAAAAICAYAAADN5B7xAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAAYSURBVChTY/i/lOE/KZgBXYAQHtVADAYA+Ef9IUGmfnQAAAAASUVORK5CYII='
      expect((await send(service, 'pi-marker-second', first.resume, [{ type: 'image', mimeType: 'image/png', data }])).resume).toBe(first.resume)
      await service.close()
      service = await startWorkbench(profile, agent)
      const sessions = await service.request<HeadlessSessionSummary[]>('headless:list-sessions', owner.id)
      const session = sessions.find((row) => row.resume === first.resume)
      expect(session).toMatchObject({ botConversationId: first.botConversationId })
      const restored = await service.request<HeadlessSession>('headless:read-session', owner.id, session!.id)
      expect(restored?.messages.map(({ text }) => text)).toEqual(['pi-marker-first', 'fixture reply 1', 'pi-marker-second', 'fixture reply 2'])
      expect((await send(service, 'pi-marker-after-restart', restored.resume)).resume).toBe(first.resume)
      expect(requests).toHaveLength(3)
      expect(JSON.stringify(requests[1])).toContain('pi-marker-first')
      expect(JSON.stringify(requests[1]).includes('data:image/png;base64,')).toBe(true)
      expect(JSON.stringify(requests[2])).toContain('pi-marker-first')
      expect(JSON.stringify(requests[2])).toContain('pi-marker-second')
    } finally {
      await service?.close()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }, 180_000)
})
