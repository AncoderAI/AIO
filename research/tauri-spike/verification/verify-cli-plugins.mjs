import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'

const local = (path) => fileURLToPath(new URL(path, import.meta.url))
const defaultSidecar = local('../sidecar/')
const projectsOnly = process.argv.includes('--projects-only')
const botOnly = process.argv.includes('--bot-only')
const recoveryOnly = process.argv.includes('--bot-recovery-only')
const isolationOnly = process.argv.includes('--isolation-only')
const worktreesOnly = process.argv.includes('--session-worktrees')
const workflowOnly = process.argv.includes('--workflow-only')
const modeArguments = new Set(['--projects-only', '--bot-only', '--bot-recovery-only', '--isolation-only', '--session-worktrees'])
modeArguments.add('--workflow-only')
const [nodeArgument, serviceArgument, resourceArgument] = process.argv.slice(2).filter((argument) => !modeArguments.has(argument))
const node = nodeArgument ?? (process.platform === 'win32' ? join(defaultSidecar, 'node.exe') : process.execPath)
const service = serviceArgument ?? join(defaultSidecar, 'workbench-service.cjs')
const resources = resourceArgument ?? dirname(service)
const terminalPlatform = process.platform === 'win32' ? 'Windows_NT' : process.platform === 'darwin' ? 'Darwin' : 'Linux'
const terminalEcho = (prefix, suffix) => process.platform === 'win32'
  ? `echo ${prefix}-%OS%-${suffix}\r`
  : `echo ${prefix}-$(uname -s)-${suffix}\r`
for (const [label, path] of [['node executable', node], ['workbench service', service], ['resource root', resources]]) {
  if (!isAbsolute(path)) throw new Error(`${label} must be an absolute path: ${path}`)
}

const profile = await mkdtemp(join(tmpdir(), 'aio-cli-plugins-'))
const services = new Set()

class WireService {
  child
  events = []
  pending = new Map()
  sequence = 0
  stderr = ''
  ready

  constructor({ dataPath = profile, smoke = true, env = process.env } = {}) {
    this.child = spawn(node, [service, dataPath, resources, ...(smoke ? ['--smoke'] : [])], { windowsHide: true, env })
    services.add(this)
    this.child.stderr.setEncoding('utf8')
    this.child.stderr.on('data', (chunk) => { this.stderr = (this.stderr + chunk).slice(-64 * 1024) })
    this.ready = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(this.failure('workbench:ready timed out')), 15_000)
      this.child.once('error', reject)
      this.child.once('exit', (code, signal) => reject(this.failure(`service exited before ready (${code ?? signal})`)))
      this.onReady = (payload) => { clearTimeout(timeout); resolve(payload) }
    })
    createInterface({ input: this.child.stdout, crlfDelay: Infinity }).on('line', (line) => this.receive(line))
  }

  receive(line) {
    let message
    try { message = JSON.parse(line) }
    catch (error) { throw this.failure(`invalid JSON response: ${error instanceof Error ? error.message : String(error)}`) }
    if (typeof message.event === 'string') {
      this.events.push(message)
      if (message.event === 'workbench:ready') this.onReady?.(message.payload)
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
    return new Error(`${message}${this.stderr ? `\nsidecar stderr:\n${this.stderr}` : ''}`)
  }

  async request(channel, ...args) {
    await this.ready
    const id = ++this.sequence
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id)
        reject(this.failure(`${channel} timed out`))
      }, 15_000)
      this.pending.set(id, { resolve, reject, timeout })
      this.child.stdin.write(`${JSON.stringify({ id, channel, args })}\n`)
    })
  }

  async close() {
    if (!services.delete(this)) return
    this.child.stdin.end()
    const code = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.child.kill()
        reject(this.failure('service did not shut down in 15 seconds'))
      }, 15_000)
      this.child.once('error', reject)
      this.child.once('exit', (result) => { clearTimeout(timeout); resolve(result) })
    })
    assert.equal(code, 0, this.stderr)
  }
}

function byId(plugins, id) {
  const plugin = plugins.find((candidate) => candidate.id === id)
  assert(plugin, `Missing ${id} plugin status`)
  return plugin
}

