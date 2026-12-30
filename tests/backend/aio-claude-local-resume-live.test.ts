import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, vi } from 'vitest'

import { createClaudeRunner } from '../../research/tauri-spike/cli-plugins/claude/coding'

function commandPath(name: string): string | undefined {
  const explicit = process.env.AIO_CLAUDE_LOCAL_TEST_EXE
  if (explicit) return explicit
  const result = spawnSync(process.platform === 'win32' ? 'where.exe' : 'which', [name], { encoding: 'utf8', windowsHide: true })
  return result.status === 0 ? result.stdout.split(/\r?\n/).find(Boolean) : undefined
}

const installedClaude = commandPath('claude')

it.skipIf(!installedClaude || !existsSync(installedClaude))('resumes AIO real Claude Bot turns and executes a local skill through a loopback fixture', async () => {
  const tempRoot = await realpath(tmpdir())
  const root = await mkdtemp(join(tempRoot, 'aio-claude-local-resume-'))
  const config = join(root, 'claude-config')
  const cwd = join(root, 'workspace')
  const skillDirectory = join(config, 'skills', 'fixture-skill')
  const skillSentinel = 'AIO_CLAUDE_SKILL_SENTINEL_42BC'
  const bodies: unknown[] = []
  let responseNumber = 0
  const server = createServer(async (request, response) => {
    if (request.method === 'POST' && request.url?.includes('/messages/count_tokens')) {
      for await (const _chunk of request) { /* consume */ }
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ input_tokens: 1 }))
      return
    }
    if (request.method !== 'POST' || !request.url?.includes('/messages')) return void response.writeHead(404).end()
    let body = ''
    for await (const chunk of request) body += String(chunk)
    bodies.push(JSON.parse(body))
    responseNumber += 1
    const id = `msg_local_${responseNumber}`
    const toolTurn = responseNumber === 1
    const text = responseNumber === 2 ? 'CLAUDE_FIRST_COMPLETE' : 'CLAUDE_SECOND_RESUMED'
    response.writeHead(200, { 'content-type': 'text/event-stream', 'request-id': `req_${responseNumber}` })
    const events = toolTurn ? [
      { type: 'message_start', message: { id, type: 'message', role: 'assistant', model: 'claude-local-fixture', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_fixture', name: 'Skill', input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"skill":"fixture-skill"}' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ] : [
      { type: 'message_start', message: { id, type: 'message', role: 'assistant', model: 'claude-local-fixture', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ]
    for (const event of events) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    response.end()
  })
  // The runner reads settings in the parent before spawning the CLI.
  vi.stubEnv('CLAUDE_CONFIG_DIR', config)
  const firstRunner = createClaudeRunner()
  const secondRunner = createClaudeRunner()
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Loopback fixture address unavailable')
    await mkdir(skillDirectory, { recursive: true })
    await mkdir(cwd)
    await writeFile(join(skillDirectory, 'SKILL.md'), [
      '---', 'name: fixture-skill', 'description: Local Claude resume fixture.', '---', '',
      `Return this exact marker when loaded: ${skillSentinel}`,
    ].join('\n'))
    const environment = {
      CLAUDE_CONFIG_DIR: config,
      ANTHROPIC_API_KEY: 'loopback-only', ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`,
      DISABLE_TELEMETRY: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', ALL_PROXY: 'http://127.0.0.1:9',
      NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
    }
    const first = await firstRunner.run({
      executable: installedClaude!, cwd, role: 'bot', prompt: 'Use the available fixture skill and remember CLAUDE_FIRST_MEMORY.',
      environment, signal: new AbortController().signal, onDelta: () => undefined,
    })
    await firstRunner.close()
    expect(first).toMatchObject({ text: 'CLAUDE_FIRST_COMPLETE' })
    const second = await secondRunner.run({
      executable: installedClaude!, cwd, role: 'bot', nativeId: first.nativeId,
      prompt: 'Continue this session and recall the earlier memory.',
      environment, signal: new AbortController().signal, onDelta: () => undefined,
    })
    expect(second).toMatchObject({ nativeId: first.nativeId, text: 'CLAUDE_SECOND_RESUMED' })
    expect(bodies).toHaveLength(3)
    expect(JSON.stringify(bodies[1])).toContain(skillSentinel)
    expect(JSON.stringify(bodies[2])).toContain('CLAUDE_FIRST_MEMORY')
  } finally {
    vi.unstubAllEnvs()
    await Promise.all([firstRunner.close(), secondRunner.close()])
    server.closeAllConnections()
    await new Promise<void>(resolveClose => server.close(() => resolveClose()))
    if (dirname(root) === tempRoot && await realpath(root) === root) await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  }
}, 60_000)
