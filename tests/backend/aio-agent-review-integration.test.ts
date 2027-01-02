import { afterEach, expect, it, vi } from 'vitest'
import { execFile } from 'node:child_process'
import { automaticApproval, reviewOperation } from '../../research/tauri-spike/platform/agent-review'
import { createAgentGuard } from '../../research/tauri-spike/platform/agent-safety'

const fixtures = vi.hoisted(() => ({
  requests: [] as Array<{ file: string; args: string[]; cwd: string; input: string; env: NodeJS.ProcessEnv }>,
  replies: [] as Array<{ error?: object; text: string }>,
}))

vi.mock('../../research/tauri-spike/coding/windows-claude-discovery', () => ({
  WindowsClaudeDiscovery: class { async detect() { return { path: 'fixture-claude.exe' } } },
}))
vi.mock('../../research/tauri-spike/platform/system-proxy', () => ({ systemProxyEnvironment: () => undefined }))
vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>()
  return { ...fs, stat: (file: string) => file.endsWith('.exe') ? Promise.resolve({ isFile: () => true }) : fs.stat(file) }
})
vi.mock('node:child_process', () => ({
  execFile: vi.fn((file, args, options, callback) => ({
    stdin: {
      on: () => {},
      end: (input: string) => {
        fixtures.requests.push({ file, args, input, cwd: options.cwd, env: options.env })
        const answer = fixtures.replies.shift()
        if (answer) callback(answer.error, answer.text)
        else options.signal.addEventListener('abort', () => callback({ killed: true }, ''), { once: true })
      },
    },
  })),
}))

afterEach(() => {
  fixtures.requests.length = 0
  fixtures.replies.length = 0
  vi.clearAllMocks()
  vi.unstubAllEnvs()
})

it('falls back from missing Claude login to new read-only Codex sessions without ambient Bot access', async () => {
  vi.stubEnv('AIO_BOT_CAPABILITY', 'should-never-leave-parent')
  vi.stubEnv('AIO_BOT_API_URL', 'http://localhost')
  vi.stubEnv('NODE_OPTIONS', 'untrusted')
  for (let i = 0; i < 2; i++) {
    fixtures.replies.push({ text: 'Not logged in · Please run /login\n', error: { code: 1 } }, { text: 'ALLOW\n' })
    expect(await reviewOperation('Run command', 'npm install example', 'gpt-6')).toBe(true)
  }
  expect(fixtures.requests).toHaveLength(4)
  expect(new Set(fixtures.requests.map(r => r.cwd)).size).toBe(4)
  for (const [i, request] of fixtures.requests.entries()) {
    expect(request.env.AIO_BOT_CAPABILITY).toBeUndefined()
    expect(request.env.AIO_BOT_API_URL).toBeUndefined()
    expect(request.env.NODE_OPTIONS).toBeUndefined()
    expect(request.input).toContain('npm install example')
    expect(request.args.join(' ')).not.toContain('npm install example')
    if (i % 2) {
      expect(request.file).toMatch(/codex\.exe$/)
      expect(request.args).toEqual(expect.arrayContaining(['--ephemeral', '--ignore-user-config', '--no-subagents', 'read-only', 'approval_policy="never"']))
    } else {
      expect(request.args).toEqual(expect.arrayContaining(['--no-session-persistence', '--tools', '', '--safe-mode', '--permission-prompts', 'none']))
    }
  }
})

it('routes native approvals once and never consults a second reviewer after a refusal', async () => {
  const respond = vi.fn()
  fixtures.replies.push({ text: 'DENY' }, { text: 'ALLOW' })
  const cleanup = automaticApproval({
    action: 'Run command', resource: JSON.stringify([process.cwd(), 'npm install example']),
    risk: '', valid: () => true, respond,
  }, process.cwd(), 'claude-sonnet', new AbortController().signal)
  await vi.waitFor(() => expect(respond).toHaveBeenCalledExactlyOnceWith(false))
  expect(fixtures.requests[0].file).toMatch(/codex\.exe$/)
  expect(execFile).toHaveBeenCalledOnce()
  cleanup()
})

it('does not respond to a withdrawn approval while the reviewer is running', async () => {
  const respond = vi.fn()
  const cleanup = automaticApproval({
    action: 'Allow file changes', resource: process.cwd(), risk: '', valid: () => true, respond,
  }, process.cwd(), 'gpt', new AbortController().signal)
  await vi.waitFor(() => expect(fixtures.requests.length).toBe(1))
  cleanup()
  await new Promise(resolve => setTimeout(resolve, 10))
  expect(respond).not.toHaveBeenCalled()
  expect(execFile).toHaveBeenCalledOnce()
})

it('keeps the executor untouched when the independent review fails and hard-denies before review', async () => {
  const review = vi.fn(async () => false)
  const denied = vi.fn()
  const execute = vi.fn(async function* () { yield 'unexpected' })
  const shell = createAgentGuard(process.cwd(), denied, review).shellCoreWrapper({ execute, getCwd: () => process.cwd() })
  for (const command of ['Stop-Process -Id 36420', 'npm install example']) {
    await expect(async () => {
      for await (const _ of shell.execute({}, { command })) { /* no shell */ }
    }).rejects.toThrow('AIO blocked')
  }
  expect(review).toHaveBeenCalledOnce()
  expect(execute).not.toHaveBeenCalled()
  expect(denied.mock.calls.map(([reason]) => reason)).toEqual(['process-control', 'review-denied'])
})