async function waitForJob(client, id, status, timeoutMs = 12_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const job = await client.request('headless:get', id)
    if (job.status === status) return job
    if (job.status !== 'running') throw new Error(`Job ${id} became ${job.status} while waiting for ${status}: ${job.error ?? ''}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`Job ${id} did not become ${status}`)
}

async function waitForEvent(client, predicate, message, timeoutMs = 12_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const event = client.events.find(predicate)
    if (event) return event
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(message)
}

async function waitForFile(path, message, timeoutMs = 12_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await readFile(path, 'utf8').then((value) => value.includes('ready'), () => false)) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(message)
}

function smokeReply(text) {
  return text.replace(/^AIO smoke reply: You are running as an AIO headless coding agent\.[\s\S]*?\nUser task:\n/, 'AIO smoke reply: ')
}

async function installsAllOfficialPluginsInSmokeMode(client) {
  const plugins = await client.request('coding-plugins:list')
  assert.deepEqual(plugins.map(({ id }) => id), ['omp', 'claude', 'codex', 'pi'])
  for (const plugin of plugins) {
    assert.equal(plugin.installed, true, `${plugin.id} should be installed in the legacy smoke profile`)
    assert.equal(plugin.enabled, true, `${plugin.id} should be enabled in the legacy smoke profile`)
    assert.equal(plugin.compatible, true, `${plugin.id} should be compatible`)
    assert.equal(plugin.available, true, `${plugin.id} should use a fake executable in smoke mode`)
    assert.equal(plugin.ready, true, `${plugin.id} should be ready in smoke mode`)
  }
}

async function persistsPluginLifecycleAcrossRestart() {
  const first = new WireService()
  await installsAllOfficialPluginsInSmokeMode(first)
  let plugins = await first.request('coding-plugins:set', 'omp', 'disable')
  assert.equal(byId(plugins, 'omp').ready, false)
  plugins = await first.request('coding-plugins:set', 'codex', 'uninstall')
  assert.equal(byId(plugins, 'codex').installed, false)
  assert.equal(byId(plugins, 'claude').ready, true)
  await first.close()

  const reopened = new WireService()
  plugins = await reopened.request('coding-plugins:list')
  assert.equal(byId(plugins, 'omp').enabled, false)
  assert.equal(byId(plugins, 'codex').installed, false)
  assert.equal(byId(plugins, 'claude').ready, true)
  await reopened.close()
}

async function supportsProjectsWithNoCodingPlugins() {
  const client = new WireService()
  for (const id of ['omp', 'claude', 'codex', 'pi']) await client.request('coding-plugins:set', id, 'uninstall')
  const plugins = await client.request('coding-plugins:list')
  assert(plugins.every((plugin) => !plugin.ready), 'No plugin should remain ready')
  const projects = await client.request('projects:list-initial', 'omp', true, 10)
  assert.equal(projects.length, 1)
  assert.equal(projects[0].name, 'smoke-project')
  assert.equal(await client.request('projects:touch', projects[0].id, 'omp'), true)
  await client.close()
}

async function keepsImportedProjectsBeyondTheRecentLimit() {
  const dataPath = join(profile, 'many-projects')
  const client = new WireService({ dataPath })
  const added = []
  for (let index = 0; index < 21; index++) {
    const folder = join(profile, `import-${index + 1}`)
    await mkdir(folder)
    added.push(await client.request('projects:add-selected', folder))
  }
  await client.close()

  const reloaded = new WireService({ dataPath })
  const library = await reloaded.request('projects:list-initial', 'omp')
  const recent = await reloaded.request('projects:list-initial', 'omp', true, 20)
  assert.equal(library.filter((item) => added.some(({ id }) => id === item.id)).length, 21)
  assert.equal(recent.length, 20)
  assert(recent.some((item) => item.id === added.at(-1).id))
  await reloaded.close()

  const live = new WireService({ dataPath, smoke: false })
  assert.deepEqual(await live.request('projects:list-worktrees', added[0].primaryFolder), [])
  await live.close()
}

async function isolatesDisabledProviderFromReadyProvider() {
  const client = new WireService()
  await client.request('coding-plugins:set', 'claude', 'install')
  await client.request('coding-plugins:set', 'codex', 'install')
  await client.request('coding-plugins:set', 'codex', 'disable')
  const [project] = await client.request('projects:list-initial', 'omp', true, 10)
  await assert.rejects(
    client.request('headless:start', { pluginId: 'codex', projectId: project.id, cwd: project.primaryFolder, prompt: 'blocked' }),
    /disabled/i,
  )
  const started = await client.request('headless:start', {
    pluginId: 'claude', projectId: project.id, cwd: project.primaryFolder, prompt: 'provider isolation',
  })
  const completed = started.status === 'completed' ? started : await waitForJob(client, started.id, 'completed')
  assert.equal(smokeReply(completed.text), 'AIO smoke reply: provider isolation')
  await client.close()
}

async function preservesPeerPluginsAcrossEveryPluginLifecycle() {
  const pluginIds = ['omp', 'claude', 'codex', 'pi']
  for (const pluginId of pluginIds) {
    const client = new WireService({ dataPath: join(profile, `isolation-${pluginId}`) })
    await installsAllOfficialPluginsInSmokeMode(client)
    const [project] = await client.request('projects:list-initial', 'omp', true, 10)
    const peerIds = pluginIds.filter((candidate) => candidate !== pluginId)
    const originalStatuses = await client.request('coding-plugins:list')
    const output = (terminalId) => client.events
      .filter(({ event, payload }) => event === 'terminal:data' && payload.terminalId === terminalId)
      .map(({ payload }) => payload.data)
      .join('')
    const openTerminal = async (agent) => {
      const terminal = await client.request('terminal:create', {
        agent, projectId: project.id, cwd: project.primaryFolder,
      })
      await waitForEvent(
        client,
        () => output(terminal.terminalId).includes(`AIO-TERMINAL-${agent.toUpperCase()}`),
        `${agent} terminal did not start while testing ${pluginId} isolation`,
      )
      return terminal
    }
    const existingPeerTerminals = await Promise.all(peerIds.map(openTerminal))

    const uninstalled = await client.request('coding-plugins:set', pluginId, 'uninstall')
    assert.equal(byId(uninstalled, pluginId).installed, false)
    await assert.rejects(
      openTerminal(pluginId),
      /not installed/i,
      `${pluginId} should reject new terminals after uninstall`,
    )
    await assert.rejects(
      client.request('headless:start', {
        pluginId,
        projectId: project.id,
        cwd: project.primaryFolder,
        prompt: `${pluginId} must reject tasks while uninstalled`,
      }),
      /not installed/i,
      `${pluginId} should reject new tasks after uninstall`,
    )

    for (const [index, peerId] of peerIds.entries()) {
      assert.deepEqual(
        byId(uninstalled, peerId),
        byId(originalStatuses, peerId),
        `${pluginId} uninstall changed ${peerId} plugin status`,
      )
      const marker = `PEER-${terminalPlatform}-${pluginId.toUpperCase()}-${peerId.toUpperCase()}`
      await client.request(
        'terminal:input',
        existingPeerTerminals[index].terminalId,
        terminalEcho('PEER', `${pluginId.toUpperCase()}-${peerId.toUpperCase()}`),
      )
      await waitForEvent(
        client,
        () => output(existingPeerTerminals[index].terminalId).includes(marker),
        `${peerId} existing terminal stopped after uninstalling ${pluginId}`,
      )
      await client.request('terminal:kill', (await openTerminal(peerId)).terminalId)
      const started = await client.request('headless:start', {
        pluginId: peerId,
        projectId: project.id,
        cwd: project.primaryFolder,
        prompt: `${pluginId} uninstall must preserve ${peerId}`,
      })
      const completed = started.status === 'completed' ? started : await waitForJob(client, started.id, 'completed')
      assert.equal(completed.status, 'completed')
      assert.equal(smokeReply(completed.text), `AIO smoke reply: ${pluginId} uninstall must preserve ${peerId}`)
    }

    const reinstalled = await client.request('coding-plugins:set', pluginId, 'install')
    assert.equal(byId(reinstalled, pluginId).ready, true)
    for (const peerId of peerIds) {
      assert.deepEqual(
        byId(reinstalled, peerId),
        byId(originalStatuses, peerId),
        `${pluginId} reinstall changed ${peerId} plugin status`,
      )
    }
    for (const [index, peerId] of peerIds.entries()) {
      const marker = `REINSTALLED-${terminalPlatform}-${pluginId.toUpperCase()}-${peerId.toUpperCase()}`
      await client.request(
        'terminal:input',
        existingPeerTerminals[index].terminalId,
        terminalEcho('REINSTALLED', `${pluginId.toUpperCase()}-${peerId.toUpperCase()}`),
      )
      await waitForEvent(
        client,
        () => output(existingPeerTerminals[index].terminalId).includes(marker),
        `${peerId} existing terminal stopped after reinstalling ${pluginId}`,
      )
    }
    await client.request('terminal:kill', (await openTerminal(pluginId)).terminalId)
    const restoredJob = await client.request('headless:start', {
      pluginId,
      projectId: project.id,
      cwd: project.primaryFolder,
      prompt: `${pluginId} reinstalled`,
    })
    const restored = restoredJob.status === 'completed' ? restoredJob : await waitForJob(client, restoredJob.id, 'completed')
    assert.equal(restored.status, 'completed')
    assert.equal(smokeReply(restored.text), `AIO smoke reply: ${pluginId} reinstalled`)
    await client.close()
    process.stdout.write(`${pluginId} plugin lifecycle preserved both peer plugins\n`)
  }
}

async function completesAndResumesEveryHeadlessPlugin() {
  const client = new WireService()
  for (const id of ['omp', 'claude', 'codex', 'pi']) await client.request('coding-plugins:set', id, 'install')
  const [project] = await client.request('projects:list-initial', 'omp', true, 10)
  for (const pluginId of ['omp', 'claude', 'codex', 'pi']) {
    const started = await client.request('headless:start', {
      pluginId, projectId: project.id, cwd: project.primaryFolder, prompt: `${pluginId} first`,
    })
    const completed = started.status === 'completed' ? started : await waitForJob(client, started.id, 'completed')
    assert.equal(smokeReply(completed.text), `AIO smoke reply: ${pluginId} first`)
    assert.equal(typeof completed.resume, 'string', `${pluginId} should return a resume identity`)
    assert(completed.resume.length > 0, `${pluginId} resume identity should not be empty`)
    const resumed = await client.request('headless:start', {
      pluginId, projectId: project.id, cwd: project.primaryFolder,
      prompt: `${pluginId} resumed`, resume: completed.resume,
    })
    const resumedResult = resumed.status === 'completed' ? resumed : await waitForJob(client, resumed.id, 'completed')
    assert.equal(smokeReply(resumedResult.text), `AIO smoke reply: ${pluginId} resumed`)
    assert.equal(resumedResult.resume, completed.resume)
  }
  const terminalEvents = client.events.filter(({ event, payload }) => event === 'headless:event' && payload.status === 'completed')
  assert(terminalEvents.length >= 6, 'Every completed headless job should publish an event')
  await client.close()
}

async function streamsIncrementalHeadlessUpdates() {
  const client = new WireService()
  const [project] = await client.request('projects:list-initial', 'omp', true, 10)
  for (const pluginId of ['omp', 'claude', 'codex', 'pi']) {
    await client.request('coding-plugins:set', pluginId, 'install')
    const started = await client.request('headless:start', {
      pluginId, projectId: project.id, cwd: project.primaryFolder, prompt: 'AIO smoke stream',
    })
    const partial = await waitForEvent(
      client,
      ({ event, payload }) => event === 'headless:event' && payload.id === started.id
        && payload.status === 'running' && payload.text === 'AIO smoke ',
      `${pluginId} headless smoke job did not publish the first incremental chunk`,
    )
    const combined = await waitForEvent(
      client,
      ({ event, payload }) => event === 'headless:event' && payload.id === started.id
        && payload.status === 'running' && payload.text === 'AIO smoke streamed reply',
      `${pluginId} headless smoke job did not publish both incremental chunks`,
    )
    assert.notEqual(partial.payload.text, combined.payload.text)
    const completed = await waitForJob(client, started.id, 'completed')
    assert.equal(completed.text, 'AIO smoke streamed reply')
  }
  await client.close()
}

async function rejectsForeignResumeTokensAfterColdRestart() {
  const first = new WireService()
  await first.request('coding-plugins:set', 'claude', 'install')
  await first.request('coding-plugins:set', 'codex', 'install')
  await first.request('coding-plugins:set', 'omp', 'install')
  const [project] = await first.request('projects:list-initial', 'omp', true, 10)
  const otherDirectory = join(profile, 'other-project')
  await mkdir(otherDirectory)
  const otherProject = await first.request('projects:add-selected', otherDirectory)
  const started = await first.request('headless:start', {
    pluginId: 'claude', projectId: project.id, cwd: project.primaryFolder, prompt: 'persist resume identity',
  })
  const completed = started.status === 'completed' ? started : await waitForJob(first, started.id, 'completed')
  assert.equal(typeof completed.resume, 'string')
  const codexStarted = await first.request('headless:start', {
    pluginId: 'codex', projectId: project.id, cwd: project.primaryFolder, prompt: 'persist Codex identity',
  })
  const codexCompleted = codexStarted.status === 'completed'
    ? codexStarted
    : await waitForJob(first, codexStarted.id, 'completed')
  assert.equal(typeof codexCompleted.resume, 'string')
  const ompStarted = await first.request('headless:start', {
    pluginId: 'omp', projectId: project.id, cwd: project.primaryFolder, prompt: 'persist OMP identity',
  })
  const ompCompleted = ompStarted.status === 'completed' ? ompStarted : await waitForJob(first, ompStarted.id, 'completed')
  assert.equal(typeof ompCompleted.resume, 'string')
  await first.close()

  const reopened = new WireService()
  await assert.rejects(
    reopened.request('headless:start', {
      pluginId: 'claude', projectId: otherProject.id, cwd: otherProject.primaryFolder,
      prompt: 'wrong project', resume: completed.resume,
    }),
    /different project or provider/i,
  )
  await assert.rejects(
    reopened.request('headless:start', {
      pluginId: 'codex', projectId: project.id, cwd: project.primaryFolder,
      prompt: 'wrong provider', resume: completed.resume,
    }),
    /different project or provider/i,
  )
  await assert.rejects(
    reopened.request('headless:start', {
      pluginId: 'omp', projectId: otherProject.id, cwd: otherProject.primaryFolder,
      prompt: 'wrong OMP project', resume: ompCompleted.resume,
    }),
    /different project|belongs to a different project|not found/i,
  )
  const resumed = await reopened.request('headless:start', {
    pluginId: 'claude', projectId: project.id, cwd: project.primaryFolder,
    prompt: 'valid cold resume', resume: completed.resume,
  })
  const resumedResult = resumed.status === 'completed' ? resumed : await waitForJob(reopened, resumed.id, 'completed')
  assert.equal(resumedResult.resume, completed.resume)
  assert.equal(smokeReply(resumedResult.text), 'AIO smoke reply: valid cold resume')
  const codexResumed = await reopened.request('headless:start', {
    pluginId: 'codex', projectId: project.id, cwd: project.primaryFolder,
    prompt: 'valid cold Codex resume', resume: codexCompleted.resume,
  })
  const codexResumedResult = codexResumed.status === 'completed'
    ? codexResumed
    : await waitForJob(reopened, codexResumed.id, 'completed')
  assert.equal(codexResumedResult.resume, codexCompleted.resume)
  assert.equal(smokeReply(codexResumedResult.text), 'AIO smoke reply: valid cold Codex resume')
  const ompResumed = await reopened.request('headless:start', {
    pluginId: 'omp', projectId: project.id, cwd: project.primaryFolder,
    prompt: 'valid cold OMP resume', resume: ompCompleted.resume,
  })
  const ompResumedResult = ompResumed.status === 'completed'
    ? ompResumed
    : await waitForJob(reopened, ompResumed.id, 'completed')
  assert.equal(ompResumedResult.resume, ompCompleted.resume)
  assert.equal(smokeReply(ompResumedResult.text), 'AIO smoke reply: valid cold OMP resume')
  await reopened.close()
}

async function cancelsAHeadlessJob() {
  const client = new WireService()
  const [project] = await client.request('projects:list-initial', 'omp', true, 10)
  for (const pluginId of ['omp', 'claude', 'codex', 'pi']) {
    await client.request('coding-plugins:set', pluginId, 'install')
    const started = await client.request('headless:start', {
      pluginId, projectId: project.id, cwd: project.primaryFolder, prompt: 'AIO smoke wait for cancel',
    })
    assert.equal(started.status, 'running')
    assert.equal(await client.request('headless:cancel', started.id), true)
    const cancelled = await waitForJob(client, started.id, 'cancelled')
    assert.equal(cancelled.status, 'cancelled')
    assert.equal(await client.request('headless:cancel', started.id), false)
  }
  await client.close()
}

async function comparesNewAndMigratedInstallations() {
  const home = join(profile, 'vendor-home')
  await mkdir(home, { recursive: true })
  let claude = node
  if (process.platform === 'win32') {
    const folder = join(home, '.local', 'bin')
    await mkdir(folder, { recursive: true })
    claude = join(folder, 'claude.exe')
    const source = join(profile, 'ClaudeVersionFixture.cs')
    await writeFile(source, `public static class ClaudeVersionFixture {
      public static int Main(string[] args) {
        if (args.Length != 1 || args[0] != "--version") return 1;
        System.Console.WriteLine("2.1.302 (Claude Code)");
        return 0;
      }
    }`)
    const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const compiler = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference='Stop'; Add-Type -Path $env:AIO_FIXTURE_SOURCE -OutputAssembly $env:AIO_FIXTURE_BINARY -OutputType ConsoleApplication"], {
      env: { ...process.env, AIO_FIXTURE_SOURCE: source, AIO_FIXTURE_BINARY: claude },
      timeout: 15_000, windowsHide: true,
    })
    if (compiler.error) throw compiler.error
    assert.equal(compiler.status, 0, compiler.stderr?.toString())
  }
  const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    AIO_CLAUDE_BINARY: process.platform === 'win32' ? join(home, 'missing-claude.exe') : claude,
    AIO_CODEX_BINARY: join(home, 'missing-codex.exe') }
  // Only executable discovery runs here. No vendor receives a prompt.
  const fresh = new WireService({ dataPath: join(profile, 'new-user'), smoke: false, env })
  assert((await fresh.request('coding-plugins:list')).every((plugin) => !plugin.installed && !plugin.ready))
  if (process.platform === 'win32') {
    const installed = byId(await fresh.request('coding-plugins:set', 'claude', 'install'), 'claude')
    assert(installed.ready, 'An invalid legacy environment override must not prevent detection of an installed native CLI')
    const selected = byId(await fresh.request('coding-plugins:set-executable', 'claude', claude), 'claude')
    assert.equal(selected.executablePath, claude)
    assert.equal(selected.executableVersion, '2.1.302')
    assert.equal(selected.executableSource, 'configured')
  }
  const gitDirectory = join(profile, 'fresh-git-project')
  await mkdir(gitDirectory)
  const initialized = spawnSync('git', ['init', '-q'], { cwd: gitDirectory, windowsHide: true })
  if (initialized.error) throw initialized.error
  assert.equal(initialized.status, 0, initialized.stderr?.toString())
  const project = await fresh.request('projects:add-selected', gitDirectory)
  const git = await fresh.request('git:status', project.primaryFolder)
  assert.equal(git.isRepo, true)
  await fresh.close()

  const migratedPath = join(profile, 'existing-user')
  await mkdir(migratedPath, { recursive: true })
  await writeFile(join(migratedPath, 'prime-work-state-v4.json'), JSON.stringify({
    version: 4, projects: [], settings: {}, archivedSessions: [], dismissedProjectPaths: [],
  }))
  const migrated = new WireService({ dataPath: migratedPath, smoke: false, env })
  let plugins = await migrated.request('coding-plugins:list')
  assert(byId(plugins, 'claude').ready)
  assert(!byId(plugins, 'codex').installed)
  await migrated.request('coding-plugins:set', 'claude', 'uninstall')
  await migrated.close()
  const reopened = new WireService({ dataPath: migratedPath, smoke: false, env })
  plugins = await reopened.request('coding-plugins:list')
  assert(!byId(plugins, 'claude').installed, 'Migration must respect a later uninstall')
  await reopened.close()
}

async function preservesDormantRestoreEntriesAcrossPluginLifecycle() {
  const dataPath = join(profile, 'dormant-terminal-restores')
  const initial = new WireService({ dataPath })
  const [project] = await initial.request('projects:list-initial', 'omp', true, 10)
  await initial.close()

  const claudeRestore = {
    id: '00000000-0000-4000-8000-000000000011',
    projectId: project.id,
    cwd: project.primaryFolder,
    agent: 'claude',
    sessionId: '00000000-0000-4000-8000-000000000012',
  }
  const codexRestore = {
    id: '00000000-0000-4000-8000-000000000013',
    projectId: project.id,
    cwd: project.primaryFolder,
    agent: 'codex',
    sessionId: '00000000-0000-4000-8000-000000000014',
  }
  const statePath = join(dataPath, 'prime-work-state-v4.json')
  const state = JSON.parse(await readFile(statePath, 'utf8'))
  state.terminalRestores = [claudeRestore, codexRestore]
  await writeFile(statePath, JSON.stringify(state), { flag: 'w' })

  const configured = new WireService({ dataPath })
  let entries = await configured.request('terminal:list-restorable', [project.id])
  assert.deepEqual(entries[project.id].map(({ id }) => id), [claudeRestore.id, codexRestore.id])
  await configured.request('coding-plugins:set', 'claude', 'disable')
  await configured.request('coding-plugins:set', 'codex', 'uninstall')
  const terminalEventCount = configured.events.filter(({ event }) => event === 'terminal:data').length
  await assert.rejects(
    configured.request('terminal:create', {
      cwd: project.primaryFolder, projectId: project.id, agent: 'claude', restoreId: claudeRestore.id,
    }),
    /disabled/i,
  )
  await assert.rejects(
    configured.request('terminal:create', {
      cwd: project.primaryFolder, projectId: project.id, agent: 'codex', restoreId: codexRestore.id,
    }),
    /not installed/i,
  )
  assert.equal(configured.events.filter(({ event }) => event === 'terminal:data').length, terminalEventCount)
  await configured.close()

  const reopened = new WireService({ dataPath })
  entries = await reopened.request('terminal:list-restorable', [project.id])
  assert.deepEqual(entries[project.id].map(({ id }) => id), [claudeRestore.id, codexRestore.id])
  await reopened.request('coding-plugins:set', 'claude', 'enable')
  await reopened.request('coding-plugins:set', 'codex', 'install')
  entries = await reopened.request('terminal:list-restorable', [project.id])
  assert.deepEqual(entries[project.id].map(({ id }) => id), [claudeRestore.id, codexRestore.id])
  await reopened.close()
}

async function restoresNamedBotResultsAcrossRestart() {
  const dataPath = join(profile, 'bot-recovery')
  const initial = new WireService({ dataPath })
  const [project] = await initial.request('projects:list-initial', 'omp', true)
  const cwd = await realpath(project.primaryFolder)
  await initial.close()

  const owner = 'recovery-smoke'
  const peer = 'other-bot'
  const ownerId = (conversation) => createHash('sha256')
    .update(project.id).update('\0').update(resolve(cwd)).update('\0').update(conversation).digest('hex')
  const instant = '2026-01-10T10:00:00.000Z'
  const tasks = [
    ['pi', 'chip-link', owner],
    ['codex', 'private-can', owner],
    ['claude', 'public-can', owner],
    ['grok-build', 'self-test', owner],
    ['omp', 'private-task', peer],
  ].map(([agent, task, conversation]) => ({
    agent, task, cwd, projectId: project.id, ownerId: ownerId(conversation),
    generation: 1, createdAt: instant, updatedAt: instant,
    ...(agent === 'grok-build' ? { status: 'running' } : { status: 'idle', lastResult: task + ' result' }),
  }))
  await writeFile(join(dataPath, 'named-bot-tasks-v1.json'), JSON.stringify({ version: 1, tasks }))

  let previous
  for (let launch = 0; launch < 3; launch += 1) {
    const reopened = new WireService({ dataPath })
    const results = async (conversation) => {
      const page = await reopened.request('headless:list-bot-results', project.id, cwd, conversation)
      assert.equal(page.next, undefined)
      return page.rows
    }
    const visible = await results(owner)
    assert.equal(visible.length, 4)
    assert.equal(new Set(visible.map((entry) => entry.id)).size, 4)
    for (const task of tasks.filter((entry) => entry.ownerId === ownerId(owner))) {
      const found = visible.find((entry) => entry.task === task.task)
      assert.equal(found?.agent, task.agent)
      assert.equal(found.generation, 1)
      assert.equal(found.status, task.status === 'running' ? 'interrupted' : 'completed')
      assert.equal(found.result, task.lastResult)
      assert.equal(found.canContinue, false)
    }
    assert.deepEqual(await results(owner), visible)
    assert.deepEqual((await results(peer)).map((entry) => entry.task), ['private-task'])
    assert.deepEqual(await results('unused-bot'), [])
    await assert.rejects(reopened.request('headless:list-bot-results', project.id, dirname(cwd), owner), /does not belong/)
    if (previous) assert.deepEqual(visible, previous)
    previous = visible
    await reopened.close()
  }
}

async function rejectsWorkerTerminalFromPackagedBot() {
  const client = new WireService({ dataPath: join(profile, 'bot-control') })
  const [project] = await client.request('projects:list-initial', 'omp', true)
  await assert.rejects(
    client.request('terminal:create', { cwd: project.primaryFolder, projectId: project.id, agent: 'codex', initialPrompt: 'renderer-spoof' }),
    /initial terminal prompt is internal/i,
  )
  const bot = await client.request('terminal:create', { cwd: project.primaryFolder, projectId: project.id, agent: 'claude', role: 'bot' })
  const output = (id) => client.events.filter(e => e.event === 'terminal:data' && e.payload.terminalId === id).map(e => e.payload.data).join('')
  await waitForEvent(client, () => output(bot.terminalId).includes('AIO-TERMINAL-CLAUDE'), 'Missing Bot PTY')
  const run = (command) => client.request('terminal:input', bot.terminalId, command + '\r')
  const cli = '"%AIO_BOT_NODE%" "%AIO_BOT_CLI%"'
  const receiptPath = join(project.primaryFolder, 'worker-error.txt')
  const checkedPath = join(project.primaryFolder, 'worker-check.ready')
  await run(cli + ' create codex > "' + receiptPath + '" 2>&1 || echo ready > "' + checkedPath + '"')
  await waitForFile(checkedPath, 'Bundled Bot CLI allowed terminal delegation')
  assert.match(await readFile(receiptPath, 'utf8'), /Bot delegation is headless only/i)
  const agentsPath = join(project.primaryFolder, 'dispatch-agents.json')
  const agentsReady = join(project.primaryFolder, 'dispatch-agents.ready')
  await run(cli + ' agent-list --json > "' + agentsPath + '" && echo ready > "' + agentsReady + '"')
  await waitForFile(agentsReady, 'Bundled Bot CLI did not return its dispatch catalog')
  const { agents } = JSON.parse(await readFile(agentsPath, 'utf8'))
  assert.deepEqual(new Set(agents.map(({ id }) => id)), new Set(['omp', 'claude', 'codex', 'pi', 'grok-build']))
  const modelsPath = join(project.primaryFolder, 'dispatch-models.json')
  const modelsReady = join(project.primaryFolder, 'dispatch-models.ready')
  await run(cli + ' agent-models codex --json > "' + modelsPath + '" && echo ready > "' + modelsReady + '"')
  await waitForFile(modelsReady, 'Bundled Bot CLI did not return Codex models')
  assert.equal(JSON.parse(await readFile(modelsPath, 'utf8')).models[0].id, 'codex-smoke-model')
  const badPlan = join(project.primaryFolder, 'invalid-dispatch.json')
  const rejectedPlan = join(project.primaryFolder, 'invalid-dispatch.out')
  const rejectedReady = join(project.primaryFolder, 'invalid-dispatch.ready')
  await writeFile(badPlan, JSON.stringify({ tasks: [
    { task: 'first', agent: 'codex', model: 'codex-smoke-model', prompt: 'Fixture' },
    { task: 'second', agent: 'codex', model: 'model-not-in-catalog', prompt: 'Fixture' },
  ] }))
  await run(cli + ' task-plan --stdin --json < "' + badPlan + '" > "' + rejectedPlan + '" 2>&1 || echo ready > "' + rejectedReady + '"')
  await waitForFile(rejectedReady, 'Bundled Bot accepted an invalid plan')
  assert.match(await readFile(rejectedPlan, 'utf8'), /Model model-not-in-catalog is unavailable/i)
  const tasksPath = join(project.primaryFolder, 'dispatch-tasks.json')
  const tasksReady = join(project.primaryFolder, 'dispatch-tasks.ready')
  await run(cli + ' task-list --json > "' + tasksPath + '" && echo ready > "' + tasksReady + '"')
  await waitForFile(tasksReady, 'Bundled Bot CLI did not list named tasks')
  assert.deepEqual(JSON.parse(await readFile(tasksPath, 'utf8')).tasks, [])
  const eventsPath = join(project.primaryFolder, 'events.json')
  const eventsReadyPath = join(project.primaryFolder, 'events.ready')
  await run(cli + ' events --json > "' + eventsPath + '" && echo ready > "' + eventsReadyPath + '"')
  await waitForFile(eventsReadyPath, 'Bot failed to read events')
  const { events } = JSON.parse(await readFile(eventsPath, 'utf8'))
  assert(!events.some(e => e.type === 'terminal_created'), 'A denied fallback created a terminal')
  await client.request('terminal:kill', bot.terminalId)
  await client.close()
}

async function verifiesAgentWorktreesOverThePackagedBridge() {
  const cwd = join(profile, 'worktree-repo')
  await mkdir(cwd)
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true })
    if (result.error) throw result.error
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  git('init', '-b', 'main')
  git('config', 'user.name', 'AIO smoke')
  git('config', 'user.email', 'aio@example.test')
  await writeFile(join(cwd, 'shared.txt'), 'original\n')
  git('add', '--', 'shared.txt')
  git('commit', '-m', 'initialize Git fixture')
  await writeFile(join(cwd, 'package.json'), JSON.stringify({ scripts: { test: 'node --check result.js' } }))
  await writeFile(join(cwd, 'result.js'), 'const result = 0\n')
  git('add', '--', 'package.json', 'result.js')
  git('commit', '-m', 'configure verification')
  const baseline = git('rev-parse', 'HEAD')
  const dataPath = join(profile, 'worktree-profile')
  const client = new WireService({ dataPath, smoke: false })
  const project = await client.request('projects:add-selected', cwd)
  const requests = Array.from({ length: 8 }, (_, index) => ({
    kind: index < 4 ? 'terminal' : 'headless', agent: 'omp', ...(index % 2 ? { role: 'bot' } : {}),
  }))
  let allCreated = false
  const creating = Promise.all(requests.map((input) => client.request('projects:create-agent-worktree', project.primaryFolder, input)))
    .then((records) => { allCreated = true; return records })
  const [listing, status] = await Promise.all([
    client.request('projects:list-directory', project.primaryFolder, project.primaryFolder),
    client.request('git:status', project.primaryFolder),
  ])
  assert(listing.entries.some(({ path }) => path === 'shared.txt'))
  assert.equal(status.isRepo, true)
  assert.equal(allCreated, false, 'Panel reads should finish while worktrees are still being provisioned')
  const records = await creating
  assert.equal(new Set(records.map((record) => record.cwd)).size, 8)
  assert(records.every((record) => dirname(record.cwd) === project.primaryFolder + '.worktrees'))
  assert.equal(new Set(records.map((record) => record.branch)).size, 8)
  assert(records.every((record) => record.ownerProjectId === project.id && record.baseCommit === baseline && record.targetBranch === 'main'))
  await Promise.all(records.map((record, index) => writeFile(join(record.cwd, 'shared.txt'), `isolated ${index}\n`)))
  const results = await Promise.all(records.map((record) => client.request('projects:diff-agent-worktree', project.primaryFolder, record.id)))
  results.forEach((result, index) => assert.match(result.text, new RegExp(`\\+isolated ${index}`)))
  assert.equal(await readFile(join(cwd, 'shared.txt'), 'utf8'), 'original\n')
  assert.equal(git('rev-parse', 'HEAD'), baseline)
  assert.equal(git('status', '--porcelain'), '')
  await client.close()
  const restoreId = '00000000-0000-4000-8000-000000000021'
  const statePath = join(dataPath, 'prime-work-state-v4.json')
  const state = JSON.parse(await readFile(statePath, 'utf8'))
  state.terminalRestores = [{
    id: restoreId,
    projectId: records[0].projectId,
    ownerProjectId: project.id,
    cwd: records[0].cwd,
    branch: records[0].branch,
    agent: 'omp',
  }]
  await writeFile(statePath, JSON.stringify(state), { flag: 'w' })
  const restored = new WireService({ dataPath, smoke: false })
  const projects = await restored.request('projects:list-initial', 'omp')
  assert.deepEqual(projects.map(({ id }) => id), [project.id], 'Managed worktrees must not replace the active source project')
  const terminalRestores = await restored.request('terminal:list-restorable', [project.id])
  assert.deepEqual(terminalRestores[project.id], [{
    id: restoreId,
    agent: 'omp',
    cwd: records[0].cwd,
    projectId: records[0].projectId,
    ownerProjectId: project.id,
    branch: records[0].branch,
  }], 'Isolated terminal restore metadata must remain grouped under the source project')
  const visible = await restored.request('projects:list-agent-worktrees', project.primaryFolder)
  assert.deepEqual(new Set(visible.map((record) => record.id)), new Set(records.map((record) => record.id)))
  assert(visible.every((record) => record.dirty && record.status === 'ready'))
  if (process.platform === 'win32') {
    const fixture = join(profile, 'auto-delivery-claude.exe')
    const source = join(profile, 'AutoDeliveryClaude.cs')
    await writeFile(source, String.raw`public static class AutoDeliveryClaude {
      public static int Main(string[] args) {
        if (args.Length == 1 && args[0] == "--version") {
          System.Console.WriteLine("2.1.302 (Claude Code)");
          return 0;
        }
        string session = System.Guid.NewGuid().ToString();
        int resume = System.Array.IndexOf(args, "--resume");
        if (resume >= 0 && resume + 1 < args.Length) session = args[resume + 1];
        string input;
        while ((input = System.Console.ReadLine()) != null) {
          if (input.Contains("Interrupt and recover")) {
            if (!System.IO.File.Exists("started-recovery.marker")) {
              System.IO.File.WriteAllText("started-recovery.marker", session);
              System.Console.WriteLine("{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"" + session + "\"}");
              continue;
            }
            if (resume >= 0 && System.IO.File.ReadAllText("started-recovery.marker") != session) return 3;
            System.IO.File.Delete("started-recovery.marker");
            System.IO.File.WriteAllText("result.js", "const result = 43\n");
          } else {
            System.IO.File.WriteAllText("result.js", "const result = 42\n");
          }
          System.Console.WriteLine("{\"type\":\"result\",\"subtype\":\"success\",\"session_id\":\"" + session + "\",\"result\":\"done\"}");
        }
        return 0;
      }
    }`)
    const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const compiled = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference='Stop'; Add-Type -Path $env:AIO_FIXTURE_SOURCE -OutputAssembly $env:AIO_FIXTURE_BINARY -OutputType ConsoleApplication"], {
      env: { ...process.env, AIO_FIXTURE_SOURCE: source, AIO_FIXTURE_BINARY: fixture },
      timeout: 15_000, windowsHide: true, encoding: 'utf8',
    })
    if (compiled.error) throw compiled.error
    assert.equal(compiled.status, 0, compiled.stderr)
    await restored.request('coding-plugins:set', 'claude', 'install')
    const configured = byId(await restored.request('coding-plugins:set-executable', 'claude', fixture), 'claude')
    assert(configured.ready, 'Fixture Claude must be available')
    const worktree = await restored.request('projects:create-agent-worktree', project.primaryFolder, { kind: 'headless', agent: 'claude' })
    const job = await restored.request('headless:start', { pluginId: 'claude', projectId: worktree.projectId, cwd: worktree.cwd, prompt: 'Update fixture source' })
    if (job.status !== 'completed') await waitForJob(restored, job.id, 'completed')
    let delivery
    for (let attempt = 0; attempt < 80; attempt += 1) {
      const entries = await restored.request('projects:list-agent-worktrees', project.primaryFolder, false)
      delivery = entries.find(({ id }) => id === worktree.id)?.automation
      if (delivery?.phase === 'merged' || delivery?.phase === 'blocked') break
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    assert.equal(delivery?.phase, 'merged', restored.failure(JSON.stringify(delivery)).message)
    assert.match(await readFile(join(cwd, 'result.js'), 'utf8'), /result = 42/)
    assert.notEqual(git('rev-parse', 'HEAD'), baseline)
    assert.equal(git('status', '--porcelain'), '')

    const interrupted = await restored.request('projects:create-agent-worktree', project.primaryFolder, { kind: 'headless', agent: 'claude' })
    await restored.request('headless:start', { pluginId: 'claude', projectId: interrupted.projectId, cwd: interrupted.cwd, prompt: 'Interrupt and recover' })
    const marker = join(interrupted.cwd, 'started-recovery.marker')
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if (await readFile(marker, 'utf8').then(Boolean, () => false)) break
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    assert.match(await readFile(marker, 'utf8'), /^[a-f0-9-]{36}$/)
    await waitForEvent(restored, (event) => event.event === 'headless:event' && event.payload.projectId === interrupted.projectId && event.payload.resume,
      'Interrupted headless job did not publish a resume identity')
    await restored.close()
    const restarted = new WireService({ dataPath, smoke: false })
    let recovered
    for (let attempt = 0; attempt < 80; attempt += 1) {
      const entries = await restarted.request('projects:list-agent-worktrees', project.primaryFolder, false)
      recovered = entries.find(({ id }) => id === interrupted.id)?.automation
      if (recovered?.phase === 'merged' || recovered?.phase === 'blocked') break
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    assert.equal(recovered?.phase, 'merged', restarted.failure(JSON.stringify(recovered)).message)
    assert.match(await readFile(join(cwd, 'result.js'), 'utf8'), /result = 43/)
    assert.equal(git('status', '--porcelain'), '')
    await restarted.close()
  }
  await restored.close()
}

async function verifyPackagedWorkflow() {
  const cwd = join(profile, 'workflow-repo')
  await mkdir(cwd)
  for (const args of [['init', '-b', 'main'], ['-c', 'user.name=AIO Smoke', '-c', 'user.email=aio@example.test',
    'commit', '--allow-empty', '-m', 'workflow fixture']]) {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true })
    assert.equal(result.status, 0, result.stderr)
  }
  let client = new WireService()
  const project = await client.request('projects:add-selected', cwd)
  const scope = [project.id, project.primaryFolder]
  const started = await client.request('workflows:start', ...scope, { agent: 'codex', prompt: 'Verify packaged recovery' })
  assert.notEqual(started.workspace, project.primaryFolder)
  const read = async () => (await client.request('workflows:list', ...scope)).find((run) => run.id === started.id)
  for (let index = 0; index < 4; index++) {
    const deadline = Date.now() + 30000
    let current = await read()
    while (current.status === 'running' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100))
      current = await read()
    }
    assert.equal(current.status, index === 3 ? 'completed' : 'ready', current.reason)
    await client.close()
    client = new WireService()
    const restored = await read()
    assert.deepEqual(restored, current)
    assert.equal(restored.workspace, started.workspace)
    assert.deepEqual(restored.stages.map((stage) => stage.attempts.length), [0, 1, 2, 3].map((n) => Number(n <= index)))
    const cursor = { action: 'continue', attemptId: restored.stages[index].attemptId }
    if (index < 3) await client.request('workflows:resume', ...scope, started.id, cursor)
    await assert.rejects(client.request('workflows:resume', ...scope, started.id, cursor), /resumable|changed/)
  }
  await client.close()
  process.stdout.write('Packaged sidecar verified four durable stages, restarts and stale cursor rejection\n')
}

try {
  if (!workflowOnly && !botOnly && !recoveryOnly && !isolationOnly && !worktreesOnly) await keepsImportedProjectsBeyondTheRecentLimit()
  if (workflowOnly) {
    await verifyPackagedWorkflow()
  } else if (worktreesOnly) {
    await verifiesAgentWorktreesOverThePackagedBridge()
    process.stdout.write('AIO packaged workbench created eight isolated worktrees and restored their list\n')
  } else if (isolationOnly) {
    await preservesPeerPluginsAcrossEveryPluginLifecycle()
    process.stdout.write('AIO coding CLI plugin isolation matrix passed\n')
  } else if (recoveryOnly) {
    await restoresNamedBotResultsAcrossRestart()
    process.stdout.write('AIO Bot retained scoped task results across consecutive service restarts\n')
  } else if (botOnly) {
    await restoresNamedBotResultsAcrossRestart()
    await rejectsWorkerTerminalFromPackagedBot()
    process.stdout.write('AIO packaged Bot recovered scoped task results across restarts and verified dispatch controls\n')
  } else if (projectsOnly) {
    process.stdout.write('AIO sidecar imported and persisted 21 projects; recent list remains capped at 20\n')
  } else {
    await comparesNewAndMigratedInstallations()
    await preservesDormantRestoreEntriesAcrossPluginLifecycle()
    await persistsPluginLifecycleAcrossRestart()
    await supportsProjectsWithNoCodingPlugins()
    await isolatesDisabledProviderFromReadyProvider()
    await preservesPeerPluginsAcrossEveryPluginLifecycle()
    await completesAndResumesEveryHeadlessPlugin()
    await streamsIncrementalHeadlessUpdates()
    await rejectsForeignResumeTokensAfterColdRestart()
    await cancelsAHeadlessJob()
    process.stdout.write('AIO coding CLI plugin and headless sidecar verification passed\n')
  }
} finally {
  await Promise.allSettled([...services].map((client) => client.close()))
  await rm(profile, { recursive: true, force: true, maxRetries: 5 })
}
