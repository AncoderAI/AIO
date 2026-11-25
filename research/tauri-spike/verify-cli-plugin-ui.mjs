import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { extname, join, normalize, resolve, sep } from 'node:path'
import { chromium } from 'playwright'

const mode = process.argv.includes('--baseline') ? 'baseline' : 'current'
const activityOnly = process.argv.includes('--activity-only')
const distArgument = process.argv.find((argument) => argument.startsWith('--dist='))?.slice('--dist='.length)
const root = distArgument ? resolve(distArgument) : resolve(import.meta.dirname, 'workbench-dist')
const browserPath = process.env.AIO_TEST_BROWSER ?? 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'

const contentTypes = new Map([
  ['.css', 'text/css'], ['.html', 'text/html'], ['.js', 'text/javascript'], ['.json', 'application/json'],
  ['.svg', 'image/svg+xml'], ['.woff2', 'font/woff2'],
])

function safeAsset(url) {
  const pathname = decodeURIComponent(new URL(url, 'http://localhost').pathname)
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
  const path = resolve(root, normalize(relative))
  if (path !== root && !path.startsWith(root + sep)) throw new Error('Asset escaped the renderer root')
  return path
}

function plugin(id, name, state = {}) {
  return {
    id, name, version: '1.0.0', installed: false, enabled: false,
    compatible: true, available: true, ready: false, ...state,
  }
}

const project = (id, name, path) => ({
  id, harness: 'omp', name, path, folders: [path], primaryFolder: path, pinned: false,
  createdAt: '2026-01-01T00:00:00.000Z', lastOpenedAt: '2026-01-01T00:00:00.000Z', sessionCount: 0,
})

const defaultSettings = {
  theme: 'light', locale: 'en', interfaceFontScale: 110, activeHarness: 'omp', ompApprovalMode: 'inherit',
  onboardingCompleted: true, sidebarOpen: true, inspectorOpen: false, showFileChangesPopup: false,
  keepRunningInBackground: false, launchAtLogin: false, terminalOpen: false, defaultInspectorTab: 'summary',
  browserHome: 'about:blank', browserAskForDownloads: true, terminalShell: process.platform === 'win32'
    ? 'C:\\Windows\\System32\\cmd.exe' : '/bin/sh', reduceMotion: true, showReasoningSummaries: true,
  showToolCalls: true, messageEnterAction: 'queue', runtimePaths: { omp: '' }, enabledHarnesses: ['omp'],
  telemetry: false, askUserEnabled: false, browserEnabled: false, ompDisabledProviders: [], ompDisabledModels: [],
}

function bridgeFixture(initialPlugins) {
  return ({ initialPlugins, settings: defaultSettings, projects: [
    project('project-one', 'First project', 'C:\\fixtures\\first'),
    project('project-two', 'Second project', 'C:\\fixtures\\second'),
  ] })
}

