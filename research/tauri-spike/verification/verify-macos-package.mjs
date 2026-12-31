import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { constants } from 'node:fs'
import { access, mkdtemp, realpath, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const inputApp = process.argv[2] ?? ''
const app = resolve(inputApp)
if (process.platform !== 'darwin' || !inputApp || !isAbsolute(inputApp) || !app.endsWith('.app')) {
  throw new Error('Usage on macOS: node research/tauri-spike/verification/verify-macos-package.mjs <mounted AIO.app>')
}
if (!(await stat(app)).isDirectory()) throw new Error('AIO.app was not found')

const resources = join(app, 'Contents', 'Resources', 'probe-sidecar')
const node = join(resources, 'node')
const service = join(resources, 'workbench-service.cjs')
const probe = join(resources, 'probe.cjs')
const pty = join(resources, 'node_modules', 'node-pty')
await Promise.all([
  access(node, constants.X_OK),
  access(service, constants.R_OK),
  access(probe, constants.R_OK),
  access(pty, constants.R_OK),
])

function run(file, args, options = {}) {
  const result = spawnSync(file, args, { encoding: 'utf8', timeout: 120_000, ...options })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(file + ' failed (' + result.status + '): ' + (result.stderr || result.stdout).trim())
  }
  return result.stdout
}

run(node, [fileURLToPath(new URL('./verify-desktop-gateway.mjs', import.meta.url)), resources])
const handshake = JSON.parse(run(node, [probe], { input: '{"id":1,"type":"handshake"}\n' }).trim())
assert.equal(handshake.id, 1)
assert.equal(handshake.protocol, 1)
assert.match(handshake.node, /^v24\./)

async function verifySettings() {
  const profile = await mkdtemp(join(tmpdir(), 'aio-macos-package-'))
  const child = spawn(node, [service, profile, resources], {
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-16 * 1024) })
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  const exited = new Promise((resolveExit) => child.once('exit', (...args) => resolveExit(args)))
  let ready = false
  let configured = false
  const timeout = setTimeout(() => child.kill(), 20_000)
  try {
    for await (const line of lines) {
      const message = JSON.parse(line)
      if (message.id !== undefined && typeof message.error === 'string') {
        throw new Error(`Workbench request ${message.id} failed: ${message.error}`)
      }
      if (message.event === 'workbench:ready') {
        ready = true
        child.stdin.write('{"id":1,"channel":"settings:get","args":[]}\n')
      } else if (message.id === 1) {
        assert.equal(message.result.locale, 'system')
        child.stdin.write('{"id":2,"channel":"coding-plugins:set","args":["claude","install"]}\n')
      } else if (message.id === 2) {
        child.stdin.write(JSON.stringify({ id: 3, channel: 'coding-plugins:set-executable', args: ['claude', node] }) + '\n')
      } else if (message.id === 3) {
        const claude = message.result.find((plugin) => plugin.id === 'claude')
        assert.equal(claude.executablePath, await realpath(node))
        assert.equal(claude.executableSource, 'configured')
        assert.match(claude.executableVersion, /^\d+\.\d+\.\d+/)
        configured = true
        child.stdin.end()
      }
    }
    const [code] = await exited
    assert.equal(code, 0, stderr)
    assert.equal(ready, true)
    assert.equal(configured, true)
  } finally {
    clearTimeout(timeout)
    if (child.exitCode === null) child.kill()
    await rm(profile, { recursive: true, force: true, maxRetries: 5 })
  }
}

await verifySettings()

run(process.execPath, [
  fileURLToPath(new URL('../stage-node.mjs', import.meta.url)),
  '--verify-pty-inventory',
  'darwin',
  process.arch,
  pty,
])

run(node, [
  fileURLToPath(new URL('./verify-cli-plugins.mjs', import.meta.url)),
  '--isolation-only',
  node,
  service,
  resources,
])

console.log('Verified packaged macOS Node ' + handshake.node + ', System-default settings, configured CLI path, ' + process.arch + ' node-pty, PTY, and CLI plugin isolation')
