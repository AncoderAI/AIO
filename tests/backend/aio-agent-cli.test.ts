import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { BotControlService } from '../../research/tauri-spike/bots/bot-control'
import type { NamedBotTaskSummary } from '../../research/tauri-spike/bots/named-bot-tasks'

const source = resolve('assets/aio-skills/aio-agent')
const packaged = process.env.AIO_TEST_AGENT_SIDECAR
let root: string
let cwd: string
let cli: string

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'AIO 助手 & 检查 '))
  cwd = join(root, '项目 (测试)')
  await mkdir(cwd)
  const sidecar = packaged ?? root
  cli = join(sidecar, 'aio-bot-cli.cjs')
  if (!packaged) {
    const require = createRequire(import.meta.url)
    const esbuild = require(require.resolve('esbuild', { paths: [require.resolve('vite')] })) as { build(options: Record<string, unknown>): Promise<void> }
    await esbuild.build({
      entryPoints: ['research/tauri-spike/bots/bot-cli.ts'], bundle: true, format: 'cjs',
      platform: 'node', target: 'node24', outfile: cli,
    })
  }
  await writeFile(join(cwd, 'aio-bot-cli.cjs'), "throw Error('wrong cwd')")
})

afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }) })

function run(args: string[], env: NodeJS.ProcessEnv = {}, input = '') {
  const node = packaged ? join(packaged, process.platform === 'win32' ? 'node.exe' : 'node') : process.execPath
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^AIO_BOT_/i.test(key)))
  const child = spawn(node, [env.AIO_BOT_CLI ?? cli, ...args, '--json'], {
    env: { ...clean, AIO_BOT_CLI: cli, ...env }, cwd, windowsHide: true, timeout: 10000,
  })
  return new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
    let out = ''
    let err = ''
    child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk })
    child.stderr.setEncoding('utf8').on('data', chunk => { err += chunk })
    child.once('error', reject)
    child.once('close', code => resolve({ code, out, err }))
    child.stdin.end(input)
  })
}

it('keeps independent instructions and only the shared CLI', async () => {
  const files = await readdir(packaged ?? root)
  expect(files.filter(file => /^aio-.*\.cjs$/.test(file))).toEqual(['aio-bot-cli.cjs'])
  const skill = await readFile(join(source, 'SKILL.md'), 'utf8')
  expect(Buffer.byteLength(skill)).toBeLessThan(512)
  expect(skill).toContain('AIO_BOT_NODE + AIO_BOT_CLI')
  expect(skill).not.toMatch(/Dispatch policy|project-task|Coordinate only|Astra/)
})

it.each([
  ['unknown'], ['agent-list', 'extra'], ['task-list', 'extra'], ['agent-models'], ['agent-models', 'unknown'],
  ['task-plan', '--stdin', '--request-id', 'bad id'], ['task-plan', '--stdin', '--request-id'],
  ['task-wait'], ['task-wait', '../bad'], ['task-wait', 'child', '--timeout-ms', 'abc'],
  ['task-wait', 'child', '--timeout-ms', '86400001'], ['task-continue', 'child'],
  ['task-continue', 'child', '--stdin', '--request-id', 'bad id'], ['task-start', 'child', 'unknown', '--stdin'],
].map(args => ({ args })))('rejects invalid arguments $args before authorization', async ({ args }) => {
  const result = await run(args)
  expect(result).toMatchObject({ code: 1, out: '' })
  expect(result.err).toMatch(/^aio-bot:/)
  expect(result.err).not.toContain('inside an AIO Bot session')
})

it.each(['missing-cli.cjs', '缺失目录/aio-bot-cli.cjs', join(tmpdir(), 'missing AIO cli.cjs')])('fails closed for CLI path %s', async path => {
  const result = await run(['task-list'], { AIO_BOT_CLI: path })
  expect(result).toMatchObject({ code: 1, out: '' })
  expect(result.err).toMatch(/Cannot find module/)
})

it('requires a live host token', async () => {
  expect((await run(['task-list'])).err).toContain('inside an AIO Bot session')
})