async function installBridge(page, fixture) {
  await page.addInitScript(({ initialPlugins, settings, projects }) => {
    const state = {
      plugins: structuredClone(initialPlugins), settings: structuredClone(settings), projects: structuredClone(projects),
      calls: [], listeners: [],
    }
    const reply = async (channel, args) => {
      state.calls.push({ channel, args: structuredClone(args) })
      switch (channel) {
        case 'coding-plugins:list': return structuredClone(state.plugins)
        case 'coding-plugins:set': {
          const [id, action] = args
          const target = state.plugins.find((entry) => entry.id === id)
          if (!target) throw new Error('Unknown plugin')
          if (action === 'install') target.installed = true
          if (action === 'uninstall') { target.installed = false; target.enabled = false }
          if (action === 'enable') target.enabled = true
          if (action === 'disable') target.enabled = false
          target.ready = target.installed && target.enabled && target.compatible && target.available
          return structuredClone(state.plugins)
        }
        case 'settings:get': return structuredClone(state.settings)
        case 'settings:update': state.settings = { ...state.settings, ...args[0] }; return structuredClone(state.settings)
        case 'projects:list-initial': case 'projects:list': return structuredClone(state.projects)
        case 'projects:touch': return true
        case 'projects:list-worktrees': return []
        case 'terminal:list-restorable': return {}
        case 'app:get-meta': return { version: 'test', platform: 'win32', homeDir: 'C:\\fixtures', harnesses: { omp: { path: 'C:\\fixtures\\omp.exe', version: 'test' } } }
        case 'app:list-coding-cli-history': return [{
          projectId: 'project-one', projectName: 'First project', projectPath: 'C:\\fixtures\\first',
          entries: [{ agent: 'omp', cwd: 'C:\\fixtures\\first', launchCount: 1, bytes: null }],
        }]
        case 'app:refresh-coding-cli-history': {
          if (args[0] !== 'C:\\fixtures\\first') throw new Error('Unexpected workspace')
          return 4096
        }
        case 'app:refresh-harnesses': return { meta: await reply('app:get-meta', []), settings: structuredClone(state.settings) }
        case 'agent:start': return { runtimeId: 'fixture-runtime', harness: 'omp', cwd: args[0].cwd, isStreaming: false }
        case 'agent:list': return []
        case 'long-run:get': case 'skill-runs:get': return null
        case 'updates:get-state': return { phase: 'unsupported' }
        case 'git:status': return { isRepo: false, files: [] }
        case 'browser:state': return { tabs: [], selectedTabId: null }
        case 'plugins:list': return { skills: [], warnings: [] }
        case 'providers:catalog': return { primeVersion: 'test', refreshedAt: new Date().toISOString(), models: [], providers: [] }
        case 'coding:status': return { codex: { available: true }, claude: { available: true } }
        case 'coding:list': return []
        default: throw new Error(`Unexpected test bridge request: ${channel}`)
      }
    }
    Object.defineProperty(window, '__AIO_PLUGIN_TEST__', { value: state })
    Object.defineProperty(window, '__TAURI__', { value: {
      core: { invoke: (_command, { channel, args }) => reply(channel, args) },
      event: { listen: async (name, listener) => {
        const entry = { name, listener }
        state.listeners.push(entry)
        return () => { state.listeners = state.listeners.filter((candidate) => candidate !== entry) }
      } },
    } })
  }, fixture)
}

async function openScenario(browser, plugins) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  await installBridge(page, bridgeFixture(plugins))
  await page.goto(baseUrl)
  await page.locator('.app-shell[data-ready="true"]').waitFor()
  return page
}

async function runtimeOptions(page) {
  const picker = page.locator('[data-testid="coding-runtime-select"]')
  await picker.getByRole('button').click()
  return picker.getByRole('menuitemradio').allTextContents()
}

async function managePlugins(page) {
  await page.locator('[data-testid="manage-coding-plugins"]').click()
  await page.getByRole('heading', { name: 'Coding agent plugins' }).waitFor()
}

async function codingHistoryCalls(page) {
  return page.evaluate(() => window.__AIO_PLUGIN_TEST__.calls
    .map(({ channel }) => channel)
    .filter((channel) => channel === 'app:list-coding-cli-history' || channel === 'app:refresh-coding-cli-history'))
}

async function verifyLazyActivityHistory(browser, catalog) {
  const activity = await openScenario(browser, catalog.map((entry) => ({
    ...entry, installed: entry.id === 'omp', enabled: entry.id === 'omp', ready: entry.id === 'omp',
  })))
  await activity.evaluate(() => window.prime.agent.start({ cwd: 'C:\\fixtures\\first' }))
  assert.deepEqual(await codingHistoryCalls(activity), [])
  await activity.getByRole('button', { name: 'Projects', exact: true }).click()
  await activity.getByRole('button', { name: 'Plugins', exact: true }).click()
  assert.deepEqual(await codingHistoryCalls(activity), [])
  const start = performance.now()
  await activity.getByRole('button', { name: 'Activity', exact: true }).click()
  const table = activity.getByRole('table', { name: 'First project' })
  await table.getByRole('cell', { name: 'OMP', exact: true }).waitFor()
  const firstRowMs = Math.round(performance.now() - start)
  await activity.waitForFunction(() => window.__AIO_PLUGIN_TEST__.calls.some(({ channel }) => channel === 'app:refresh-coding-cli-history'))
  assert.deepEqual(await codingHistoryCalls(activity), ['app:list-coding-cli-history', 'app:refresh-coding-cli-history'])
  await table.getByRole('columnheader', { name: 'Workspace size' }).waitFor()
  await table.getByRole('cell', { name: '4 KiB', exact: true }).waitFor()
  console.log(`Activity first row visible in ${firstRowMs} ms (test bridge); 0 history reads before navigation`)
  await activity.close()
}

