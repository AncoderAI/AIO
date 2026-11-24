import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'

const BASELINE_REVISION = 'c8be068baf0e33b92368a565ae3a0541a2fa7e84'
const BASELINE_PORTABLE = resolve(process.argv[2] ?? 'research/tauri-spike/src-tauri/target/release/bundle/nsis/AIO_1.0.0_x64-a873c462-portable.exe')
const CURRENT_SIDECAR = resolve('research/tauri-spike/sidecar')
if (process.platform !== 'win32') throw new Error('The CLI plugin baseline comparison requires Windows')

const archiveHash = createHash('sha256')
for await (const chunk of createReadStream(BASELINE_PORTABLE)) archiveHash.update(chunk)
assert.equal(archiveHash.digest('hex'), 'fda1911a1a78d339116c1f3e2ae652938ab6945ed2f2ffdfc594db21dfdc7c3d', 'Unexpected baseline portable package')

const root = await mkdtemp(join(tmpdir(), 'aio-cli-plugin-baseline-'))
const extracted = join(root, 'baseline')
const profiles = { baseline: join(root, 'baseline-profile'), current: join(root, 'current-profile') }
const services = new Set()

class WireService {
  child
  events = []
  pending = new Map()
  sequence = 0
  stderr = ''
  ready

  constructor(label, node, service, resources, profile) {
    this.label = label
    this.startedAt = performance.now()
    this.child = spawn(node, [service, profile, resources, '--smoke'], { windowsHide: true })
    services.add(this)
    this.child.stderr.setEncoding('utf8')
    this.child.stderr.on('data', (chunk) => { this.stderr = (this.stderr + chunk).slice(-64 * 1024) })
    this.ready = new Promise((resolveReady, reject) => {
      const timeout = setTimeout(() => reject(this.failure('workbench:ready timed out')), 15_000)
      this.child.once('error', reject)
      this.child.once('exit', (code, signal) => reject(this.failure(`exited before ready (${code ?? signal})`)))
      this.resolveReady = (payload) => {
        clearTimeout(timeout)
        this.readyMs = performance.now() - this.startedAt
        resolveReady(payload)
      }
    })
    createInterface({ input: this.child.stdout, crlfDelay: Infinity }).on('line', (line) => this.receive(line))
  }

  receive(line) {
    const message = JSON.parse(line)
    if (typeof message.event === 'string') {
      this.events.push(message)
      if (message.event === 'workbench:ready') this.resolveReady?.(message.payload)
      return
    }
    const request = this.pending.get(message.id)
    if (!request) return
    clearTimeout(request.timeout)
    this.pending.delete(message.id)
    if (typeof message.error === 'string') request.reject(new Error(message.error))
    else request.resolve(message.result)
  }

  failure(message) {
    return new Error(`${this.label}: ${message}${this.stderr ? `\n${this.stderr}` : ''}`)
  }

  async request(channel, ...args) {
    await this.ready
    const id = ++this.sequence
    return new Promise((resolveRequest, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id)
        reject(this.failure(`${channel} timed out`))
      }, 15_000)
      this.pending.set(id, { resolve: resolveRequest, reject, timeout })
      this.child.stdin.write(`${JSON.stringify({ id, channel, args })}\n`)
    })
  }

  async event(predicate, message) {
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      const event = this.events.find(predicate)
      if (event) return event
      await new Promise((resolveWait) => setTimeout(resolveWait, 20))
    }
    throw this.failure(message)
  }

  async close(allowForced = false) {
    if (!services.delete(this)) return
    this.child.stdin.end()
    const exited = new Promise((resolveExit, reject) => {
      this.child.once('error', reject)
      this.child.once('exit', (code) => resolveExit(code))
    })
    let timeout
    const result = await Promise.race([
      exited.then((code) => ({ code, forced: false })),
      new Promise((resolveTimeout) => { timeout = setTimeout(() => resolveTimeout({ code: null, forced: true }), 15_000) }),
    ])
    clearTimeout(timeout)
    if (result.forced) {
      if (!allowForced) throw this.failure('shutdown timed out')
      this.child.kill()
      await exited
      return result
    }
    assert.equal(result.code, 0, this.failure('unexpected exit').message)
    return result
  }
}