it('handles parallel inbox delivery during a wait without continuing or losing Chinese input', async () => {
  const task: NamedBotTaskSummary = { task: 'child', agent: 'pi', cwd, status: 'running', generation: 1,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
  const wait = vi.fn(async (_owner: string, _name: string, _generation: number, _ms: number, signal?: AbortSignal) =>
    new Promise<NamedBotTaskSummary>((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason))))
  const resume = vi.fn()
  const control = new BotControlService(undefined, {
    directory: root, createWorkspace: vi.fn(),
    namedTasks: { get: async () => task, wait, list: async () => [task], start: vi.fn(), continue: resume, close: vi.fn() },
  })
  try {
    const { id, env } = await control.prepare(cwd, 'project', 'agent:test', vi.fn(), undefined, { workspaceAgent: true })
    const pending = run(['task-wait', 'child', '--timeout-ms', '0'], env)
    await vi.waitFor(() => expect(wait).toHaveBeenCalledOnce(), { timeout: 5000 })
    for (const key of ['a', 'b', 'a']) expect(control.offerInput(id, key, '追加要求 ' + key)).toBe(true)
    const result = await pending
    expect(result.code, result.err).toBe(0)
    expect(JSON.parse(result.out)).toMatchObject({ inputPending: true, status: 'running', cwd })
    const response = await fetch(env.AIO_BOT_API_URL + '/v1/inputs', { headers: { authorization: 'Bearer ' + env.AIO_BOT_CAPABILITY } })
    expect(await response.json()).toEqual({ inputs: [{ id: 'a', text: '追加要求 a' }, { id: 'b', text: '追加要求 b' }] })
    expect(resume).not.toHaveBeenCalled()
    await control.close(id)
    const expired = await run(['task-list'], env)
    expect(expired.code).toBe(1)
    expect(expired.err).toMatch(/401/)
    expect(expired.err).not.toContain(env.AIO_BOT_CAPABILITY!)
  } finally { await control.stop() }
}, 20000)

it('rejects malformed stdin, empty follow-ups and attempts to reuse inbox-only authority', async () => {
  const control = new BotControlService()
  try {
    const { env } = await control.prepare(cwd, 'project', 'inbox', vi.fn(), undefined, { inputsOnly: true })
    expect((await run(['task-plan', '--stdin', '--request-id', 'id'], env, '{')).err).toMatch(/JSON|tasks/)
    expect((await run(['task-continue', 'check', '--stdin', '--request-id', 'id'], env, '  ')).err).toContain('No task text')
    expect((await run(['task-list'], env)).err).toContain('only manage follow-up inputs')
  } finally { await control.stop() }
})

it('distinguishes a timeout, a failed task and a missing task in another owner', async () => {
  const task: NamedBotTaskSummary = { task: 'check', agent: 'pi', cwd, status: 'running', generation: 2,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
  const control = new BotControlService(undefined, {
    directory: root, createWorkspace: vi.fn(),
    namedTasks: {
      list: vi.fn(), start: vi.fn(), continue: vi.fn(), close: vi.fn(),
      get: async owner => owner === 'agent:mine' ? task : undefined,
      wait: async () => task,
    },
  })
  try {
    const prepare = (owner: string) => control.prepare(cwd, 'project', owner, vi.fn(), undefined, { workspaceAgent: true })
    const mine = await prepare('agent:mine')
    const other = await prepare('agent:other')
    const timed = await run(['task-wait', 'check', '--timeout-ms', '20'], mine.env)
    expect(JSON.parse(timed.out)).toMatchObject({ timedOut: true, status: 'running', generation: 2 })
    const missing = await run(['task-wait', 'check'], other.env)
    expect(missing.code).toBe(1)
    expect(missing.err).toMatch(/not found/i)
    task.status = 'failed'
    task.error = '执行器不可用'
    const failed = await run(['task-wait', 'check'], mine.env)
    expect(JSON.parse(failed.out)).toMatchObject({ status: 'failed', error: '执行器不可用' })
  } finally { await control.stop() }
})
