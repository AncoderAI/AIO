import { execFile } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { predictClaudeInput } from '../../research/tauri-spike/cli-plugins/claude/prediction'

vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(), execFile: vi.fn(),
}))

const context = { executable: 'claude', cwd: process.cwd(), nativeId: 'source', model: 'claude-test' }
const signal = new AbortController().signal

afterEach(() => {
  vi.unstubAllEnvs()
  vi.clearAllMocks()
})

function reply(item: unknown, session = 'fork') {
  const stdin = new PassThrough()
  vi.mocked(execFile).mockImplementationOnce(((_file: string, _args: string[], _options: object,
    callback: (error: null, stdout: string) => void) => {
    callback(null, JSON.stringify({
      is_error: false, subtype: 'success', session_id: session,
      modelUsage: { [context.model]: {} }, result: JSON.stringify(item),
    }))
    return { stdin }
  }) as unknown as typeof execFile)
  return stdin
}

it('strips every AIO variable and disables tools for Claude draft completion', async () => {
  vi.stubEnv('AIO_BOT_CLI', 'private')
  vi.stubEnv('aio_CUSTOM', 'private')
  const stdin = reply({ type: 'text', value: 'world' })
  expect(await predictClaudeInput(context, 'hello', 5, signal)).toBe('world')
  expect(stdin.read().toString()).toContain('{"before":"hello","after":""}')
  expect(execFile).toHaveBeenCalledOnce()
  for (const [, args, options] of vi.mocked(execFile).mock.calls) {
    expect(Object.keys((options as { env: object }).env).some((key) => /^aio_/i.test(key))).toBe(false)
    expect(args).toEqual(expect.arrayContaining(['--fork-session', '--bare', '--strict-mcp-config', '--no-session-persistence']))
    expect((args as string[])[(args as string[]).indexOf('--tools') + 1]).toBe('')
  }
})

it('rejects a live session and never spawns an already cancelled request', async () => {
  reply({ type: 'text', value: 'world' }, context.nativeId)
  expect(await predictClaudeInput(context, 'hello', 5, signal)).toBeUndefined()
  expect(await predictClaudeInput(context, 'hello', 5, AbortSignal.abort())).toBeUndefined()
  expect(execFile).toHaveBeenCalledOnce()
})

it('rejects a non-text reply from an isolated fork', async () => {
  reply({ type: 'info', value: 'ready' })
  expect(await predictClaudeInput(context, 'hello', 5, signal)).toBeUndefined()
})

it('preserves long multiline drafts and plain text replies', async () => {
  const draft = '先检查这些测试。'.repeat(300)
  const value = '再看 https://example.org/docs。\n检查 App.tsx。'.repeat(60)
  const stdin = reply({ type: 'text', value })
  expect(await predictClaudeInput(context, draft, draft.length, signal)).toBe(value)
  expect(stdin.read().toString()).toContain(draft)
})
