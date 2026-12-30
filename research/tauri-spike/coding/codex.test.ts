import { mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { applyCodingActivityUpdate } from '../../../src/lib/coding-activities'
import type { CodingActivity } from '../../../src/types/coding'
import { CodexAdapterError, createCodexRunner, listCodexHeadlessModels, runCodex } from './codex'
import { CodingCliService } from './service'

const fakeServer = [
  "const { createInterface } = require('node:readline')",
  "const { spawn } = require('node:child_process')",
  "const { appendFileSync } = require('node:fs')",
  "const input = createInterface({ input: process.stdin })",
  "let prompt = ''",
  "let threadId = ''",
  "function send(value) { process.stdout.write(JSON.stringify(value) + '\\n') }",
  "input.on('line', (line) => {",
  "  const frame = JSON.parse(line)",
  "  if (frame.method === 'initialize') {",
  "    appendFileSync('events.log', 'initialize\n')",
  "    if (process.env.AIO_BOT_CAPABILITY) appendFileSync('events.log', 'bot-environment\n')",
  "    if (frame.params.capabilities.experimentalApi !== true) process.exit(9)",
  "    send({ id: frame.id, result: { userAgent: 'fake' } })",
  "  } else if (frame.method === 'initialized') {",
  "  } else if (frame.method === 'model/list') {",
  "    appendFileSync('events.log', 'model/list:' + (frame.params.cursor ?? 'first') + '\\n')",
  "    if (frame.params.cursor) send({ id: frame.id, result: { data: [{ model: 'route-b', displayName: 'Route B', defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'medium' }, { reasoningEffort: 'high', description: 'More reasoning' }] }], nextCursor: null } })",
  "    else send({ id: frame.id, result: { data: [{ model: 'route-a', displayName: 'Route A', isDefault: true }, { model: 'hidden', hidden: true }], nextCursor: 'second' } })",
  "  } else if (frame.method === 'thread/start') {",
  "    appendFileSync('events.log', 'thread/start\n')",
  "    if (frame.params.model) appendFileSync('events.log', 'model:' + frame.params.model + '\n')",
  "    if (frame.params.approvalPolicy !== 'never' || frame.params.sandbox !== 'danger-full-access') process.exit(10)",
  "    send({ id: frame.id, result: { thread: { id: 'thread-new' } } })",
  "  } else if (frame.method === 'thread/resume') {",
  "    appendFileSync('events.log', 'thread/resume\n')",
  "    if (frame.params.approvalPolicy !== 'never' || frame.params.sandbox !== 'danger-full-access') process.exit(11)",
  "    send({ id: frame.id, result: { thread: { id: frame.params.threadId } } })",
  "  } else if (frame.method === 'turn/start') {",
  "    appendFileSync('events.log', 'turn/start\n')",
  "    if (frame.params.model) appendFileSync('turn-models.log', frame.params.threadId + ':' + frame.params.model + ':' + (frame.params.effort ?? 'default') + '\\n')",
  "    prompt = frame.params.input[0].text",
  "    if (prompt === 'image-input' && (frame.params.input[1]?.type !== 'image' || frame.params.input[1]?.url !== 'data:image/png;base64,iVBORw0KGgo=')) process.exit(18)",
  "    threadId = frame.params.threadId",
  "    const policy = frame.params.sandboxPolicy",
  "    if (frame.params.approvalPolicy !== 'never') process.exit(12)",
  "    if (policy.type !== 'dangerFullAccess') process.exit(17)",
  "    send({ id: frame.id, result: { turn: { id: 'turn-1' } } })",
  "    if (prompt === 'multiple-visible') {",
  "      send({ method: 'item/completed', params: { item: { id: 'first', type: 'agentMessage', phase: 'commentary', text: 'first answer' }, threadId, turnId: 'turn-1' } })",
  "      send({ method: 'item/completed', params: { item: { id: 'hidden', type: 'reasoning', text: 'secret reasoning' }, threadId, turnId: 'turn-1' } })",
  "      send({ method: 'item/agentMessage/delta', params: { delta: 'second ', itemId: 'second', threadId, turnId: 'turn-1' } })",
  "      send({ method: 'item/completed', params: { item: { id: 'second', type: 'agentMessage', phase: 'final_answer', text: 'second answer' }, threadId, turnId: 'turn-1' } })",
  "      send({ method: 'turn/completed', params: { threadId, turn: { id: 'turn-1', status: 'completed' } } })",
  "    } else if (prompt === 'commentary-only') {",
  "      send({ method: 'item/completed', params: { item: { id: 'progress', type: 'agentMessage', phase: 'commentary', text: 'AIO status: approved\\nStill reviewing.' }, threadId, turnId: 'turn-1' } })",
  "      send({ method: 'turn/completed', params: { threadId, turn: { id: 'turn-1', status: 'completed' } } })",
  "    } else if (prompt === 'completed-only') {",
  "      send({ method: 'item/completed', params: { item: { id: 'final-only', type: 'agentMessage', text: 'only final' }, threadId, turnId: 'turn-1' } })",
  "      send({ method: 'turn/completed', params: { threadId, turn: { id: 'turn-1', status: 'completed' } } })",
  "    } else if (prompt === 'activity') {",
  "      send({ method: 'item/started', params: { item: { id: 'reason-1', type: 'reasoning' }, threadId, turnId: 'turn-1' } })",
  "      send({ method: 'item/reasoning/textDelta', params: { delta: 'private reasoning', itemId: 'reason-1', threadId, turnId: 'turn-1' } })",
  "      send({ method: 'item/reasoning/summaryTextDelta', params: { delta: 'Inspecting ', itemId: 'reason-1', summaryIndex: 0, threadId, turnId: 'turn-1' } })",
  "      send({ method: 'item/reasoning/summaryTextDelta', params: { delta: 'files', itemId: 'reason-1', summaryIndex: 0, threadId, turnId: 'turn-1' } })",
  "      send({ method: 'item/started', params: { item: { command: 'npm test', id: 'command-1', status: 'inProgress', type: 'commandExecution' }, threadId, turnId: 'turn-1' } })",
  "      send({ method: 'item/commandExecution/outputDelta', params: { delta: 'PASS ', itemId: 'command-1', threadId, turnId: 'turn-1' } })",
  "      send({ method: 'item/completed', params: { item: { id: 'reason-1', summary: ['Inspecting files'], content: ['private reasoning'], type: 'reasoning' }, threadId, turnId: 'turn-1' } })",
  "      send({ method: 'item/completed', params: { item: { aggregatedOutput: 'PASS ', command: 'npm test', exitCode: 0, id: 'command-1', status: 'completed', type: 'commandExecution' }, threadId, turnId: 'turn-1' } })",
  "      send({ method: 'item/completed', params: { item: { id: 'final', type: 'agentMessage', text: 'finished' }, threadId, turnId: 'turn-1' } })",
  "      send({ method: 'turn/completed', params: { threadId, turn: { id: 'turn-1', status: 'completed' } } })",
  "    } else if (prompt === 'steer') {",
  "      send({ method: 'item/agentMessage/delta', params: { delta: 'before ', itemId: 'active', threadId, turnId: 'turn-1' } })",
  "    } else if (prompt === 'resolved-first') {",
  "      send({ method: 'serverRequest/resolved', params: { threadId, requestId: 17 } })",
  "      send({ id: 17, method: 'item/commandExecution/requestApproval', params: { command: 'old', threadId, turnId: 'turn-1' } })",
  "      send({ id: 'approval-1', method: 'item/commandExecution/requestApproval', params: { command: 'fresh', threadId, turnId: 'turn-1' } })",
  "    } else if (prompt === 'decline-replay') {",
  "      send({ id: 'approval-1', method: 'item/commandExecution/requestApproval', params: { command: 'restricted', additionalPermissions: {}, threadId, turnId: 'turn-1' } })",
  "    } else if (prompt === 'cancel') {",
  "      const worker = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 5000)'], { stdio: 'ignore', windowsHide: true })",
  "      send({ method: 'item/agentMessage/delta', params: { delta: String(worker.pid), itemId: 'i', threadId: frame.params.threadId, turnId: 'turn-1' } })",
  "    } else {",
  "      send({ id: 'approval-1', method: 'item/commandExecution/requestApproval', params: { itemId: 'tool', startedAtMs: 1, threadId: frame.params.threadId, turnId: 'turn-1' } })",
  "    }",
  "  } else if (frame.id === 'approval-1') {",
  "    if (frame.result?.decision !== 'decline') process.exit(13)",
  "    if (prompt === 'decline-replay') {",
  "      send({ id: frame.id, method: 'item/commandExecution/requestApproval', params: { command: 'old', threadId, turnId: 'turn-1' } })",
  "    }",
  "    if (prompt === 'approve' || prompt === 'reject') {",
  "      send({ method: 'serverRequest/resolved', params: { threadId, requestId: frame.id } })",
  "      send({ id: frame.id, method: 'item/commandExecution/requestApproval', params: { command: 'echo test', threadId, turnId: 'turn-1' } })",
  "    }",
  "    send({ method: 'error', params: { threadId, turnId: 'turn-1', willRetry: true, error: { message: 'Reconnecting... 2/5' } } })",
  "    send({ method: 'item/agentMessage/delta', params: { delta: 'hello ', itemId: 'i', threadId, turnId: 'turn-1' } })",
  "    send({ method: 'item/agentMessage/delta', params: { delta: 'world', itemId: 'i', threadId, turnId: 'turn-1' } })",
  "    send({ method: 'turn/completed', params: { threadId, turn: { id: 'turn-1', items: [], status: 'completed' } } })",
  "    if (prompt === 'exit-after') setTimeout(() => process.exit(0), 10)",
  "  } else if (frame.method === 'turn/steer') {",
  "    appendFileSync('events.log', 'turn/steer' + String.fromCharCode(10))",
  "    const text = frame.params.input[0].text",
  "    if (frame.params.threadId !== threadId || frame.params.expectedTurnId !== 'turn-1' || frame.params.input[0].type !== 'text') process.exit(14)",
  "    if (text === 'reject') { send({ id: frame.id, error: { code: -32602, message: 'Turn cannot accept supplemental input' } }); return }",
  "    if (text !== 'more context') process.exit(15)",
  "    send({ id: frame.id, result: { turnId: 'turn-1' } })",
  "    setTimeout(() => {",
  "      send({ method: 'item/agentMessage/delta', params: { delta: 'after', itemId: 'active', threadId, turnId: 'turn-1' } })",
  "      send({ method: 'turn/completed', params: { threadId, turn: { id: 'turn-1', status: 'completed' } } })",
  "    }, 40)",
  "  } else if (frame.method === 'turn/interrupt') {",
  "    appendFileSync('events.log', 'turn/interrupt' + String.fromCharCode(10))",
  "    send({ id: frame.id, result: {} })",
  "  }",
  "})",
].join('\n')

const fixtureDirectories: string[] = []

beforeEach(() => {
  // Only tests that explicitly supply a Bot capability should observe one.
  vi.stubEnv('AIO_BOT_CAPABILITY', undefined)
})

afterEach(async () => {
  vi.unstubAllEnvs()
  for (const cwd of fixtureDirectories.splice(0)) {
    await rm(join(cwd, 'app-server'), { force: true })
    await rm(join(cwd, 'events.log'), { force: true })
    await rm(join(cwd, 'turn-models.log'), { force: true })
    await rm(join(cwd, 'coding-sessions.json'), { force: true })
    await rmdir(cwd)
  }
})

async function fixture(projectApproval = false): Promise<{ cwd: string; executable: string }> {
  const cwd = await mkdtemp(join(tmpdir(), 'aio-codex-adapter-'))
  fixtureDirectories.push(cwd)
  const script = fakeServer
    .replaceAll("'initialize" + String.fromCharCode(10) + "'", "'initialize' + String.fromCharCode(10)")
    .replaceAll("'bot-environment" + String.fromCharCode(10) + "'", "'bot-environment' + String.fromCharCode(10)")
    .replaceAll("'thread/start" + String.fromCharCode(10) + "'", "'thread/start' + String.fromCharCode(10)")
    .replaceAll("'model:' + frame.params.model + '" + String.fromCharCode(10) + "'", "'model:' + frame.params.model + String.fromCharCode(10)")
    .replaceAll("'thread/resume" + String.fromCharCode(10) + "'", "'thread/resume' + String.fromCharCode(10)")
    .replaceAll("'turn/start" + String.fromCharCode(10) + "'", "'turn/start' + String.fromCharCode(10)")
  const server = projectApproval ? script
    .replaceAll("approvalPolicy !== 'never'", "approvalPolicy !== 'on-request'")
    .replaceAll("sandbox !== 'danger-full-access'", "sandbox !== 'workspace-write'")
    .replace("policy.type !== 'dangerFullAccess'", "policy.type !== 'workspaceWrite'")
    .replace("itemId: 'tool', startedAtMs", "command: 'echo test', itemId: 'tool', startedAtMs")
    .replace("decision !== 'decline'", "decision !== (prompt === 'approve' ? 'accept' : 'decline')") : script
  await writeFile(join(cwd, 'app-server'), server, 'utf8')
  return { cwd, executable: process.execPath }
}

describe('Codex app-server adapter', () => {
  it('adds acknowledged input to the same active turn without interrupting or replacing its streamed reply', async () => {
    const { cwd, executable } = await fixture()
    const file = join(cwd, 'coding-sessions.json')
    const deltas: Array<{ messageIndex: number; offset: number; chunk: string }> = []
    const service = new CodingCliService(file, async (path) => path, () => {}, async () => executable, undefined,
      (delta) => deltas.push(delta))
    try {
      const session = await service.send({ provider: 'codex', cwd, prompt: 'steer' })
      await vi.waitFor(() => expect(deltas).toMatchObject([{ messageIndex: 1, offset: 0, chunk: 'before ' }]))
      await expect(service.steer(session.id, 'reject')).resolves.toBe(false)
      expect((await service.read(cwd, session.id)).messages).toHaveLength(2)
      await expect(service.steer(session.id, 'more context')).resolves.toBe(true)
      await vi.waitFor(async () => expect(await service.read(cwd, session.id)).toMatchObject({
        status: 'idle',
        messages: [
          { role: 'user', text: 'steer' },
          { role: 'user', text: 'more context' },
          { role: 'assistant', text: 'before after' },
        ],
      }))
      await expect(service.steer(session.id, 'late')).resolves.toBe(false)
      expect(deltas[1]).toMatchObject({ messageIndex: 2, offset: 7, chunk: 'after' })
      expect((await readFile(join(cwd, 'events.log'), 'utf8')).trim().split('\n')).toEqual([
        'initialize', 'thread/start', 'turn/start', 'turn/steer', 'turn/steer',
      ])
    } finally { await service.stopAll() }
  })

  it('starts a thread with full file access, rejects approval, and streams text', async () => {
    const { cwd, executable } = await fixture()
    const deltas: string[] = []
    const progress: string[] = []
    const receipt = await runCodex({
      executable,
      cwd,
      prompt: 'normal',
      signal: new AbortController().signal,
      onDelta: (delta) => deltas.push(delta),
      onProgress: (phase) => progress.push(phase),
    })
    expect(receipt).toEqual({ nativeId: 'thread-new', text: 'hello world', finalText: 'hello world' })
    expect(deltas).toEqual(['hello ', 'world'])
    expect(progress).toEqual(['connecting', 'waiting', 'reconnecting'])
  })

  it.each(['approve', 'reject'])('routes a project command only once even after native replay (%s)', async (prompt) => {
    const { cwd, executable } = await fixture(true)
    const resources: string[] = []
    await expect(runCodex({
      cwd, executable, prompt, signal: new AbortController().signal, onDelta: () => undefined,
      onApproval: request => {
        resources.push(request.resource)
        queueMicrotask(() => request.respond(prompt === 'approve'))
        return () => {}
      },
    })).resolves.toMatchObject({ text: 'hello world' })
    expect(resources).toEqual([JSON.stringify([cwd, 'echo test'])])
  })

  it.each(['resolved-first', 'decline-replay'])('keeps terminal requests closed during %s', async prompt => {
    const { cwd, executable } = await fixture(true)
    const resources: string[] = []
    await expect(runCodex({
      cwd, executable, prompt, signal: new AbortController().signal, onDelta: () => undefined,
      onApproval: request => {
        resources.push(request.resource)
        if (request.resource === JSON.stringify([cwd, 'fresh'])) queueMicrotask(() => request.respond(false))
        return () => {}
      },
    })).resolves.toMatchObject({ text: 'hello world' })
    expect(resources).toEqual(prompt === 'resolved-first' ? [JSON.stringify([cwd, 'fresh'])] : [])
  })

  it('sends image inputs through the native app-server protocol', async () => {
    const { cwd, executable } = await fixture()
    await expect(runCodex({
      executable,
      cwd,
      prompt: 'image-input',
      images: [{ type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' }],
      signal: new AbortController().signal,
      onDelta: () => undefined,
    })).resolves.toMatchObject({ nativeId: 'thread-new' })
  })

  it('selects the requested model when opening a thread', async () => {
    const { cwd, executable } = await fixture()
    await runCodex({
      executable,
      cwd,
      prompt: 'normal',
      model: 'codex-test-model',
      signal: new AbortController().signal,
      onDelta: () => undefined,
    })
    expect(await readFile(join(cwd, 'events.log'), 'utf8')).toContain('model:codex-test-model')
  })

  it.each([undefined, 'thread-existing'])('sets the project-only write policy on a Bot turn with resume %s', async (nativeId) => {
    const { cwd, executable } = await fixture()
    const receipt = await runCodex({
      executable,
      cwd,
      prompt: 'completed-only',
      nativeId,
      role: 'bot',
      environment: { AIO_BOT_CAPABILITY: 'secret' },
      signal: new AbortController().signal,
      onDelta: () => undefined,
    })
    expect(receipt.text).toBe('only final')
    expect(await readFile(join(cwd, 'events.log'), 'utf8')).toContain('bot-environment')
  })

  it('streams reasoning and command execution instead of only the final answer', async () => {
    const { cwd, executable } = await fixture()
    let activities: CodingActivity[] = []
    const receipt = await runCodex({
      executable,
      cwd,
      prompt: 'activity',
      signal: new AbortController().signal,
      onDelta: () => undefined,
      onActivity: (update) => { activities = applyCodingActivityUpdate(activities, update) },
    })
    expect(receipt.text).toBe('finished')
    expect(activities).toEqual([
      { id: 'reason-1', kind: 'reasoning', text: 'Inspecting files', status: 'completed' },
      { id: 'command-1', kind: 'command', command: 'npm test', output: 'PASS ', status: 'completed', exitCode: 0 },
    ])
  })

  it('persists activity beside the assistant reply for headless transcripts', async () => {
    const { cwd, executable } = await fixture()
    const file = join(cwd, 'coding-sessions.json')
    const service = new CodingCliService(file, async (path) => path, () => {}, async () => executable)
    try {
      const session = await service.send({ provider: 'codex', cwd, prompt: 'activity' })
      await vi.waitFor(async () => expect((await service.read(cwd, session.id)).status).toBe('idle'))
      expect((await service.read(cwd, session.id)).messages[1].activities).toEqual([
        { id: 'reason-1', kind: 'reasoning', text: 'Inspecting files', status: 'completed' },
        { id: 'command-1', kind: 'command', command: 'npm test', output: 'PASS ', status: 'completed', exitCode: 0 },
      ])
    } finally { await service.stopAll() }
  })

  it('resumes the requested native thread id', async () => {
    const { cwd, executable } = await fixture()
    const receipt = await runCodex({
      executable,
      cwd,
      prompt: 'normal',
      nativeId: 'thread-existing',
      signal: new AbortController().signal,
      onDelta: () => undefined,
    })
    expect(receipt.nativeId).toBe('thread-existing')
  })

  it('publishes only the active Codex task summary by its owned process id', async () => {
    const { cwd, executable } = await fixture()
    const runner = createCodexRunner({ idleMs: 60_000 })
    const controller = new AbortController()
    const run = runner.run({
      executable, cwd, prompt: 'cancel', signal: controller.signal, onDelta: () => undefined,
    })
    await expect.poll(() => [...runner.taskSummaries().values()]).toEqual([
      { agent: 'codex', summary: 'cancel' },
    ])
    controller.abort()
    await expect(run).rejects.toMatchObject({ code: 'aborted' })
    expect(runner.taskSummaries()).toEqual(new Map())
    await runner.close()
  })

  it('keeps one app-server and thread hot across turns, including completed-only text', async () => {
    const { cwd, executable } = await fixture()
    const launches: unknown[] = []
    const runner = createCodexRunner({ idleMs: 60_000, onLaunch: (launch) => { launches.push(launch) } })
    try {
      const first = await runner.run({
        executable, cwd, prompt: 'normal', model: 'route-a', codexReasoningEffort: 'low',
        signal: new AbortController().signal, onDelta: () => undefined,
      })
      const deltas: string[] = []
      const second = await runner.run({
        executable, cwd, prompt: 'completed-only', nativeId: first.nativeId, model: 'route-b', codexReasoningEffort: 'high',
        signal: new AbortController().signal, onDelta: (delta) => deltas.push(delta),
      })
      expect(second).toEqual({ nativeId: first.nativeId, actualModel: 'route-b', text: 'only final', finalText: 'only final' })
      expect(deltas).toEqual(['only final'])
      expect((await readFile(join(cwd, 'events.log'), 'utf8')).trim().split('\n')).toEqual([
        'initialize', 'thread/start', 'model:route-a', 'turn/start', 'turn/start',
      ])
      expect(launches).toEqual([{ agent: 'codex', cwd }])
      expect((await readFile(join(cwd, 'turn-models.log'), 'utf8')).trim().split('\n')).toEqual([
        `${first.nativeId}:route-a:low`, `${first.nativeId}:route-b:high`,
      ])
    } finally {
      await runner.close()
    }
  })

  it('lists visible Codex models over all catalog pages without opening a thread', async () => {
    const { cwd, executable } = await fixture()
    await expect(listCodexHeadlessModels(executable, cwd)).resolves.toMatchObject([
      { model: 'route-a', displayName: 'Route A', isDefault: true },
      { model: 'route-b', displayName: 'Route B', isDefault: false, defaultReasoningEffort: 'high',
        supportedReasoningEfforts: [{ reasoningEffort: 'medium' }, { reasoningEffort: 'high', description: 'More reasoning' }] },
    ])
    expect(await readFile(join(cwd, 'events.log'), 'utf8')).toBe('initialize\nmodel/list:first\nmodel/list:second\n')
  })

  it('delivers every visible assistant message while excluding reasoning internals', async () => {
    const { cwd, executable } = await fixture()
    const deltas: string[] = []
    const receipt = await runCodex({
      executable, cwd, prompt: 'multiple-visible', signal: new AbortController().signal,
      onDelta: (delta) => deltas.push(delta),
    })
    expect(deltas).toEqual(['first answer', String.fromCharCode(10, 10) + 'second ', 'answer'])
    expect(receipt.text).toBe('first answer' + String.fromCharCode(10, 10) + 'second answer')
    expect(receipt.text).not.toContain('secret reasoning')
    expect(receipt.finalText).toBe('second answer')
  })

  it('does not treat commentary containing a status line as a final reply', async () => {
    const { cwd, executable } = await fixture()
    const receipt = await runCodex({
      executable, cwd, prompt: 'commentary-only', signal: new AbortController().signal,
      onDelta: () => undefined,
    })
    expect(receipt.text).toBe('AIO status: approved\nStill reviewing.')
    expect(receipt.finalText).toBe('')
  })

  it('closes a newly spawned app-server when launch recording fails', async () => {
    const { cwd, executable } = await fixture()
    const runner = createCodexRunner({ onLaunch: async () => { throw new Error('history unavailable') } })
    await expect(runner.run({
      executable, cwd, prompt: 'normal',
      signal: new AbortController().signal, onDelta: () => undefined,
    })).rejects.toThrow('history unavailable')
    await expect(readFile(join(cwd, 'events.log'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    await runner.close()
  })

  it('expires an idle runtime and resumes its native thread in a new app-server', async () => {
    const { cwd, executable } = await fixture()
    const launches: unknown[] = []
    const runner = createCodexRunner({ idleMs: 15, onLaunch: (launch) => { launches.push(launch) } })
    const first = await runner.run({
      executable, cwd, prompt: 'normal',
      signal: new AbortController().signal, onDelta: () => undefined,
    })
    await new Promise((resolve) => setTimeout(resolve, 50))
    await runner.run({
      executable, cwd, prompt: 'normal', nativeId: first.nativeId,
      signal: new AbortController().signal, onDelta: () => undefined,
    })
    const events = (await readFile(join(cwd, 'events.log'), 'utf8')).trim().split('\n')
    expect(events.filter((event) => event === 'initialize')).toHaveLength(2)
    expect(events).toContain('thread/resume')
    expect(launches).toHaveLength(2)
    expect(launches[1]).toEqual({ agent: 'codex', cwd })
    await runner.close()
  })

  it('keeps an idle app-server for two minutes by default', async () => {
    const { cwd, executable } = await fixture()
    const launches: unknown[] = []
    const runner = createCodexRunner({ onLaunch: (launch) => { launches.push(launch) } })
    const turn = {
      executable, cwd, prompt: 'completed-only', nativeId: 'thread-existing',
      signal: new AbortController().signal, onDelta: () => undefined,
    }
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    try {
      await runner.run(turn)
      vi.advanceTimersByTime(119_999)
      await runner.run(turn)
      expect(launches).toEqual([{ agent: 'codex', cwd }])

      vi.advanceTimersByTime(120_000)
      await expect(runner.run(turn)).resolves.toMatchObject({ nativeId: turn.nativeId })
      expect(launches).toEqual([{ agent: 'codex', cwd }, { agent: 'codex', cwd }])
    } finally {
      try { await runner.close() } finally { vi.useRealTimers() }
    }
  })

  it('keeps the four most recently idle app-servers across workspaces by default while a turn is busy', async () => {
    const { cwd, executable } = await fixture()
    const other = await fixture()
    const launches: unknown[] = []
    const runner = createCodexRunner({ onLaunch: (launch) => { launches.push(launch) } })
    const controller = new AbortController()
    const turn = {
      executable, cwd, prompt: 'completed-only', nativeId: 'busy',
      signal: controller.signal, onDelta: () => undefined,
    }
    const [first, oldest, third, fourth, newest] = [
      { ...turn, nativeId: 'first' },
      { ...turn, cwd: other.cwd, nativeId: 'oldest' },
      { ...turn, nativeId: 'third' },
      { ...turn, cwd: other.cwd, nativeId: 'fourth' },
      { ...turn, nativeId: 'newest' },
    ]
    const deltas: string[] = []
    let busy: ReturnType<typeof runner.run> | undefined
    let now = 0
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      await runner.run(turn)
      busy = runner.run({ ...turn, prompt: 'steer', onDelta: (delta) => deltas.push(delta) })
      void busy.catch(() => undefined)
      await vi.waitFor(() => expect(deltas).toEqual(['before ']))

      for (const idle of [first, oldest, third, fourth, first, newest]) {
        vi.setSystemTime(++now)
        await runner.run(idle)
      }
      expect(launches).toHaveLength(6)

      for (const retained of [third, fourth, first, newest]) {
        vi.setSystemTime(++now)
        await runner.run(retained)
        expect(launches).toHaveLength(6)
      }

      vi.setSystemTime(++now)
      await runner.run(oldest)
      expect(launches).toHaveLength(7)
      expect(launches.at(-1)).toEqual({ agent: 'codex', cwd: other.cwd })
      await expect(runner.run(turn)).rejects.toMatchObject({ code: 'invalid-input' })
      expect(runner.taskSummaries().size).toBe(1)
    } finally {
      controller.abort()
      await busy?.catch(() => undefined)
      try { await runner.close() } finally { vi.useRealTimers() }
    }
  })

  it('detects a dead cached app-server and resumes without replaying the prior turn', async () => {
    const { cwd, executable } = await fixture()
    const runner = createCodexRunner({ idleMs: 60_000 })
    const first = await runner.run({
      executable, cwd, prompt: 'exit-after', signal: new AbortController().signal, onDelta: () => undefined,
    })
    await new Promise((resolve) => setTimeout(resolve, 50))
    await runner.run({
      executable, cwd, prompt: 'normal', nativeId: first.nativeId,
      signal: new AbortController().signal, onDelta: () => undefined,
    })
    const events = (await readFile(join(cwd, 'events.log'), 'utf8')).trim().split('\n')
    expect(events.filter((event) => event === 'turn/start')).toHaveLength(2)
    expect(events.filter((event) => event === 'initialize')).toHaveLength(2)
    expect(events).toContain('thread/resume')
    await runner.close()
  })

  it('cancels initialization without leaving the app-server running', async () => {
    const { cwd, executable } = await fixture()
    const controller = new AbortController()
    controller.abort(new Error('cancel startup'))
    await expect(runCodex({
      executable, cwd, prompt: 'normal', signal: controller.signal, onDelta: () => undefined,
    })).rejects.toMatchObject({ code: 'aborted' } satisfies Partial<CodexAdapterError>)
  })

  it('interrupts and cleans up a cancelled turn', async () => {
    const { cwd, executable } = await fixture()
    const controller = new AbortController()
    let workerPid = 0
    const result = runCodex({
      executable,
      cwd,
      prompt: 'cancel',
      signal: controller.signal,
      onDelta: (delta) => {
        workerPid = Number(delta)
        controller.abort(new Error('cancelled by test'))
      },
    })
    await expect(result).rejects.toMatchObject({
      code: 'aborted',
      message: expect.stringContaining('Codex turn cancelled'),
    } satisfies Partial<CodexAdapterError>)
    expect(workerPid).toBeGreaterThan(0)
    if (process.platform === 'win32') {
      expect(() => process.kill(workerPid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
    }
  })
})