await stat(join(root, 'index.html'))
const server = createServer(async (request, response) => {
  try {
    const path = safeAsset(request.url ?? '/')
    const body = await readFile(path)
    response.writeHead(200, { 'content-type': contentTypes.get(extname(path)) ?? 'application/octet-stream' })
    response.end(body)
  } catch {
    response.writeHead(404).end('Not found')
  }
})
await new Promise((ready) => server.listen(0, '127.0.0.1', ready))
const address = server.address()
const baseUrl = `http://127.0.0.1:${address.port}/`
const browser = await chromium.launch({ executablePath: browserPath, headless: true })

try {
  const catalog = [plugin('omp', 'OMP'), plugin('claude', 'Claude Code'), plugin('codex', 'Codex')]

  if (activityOnly) {
    await verifyLazyActivityHistory(browser, catalog)
    console.log('Tauri Activity history stays lazy until the Activity view opens')
  } else if (mode === 'baseline') {
    const baseline = await openScenario(browser, catalog)
    assert.equal(await baseline.locator('[data-testid="manage-coding-plugins"]').count(), 0)
    assert.deepEqual(await runtimeOptions(baseline), ['OMP', 'Claude Code', 'Codex'])
    await baseline.locator('.project-row__main').filter({ hasText: 'Second project' }).click()
    assert.equal(await baseline.locator('.project-row__main').first().textContent(), 'First project')
    await baseline.close()
    console.log('Baseline CLI UI verified: hardcoded OMP, Claude Code and Codex menu, no plugin management, stable project order')
  } else {
    const empty = await openScenario(browser, catalog)
  assert.equal(await empty.locator('[data-testid="coding-runtime-select"]').count(), 0)
  assert.equal(await empty.locator('[data-testid="manage-coding-plugins"]').count(), 1)
  await managePlugins(empty)
  assert.deepEqual(await empty.locator('.runtime-card strong').allTextContents(), ['OMP', 'Claude Code', 'Codex'])
  await empty.locator('.runtime-card').filter({ hasText: 'Claude Code' }).getByRole('button', { name: 'Install' }).click()
  await empty.locator('.runtime-card').filter({ hasText: 'Claude Code' }).getByRole('button', { name: 'Enable' }).click()
  await empty.locator('.project-row__main').filter({ hasText: 'First project' }).click()
  assert.deepEqual(await runtimeOptions(empty), ['Claude Code'])
  await empty.locator('.project-row__main').filter({ hasText: 'Second project' }).click()
  assert.equal(await empty.locator('.project-row__main').first().textContent(), 'First project')
  await empty.close()

  for (const readyId of ['omp', 'claude', 'codex']) {
    const plugins = catalog.map((entry) => ({ ...entry, installed: entry.id === readyId, enabled: entry.id === readyId, ready: entry.id === readyId }))
    const page = await openScenario(browser, plugins)
    assert.deepEqual(await runtimeOptions(page), [plugins.find(({ id }) => id === readyId).name])
    await page.close()
  }

  const disable = await openScenario(browser, catalog.map((entry) => ({ ...entry, installed: entry.id === 'codex', enabled: entry.id === 'codex', ready: entry.id === 'codex' })))
  await disable.getByRole('button', { name: 'Capabilities' }).click()
  await disable.getByRole('heading', { name: 'Coding agent plugins' }).waitFor()
  const codexCard = disable.locator('.runtime-card').filter({ hasText: 'Codex' })
  await codexCard.getByRole('button', { name: 'Disable' }).click()
  await disable.locator('.project-row__main').filter({ hasText: 'First project' }).click()
  assert.equal(await disable.locator('[data-testid="manage-coding-plugins"]').count(), 1)
  await disable.close()

  await verifyLazyActivityHistory(browser, catalog)

    console.log('CLI plugin UI acceptance passed: plugin states, project order, and lazy Activity history loading')
  }
} finally {
  await browser.close()
  await new Promise((done) => server.close(done))
}
