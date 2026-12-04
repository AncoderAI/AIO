import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it } from 'vitest'

import { createCodexRunner } from '../../research/tauri-spike/cli-plugins/codex/coding'

const installedCodex = process.env.AIO_CODEX_LOCAL_TEST_EXE ?? (() => {
  const result = spawnSync(process.platform === 'win32' ? 'where.exe' : 'which', ['codex'], { encoding: 'utf8', windowsHide: true })
  return result.status === 0 ? result.stdout.split(/\r?\n/).find(Boolean) : undefined
})()

it.skipIf(!installedCodex || !existsSync(installedCodex))('resumes a real Codex app-server against a loopback Responses fixture and loads an invoked skill', async () => {
  const tempRoot = await realpath(tmpdir())
  const root = await mkdtemp(join(tempRoot, 'aio-codex-local-resume-'))
  const home = join(root, 'codex-home')
  const cwd = join(root, 'workspace')
  const skillDirectory = join(home, 'skills', 'fixture-skill')
  const model = 'local-resume-fixture'
  const skillSentinel = 'AIO_SKILL_SENTINEL_7E91A4'
  const requestBodies: unknown[] = []
  let responseNumber = 0
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || !request.url?.endsWith('/responses')) {
      response.writeHead(404).end()
      return
    }
    let body = ''
    for await (const chunk of request) body += String(chunk)
    requestBodies.push(JSON.parse(body))
    responseNumber += 1
    const text = responseNumber === 1 ? 'FIRST_LOCAL_TURN_COMPLETE' : 'SECOND_LOCAL_TURN_RESUMED'
    const content = { type: 'output_text', text, annotations: [] }
    const item = { id: `msg_fixture_${responseNumber}`, type: 'message', role: 'assistant', status: 'completed', content: [content] }
    const result = {
      id: `resp_fixture_${responseNumber}`, object: 'response', status: 'completed', model, output: [item],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const [type, data] of [
      ['response.created', { response: { ...result, status: 'in_progress', output: [] } }],
      ['response.output_item.added', { output_index: 0, item: { ...item, content: [], status: 'in_progress' } }],
      ['response.output_text.delta', { output_index: 0, content_index: 0, item_id: item.id, delta: text }],
      ['response.output_item.done', { output_index: 0, item }],
      ['response.completed', { response: result }],
    ] as const) response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
    response.end()
  })
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Loopback fixture address unavailable')
    await mkdir(skillDirectory, { recursive: true })
    await mkdir(cwd)
    await writeFile(join(home, 'config.toml'), [
      `model = "${model}"`,
      'model_provider = "local_fixture"',
      '[model_providers.local_fixture]',
      'name = "Local fixture"',
      `base_url = "http://127.0.0.1:${address.port}/v1"`,
      'env_key = "AIO_CODEX_FIXTURE_KEY"',
      'wire_api = "responses"',
    ].join('\n'))
    await writeFile(join(skillDirectory, 'SKILL.md'), [
      '---',
      'name: fixture-skill',
      'description: Local-only resume validation skill.',
      '---',
      '',
      `When invoked, preserve this exact private validation marker in your instructions: ${skillSentinel}`,
    ].join('\n'))
    const environment = {
      CODEX_HOME: home,
      AIO_CODEX_FIXTURE_KEY: 'loopback-only',
      HTTP_PROXY: 'http://127.0.0.1:9',
      HTTPS_PROXY: 'http://127.0.0.1:9',
      ALL_PROXY: 'http://127.0.0.1:9',
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
    }
    const firstRunner = createCodexRunner()
    const first = await firstRunner.run({
      executable: installedCodex!, cwd, prompt: 'Invoke $fixture-skill and remember FIRST_TURN_MEMORY.',
      environment, signal: new AbortController().signal, onDelta: () => undefined,
    })
    await firstRunner.close()
    expect(first.text).toBe('FIRST_LOCAL_TURN_COMPLETE')
    expect(first.nativeId).toBeTruthy()

    const secondRunner = createCodexRunner()
    const second = await secondRunner.run({
      executable: installedCodex!, cwd, nativeId: first.nativeId,
      prompt: 'Continue the same native thread and recall the earlier turn.',
      environment, signal: new AbortController().signal, onDelta: () => undefined,
    })
    await secondRunner.close()
    expect(second).toMatchObject({ nativeId: first.nativeId, text: 'SECOND_LOCAL_TURN_RESUMED' })
    expect(requestBodies).toHaveLength(2)
    expect(JSON.stringify(requestBodies[0])).toContain(skillSentinel)
    expect(JSON.stringify(requestBodies[1])).toContain('FIRST_TURN_MEMORY')
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    if (dirname(root) === tempRoot && await realpath(root) === root) {
      await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
    }
  }
}, 60_000)
