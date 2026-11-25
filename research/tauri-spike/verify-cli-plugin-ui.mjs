import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { extname, join, normalize, resolve, sep } from 'node:path'
import { chromium } from 'playwright'

const mode = process.argv.includes('--baseline') ? 'baseline' : 'current'
const activityOnly = process.argv.includes('--activity-only')
const layoutOnly = process.argv.includes('--layout-only')
const workspaceOnly = process.argv.includes('--workspace-only')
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
      calls: [], listeners: [], queuedProjects: [], holdTerminalLaunch: false, terminalCount: 0,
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
        case 'projects:list-initial': return structuredClone(args[1] === true ? state.projects.slice(0, args[2] ?? 1) : state.projects)
        case 'projects:list': return structuredClone(state.projects)
        case 'app:take-open-folder': {
          const project = state.queuedProjects.shift()
          if (project) state.projects.unshift(project)
          return project ?? null
        }
        case 'projects:touch': return true
        case 'projects:list-worktrees': return []
        case 'terminal:list-restorable': return {}
        case 'terminal:create':
          if (state.holdTerminalLaunch) await new Promise((resolve) => { state.releaseTerminalLaunch = resolve })
          return { terminalId: ++state.terminalCount === 1 ? 'layout-terminal' : 'layout-terminal-' + state.terminalCount, shell: args[0].agent ?? 'cmd' }
        case 'terminal:input': case 'terminal:resize': case 'terminal:kill': case 'terminal:set-active-context': case 'terminal:clear-active-context': return true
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

async function openScenario(browser, plugins, projects) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  const fixture = bridgeFixture(plugins)
  if (projects) fixture.projects = projects
  await installBridge(page, fixture)
  await page.goto(baseUrl)
  await page.locator('.app-shell[data-ready="true"]').waitFor()
  return page
}

async function verifyOpenProjects(browser, catalog) {
  const projects = Array.from({ length: 21 }, (_, index) => ({
    ...project(`workspace-${index}`, `Workspace ${index + 1}`, `C:\\fixtures\\workspace-${index}`),
    lastOpenedAt: new Date(Date.UTC(2026, 0, 21 - index)).toISOString(),
  }))
  const plugins = catalog.map((entry) => ({ ...entry, installed: entry.id === 'omp', enabled: entry.id === 'omp', ready: entry.id === 'omp' }))
  const page = await openScenario(browser, plugins, projects)
  try {
    const rows = page.locator('.sidebar .project-row__main')
    const selectedProject = page.locator('.sidebar .project-row.is-selected .project-row__main')
    assert.equal(await rows.count(), 20)
    assert.equal(await selectedProject.textContent(), 'Workspace 1')
    await rows.getByText('Workspace 20', { exact: true }).click()
    assert.equal(await selectedProject.textContent(), 'Workspace 20')
    assert.equal(await rows.count(), 20)
    await page.getByRole('button', { name: 'Projects', exact: true }).click()
    await page.locator('.project-item__open').filter({ has: page.getByRole('heading', { name: 'Workspace 21', exact: true }) }).click()
    assert.equal(await selectedProject.textContent(), 'Workspace 21')
    assert.equal(await rows.count(), 20)
    assert.equal(await rows.getByText('Workspace 20', { exact: true }).count(), 1)
    assert.equal(await rows.getByText('Workspace 19', { exact: true }).count(), 0)
  } finally {
    await page.close()
  }
  const imports = await openScenario(browser, plugins, [])
  try {
    await imports.waitForFunction(() => window.__AIO_PLUGIN_TEST__.calls.some(({ channel }) => channel === 'app:take-open-folder'))
    await imports.evaluate((projects) => {
      const state = window.__AIO_PLUGIN_TEST__
      state.queuedProjects.push(...projects)
      for (const entry of state.listeners) entry.listener({ payload: { event: 'app:open-folder' } })
    }, projects)
    await imports.waitForFunction(() => document.querySelector('.sidebar .project-row.is-selected .project-row__main')?.textContent === 'Workspace 21')
    assert.equal(await imports.locator('.sidebar .project-row__main').first().textContent(), 'Workspace 21')
    await imports.getByRole('button', { name: 'Projects', exact: true }).click()
    await imports.getByRole('heading', { name: 'Workspace 21', exact: true }).waitFor()
    await imports.getByRole('heading', { name: 'Workspace 1', exact: true }).waitFor()
    assert.equal(await imports.locator('.project-item__open').count(), 21)
    assert.equal(await imports.locator('.sidebar .project-row__main').count(), 20)
  } finally {
    await imports.close()
  }
  const selection = await openScenario(browser, plugins, projects.slice(0, 3))
  try {
    const rows = selection.locator('.sidebar .project-row__main')
    await rows.getByText('Workspace 1', { exact: true }).click()
    await rows.getByText('Workspace 2', { exact: true }).click({ modifiers: ['Control'] })
    assert.equal(await selection.locator('.sidebar .project-row__main[aria-pressed="true"]').count(), 2)
    await selection.getByRole('button', { name: 'Remove from sidebar (2)', exact: true }).click()
    assert.equal(await rows.count(), 1)
    assert.equal(await selection.locator('.sidebar .project-row.is-selected .project-row__main').textContent(), 'Workspace 3')
    await selection.reload()
    await selection.locator('.app-shell[data-ready="true"]').waitFor()
    assert.equal(await rows.count(), 1)
    await selection.getByRole('button', { name: 'Projects', exact: true }).click()
    const closedProject = selection.locator('.project-item__open').filter({ has: selection.getByRole('heading', { name: 'Workspace 1', exact: true }) })
    await closedProject.waitFor()
    assert.equal(await selection.locator('.project-item__open').count(), 3)
    await closedProject.click()
    assert.equal(await rows.count(), 2)
    await rows.getByText('Workspace 1', { exact: true }).click({ button: 'right' })
    await selection.getByRole('menuitem', { name: 'Hide from sidebar', exact: true }).click()
    assert.equal(await rows.count(), 1)
    await selection.getByRole('button', { name: 'Projects', exact: true }).click()
    await closedProject.waitFor()
    assert.equal(await selection.locator('.project-item__open').count(), 3)
    await closedProject.click()
    assert.equal(await rows.count(), 2)
  } finally {
    await selection.close()
  }
  console.log('Tauri imports 21 projects, keeps the latest import first, and allows bulk sidebar removal and reopening')
}