async function establishedWorkflow(client, profile) {
  const meta = await client.request('app:get-meta')
  const initial = await client.request('projects:list-initial', 'omp', true, 10)
  assert.equal(initial.length, 1)
  const addedDirectory = join(profile, 'additional-project')
  await mkdir(addedDirectory, { recursive: true })
  const added = await client.request('projects:add-selected', addedDirectory)
  assert.equal(await client.request('projects:touch', initial[0].id, 'omp'), true)
  const listStartedAt = performance.now()
  const projects = await client.request('projects:list', 'omp')
  const listMs = performance.now() - listStartedAt
  const coding = await client.request('coding:status')
  const sessions = await client.request('sessions:list', initial[0].primaryFolder, true, 'omp')
  const terminal = await client.request('terminal:create', { cwd: initial[0].primaryFolder, agent: 'claude' })
  const data = await client.event(
    ({ event, payload }) => event === 'terminal:data' && payload.terminalId === terminal.terminalId
      && payload.data.includes('AIO-TERMINAL-CLAUDE'),
    'Claude terminal marker was not emitted',
  )
  assert.equal(await client.request('terminal:kill', terminal.terminalId), true)
  await client.event(
    ({ event, payload }) => event === 'terminal:exit' && payload.terminalId === terminal.terminalId,
    'Claude terminal exit was not emitted',
  )
  return {
    platform: meta.platform,
    initial: { name: initial[0].name, harness: initial[0].harness, folderCount: initial[0].folders.length },
    projects: projects.map(({ name }) => name).sort(),
    added: { name: added.name, harness: added.harness },
    coding,
    sessionCount: sessions.length,
    terminalShell: terminal.shell,
    terminalMarker: data.payload.data.includes('AIO-TERMINAL-CLAUDE'),
    listMs,
  }
}

async function verifiesPlainShell(client) {
  const [project] = await client.request('projects:list-initial', 'omp', true, 10)
  const { terminalId } = await client.request('terminal:create', { cwd: project.primaryFolder, shell: process.env.ComSpec })
  await client.request('terminal:input', terminalId, 'set AIO_PLAIN_TEST=PLUGINLESS\recho AIO-%AIO_PLAIN_TEST%-SHELL\r')
  await client.event(({ event, payload }) => event === 'terminal:data' && payload.terminalId === terminalId
    && payload.data.includes('AIO-PLUGINLESS-SHELL'), 'Plain project terminal did not execute its command')
  assert(await client.request('terminal:kill', terminalId))
}

async function restoresOriginalTerminalAfterReinstall() {
  const profile = join(root, 'restored-project-profile')
  const open = () => new WireService('restore lifecycle', join(CURRENT_SIDECAR, 'node.exe'),
    join(CURRENT_SIDECAR, 'workbench-service.cjs'), CURRENT_SIDECAR, profile)
  const original = open()
  const [project] = await original.request('projects:list-initial', 'omp', true, 10)
  const launch = { cwd: project.primaryFolder, projectId: project.id, agent: 'claude' }
  const first = await original.request('terminal:create', launch)
  await original.event(({ event, payload }) => event === 'terminal:data' && payload.terminalId === first.terminalId
    && payload.data.includes('AIO-TERMINAL-CLAUDE'), 'Original CLI did not start')
  await original.request('coding-plugins:set', 'claude', 'uninstall')
  await original.close(true)

  const next = open()
  const saved = await next.request('terminal:list-restorable', [project.id])
  assert.equal(saved[project.id]?.length, 1)
  const restoreId = saved[project.id][0].id
  await assert.rejects(next.request('terminal:create', { ...launch, restoreId }), /not installed/i)
  await next.request('coding-plugins:set', 'claude', 'install')
  await next.close(true)

  const resumed = open()
  assert.equal((await resumed.request('terminal:list-restorable', [project.id]))[project.id][0].id, restoreId)
  const receipt = await resumed.request('terminal:create', { ...launch, restoreId })
  await resumed.event(({ event, payload }) => event === 'terminal:data' && payload.terminalId === receipt.terminalId
    && payload.data.includes('AIO-TERMINAL-CLAUDE'), 'Restored CLI did not start')
  await assert.rejects(resumed.request('terminal:create', { ...launch, restoreId }), /already open/i)
  assert.equal(await resumed.request('terminal:kill', receipt.terminalId), true)
  await resumed.close(true)

  const final = open()
  const entries = await final.request('terminal:list-restorable', [project.id])
  assert.equal((entries[project.id] ?? []).length, 0)
  await final.close(true)
}

