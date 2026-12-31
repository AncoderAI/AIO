import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { expect, it } from 'vitest'
import { OmpTerminalModelSwitch } from '../../research/tauri-spike/cli-plugins/omp/omp-terminal-model-switch'

it.runIf(process.env.AIO_RUN_OMP_MODEL_SWITCH === '1')('hot switches the same interactive OMP process after the active request', async () => {
  const binary = process.env.AIO_REAL_OMP_BINARY ?? execFileSync(process.platform === 'win32' ? 'where.exe' : 'which', ['omp'], { encoding: 'utf8' }).trim().split(/\r?\n/)[0]
  const root = await mkdtemp(join(tmpdir(), 'aio-omp-switch-test-'))
  const agent = join(root, 'agent')
  const cwd = join(root, 'workspace')
  await Promise.all([mkdir(agent), mkdir(cwd)])
  const source = await readFile(resolve('research/tauri-spike/cli-plugins/omp/model-switch-extension.mjs'), 'utf8')
  const channel = await OmpTerminalModelSwitch.create(source)
  const seen: string[] = []
  let finishA: (() => void) | undefined
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    if (request.method !== 'POST' || !request.url?.includes('/chat/completions')) {
      response.writeHead(404).end()
      return
    }
    const { model } = JSON.parse(Buffer.concat(chunks).toString()) as { model: string }
    seen.push(model)
    response.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' })
    const write = (delta: object, finishReason: null | string) => response.write(`data: ${JSON.stringify({
      id: 'local', object: 'chat.completion.chunk', created: 1, model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`)
    write({ role: 'assistant', content: `Reply from ${model}` }, null)
    const finish = () => { write({}, 'stop'); response.end('data: [DONE]\n\n') }
    if (model === 'route-a' && !finishA) finishA = finish
    else finish()
  })
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Loopback provider did not bind')
  await writeFile(join(agent, 'models.yml'), `providers:
  magpie:
    baseUrl: http://127.0.0.1:${address.port}/v1
    api: openai-completions
    apiKey: test-only
    models:
      - { id: route-a, name: Route A, contextWindow: 32000, maxTokens: 1024 }
      - { id: route-b, name: Route B, contextWindow: 32000, maxTokens: 1024 }
`)
  const pty = await import('node-pty')
  let terminal: ReturnType<typeof pty.spawn> | undefined
  let output = ''
  try {
    terminal = pty.spawn(binary, [
      '--model', 'magpie/route-a', '--extension', channel.extension,
      '--no-extensions', '--no-session', '--no-title', '--offline', '--no-lsp', '--prepaint=off',
    ], {
      name: 'xterm-256color', cols: 120, rows: 36, cwd,
      env: { ...process.env, USERPROFILE: root, APPDATA: join(root, 'Roaming'), LOCALAPPDATA: join(root, 'Local'),
        PI_CODING_AGENT_DIR: agent, OMP_DAEMON_DIR: join(root, 'daemon'), OMP_DAEMON_IDLE_EXIT_GRACE_MS: '100',
        AIO_OMP_MODEL_SWITCH_DIR: channel.directory, OMP_SKIP_SETUP: '1', NO_PROXY: 'localhost,127.0.0.1' },
    })
    terminal.onData((data) => { output = (output + data).slice(-4000) })
    await expect.poll(() => readFile(join(channel.directory, 'ready')).then(() => true, () => false), { timeout: 12_000 }).toBe(true)
    await delay(500)
    terminal.write('first request')
    await delay(120)
    terminal.write('\r')
    await expect.poll(() => seen[0], { timeout: 10_000 }).toBe('route-a')
    let switched = false
    const switching = channel.switchTo('route-b').then(() => { switched = true })
    await delay(650)
    expect(switched).toBe(false)
    finishA?.()
    await Promise.race([switching, delay(8_000).then(() => { throw new Error('No model receipt after route-a completed') })])
    terminal.write('second request')
    await delay(120)
    terminal.write('\r')
    await expect.poll(() => seen.at(-1), { timeout: 10_000 }).toBe('route-b')
  } catch (error) {
    throw new Error(`OMP terminal test failed: ${String(error)} (observed: ${seen.join(', ')})\n${output}`)
  } finally {
    terminal?.kill()
    server.closeAllConnections()
    server.close()
    await channel.close()
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }).catch(() => undefined)
  }
}, 65_000)