async function verifyTerminalLaunchFeedback(browser, catalog) {
  for (const entry of catalog) {
    const page = await openScenario(browser, [{ ...entry, installed: true, enabled: true, ready: true }])
    try {
      await page.evaluate(() => { window.__AIO_PLUGIN_TEST__.holdTerminalLaunch = true })
      await page.locator('[data-testid="coding-runtime-select"]').getByRole('button').click()
      const start = performance.now()
      await page.getByRole('menuitemradio', { name: entry.name }).click()
      const terminal = page.locator('.terminal-drawer:not([hidden])')
      await terminal.getByRole('tab', { name: new RegExp(entry.name) }).waitFor()
      const startup = terminal.locator('.terminal-startup')
      await startup.waitFor()
      console.log(`${entry.name} startup feedback visible after ${Math.round(performance.now() - start)} ms (mocked bridge)`)
      assert.equal(await terminal.locator('.terminal-live-dot.is-connected').count(), 0)
      await page.waitForFunction(() => typeof window.__AIO_PLUGIN_TEST__.releaseTerminalLaunch === 'function')
      await page.evaluate(() => window.__AIO_PLUGIN_TEST__.releaseTerminalLaunch())
      await terminal.locator('.terminal-live-dot.is-connected').waitFor()
      assert(await startup.isVisible(), `${entry.name} should still show startup progress until the shell emits text`)
      await page.evaluate(() => {
        for (const { listener } of window.__AIO_PLUGIN_TEST__.listeners) {
          listener({ payload: { event: 'terminal:data', payload: { terminalId: 'layout-terminal', data: 'AIO terminal fixture\r\n' } } })
        }
      })
      await startup.waitFor({ state: 'hidden' })
      if (entry.id === 'codex') {
        const xterm = terminal.locator('.terminal-surface:not([hidden]) .xterm-helper-textarea')
        const composer = page.locator('.coding-cli-composer textarea')
        await xterm.focus()
        await page.keyboard.type('demo')
        await composer.focus()
        assert(await xterm.evaluate((node) => node === document.activeElement))
        await page.keyboard.press('Enter')
        await page.waitForFunction(() => window.__AIO_PLUGIN_TEST__.calls.some(({ channel, args }) => channel === 'terminal:input' && args[1] === '\r'))
        const keys = await page.evaluate(() => window.__AIO_PLUGIN_TEST__.calls.filter(({ channel }) => channel === 'terminal:input').map(({ args }) => args[1]))
        assert.deepEqual(keys, ['d', 'e', 'm', 'o', '\r'])
        assert(await xterm.evaluate((node) => node === document.activeElement))
        const cdp = await page.context().newCDPSession(page)
        const terminalInputs = () => page.evaluate(() => window.__AIO_PLUGIN_TEST__.calls
          .filter(({ channel }) => channel === 'terminal:input').map(({ args }) => args[1]))
        const compose = (text) => cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length })
        const samples = [['nihao', '你好'], ['zhongwen ceshi', '中文测试'], ['qing jiancha', '请检查']]
        for (let round = 0; round < 30; round++) {
          const [pinyin, characters] = samples[round % samples.length]
          const previousCount = (await terminalInputs()).length
          await compose(pinyin)
          await compose(characters)
          // Windows reports candidate confirmation as VK_PROCESSKEY while the IME is active.
          await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 229 })
          await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 229 })
          assert(!(await terminalInputs()).slice(previousCount).includes('\r'), `IME confirmation submitted on round ${round + 1}`)
          await cdp.send('Input.insertText', { text: characters })
          if (round % 2 === 1) await composer.focus()
          assert(await xterm.evaluate((node) => node === document.activeElement), `IME focus lost before Enter on round ${round + 1}`)
          await page.keyboard.press('Enter')
          await page.waitForFunction((count) => window.__AIO_PLUGIN_TEST__.calls
            .filter(({ channel }) => channel === 'terminal:input').slice(count).some(({ args }) => args[1] === '\r'), previousCount)
          assert.equal((await terminalInputs()).slice(previousCount).join(''), `${characters}\r`, `IME text or Enter mismatch on round ${round + 1}`)
          assert(await xterm.evaluate((node) => node === document.activeElement), `IME focus lost after Enter on round ${round + 1}`)
        }
        await cdp.detach()
        console.log('Codex Chinese IME: 30 composition rounds passed, including 15 with attempted composer focus')
        await composer.click()
        await page.keyboard.type('bottom')
        assert.equal(await composer.inputValue(), 'bottom')
      }
    } finally {
      await page.close()
    }
  }
  console.log('OMP, Claude Code, and Codex show their terminal tabs before the CLI connection resolves')
}