async function waitForTerminalJob(client, job) {
  const deadline = Date.now() + 10_000
  let current = job
  while (current.status === 'running' && Date.now() < deadline) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 20))
    current = await client.request('headless:get', job.id)
  }
  assert.equal(current.status, 'completed', current.error ?? `Unexpected headless status ${current.status}`)
  return current
}

try {
  const extraction = spawnSync('7z.exe', ['x', BASELINE_PORTABLE, `-o${extracted}`, '-y'], {
    encoding: 'utf8', timeout: 60_000, windowsHide: true,
  })
  if (extraction.error) throw extraction.error
  if (extraction.status !== 0) throw new Error(`Could not extract ${BASELINE_PORTABLE}: ${extraction.stderr}`)
  const baselineSidecar = join(extracted, '$PLUGINSDIR', 'AIO', 'probe-sidecar')
  const baseline = new WireService(
    `baseline ${BASELINE_REVISION}`,
    join(baselineSidecar, 'node.exe'),
    join(baselineSidecar, 'workbench-service.cjs'),
    baselineSidecar,
    profiles.baseline,
  )
  const baselineBehavior = await establishedWorkflow(baseline, profiles.baseline)
  await assert.rejects(baseline.request('coding-plugins:list'), /not available/i)
  await assert.rejects(baseline.request('headless:start', {}), /not available/i)
  await verifiesPlainShell(baseline)
  const baselineClose = await baseline.close(true)

  const current = new WireService(
    'current worktree',
    join(CURRENT_SIDECAR, 'node.exe'),
    join(CURRENT_SIDECAR, 'workbench-service.cjs'),
    CURRENT_SIDECAR,
    profiles.current,
  )
  const currentBehavior = await establishedWorkflow(current, profiles.current)
  const { listMs: baselineListMs, ...baselineFunctional } = baselineBehavior
  const { listMs: currentListMs, ...currentFunctional } = currentBehavior
  assert.deepEqual(currentFunctional, baselineFunctional)
  const plugins = await current.request('coding-plugins:list')
  assert.deepEqual(plugins.map(({ id }) => id), ['omp', 'claude', 'codex'])
  const [project] = await current.request('projects:list-initial', 'omp', true, 10)
  const job = await current.request('headless:start', {
    pluginId: 'claude', projectId: project.id, cwd: project.primaryFolder, prompt: 'baseline comparison',
  })
  assert.equal(job.pluginId, 'claude')
  const completedJob = await waitForTerminalJob(current, job)
  assert.equal(completedJob.text, 'AIO smoke reply: baseline comparison')

  for (const { id } of plugins) await current.request('coding-plugins:set', id, 'uninstall')
  await verifiesPlainShell(current)
  const currentClose = await current.close(true)
  await restoresOriginalTerminalAfterReinstall()
  assert.equal(currentClose.forced && !baselineClose.forced, false, 'Current sidecar introduced a shutdown timeout')
  process.stdout.write(`Baseline ${BASELINE_REVISION} preserved project, session, coding-status, and terminal behavior; plugin APIs are current-only\n`)
  process.stdout.write(`Smoke-only timings: startup ${baseline.readyMs.toFixed(1)} ms -> ${current.readyMs.toFixed(1)} ms, project list ${baselineListMs.toFixed(1)} ms -> ${currentListMs.toFixed(1)} ms\n`)
  if (baselineClose.forced && currentClose.forced) {
    process.stdout.write('Both sidecars required forced shutdown after the terminal lifecycle check\n')
  } else if (baselineClose.forced) {
    process.stdout.write('Current sidecar exited cleanly; the baseline required forced shutdown\n')
  }
} finally {
  await Promise.allSettled([...services].map((client) => client.close()))
  await rm(root, { recursive: true, force: true, maxRetries: 5 })
}