async function verifyTerminalKeyboardPriority(browser, catalog) {
  const plugins = catalog.map((entry) => ({ ...entry, installed: entry.id === 'omp', enabled: entry.id === 'omp', ready: entry.id === 'omp' }))
  const page = await openScenario(browser, plugins)
  try {
    const toolbarToggle = page.getByLabel(/Toggle terminal/)
    await toolbarToggle.click()
    const terminal = page.locator('.terminal-drawer:not([hidden])')
    await terminal.locator('.terminal-tab.is-active .is-connected').waitFor()
    await terminal.getByLabel('New terminal').click()
    await page.waitForFunction(() => document.querySelector('.terminal-tab.is-active')?.textContent.includes('2'))
    await terminal.locator('.terminal-tab.is-active .is-connected').waitFor()
    const inputs = () => page.evaluate(() => window.__AIO_PLUGIN_TEST__.calls
      .filter((call) => call.channel === 'terminal:input').map((call) => call.args))
    const expectInput = (key) => page.waitForFunction((key) => window.__AIO_PLUGIN_TEST__.calls.some(
      ({ channel, args }) => channel === 'terminal:input' && args[0] === 'layout-terminal-2' && args[1] === key,
    ), key)
    await toolbarToggle.focus()
    await page.keyboard.press('Escape')
    await expectInput('\x1b')
    await page.keyboard.down('Shift')
    await toolbarToggle.focus()
    await page.keyboard.press('Tab')
    await page.keyboard.up('Shift')
    await expectInput('\x1b[Z')
    await toolbarToggle.focus()
    await page.keyboard.press('a')
    await expectInput('a')
    await page.keyboard.down('Control')
    await toolbarToggle.focus()
    await page.keyboard.press('b')
    await page.keyboard.up('Control')
    await expectInput('\x02')
    assert(await page.locator('.sidebar').isVisible())
    assert((await inputs()).every(([id]) => id === 'layout-terminal-2'))

    const composer = page.locator('.composer textarea')
    const sent = (await inputs()).length
    await composer.click()
    await page.keyboard.press('a')
    assert.equal(await composer.inputValue(), 'a')
    assert.equal((await inputs()).length, sent)
    await toolbarToggle.click()
    await terminal.waitFor({ state: 'hidden' })
    await page.keyboard.press('Control+b')
    await page.locator('.sidebar').waitFor({ state: 'hidden' })
  } finally {
    await page.close()
  }
  console.log('Tauri routes Escape, Shift+Tab, text and Ctrl+B to the active terminal and preserves explicit composer focus')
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

async function verifyComposerLayout(browser, catalog) {
  const runtimes = [['omp', '.composer'], ['codex', '.coding-cli-composer']]
  const viewports = [[2560, 1440], [1600, 900], [1024, 640], [960, 540], [720, 540], [400, 420]]
  for (const [id, selector] of runtimes) {
    const entry = catalog.find((plugin) => plugin.id === id)
    const page = await openScenario(browser, [{ ...entry, installed: true, enabled: true, ready: true }])
    try {
      await page.setViewportSize({ width: 1600, height: 900 })
      if (id === 'codex') {
        await page.locator('[data-testid="coding-runtime-select"]').getByRole('button').click()
        await page.getByRole('menuitemradio', { name: entry.name }).click()
      } else {
        await page.getByLabel(/Toggle terminal/).click()
      }
      const terminal = page.locator('.terminal-drawer:not([hidden])')
      const composer = page.locator(selector)
      await terminal.locator('.terminal-control-bar').waitFor()
      await composer.waitFor()
      const inspector = page.getByLabel('Toggle inspector')
      await inspector.click()
      await page.locator('.inspector').waitFor()
      const bothOpen = (await composer.boundingBox()).width
      await inspector.click()
      await page.locator('.inspector').waitFor({ state: 'hidden' })
      const sidebarOpen = (await composer.boundingBox()).width
      await page.getByRole('button', { name: /Hide sidebar/ }).click()
      await page.locator('.sidebar').waitFor({ state: 'hidden' })
      assert(bothOpen < sidebarOpen && sidebarOpen < (await composer.boundingBox()).width, `${id}: composer should widen when either panel closes`)

      for (const [width, height] of viewports) {
        await page.setViewportSize({ width, height })
        const { left, right, belowTerminal, withinColumn, barHeight } = await composer.evaluate((node) => {
          const box = node.getBoundingClientRect()
          const pane = node.closest('.conversation-pane').getBoundingClientRect()
          const column = node.closest('.conversation-column').getBoundingClientRect()
          const bar = node.closest('.conversation-column').querySelector('.terminal-drawer:not([hidden]) .terminal-control-bar').getBoundingClientRect()
          return { left: box.left - pane.left, right: pane.right - box.right, belowTerminal: box.top - bar.bottom, withinColumn: column.bottom - box.bottom, barHeight: bar.height }
        })
        assert(left >= 8 && right >= 8 && Math.abs(left - right) < 1, `${id} ${width}x${height}: composer should fit and center within its pane`)
        assert(barHeight >= 37 && belowTerminal >= 0 && withinColumn >= 0, `${id} ${width}x${height}: expected composer below the terminal (${belowTerminal}px gap) and inside the column (${withinColumn}px clearance), with a visible terminal bar (${barHeight}px)`)
      }
      await page.setViewportSize({ width: 1600, height: 900 })
      await terminal.getByLabel('Maximize terminal').click()
      await composer.waitFor({ state: 'hidden' })
      await terminal.getByLabel('Restore terminal').click()
      await composer.waitFor()
    } finally {
      await page.close()
    }
  }
  console.log('Tauri composer layout verified for OMP and Codex across sidebar states and six viewport sizes')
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

  if (workspaceOnly) {
    await verifyOpenProjects(browser, catalog)
  } else if (layoutOnly) {
    await verifyComposerLayout(browser, catalog)
    await verifyTerminalLaunchFeedback(browser, catalog)
    await verifyTerminalKeyboardPriority(browser, catalog)
  } else if (activityOnly) {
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
  await verifyComposerLayout(browser, catalog)
  await verifyOpenProjects(browser, catalog)
  await verifyTerminalLaunchFeedback(browser, catalog)
  await verifyTerminalKeyboardPriority(browser, catalog)

    console.log('CLI plugin UI acceptance passed: plugin states, project order, and lazy Activity history loading')
  }
} finally {
  await browser.close()
  await new Promise((done) => server.close(done))
}
