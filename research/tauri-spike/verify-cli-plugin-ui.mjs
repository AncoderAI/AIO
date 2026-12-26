import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { execFileSync } from 'node:child_process'
import { readFile, stat } from 'node:fs/promises'
import { extname, join, normalize, resolve, sep } from 'node:path'
import { chromium } from 'playwright'

const mode = process.argv.includes('--baseline') ? 'baseline' : 'current'
const activityOnly = process.argv.includes('--activity-only')
const layoutOnly = process.argv.includes('--layout-only')
const workspaceOnly = process.argv.includes('--workspace-only')
const pluginOnly = process.argv.includes('--plugin-only')
const agentInstallOnly = process.argv.includes('--agent-install-only')
const sidebarOnly = process.argv.includes('--sidebar-only')
const worktreeTrashOnly = process.argv.includes('--worktree-trash-only')
const dualOnly = process.argv.includes('--dual-only')
const terminalTargetOnly = process.argv.includes('--terminal-target')
const terminalEditOnly = process.argv.includes('--terminal-edit-mode')
const headlessMemoryOnly = process.argv.includes('--headless-memory')
const projectHistoryLatency = process.argv.includes('--project-history-latency')
const sidebarScrollbarOnly = process.argv.includes('--sidebar-scrollbar-only')
const sidebarPersistenceOnly = process.argv.includes('--sidebar-persistence')
const headlessImagesOnly = process.argv.includes('--headless-images')
const rightClickPasteOnly = process.argv.includes('--right-click-paste')
const dualTyping = process.argv.includes('--dual-typing')
const fileTreeActionsOnly = process.argv.includes('--file-tree-actions')
const dualPlugins = process.argv.includes('--dual-plugins')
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
  theme: 'dark', locale: 'en', interfaceFontScale: 110, activeHarness: 'omp', ompApprovalMode: 'inherit',
  onboardingCompleted: true, sidebarOpen: true, inspectorOpen: false, showFileChangesPopup: false, headlessWorkspaceCards: false,
  keepRunningInBackground: false, launchAtLogin: false, terminalOpen: false, defaultInspectorTab: 'summary',
  browserHome: 'about:blank', browserAskForDownloads: true, terminalShell: process.platform === 'win32'
    ? 'C:\\Windows\\System32\\cmd.exe' : '/bin/sh', reduceMotion: true, showReasoningSummaries: true,
  showToolCalls: true, messageEnterAction: 'queue', runtimePaths: { omp: '' }, enabledHarnesses: ['omp'],
  telemetry: false, askUserEnabled: false, browserEnabled: false, ompDisabledProviders: [], ompDisabledModels: [],
}

function bridgeFixture(initialPlugins) {
  return ({ initialPlugins, settings: defaultSettings, files: {}, projects: [
    project('project-one', 'First project', 'C:\\fixtures\\first'),
    project('project-two', 'Second project', 'C:\\fixtures\\second'),
  ] })
}

async function installBridge(page, fixture) {
  await page.addInitScript(({ initialPlugins, settings, projects, files }) => {
    const state = {
      plugins: structuredClone(initialPlugins), settings: structuredClone(settings), projects: structuredClone(projects), files: structuredClone(files),
      calls: [], listeners: [], queuedProjects: [], holdTerminalLaunch: false, terminalReleases: [], terminalCount: 0,
      agentWorktrees: [], trashedWorktrees: [], busyTrashedWorktrees: [], agentWorktreeSequence: 0, jobs: {}, jobSequence: 0,
    }
    const reply = async (channel, args) => {
      let capturedArgs
      try { capturedArgs = structuredClone(args) }
      catch (error) { throw new Error(`Could not capture ${channel} fixture arguments: ${error}`) }
      state.calls.push({ channel, args: capturedArgs })
      switch (channel) {
        case 'coding-plugins:list': return structuredClone(state.plugins)
        case 'coding-plugins:install-cli': {
          const target = state.plugins.find((entry) => entry.id === args[0])
          if (!target || args.length !== 1) throw new Error('Unknown agent')
          if (state.holdCliInstallation) await new Promise((resolve) => { state.releaseCliInstallation = resolve })
          if (!target.installed) Object.assign(target, { installed: true, enabled: true })
          Object.assign(target, { available: true, ready: target.enabled })
          return structuredClone(state.plugins)
        }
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
        case 'coding-plugins:choose-executable': return 'C:\\fixtures\\claude.exe'
        case 'coding-plugins:set-executable': {
          const [id, path] = args
          const target = state.plugins.find((entry) => entry.id === id)
          if (!target) throw new Error('Unknown plugin')
          if (path) {
            target.available = true
            target.executablePath = path
            target.executableVersion = '2.1.321'
            target.executableSource = 'configured'
            delete target.executableIssue
          } else {
            target.executablePath = 'C:\\Users\\fixture\\.local\\bin\\claude.exe'
            target.executableVersion = '2.1.321'
            target.executableSource = 'native'
          }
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
        case 'projects:list-directory': return { entries: structuredClone(state.files[args[1]] ?? []), skipped: 0, truncated: false }
        case 'app:reveal-path': return true
        case 'projects:preview-html': case 'projects:close-code-file': return null
        case 'projects:open-code-file': {
          const fileName = args[1].split(/[\\/]/).at(-1)
          return { id: fileName, fileName, byteLength: 40, totalLines: 3, kind: fileName.endsWith('.md') ? 'markdown' : 'source' }
        }
        case 'projects:read-code-lines': return { start: 0, lines: ['first', 'second', 'third'] }
        case 'projects:list-agent-worktrees': return structuredClone(state.agentWorktrees)
        case 'projects:claim-agent-worktree': return false
        case 'projects:trash-agent-worktree': {
          const [ownerCwd, id, tab] = args
          const record = state.agentWorktrees.find((entry) => entry.id === id)
          const owner = state.projects.find((entry) => entry.primaryFolder === ownerCwd)
          if (!record || record.ownerProjectId !== owner?.id) return false
          const { ownerProjectId, branch, cwd } = record
          state.trashedWorktrees.push({ id, ownerProjectId, branch, cwd, tab, trashedAt: new Date().toISOString() })
          return true
        }
        case 'projects:list-trashed-agent-worktrees': return structuredClone(state.trashedWorktrees)
        case 'projects:restore-trashed-agent-worktree': {
          const index = state.trashedWorktrees.findIndex((entry) => entry.id === args[0])
          if (index === -1) throw new Error('Worktree is no longer in the recycle bin')
          const [entry] = state.trashedWorktrees.splice(index, 1)
          return structuredClone(entry)
        }
        case 'projects:clear-agent-worktree-trash': {
          const retained = []
          const removed = []
          state.trashedWorktrees = state.trashedWorktrees.filter(({ id }) => {
            if (state.busyTrashedWorktrees.includes(id)) {
              retained.push({ id, reason: 'busy' })
              return true
            }
            removed.push(id)
            return false
          })
          state.agentWorktrees = state.agentWorktrees.filter(({ id }) => !removed.includes(id))
          return { removed, retained }
        }
        case 'projects:create-agent-worktree': {
          if (state.failNextWorktree) {
            state.failNextWorktree = false
            throw new Error('Git repository root inspection failed: fatal: not a git repository (or any of the parent directories): .git')
          }
          const [cwd, options] = args
          const sequence = ++state.agentWorktreeSequence
          const worktree = {
            id: `agent-worktree-${sequence}`,
            ownerProjectId: state.projects.find((entry) => entry.primaryFolder === cwd)?.id ?? 'project-one',
            projectId: `agent-project-${sequence}`,
            cwd: `${cwd}\\.aio-worktrees\\session-${sequence}`,
            branch: `aio/${options.kind}/${options.agent}-${sequence}`,
            baseCommit: '0123456789abcdef0123456789abcdef01234567',
            kind: options.kind,
            agent: options.agent,
            role: options.role,
            status: 'ready',
            createdAt: new Date(sequence * 1000).toISOString(),
            updatedAt: new Date(sequence * 1000).toISOString(),
            dirty: false,
            changeCount: 0,
          }
          state.agentWorktrees.push(worktree)
          return structuredClone(worktree)
        }
        case 'terminal:list-restorable': return {}
        case 'terminal:create':
          if (state.holdTerminalLaunch) await new Promise((resolve) => {
            state.releaseTerminalLaunch = resolve
            state.terminalReleases.push(resolve)
          })
          return { terminalId: ++state.terminalCount === 1 ? 'layout-terminal' : 'layout-terminal-' + state.terminalCount, shell: { omp: 'OMP', claude: 'Claude Code', codex: 'Codex' }[args[0].agent] ?? 'cmd' }
        case 'terminal:submit-task': case 'terminal:input': case 'terminal:resize': case 'terminal:kill': case 'terminal:set-active-context': case 'terminal:clear-active-context': return true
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
        case 'agent:command': return {}
        case 'sessions:list': return []
        case 'long-run:get': case 'skill-runs:get': return null
        case 'updates:get-state': return { phase: 'unsupported' }
        case 'git:status': return state.settings.showFileChangesPopup
          ? { isRepo: true, files: [{ path: 'readme.md', status: 'M', staged: false, additions: 2, deletions: 1 }] }
          : { isRepo: false, files: [] }
        case 'browser:state': return { tabs: [], selectedTabId: null }
        case 'plugins:list': return { skills: [], warnings: [] }
        case 'providers:catalog': return { primeVersion: 'test', refreshedAt: new Date().toISOString(), models: [], providers: [] }
        case 'coding:status': return { codex: { available: true }, claude: { available: true } }
        case 'coding:list': return []
        case 'coding:send': {
          const turn = args[0]
          return {
            id: turn.sessionId ?? 'coding-' + ++state.jobSequence, provider: turn.provider, cwd: turn.cwd,
            revision: 1, status: 'idle', nativeId: 'fixture-native-' + state.jobSequence,
            messages: [{ role: 'user', text: turn.prompt }, { role: 'assistant', text: 'Fixture coding reply: ' + turn.prompt }],
          }
        }
        case 'headless:active': return []
        case 'headless:list-running-jobs': return { jobs: [] }
        case 'headless:set-input-prediction-enabled': return true
        case 'headless:set-prediction-enabled': return true
        case 'headless:predict-after-action': {
          if (args[1]?.type === 'directory') return { type: 'text', value: 'Review this folder' }
          if (args[1]?.type === 'git') return { type: 'text', value: 'Review changes' }
          return null
        }
        case 'headless:start': {
          const turn = args[0]
          if (state.holdHeadlessAdmission) await new Promise((resolve) => { state.releaseHeadlessAdmission = resolve })
          const id = 'headless-' + ++state.jobSequence
          const hold = /^Fixture (?:streaming|load) /.test(turn.prompt)
          const job = { id, pluginId: turn.pluginId, role: turn.role, prompt: turn.prompt, resume: turn.resume ?? id, status: hold ? 'running' : 'completed', text: hold ? '' : 'Fixture Bot reply: ' + turn.prompt }
          if (turn.predictionId) Object.assign(job, {
            projectId: turn.projectId, cwd: turn.cwd, predictionId: turn.predictionId,
            inputPredictionAvailable: turn.prompt === 'Folder' || turn.prompt === 'Act',
            prediction: turn.prompt === 'Folder' ? { type: 'directory', path: 'src' }
              : turn.prompt === 'Act' ? { type: 'git' }
              : turn.prompt === 'Note' ? { type: 'info', value: 'Test note' } : { type: 'text', value: 'Continue draft' },
          })
          state.jobs[id] = job
          return job
        }
        case 'headless:get': return state.jobs[args[0]]
        case 'headless:steer': return state.jobs[args[0]]?.status === 'running' && args[1] === 'More context for the active Bot'
        case 'headless:offer-bot-input': {
          const job = state.jobs[args[0]]
          if (!job || job.status !== 'running') return false
          if (args[2] === 'More context for the active Bot') job.handledInputIds = [args[1]]
          return true
        }
        case 'headless:list-sessions': {
          if (state.projectHistoryDelay) await new Promise((resolve) => setTimeout(resolve, state.projectHistoryDelay))
          state.lastProjectHistoryRead = args[0]
          return (window.__AIO_SAVED_HISTORY__ ?? []).filter(({ projectId }) => projectId === args[0])
        }
        case 'headless:read-session': return (window.__AIO_SAVED_HISTORY__ ?? []).find(({ projectId, id }) => projectId === args[0] && id === args[1]) ?? null
        case 'headless:cancel': {
          const job = state.jobs[args[0]]
          if (!job || job.status !== 'running') return false
          job.status = 'cancelled'
          for (const entry of state.listeners) entry.listener({ payload: { event: 'headless:event', payload: job } })
          return true
        }
        default: throw new Error(`Unexpected test bridge request: ${channel}`)
      }
    }
    Object.defineProperty(window, '__AIO_PLUGIN_TEST__', { value: state })
    Object.defineProperty(window, '__TAURI__', { value: {
      core: { invoke: (command, { channel, args } = {}) => {
        if (command === 'desktop_paste_text') {
          window.__aioPasteGestureActive = navigator.userActivation.isActive
          return Promise.resolve(window.__aioPasteFixture)
        }
        return reply(channel, args)
      } },
      event: { listen: async (name, listener) => {
        const entry = { name, listener }
        state.listeners.push(entry)
        return () => { state.listeners = state.listeners.filter((candidate) => candidate !== entry) }
      } },
    } })
  }, fixture)
}

async function openScenario(browser, plugins, projects, revealSidebar = true, settings = {}, sidebarPreference = 'false', files) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  page.on('pageerror', (error) => console.error('Workbench page error:', error))
  page.on('requestfailed', (request) => console.error('Workbench request failed:', request.url(), request.failure()))
  const fixture = bridgeFixture(plugins)
  fixture.settings = { ...fixture.settings, ...settings }
  if (projects) fixture.projects = projects
  if (files) fixture.files = files
  await installBridge(page, fixture)
  if (sidebarPreference !== null) await page.addInitScript((preference) => {
    const key = 'aio.sidebar-pinned.v1'
    if (window.localStorage.getItem(key) === null) window.localStorage.setItem(key, preference)
  }, sidebarPreference)
  await page.goto(baseUrl)
  await page.locator('.app-shell[data-ready="true"]').waitFor()
  if (revealSidebar) {
    const trigger = page.getByTestId('sidebar-hover-trigger')
    if (await trigger.count() && !await page.locator('.sidebar').isVisible()) await trigger.hover()
    await page.locator('.sidebar').waitFor()
    await page.locator('.sidebar').hover()
  }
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
  const imports = await openScenario(browser, plugins, [], false)
  try {
    await imports.waitForFunction(() => window.__AIO_PLUGIN_TEST__.calls.some(({ channel }) => channel === 'app:take-open-folder'))
    await imports.evaluate((projects) => {
      const state = window.__AIO_PLUGIN_TEST__
      state.queuedProjects.push(...projects)
      for (const entry of state.listeners) entry.listener({ payload: { event: 'app:open-folder' } })
    }, projects)
    await imports.waitForFunction(() => document.querySelector('.sidebar .project-row.is-selected .project-row__main')?.textContent === 'Workspace 21')
    await imports.locator('.sidebar .project-row__main').getByText('Workspace 21', { exact: true }).waitFor()
    assert.equal(await imports.getByTestId('sidebar-hover-trigger').getAttribute('aria-expanded'), 'true')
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
    await selection.getByTestId('sidebar-hover-trigger').hover()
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
      await page.locator('.sidebar').getByRole('button', { name: /Hide sidebar/ }).click()
      await page.locator('.sidebar').waitFor({ state: 'hidden' })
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

async function verifySidebarTerminalResize(browser, catalog) {
  for (const entry of catalog.filter(({ id }) => id === 'omp' || id === 'codex')) {
    const page = await openScenario(browser, [{ ...entry, installed: true, enabled: true, ready: true }], undefined, true, { reduceMotion: false })
    try {
      const sidebar = page.locator('.sidebar')
      const hide = sidebar.getByRole('button', { name: /Hide sidebar/ })
      const show = page.getByRole('button', { name: /Show sidebar/ })
      await hide.click()
      await sidebar.waitFor({ state: 'hidden' })
      await page.locator('[data-testid="coding-runtime-select"] button').click()
      await page.getByRole('menuitemradio', { name: entry.name }).click()
      const drawer = page.locator('.terminal-drawer:not([hidden])')
      await drawer.locator('.terminal-live-dot.is-connected').waitFor()
      await drawer.evaluate(async (node) => {
        await Promise.all(node.getAnimations().map((animation) => animation.finished))
      })
      const readResizes = () => page.evaluate(() => window.__AIO_PLUGIN_TEST__.calls
        .filter(({ channel }) => channel === 'terminal:resize').length)
      const settle = () => page.locator('.auto-hide-panel--sidebar').evaluate(async (panel) => {
        await new Promise(requestAnimationFrame)
        await Promise.all(panel.getAnimations().map((animation) => animation.finished))
        await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
      })
      await settle()
      const before = await readResizes()
      const surface = page.locator('.terminal-surface:not([hidden])')
      const bounds = await surface.boundingBox()
      await show.click()
      await settle()
      assert.deepEqual(await surface.boundingBox(), bounds)
      const afterShow = await readResizes()
      await hide.click()
      await settle()
      assert.deepEqual(await surface.boundingBox(), bounds)
      const afterHide = await readResizes()
      console.log(`${entry.name} PTY resizes on sidebar show/hide: ${afterShow - before}/${afterHide - afterShow}`)
      assert.equal(afterShow, before, `${entry.name} sidebar reveal should preserve the PTY size`)
      assert.equal(afterHide, afterShow, `${entry.name} sidebar hide should preserve the PTY size`)

      await page.locator('.panel-edge-trigger--sidebar').hover()
      await sidebar.waitFor()
      await settle()
      await surface.hover()
      await sidebar.waitFor({ state: 'hidden' })
      await settle()
      assert.deepEqual(await surface.boundingBox(), bounds)
      assert.equal(await readResizes(), before, `${entry.name} edge reveal and auto-hide should preserve the PTY size`)
    } finally {
      await page.close()
    }
  }
}

async function verifyTerminalKeyboardPriority(browser, catalog) {
  const plugins = catalog.map((entry) => ({ ...entry, installed: entry.id === 'omp', enabled: entry.id === 'omp', ready: entry.id === 'omp' }))
  const page = await openScenario(browser, plugins, undefined, false)
  try {
    await page.locator('.sidebar').waitFor({ state: 'hidden' })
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
    assert.equal(await page.locator('.sidebar').isVisible(), false, 'terminal Ctrl+B should not reveal the auto-hidden sidebar')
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
    await page.locator('.sidebar').waitFor()
  } finally {
    await page.close()
  }
  console.log('Tauri routes Escape, Shift+Tab, text and Ctrl+B to the active terminal and preserves explicit composer focus')
}

async function runtimeOptions(page) {
  const sidebar = page.locator('.sidebar')
  if (await sidebar.isVisible()) {
    await sidebar.getByRole('button', { name: /Hide sidebar/ }).click()
    await sidebar.waitFor({ state: 'hidden' })
  }
  const picker = page.locator('[data-testid="coding-runtime-select"]')
  await picker.getByRole('button').click()
  return picker.getByRole('menuitemradio').allTextContents()
}

async function managePlugins(page) {
  await page.locator('[data-testid="manage-coding-plugins"]').click()
  await page.getByRole('heading', { name: 'Coding agent plugins' }).waitFor()
}

async function verifyClaudeExecutableConfiguration(browser, catalog) {
  const page = await openScenario(browser, catalog)
  try {
    await managePlugins(page)
    const claudeCard = page.locator('.runtime-card').filter({ hasText: 'Claude Code' })
    await claudeCard.getByRole('button', { name: 'Install' }).click()
    await claudeCard.getByRole('button', { name: 'Enable' }).click()
    await claudeCard.getByRole('button', { name: 'Choose file' }).click()
    await claudeCard.getByText('CLI version: 2.1.321').waitFor()
    assert.equal(await claudeCard.getByLabel('Executable path').inputValue(), 'C:\\fixtures\\claude.exe')
    await claudeCard.getByRole('button', { name: 'Use automatic detection' }).click()
    await claudeCard.getByText('Source: Native installation').waitFor()
    await page.evaluate(() => {
      const target = window.__AIO_PLUGIN_TEST__.plugins.find((entry) => entry.id === 'claude')
      Object.assign(target, {
        available: false,
        ready: false,
        executablePath: 'C:\\moved\\claude.exe',
        executableIssue: 'invalid-path',
        executableSource: 'configured',
      })
    })
    await page.getByRole('button', { name: 'Detect again' }).click()
    const restore = claudeCard.getByRole('button', { name: 'Use automatic detection' })
    assert.equal(await restore.isEnabled(), true)
    await restore.click()
    await claudeCard.getByText('Source: Native installation').waitFor()
  } finally {
    await page.close()
  }
}

async function verifyAgentInstallEntries(browser) {
  const page = await openScenario(browser, [
    plugin('omp', 'OMP', { installed: true, enabled: true, ready: true }),
    plugin('claude', 'Claude Code', { available: false }),
    plugin('codex', 'Codex', { available: false, installed: true, enabled: true }),
  ])
  try {
    const card = (name) => page.locator('.runtime-card').filter({ has: page.getByText(name, { exact: true }) })
    const install = (name) => card(name).getByText('Install agent', { exact: true })
    await page.locator('.sidebar').getByRole('button', { name: 'Plugins', exact: true }).click()
    await install('Claude Code').waitFor()
    assert.equal(await install('OMP').count(), 0)
    await page.evaluate(() => { window.__AIO_PLUGIN_TEST__.holdCliInstallation = true })
    await install('Claude Code').click()
    await page.waitForFunction(() => Boolean(window.__AIO_PLUGIN_TEST__.releaseCliInstallation))
    await page.locator('#workbench-settings-button').click()
    await page.getByRole('button', { name: 'Harness', exact: true }).click()
    await card('Claude Code').getByText('Installing…', { exact: true }).waitFor()
    assert.equal(await install('Codex').isEnabled(), false)
    await page.evaluate(() => {
      window.__AIO_PLUGIN_TEST__.holdCliInstallation = false
      window.__AIO_PLUGIN_TEST__.releaseCliInstallation()
    })
    await card('Claude Code').getByText('Ready', { exact: true }).waitFor()
    await install('Codex').click()
    await card('Codex').getByText('Ready', { exact: true }).waitFor()
    const requests = await page.evaluate(() => window.__AIO_PLUGIN_TEST__.calls.filter(({ channel }) => channel === 'coding-plugins:install-cli').map(({ args }) => args))
    assert.deepEqual(requests, [['claude'], ['codex']])
    console.log('Agent CLI installation verified in Plugins and Settings, including navigation while installing')
  } finally {
    await page.close()
  }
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
    const page = await openScenario(browser, [{ ...entry, installed: true, enabled: true, ready: true }], undefined, false, { reduceMotion: false })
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
      const terminalSurface = terminal.locator('.terminal-surface:not([hidden])')
      await terminalSurface.hover()
      await page.locator('.sidebar').waitFor({ state: 'hidden' })
      const fullWidth = (await composer.boundingBox()).width
      const sidebarPanel = page.locator('.auto-hide-panel--sidebar')
      const waitForSidebarReveal = () => page.waitForFunction(() => getComputedStyle(document.querySelector('.auto-hide-panel--sidebar')).opacity === '1')
      await page.mouse.move(5, 898)
      await waitForSidebarReveal()
      const sidebarRight = await page.locator('.sidebar').evaluate((node) => node.getBoundingClientRect().right)
      const columnLeft = await page.locator('.conversation-column').evaluate((node) => node.getBoundingClientRect().left)
      assert(sidebarRight > columnLeft, `${id}: sidebar should overlay the conversation column while the terminal is open`)
      assert.equal((await composer.boundingBox()).width, fullWidth, `${id}: sidebar should preserve the composer width`)
      await terminalSurface.hover()
      await page.locator('.sidebar').waitFor({ state: 'hidden' })
      const surface = await terminalSurface.boundingBox()
      const terminalY = surface.y + surface.height / 2
      const terminalInput = terminalSurface.locator('.xterm-helper-textarea')
      await terminalInput.focus()
      const expectSidebarFade = async (movePointer) => {
        await sidebarPanel.evaluate((node) => {
          window.__sidebarFadeSample = null
          function sampleFade(event) {
            if (event.target !== node || event.propertyName !== 'opacity') return
            node.removeEventListener('transitionstart', sampleFade)
            const fade = node.getAnimations().find((item) => item.transitionProperty === 'opacity')
            const duration = fade.effect.getTiming().duration
            requestAnimationFrame(() => {
              window.__sidebarFadeSample = { duration, opacity: Number(getComputedStyle(node).opacity) }
            })
          }
          node.addEventListener('transitionstart', sampleFade)
        })
        await movePointer()
        const sample = await page.waitForFunction(() => window.__sidebarFadeSample, undefined, { timeout: 2000 })
        const { duration, opacity } = await sample.jsonValue()
        assert(duration > 0 && duration <= 1000, id + ': sidebar fade should take at most one second')
        assert(opacity > 0 && opacity < 1, id + ': sidebar should pass through partial opacity')
      }
      await expectSidebarFade(() => page.mouse.move(5, terminalY))
      await waitForSidebarReveal()
      assert(await terminalInput.evaluate((node) => document.activeElement === node), id + ': sidebar reveal should preserve terminal focus')
      await expectSidebarFade(() => terminalSurface.hover())
      await page.locator('.sidebar').waitFor({ state: 'hidden' })
      await page.getByRole('button', { name: /Show sidebar/ }).click()
      await page.locator('.sidebar').waitFor()
      await composer.locator('textarea').hover()
      await page.locator('.sidebar').waitFor({ state: 'hidden' })
      await page.locator('.panel-edge-trigger--inspector').hover()
      await page.locator('.inspector').waitFor()
      assert.equal((await composer.boundingBox()).width, fullWidth, `${id}: inspector overlay should not reduce composer width`)
      await page.mouse.move(800, 400)
      await page.locator('.inspector').waitFor({ state: 'hidden' })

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
  console.log('Tauri layout and sidebar suppression over chat and terminal inputs verified for OMP and Codex')
}

async function verifyPanelStartupGrace(browser, catalog) {
  const plugins = catalog.map((entry) => ({ ...entry, installed: entry.id === 'omp', enabled: entry.id === 'omp', ready: entry.id === 'omp' }))
  const outside = await openScenario(browser, plugins, undefined, false)
  try {
    assert.equal(await outside.locator('html').getAttribute('data-theme'), 'dark', 'default settings should resolve to dark on startup')
    const sidebar = outside.locator('.sidebar')
    await sidebar.waitFor()
    const panelBounds = () => outside.evaluate(() => {
      const shell = document.querySelector('.app-shell').getBoundingClientRect()
      const workbench = document.querySelector('.workbench').getBoundingClientRect()
      const sidebar = document.querySelector('.sidebar')?.getBoundingClientRect()
      return { shellLeft: shell.left, shellRight: shell.right, workbenchLeft: workbench.left, workbenchRight: workbench.right, sidebarRight: sidebar?.right }
    })
    const assertAligned = async () => {
      const { shellLeft, shellRight, workbenchLeft, workbenchRight, sidebarRight } = await panelBounds()
      assert(workbenchLeft > shellLeft, 'visible sidebar should reserve space in the workspace')
      assert.equal(workbenchLeft, sidebarRight, 'workspace should start at the visible sidebar edge')
      assert.equal(workbenchRight, shellRight, 'workspace should end at the window edge')
    }
    await assertAligned()
    await outside.waitForTimeout(3500)
    assert.equal(await sidebar.isVisible(), true, 'startup sidebar should remain visible before four seconds')
    await outside.mouse.move(640, 400)
    await sidebar.waitFor({ state: 'hidden', timeout: 1500 })
    const { shellLeft, workbenchLeft } = await panelBounds()
    assert.equal(workbenchLeft, shellLeft, 'workspace should recover the sidebar space after hiding')
    await outside.setViewportSize({ width: 700, height: 600 })
    await outside.locator('.panel-edge-trigger--sidebar').hover()
    await outside.waitForFunction(() => getComputedStyle(document.querySelector('.auto-hide-panel--sidebar')).opacity === '1')
    await assertAligned()
    await outside.mouse.move(640, 400)
    await sidebar.waitFor({ state: 'hidden' })
  } finally {
    await outside.close()
  }

  const inside = await openScenario(browser, plugins, undefined, false)
  try {
    const sidebar = inside.locator('.sidebar')
    await sidebar.waitFor()
    await sidebar.hover()
    await inside.waitForTimeout(4200)
    assert.equal(await sidebar.isVisible(), true, 'startup sidebar should remain while the pointer is inside')
    await inside.mouse.move(640, 400)
    await sidebar.waitFor({ state: 'hidden' })
  } finally {
    await inside.close()
  }
  console.log('Tauri sidebar alignment, hover reveal, and startup grace verified')
}

async function verifyToolbarPanelToggles(browser, catalog) {
  const plugins = catalog.map((entry) => ({ ...entry, installed: entry.id === 'omp', enabled: entry.id === 'omp', ready: entry.id === 'omp' }))
  const page = await openScenario(browser, plugins)
  try {
    await page.locator('.project-row__main').first().click()
    await page.locator('.session-workspace').waitFor()
    await page.locator('.sidebar').getByRole('button', { name: /Hide sidebar/ }).click()
    await page.locator('.sidebar').waitFor({ state: 'hidden' })
    await page.getByRole('button', { name: /Show sidebar/ }).click()
    await page.locator('.sidebar').waitFor()
    await page.mouse.move(640, 400)
    await page.waitForTimeout(4200)
    assert.equal(await page.locator('.sidebar').isVisible(), true, 'toolbar-opened sidebar should stay open after the startup grace period')
    const sidebarRight = await page.locator('.sidebar').evaluate((node) => node.getBoundingClientRect().right)
    const workbenchLeft = await page.locator('.workbench').evaluate((node) => node.getBoundingClientRect().left)
    assert.equal(workbenchLeft, sidebarRight, 'toolbar-opened sidebar should reserve space in the workbench')
    await page.locator('.sidebar').getByRole('button', { name: /Hide sidebar/ }).click()
    await page.locator('.sidebar').waitFor({ state: 'hidden' })
    const inspectorToggle = page.getByLabel('Toggle inspector')
    await inspectorToggle.click()
    await page.locator('.inspector').waitFor()
    await inspectorToggle.click()
    await page.locator('.inspector').waitFor({ state: 'hidden' })
  } finally {
    await page.close()
  }
  console.log('Tauri toolbar keeps the sidebar open after startup and toggles the inspector')
}

async function verifySidebarPersistence(browser, catalog) {
  const plugins = catalog.map((entry) => ({
    ...entry,
    installed: entry.id === 'omp',
    enabled: entry.id === 'omp',
    ready: entry.id === 'omp',
  }))
  const context = await browser.newContext()
  const page = await openScenario(context, plugins, undefined, false, {}, null)
  const sidebar = page.locator('.sidebar')
  const preference = () => page.evaluate(() => window.localStorage.getItem('aio.sidebar-pinned.v1'))
  const reload = async () => {
    await page.reload()
    await page.locator('.app-shell[data-ready="true"]').waitFor()
  }
  try {
    await sidebar.waitFor()
    await page.mouse.move(640, 400)
    await page.waitForTimeout(4200)
    assert.equal(await sidebar.isVisible(), true, 'fresh installs should start with the project sidebar expanded')

    await sidebar.getByRole('button', { name: /Hide sidebar/ }).click()
    await sidebar.waitFor({ state: 'hidden' })
    assert.equal(await preference(), 'false', 'collapsing the sidebar should persist the closed preference')
    await reload()
    await sidebar.waitFor({ state: 'hidden' })

    await page.getByRole('button', { name: /Show sidebar/ }).click()
    await sidebar.waitFor()
    assert.equal(await preference(), 'true', 'expanding the sidebar should persist the open preference')
    await reload()
    await sidebar.waitFor()
    await page.mouse.move(640, 400)
    await page.waitForTimeout(4200)
    assert.equal(await sidebar.isVisible(), true, 'the saved open preference should survive reload and remain expanded')
  } finally {
    await page.close()
    await context.close()
  }
  console.log('Project sidebar defaults open and restores the last explicit open or closed preference')
}

async function chooseHeadless(container, id, role) {
  const names = { omp: 'OMP', claude: 'Claude Code', codex: 'Codex' }
  const menu = container.getByTestId(role === 'bot' ? 'headless-new-bot' : 'headless-new-runtime')
  await menu.getByRole('button').click()
  await menu.getByRole('menuitemradio', { name: names[id] + (role === 'bot' ? ' Bot' : ''), exact: true }).click()
}

async function chooseTerminalBot(container, name) {
  const menu = container.getByTestId('bot-selector')
  await menu.getByRole('button').click()
  await menu.getByRole('menuitemradio', { name, exact: true }).click()
}

async function verifyRightClickPaste(browser, catalog) {
  const plugins = catalog.map((plugin) => ({ ...plugin, installed: true, enabled: true, ready: true }))
  const page = await openScenario(browser, plugins, undefined, false)
  const text = '粘贴内容\nsecond line'
  const left = page.locator('[data-workspace-pane="terminal"]')
  const right = page.locator('[data-workspace-pane="headless"]')

  try {
    await page.evaluate((clipboardText) => {
      window.__aioPasteFixture = clipboardText
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
        // xterm probes navigator.clipboard while mounting, so only the read call rejects.
        writeText: async () => undefined,
        readText: async () => { throw new Error('Web clipboard permission requested') },
      } })
    }, text)

    await left.getByRole('button', { name: 'Select terminal agent', exact: true }).click()
    await left.getByRole('menuitemradio', { name: 'OMP', exact: true }).click()
    await left.locator('.terminal-tab.is-active .is-connected').waitFor()
    await page.waitForFunction(() => !navigator.userActivation.isActive)
    await left.locator('.terminal-surface:not([hidden])').click({ button: 'right' })
    await page.locator('.terminal-context-menu').getByRole('menuitem', { name: /Paste|粘贴/ }).click()
    await page.waitForFunction(() => window.__aioPasteGestureActive === true)
    await page.waitForFunction((expected) => window.__AIO_PLUGIN_TEST__.calls.some(({ channel, args }) =>
      channel === 'terminal:input' && args[0] === 'layout-terminal' && args[1] === expected), text.replaceAll('\n', '\r'))

    await chooseHeadless(right, 'codex', 'bot')
    for (const input of [left.getByTestId('terminal-workspace-draft'), right.locator('[data-testid="headless-bot-input"]:visible')]) {
      await input.fill('before replace after')
      await input.evaluate((element) => element.setSelectionRange(7, 14))
      await input.click({ button: 'right' })
      assert.equal(await input.inputValue(), 'before ' + text + ' after')
      assert.equal(await input.evaluate((element) => element.selectionStart), ('before ' + text).length)
      await input.press('End')
      await input.press('!')
      assert.equal(await input.inputValue(), 'before ' + text + ' after!')
    }

    const submitted = await page.evaluate(() => window.__AIO_PLUGIN_TEST__.calls.some(({ channel }) =>
      channel === 'terminal:submit-task' || channel === 'headless:start'))
    assert.equal(submitted, false, 'Mouse paste must preserve the drafts without submitting')
    console.log('Right-click paste verified in PTY, terminal composer and Bot composer')
  } finally { await page.close() }
}

async function verifyHeadlessImages(browser, catalog) {
  const plugins = catalog.map((entry) => ({ ...entry, installed: true, enabled: true, ready: true }))
  const page = await openScenario(browser, plugins, undefined, false)
  try {
    const input = page.locator('[data-testid="headless-bot-input"]:visible')
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/Wv0AAAAASUVORK5CYII='
    await input.evaluate((editor, data) => {
      const clipboardData = new DataTransfer()
      const bytes = Uint8Array.from(atob(data), (character) => character.charCodeAt(0))
      clipboardData.items.add(new File([bytes], 'clipboard.png', { type: 'image/png' }))
      editor.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
    }, png)
    const image = page.getByRole('img', { name: 'clipboard.png', exact: true })
    await image.waitFor()
    assert.match(await image.getAttribute('src'), /^blob:/)
    assert(await page.getByRole('button', { name: 'Remove clipboard.png', exact: true }).isEnabled())
    await input.press('Enter')
    await page.waitForFunction(() => window.__AIO_PLUGIN_TEST__.calls.some(({ channel }) => channel === 'headless:start'))
    const sent = await page.evaluate(() => window.__AIO_PLUGIN_TEST__.calls.find(({ channel }) => channel === 'headless:start').args[0])
    assert.deepEqual(sent.images, [{ type: 'image', mimeType: 'image/png', data: png }])
    await page.getByRole('button', { name: 'Remove clipboard.png', exact: true }).waitFor({ state: 'detached' })
  } finally { await page.close() }
  console.log('Pasted clipboard image previews and reaches the Tauri message payload')
}

async function verifyFileTreeActions(browser, catalog) {
  const page = await openScenario(browser, catalog, undefined, true, {}, 'false', {
    'C:\\fixtures\\first': [
      { path: 'src', type: 'directory' },
      { path: 'tests', type: 'directory' },
      { path: 'README.md', type: 'file' },
    ],
    'C:\\fixtures\\first/tests': [
      { path: 'tests/nested', type: 'directory' },
    ],
    'C:\\fixtures\\first/tests/nested': [
      { path: 'tests/nested/deeper', type: 'directory' },
    ],
  })
  try {
    await page.locator('#workbench-files-button').click()
    const tree = page.locator('#inspector-panel-files .file-tree')
    await tree.locator('.tree-root').waitFor()

    const rootRow = tree.locator('.file-tree__root-row')
    const rootAction = rootRow.locator('.file-tree__open-folder')
    await page.mouse.move(0, 0)
    assert.equal(await rootAction.evaluate((element) => getComputedStyle(element).visibility), 'hidden')
    await rootRow.hover()
    assert.equal(await rootAction.evaluate((element) => getComputedStyle(element).visibility), 'visible')
    assert.equal(await rootAction.evaluate((element) => getComputedStyle(element).opacity), '1')
    await rootAction.click()
    await page.waitForFunction(() => window.__AIO_PLUGIN_TEST__.calls.some((call) => call.channel === 'app:reveal-path'))
    const rootReveal = await page.evaluate(() => window.__AIO_PLUGIN_TEST__.calls.find((call) => call.channel === 'app:reveal-path').args)
    assert.deepEqual(rootReveal, ['C:\\fixtures\\first'])
    await page.mouse.move(0, 0)
    assert.equal(await rootAction.evaluate((element) => getComputedStyle(element).visibility), 'hidden')

    const testsRow = tree.locator('.file-tree__row').filter({ hasText: 'tests' })
    const testsAction = testsRow.locator('.file-tree__open-folder')
    assert.equal(await testsAction.count(), 1)
    await testsRow.hover()
    assert.equal(await testsAction.evaluate((element) => getComputedStyle(element).visibility), 'visible')
    assert.equal(await rootAction.evaluate((element) => getComputedStyle(element).visibility), 'hidden')
    await testsAction.click()
    await page.waitForFunction(() => window.__AIO_PLUGIN_TEST__.calls.filter((call) => call.channel === 'app:reveal-path').length === 2)
    const directoryReveal = await page.evaluate(() => window.__AIO_PLUGIN_TEST__.calls.filter((call) => call.channel === 'app:reveal-path').at(-1).args)
    assert.deepEqual(directoryReveal, ['C:\\fixtures\\first/tests'])
    const readme = tree.locator('.file-tree__item.is-file').filter({ hasText: 'README.md' })
    assert.equal(await readme.count(), 1)
    assert.equal(await tree.locator('.file-tree__row').filter({ hasText: 'README.md' }).count(), 0)
    assert.equal(await readme.locator('.file-tree__open-folder').count(), 0)

    await testsRow.hover()
    await testsAction.click({ button: 'right' })
    const contextMenu = page.locator('.file-tree-context-menu')
    await contextMenu.waitFor()
    assert.equal(await contextMenu.getByTestId('copy-path-menu-item').count(), 1)
    await page.keyboard.press('Escape')
    await contextMenu.waitFor({ state: 'detached' })

    await testsRow.locator('.file-tree__item').click()
    const nestedRow = tree.locator('.file-tree__row').filter({ hasText: 'nested' })
    await nestedRow.waitFor()
    await nestedRow.locator('.file-tree__item').click()
    const deeperRow = tree.locator('.file-tree__row').filter({ hasText: 'deeper' })
    await deeperRow.waitFor()
    await page.evaluate(() => {
      const left = document.querySelector('.files-panel__left')
      left.style.width = '120px'
      left.style.flex = '0 0 120px'
    })
    await page.waitForFunction(() => Math.abs(document.querySelector('.files-panel__left').getBoundingClientRect().width - 120) < 1)
    const deeperItem = deeperRow.locator('.file-tree__item')
    assert.equal(await deeperItem.evaluate((element) => getComputedStyle(element).paddingRight), '7px')
    assert.equal(await deeperItem.evaluate((element) => getComputedStyle(element).paddingLeft), '26px')
    assert((await deeperRow.locator('.file-tree__name').evaluate((element) => element.getBoundingClientRect().width)) > 15)
  } finally {
    await page.close()
  }
  console.log('File tree root and directory rows reveal their folders from hover actions only')
}

async function verifyTerminalEditMode(browser, catalog) {
  const plugins = catalog.map((entry) => ({ ...entry, installed: true, enabled: true, ready: true }))
  for (const isGit of [true, false]) {
    const page = await openScenario(browser, plugins, undefined, false, { showFileChangesPopup: isGit })
    try {
      await page.getByTestId('inspector-hover-trigger').click()
      const inspector = page.locator('.inspector')
      await inspector.getByRole('region', { name: 'Browser', exact: true }).waitFor()
      assert.equal(await inspector.getByRole('tab', { name: /^(Summary|Changes)$/ }).count(), 0)
      assert.equal(await inspector.locator('.summary-panel, .changes-panel').count(), 0)
      await inspector.locator('.inspector__tabs button').click()
      const files = page.locator('#workbench-files-button')
      await files.click()
      const headings = [
        page.locator('.sidebar-rail'),
        page.getByTestId('file-tree-toggle'),
        page.locator('.headless-bot-workspace__composer:visible'),
        page.getByTestId('terminal-workspace-input'),
      ]
      await page.mouse.move(700, 220)
      const shades = await Promise.all(headings.map((heading) => heading.evaluate((element) =>
        getComputedStyle(element).backgroundColor)))
      assert.deepEqual(shades, ['rgb(16, 16, 18)', 'rgb(16, 16, 18)', 'rgb(22, 22, 24)', 'rgb(22, 22, 24)'])
      const fg = await page.getByTestId('terminal-workspace-draft').evaluate((node) => getComputedStyle(node).color)
      assert.equal(fg, 'rgb(227, 228, 231)')
      await files.click()
      const terminal = page.locator('[data-workspace-pane="terminal"]')
      const prompt = terminal.getByTestId('terminal-workspace-draft')
      const send = terminal.getByRole('button', { name: 'Send to terminal' })
      const calls = (channel) => page.evaluate((channel) => window.__AIO_PLUGIN_TEST__.calls.filter((call) => call.channel === channel), channel)
      const checkbox = terminal.getByRole('checkbox', { name: 'Edit in worktree' })
      await terminal.getByRole('button', { name: 'Select terminal agent' }).click()
      await terminal.getByRole('menuitemradio', { name: 'Claude Code' }).click()
      assert.equal((await calls('projects:create-agent-worktree')).length, 0)
      assert.equal((await calls('terminal:create')).length, 0)
      await prompt.fill('Update the example')
      if (isGit) {
        await checkbox.waitFor()
        assert.equal(await checkbox.isChecked(), false)
        assert(await send.isEnabled())
        await checkbox.check()
      } else {
        await checkbox.waitFor({ state: 'detached' })
      }
      await send.click()
      await page.waitForFunction(() => window.__AIO_PLUGIN_TEST__.calls.some((call) => call.channel === 'terminal:submit-task'))
      await prompt.waitFor()
      const worktrees = await calls('projects:create-agent-worktree')
      const terminals = await calls('terminal:create')
      assert.equal(worktrees.length, isGit ? 1 : 0)
      assert.equal(terminals.length, 1)
      const cwd = terminals[0].args[0].cwd
      const source = await page.evaluate(() => window.__AIO_PLUGIN_TEST__.projects[0].primaryFolder)
      assert.equal(cwd === source, !isGit)
      await prompt.fill('Continue the same task')
      await send.click()
      await page.waitForFunction(() => window.__AIO_PLUGIN_TEST__.calls.filter((call) => call.channel === 'terminal:submit-task').length === 2)
      assert.equal((await calls('projects:create-agent-worktree')).length, isGit ? 1 : 0)
      assert.equal((await calls('terminal:create')).length, 1)
      await page.getByTestId('toolbar-new-terminal').click()
      await page.waitForFunction(() => window.__AIO_PLUGIN_TEST__.calls.filter((call) => call.channel === 'terminal:create').length === 2)
      await terminal.getByRole('button', { name: 'New terminal', exact: true }).click()
      await page.waitForFunction(() => window.__AIO_PLUGIN_TEST__.calls.filter((call) => call.channel === 'terminal:create').length === 3)
      assert.equal((await calls('projects:create-agent-worktree')).length, isGit ? 1 : 0)
      for (const { args: [launch] } of (await calls('terminal:create')).slice(1)) {
        assert.equal(launch.cwd, source)
        assert.equal(launch.agent, undefined)
      }
      if (isGit) {
        await checkbox.uncheck()
        await prompt.fill('Continue in the project folder')
        await send.click()
        await page.waitForFunction(() => window.__AIO_PLUGIN_TEST__.calls.filter((call) => call.channel === 'terminal:submit-task').length === 3)
        assert.equal((await calls('projects:create-agent-worktree')).length, 1)
        assert.equal((await calls('terminal:create')).at(-1).args[0].cwd, source)
      }
      if (!isGit) {
        const bot = page.locator('[data-workspace-pane="headless"]')
        const input = bot.locator('[data-testid="headless-bot-input"]:visible')
        await input.fill('Fixture streaming read the project')
        await input.press('Enter')
        await page.waitForFunction(() => Object.values(window.__AIO_PLUGIN_TEST__.jobs).some((job) => job.status === 'running'))
        const userMessage = bot.locator('.headless-bot-message.is-user:visible').first()
        const userActions = userMessage.locator('.headless-message-actions')
        await page.mouse.move(0, 0)
        assert.equal(await userActions.evaluate((element) => getComputedStyle(element).opacity), '0')
        await userMessage.locator('p').hover()
        assert.equal(await userActions.evaluate((element) => getComputedStyle(element).opacity), '1')
        assert.equal(await userActions.getByRole('button', { name: 'Edit message' }).count(), 1)
        await page.evaluate(() => {
          const state = window.__AIO_PLUGIN_TEST__
          const job = Object.values(state.jobs).find(({ status }) => status === 'running')
          job.text = 'Fixture reply typography. [Open HTML](./report.html) [Read Markdown](./README.md) [Jump to code](file:///C:/fixtures/first/src/main.c#L2C3)'
          for (const { listener } of state.listeners) {
            listener({ payload: { event: 'headless:event', payload: job } })
          }
        })
        const replyStyle = await bot.locator('.headless-bot-message.is-assistant > .prose:visible').first().evaluate((element) => {
          const style = getComputedStyle(element)
          return { fontFamily: style.fontFamily, fontSize: style.fontSize, lineHeight: style.lineHeight }
        })
        assert.match(replyStyle.fontFamily, /OpenAI Sans.*Segoe UI/)
        assert.equal(replyStyle.fontSize, '15px')
        assert.equal(replyStyle.lineHeight, '24.75px')
        await bot.getByRole('button', { name: 'Open HTML' }).click()
        assert.deepEqual((await calls('projects:preview-html')).at(-1).args, [source + '\\report.html'])
        await bot.getByRole('button', { name: 'Read Markdown' }).click()
        const viewer = page.getByTestId('read-only-code-viewer')
        await viewer.locator('.code-viewer__source').waitFor()
        assert.deepEqual((await calls('projects:open-code-file')).at(-1).args, [source, source + '\\README.md'])
        await bot.getByRole('button', { name: 'Jump to code' }).click()
        await viewer.locator('.code-viewer__line[aria-current="true"]').waitFor()
        assert.equal(await viewer.locator('.code-viewer__line[aria-current="true"] > span').textContent(), '2')
        assert.deepEqual((await calls('projects:open-code-file')).at(-1).args, [source, source + '\\src\\main.c'])
        await bot.getByTestId('headless-new-runtime').locator('button:visible').first().click()
        await bot.getByRole('menuitemradio', { name: 'Claude Code', exact: true }).click()
        await bot.getByRole('tab', { name: 'Claude Code 1' }).waitFor()
        await bot.getByTestId('headless-new-bot').locator('button:visible').first().click()
        await bot.getByRole('menuitemradio', { name: 'Claude Code Bot', exact: true }).click()
        await bot.getByRole('tab', { name: 'Claude Code Bot 1' }).waitFor()
        await input.fill('Fixture streaming review the example independently')
        await input.press('Enter')
        await page.waitForFunction(() => window.__AIO_PLUGIN_TEST__.calls.filter((call) => call.channel === 'headless:start').length === 2)
        assert((await calls('headless:start')).every(({ args }) => args[0].cwd === source))
        assert.equal((await calls('projects:create-agent-worktree')).length, 0)
        assert.equal(await page.evaluate(() => Object.values(window.__AIO_PLUGIN_TEST__.jobs).filter((job) => job.status === 'running').length), 2)
      }
    } finally { await page.close() }
  }
  console.log('Terminal edit-mode creation, session reuse, and non-Git terminal/Bot submission verified')
}

async function verifyDualWorkspaces(browser, catalog) {
  const plugins = catalog.map((entry) => ({ ...entry, installed: true, enabled: true, ready: true }))
  const page = await openScenario(browser, plugins, undefined, false, { showFileChangesPopup: true })
  const left = page.locator('[data-workspace-pane="terminal"]')
  const right = page.locator('[data-workspace-pane="headless"]')
  const leftInput = left.getByTestId('terminal-workspace-draft')
  const assertDraftFocus = async (input) => {
    await input.click()
    const state = await input.evaluate((element) => ({
      focused: document.activeElement === element,
      outline: getComputedStyle(element).outlineStyle,
    }))
    assert.deepEqual(state, { focused: true, outline: 'none' })
  }
  const assertBottomDock = async (pane, selector) => {
    const dock = pane.locator(selector)
    await dock.waitFor()
    const [paneBox, dockBox] = await Promise.all([pane.boundingBox(), dock.boundingBox()])
    assert(paneBox && dockBox, `Expected visible dock ${selector}`)
    const bottomGap = paneBox.y + paneBox.height - dockBox.y - dockBox.height
    assert(bottomGap >= 0 && bottomGap <= 24, `Expected ${selector} at pane bottom, got ${bottomGap}px gap`)
  }
  const terminalCount = () => page.evaluate(() => window.__AIO_PLUGIN_TEST__.calls.filter(({ channel }) => channel === 'terminal:create').length)
  const waitForCall = async (channel, expected) => {
    try {
      await page.waitForFunction(({ channel, expected }) => window.__AIO_PLUGIN_TEST__.calls.some((call) =>
        call.channel === channel && Object.entries(expected).every(([key, value]) => call.args[0]?.[key] === value)), { channel, expected })
    } catch (error) {
      const evidence = await page.evaluate(() => ({
        calls: window.__AIO_PLUGIN_TEST__.calls,
        text: document.body.innerText.slice(-1000),
        terminalResources: performance.getEntriesByType('resource').map((entry) => entry.name).filter((name) => name.includes('TerminalDrawer')),
      }))
      throw new Error(`Missing ${channel} ${JSON.stringify(expected)} after ${JSON.stringify({ calls: evidence.calls.slice(-12), text: evidence.text })}`, { cause: error })
    }
  }
  try {
    await page.getByTestId('dual-workspace').waitFor()
    const [terminalBox, headlessBox] = await Promise.all([left.boundingBox(), right.boundingBox()])
    assert(terminalBox && headlessBox && headlessBox.x < terminalBox.x, 'The Bot workspace should be to the left of the terminal workspace')
    const card = page.locator('.title-toolbar__notice .changes-card')
    await card.waitFor()
    const [cardBox, bodyBox] = await Promise.all([card.boundingBox(), right.locator('.headless-bot-workspace__messages:visible').boundingBox()])
    assert(cardBox && bodyBox && cardBox.y + cardBox.height <= bodyBox.y, 'Changes notice belongs above the conversation')
    await card.getByRole('button', { name: 'Dismiss file changes' }).click()
    assert.equal(await card.count(), 0)
    await assertBottomDock(left, '.terminal-workspace-input')
    await assertBottomDock(right, '.headless-bot-workspace__composer:visible')
    assert.equal(await right.getByRole('tab').count(), 0)
    assert.equal(await right.locator('.headless-bot-workspace__empty, .composer__controls').count(), 0)
    const scheduler = page.locator('.sidebar-rail').getByTestId('workbench-scheduled-task')
    const centerX = ({ x, width }) => x + width / 2
    const [clockBox, clockIcon, railButton] = await Promise.all([
      scheduler.boundingBox(), scheduler.locator('svg').boundingBox(), page.getByTestId('sidebar-hover-trigger').boundingBox(),
    ])
    assert(clockBox && clockIcon && railButton)
    assert.equal(clockBox.width, railButton.width)
    assert.equal(clockBox.height, railButton.height)
    assert(Math.abs(centerX(clockIcon) - centerX(railButton)) < 1, 'Clock icon must align with the other rail buttons')
    await scheduler.click()
    const schedulerPanel = page.getByRole('dialog', { name: 'Scheduled task', exact: true })
    await schedulerPanel.waitFor()
    assert.equal(await schedulerPanel.locator('textarea').count(), 1)
    assert.equal(await schedulerPanel.locator('button[type="submit"]').isDisabled(), true)
    await schedulerPanel.locator('textarea').press('Escape')
    await schedulerPanel.waitFor({ state: 'hidden' })
    assert.equal(await right.locator('.long-run-panel__trigger').count(), 0)
    const reveal = page.getByTestId('sidebar-hover-trigger')
    await reveal.hover()
    const projectPane = page.locator('.auto-hide-panel--sidebar')
    await projectPane.waitFor()
    const [triggerBox, paneBox] = await Promise.all([reveal.boundingBox(), projectPane.boundingBox()])
    assert(triggerBox && paneBox)
    await page.mouse.move(paneBox.x + paneBox.width / 2, triggerBox.y + triggerBox.height / 2, { steps: 12 })
    await page.waitForTimeout(160)
    assert.equal(await reveal.getAttribute('aria-expanded'), 'true', 'Moving horizontally into the panel must keep it open')
    await page.mouse.move(headlessBox.x + headlessBox.width / 2, headlessBox.y + headlessBox.height / 2)
    await page.waitForFunction(() => document.querySelector('[data-testid="sidebar-hover-trigger"]')?.getAttribute('aria-expanded') === 'false')
    assert.equal(await right.getByTestId('headless-bot-input').isEnabled(), true)
    assert.equal(await right.getByTestId('headless-new-runtime').locator('.menu-select__value').textContent(), 'OMP')
    await chooseHeadless(right, 'omp')
    const defaultOmpInput = right.getByTestId('headless-bot-input')
    const [tabsBox, transcriptBox, inputDockBox, terminalComposerBox] = await Promise.all([
      right.locator('.headless-workspace-tabs__bar').boundingBox(),
      right.locator('.headless-bot-workspace__messages:visible').boundingBox(),
      right.locator('.headless-bot-workspace__composer:visible').boundingBox(),
      left.locator('.terminal-workspace-input').boundingBox(),
    ])
    assert(tabsBox && transcriptBox && inputDockBox && terminalComposerBox)
    assert.equal(inputDockBox.height, terminalComposerBox.height)
    assert.equal(inputDockBox.y, terminalComposerBox.y)
    assert(transcriptBox.y + transcriptBox.height <= tabsBox.y + 1)
    assert(tabsBox.y + tabsBox.height <= inputDockBox.y + 1, 'Session tabs belong immediately above the input')
    const footer = right.locator('.headless-bot-workspace__composer footer:visible')
    for (const menu of ['headless-new-runtime', 'headless-new-bot']) {
      await footer.getByTestId(menu).waitFor()
      assert.equal(await right.locator('.headless-workspace-tabs__bar').getByTestId(menu).count(), 0)
    }
    await assertDraftFocus(defaultOmpInput)
    await defaultOmpInput.fill('Reply in the default OMP tab')
    await defaultOmpInput.press('Enter')
    await waitForCall('headless:start', { pluginId: 'omp', prompt: 'Reply in the default OMP tab' })
    await assertDraftFocus(leftInput)
    await leftInput.press('Tab')
    assert.equal(await left.getByRole('button', { name: 'Select terminal agent', exact: true })
      .evaluate((element) => document.activeElement === element && element.matches(':focus-visible')), true)
    for (const plugin of plugins) {
      await page.evaluate(() => {
        window.__AIO_PLUGIN_TEST__.holdTerminalLaunch = true
        window.__AIO_PLUGIN_TEST__.releaseTerminalLaunch = undefined
      })
      const edit = left.getByRole('checkbox', { name: 'Edit in worktree' })
      if (!await edit.isChecked()) await edit.check()
      await left.getByRole('button', { name: 'Select terminal agent', exact: true }).click()
      await left.getByRole('menuitemradio', { name: plugin.name, exact: true }).click()
      const sequence = plugins.indexOf(plugin) + 1
      await left.getByRole('tab', { name: new RegExp(`${plugin.name} ${sequence}`) }).waitFor()
      await page.waitForFunction(() => typeof window.__AIO_PLUGIN_TEST__.releaseTerminalLaunch === 'function')
      assert.equal(await terminalCount(), sequence, 'Selecting the CLI must launch before any text is entered')
      const prompt = 'Send while startup is pending: ' + plugin.id
      await leftInput.fill(prompt)
      await leftInput.press('Enter')
      await page.waitForFunction(() => typeof window.__AIO_PLUGIN_TEST__.releaseTerminalLaunch === 'function')
      assert.equal(await leftInput.isDisabled(), true, 'The first prompt must wait for the PTY')
      await page.evaluate(() => {
        const state = window.__AIO_PLUGIN_TEST__
        state.holdTerminalLaunch = false
        state.releaseTerminalLaunch()
      })
      await page.waitForFunction(({ id, prompt }) => window.__AIO_PLUGIN_TEST__.calls.some(({ channel, args }) =>
        channel === 'terminal:submit-task' && args[0] === id && args[1] === prompt),
      { id: sequence === 1 ? 'layout-terminal' : 'layout-terminal-' + sequence, prompt })
      await page.waitForFunction(() => document.querySelector('[data-testid="terminal-workspace-draft"]').value === '')
      assert.equal(await terminalCount(), sequence, 'Selecting and sending should share the same launch')
    }
    const cliPicker = left.getByRole('button', { name: 'Select terminal agent', exact: true })
    let sendSequence = 0
    const clickTerminalAndSend = async (tabName, agentName, terminalId, bot = false) => {
      await left.getByRole('tab', { name: tabName }).click()
      assert.equal(await cliPicker.locator('.menu-select__value').textContent(), agentName)
      assert.equal(await left.getByTestId('bot-selector').locator('.menu-select__value').textContent(), bot ? agentName + ' Bot' : 'No Bot')
      const text = 'Send to selected tab: ' + terminalId + ' ' + ++sendSequence
      const before = await terminalCount()
      await leftInput.fill(text)
      await leftInput.press('Enter')
      await page.waitForFunction(({ terminalId, text }) => window.__AIO_PLUGIN_TEST__.calls.some(({ channel, args }) =>
        channel === 'terminal:submit-task' && args[0] === terminalId && args[1] === text), { terminalId, text })
      assert.equal(await terminalCount(), before, 'Sending from a selected tab must reuse its terminal')
    }
    await clickTerminalAndSend(/Claude Code 2/, 'Claude Code', 'layout-terminal-2')
    const editInWorktree = left.getByRole('checkbox', { name: 'Edit in worktree' })
    await editInWorktree.uncheck()
    await clickTerminalAndSend(/OMP 1/, 'OMP', 'layout-terminal')
    assert.equal(await editInWorktree.isChecked(), false)
    const surfacePrompt = 'Send after clicking inside OMP'
    await leftInput.fill(surfacePrompt)
    await left.locator('.terminal-surface:not([hidden])').click()
    assert.equal(await cliPicker.locator('.menu-select__value').textContent(), 'OMP')
    assert.match(await leftInput.getAttribute('placeholder'), /OMP/)
    const beforeSurfaceSend = await terminalCount()
    assert.equal(await leftInput.inputValue(), surfacePrompt)
    await leftInput.press('Enter')
    await page.waitForFunction((text) => window.__AIO_PLUGIN_TEST__.calls.some(({ channel, args }) =>
      channel === 'terminal:submit-task' && args[0] === 'layout-terminal' && args[1] === text), surfacePrompt)
    assert.equal(await terminalCount(), beforeSurfaceSend)
    await editInWorktree.check()
    await clickTerminalAndSend(/Codex 3/, 'Codex', 'layout-terminal-3')
    if (terminalTargetOnly) {
      console.log('Terminal tab and surface clicks synchronize the CLI and submit to the selected terminal ID')
      return
    }
    await left.locator('.terminal-tab.is-active .terminal-tab__close').click()
    assert.match(await left.getByRole('tab', { selected: true }).textContent(), /Claude Code 2/)
    assert.equal(await cliPicker.locator('.menu-select__value').textContent(), 'Claude Code')

    for (const plugin of plugins) {
      const before = await terminalCount()
      for (let index = 0; index < 3; index++) {
        await cliPicker.click()
        await left.getByRole('menuitemradio', { name: plugin.name, exact: true }).click()
        assert.equal(await terminalCount(), before + index)
        const prompt = 'Open independent editing session: ' + plugin.id + ' ' + index
        await leftInput.fill(prompt)
        await leftInput.press('Enter')
        await page.waitForFunction(({ prompt }) => window.__AIO_PLUGIN_TEST__.calls.some(({ channel, args }) =>
          channel === 'terminal:submit-task' && args[1] === prompt), { prompt })
      }
      assert.equal(await terminalCount(), before + 3)
    }

    for (const plugin of plugins) {
      await chooseTerminalBot(left, plugin.name + ' Bot')
      const prompt = 'Start editing with ' + plugin.id + ' Bot'
      await leftInput.fill(prompt)
      await leftInput.press('Enter')
      await page.waitForFunction((prompt) => window.__AIO_PLUGIN_TEST__.calls.some(({ channel, args }) =>
        channel === 'terminal:submit-task' && args[1] === prompt), prompt)
    }
    const launches = await terminalCount()
    await left.getByRole('tab', { name: /Codex_Bot/ }).locator('.terminal-live-dot.is-connected').waitFor()
    assert.equal(await left.locator('.terminal-drawer:visible .terminal-actions button').count(), 1)
    await leftInput.fill('Left Codex Bot command')
    await left.getByRole('button', { name: 'Send to terminal', exact: true }).click()
    await page.waitForFunction((id) => window.__AIO_PLUGIN_TEST__.calls.some(({ channel, args }) =>
      channel === 'terminal:submit-task' && args[0] === id && args[1] === 'Left Codex Bot command'), 'layout-terminal-' + launches)
    await clickTerminalAndSend(/Claude Code 2/, 'Claude Code', 'layout-terminal-2')
    await clickTerminalAndSend(/Codex_Bot/, 'Codex', 'layout-terminal-' + launches, true)
    const firstBotTab = await left.getByRole('tab', { selected: true }).getAttribute('aria-label')
    await chooseTerminalBot(left, 'Codex Bot')
    await leftInput.fill('Start a second independent Codex Bot')
    await leftInput.press('Enter')
    await left.getByRole('tab', { name: /Codex_Bot/ }).nth(1).locator('.is-connected').waitFor()
    const secondBotTab = await left.getByRole('tab', { selected: true }).getAttribute('aria-label')
    assert.notEqual(firstBotTab, secondBotTab, 'Choosing the same Bot again opens a new terminal tab')
    assert.equal(await terminalCount(), launches + 1)
    await clickTerminalAndSend(secondBotTab, 'Codex', 'layout-terminal-' + (launches + 1), true)
    await clickTerminalAndSend(firstBotTab, 'Codex', 'layout-terminal-' + launches, true)
    const worktreesBeforeNoBot = await page.evaluate(() => window.__AIO_PLUGIN_TEST__.agentWorktrees.length)
    await chooseTerminalBot(left, 'No Bot')
    await left.getByRole('tab', { selected: true, name: /^Codex [0-9]+$/ }).locator('.is-connected').waitFor()
    assert.equal(await left.getByTestId('bot-selector').locator('.menu-select__value').textContent(), 'No Bot')
    assert.equal(await left.getByRole('tab', { name: /Codex_Bot/ }).count(), 2)
    assert.equal(await page.evaluate(() => window.__AIO_PLUGIN_TEST__.agentWorktrees.length), worktreesBeforeNoBot,
      'Selecting No Bot must not create a worktree')
    const terminalLaunches = await page.evaluate(() => window.__AIO_PLUGIN_TEST__.calls
      .filter(({ channel, args }) => channel === 'terminal:create' && args[0]?.agent)
      .map(({ args }) => args[0]))
    assert.equal(new Set(terminalLaunches.map(({ cwd }) => cwd)).size, terminalLaunches.length,
      'Every terminal menu launch must use a distinct worktree')
    assert.equal(new Set(terminalLaunches.map(({ projectId }) => projectId)).size, terminalLaunches.length,
      'Every terminal menu launch must use a distinct authorized project')
    assert(terminalLaunches.every(({ cwd }) => cwd.includes('\\.aio-worktrees\\session-')))
    await leftInput.fill('Independent left draft')
    const terminalCountBeforeHeadless = await terminalCount()

    const rightTabs = right.getByTestId('headless-workspace-tabs')
    const rightInput = right.locator('[data-testid="headless-bot-input"]:visible')
    const currentTab = right.getByRole('tab', { selected: true })
    const openTab = async (id, role) => {
      await chooseHeadless(rightTabs, id, role)
      await rightInput.waitFor()
      return currentTab.getAttribute('aria-label')
    }
    const assertRightSelection = async (name, bot = false) => {
      const composer = right.locator('.headless-bot-workspace__composer:visible')
      assert.equal(await composer.getByTestId('headless-new-runtime').locator('.menu-select__value').textContent(), name)
      assert.equal(await composer.getByTestId('headless-new-bot').locator('.menu-select__value').textContent(), bot ? name + ' Bot' : 'No Bot')
    }
    const selectTab = (name) => right.getByRole('tab', { name, exact: true }).click()
    const send = async (prompt) => {
      await rightInput.fill(prompt)
      await rightInput.press('Enter')
      await waitForCall('headless:start', { prompt })
    }
    const emit = (prompt, status, body) => page.evaluate(({ prompt, status, body }) => {
      const state = window.__AIO_PLUGIN_TEST__
      const job = Object.values(state.jobs).find((candidate) => candidate.status === 'running' && candidate.prompt === prompt)
      if (!job) throw new Error('No pending headless job: ' + prompt)
      job.status = status
      job.text = body
      for (const entry of state.listeners) entry.listener({ payload: { event: 'headless:event', payload: job } })
    }, { prompt, status, body })
    await assertBottomDock(left, '.terminal-workspace-input')
    await assertBottomDock(right, '.headless-bot-workspace__composer:visible')

    const names = new Map()
    for (const role of [undefined, 'bot']) for (const plugin of plugins) {
      const prompt = 'Fixture streaming ' + plugin.id + ' ' + (role ?? 'ordinary')
      names.set(prompt, await openTab(plugin.id, role))
      const [terminalBar, botBar, terminalTab, botTab] = await Promise.all([
        left.locator('.terminal-control-bar:visible').boundingBox(),
        right.locator('.headless-workspace-tabs__bar').boundingBox(),
        left.getByRole('tab', { selected: true }).boundingBox(),
        right.getByRole('tab', { selected: true }).boundingBox(),
      ])
      assert(terminalBar && botBar && Math.abs(terminalBar.y - botBar.y) < 1 && terminalBar.height === botBar.height,
        `Expected aligned workspace tab bars, got ${JSON.stringify({ terminalBar, botBar })}`)
      assert(terminalTab && botTab && terminalTab.height === botTab.height, 'Workspace tabs must have the same height')
      await assertRightSelection(plugin.name, role === 'bot')
      await assertDraftFocus(rightInput)
      await send(prompt)
      await waitForCall('headless:start', { pluginId: plugin.id, role, prompt })
    }
    const isolation = await page.evaluate(() => ({
      worktrees: structuredClone(window.__AIO_PLUGIN_TEST__.agentWorktrees),
      headlessStarts: window.__AIO_PLUGIN_TEST__.calls
        .filter(({ channel }) => channel === 'headless:start')
        .map(({ args }) => structuredClone(args[0])),
    }))
    assert.equal(new Set(isolation.worktrees.map(({ cwd }) => cwd)).size, isolation.worktrees.length,
      'Every menu-created agent session must own a distinct worktree')
    assert.equal(new Set(isolation.worktrees.map(({ branch }) => branch)).size, isolation.worktrees.length,
      'Every menu-created agent session must own a distinct branch')
    assert(isolation.worktrees.some(({ kind }) => kind === 'terminal'))
    assert(isolation.worktrees.some(({ kind }) => kind === 'headless'))
    assert(isolation.worktrees.every(({ ownerProjectId }) => ownerProjectId === 'project-one'),
      'Every isolated session must retain the visible owner project')
    assert(isolation.headlessStarts.every(({ cwd, projectId }) => isolation.worktrees.some((entry) =>
      entry.kind === 'headless' && entry.cwd === cwd && entry.projectId === projectId)),
    'Every headless turn must stay inside its tab worktree')
    await page.getByTestId('agent-worktree-list').click()
    const worktreeDialog = page.getByRole('dialog', { name: 'Session worktrees' })
    await worktreeDialog.waitFor()
    await worktreeDialog.getByText(isolation.worktrees[0].branch, { exact: true }).waitFor()
    assert.equal(await worktreeDialog.locator('li').count(), isolation.worktrees.length)
    await worktreeDialog.getByRole('button', { name: 'Close' }).click()
    const priorTabCount = await right.getByRole('tab').count()
    await page.evaluate(() => { window.__AIO_PLUGIN_TEST__.failNextWorktree = true })
    await right.getByTestId('headless-new-runtime').locator('button:visible').first().click()
    await right.getByRole('menuitemradio', { name: 'OMP', exact: true }).click()
    await page.waitForFunction(() => !window.__AIO_PLUGIN_TEST__.failNextWorktree)
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve())))
    assert.equal(await page.locator('.toast').filter({ hasText: /not a git repository/i }).count(), 0)
    await page.waitForFunction((count) => document.querySelectorAll('[data-workspace-pane="headless"] [role="tab"]').length === count + 1, priorTabCount)
    assert.equal(await page.evaluate(() => Object.values(window.__AIO_PLUGIN_TEST__.jobs).filter(({ status }) => status === 'running').length), 6)
    const omp = 'Fixture streaming omp ordinary'
    const claude = 'Fixture streaming claude ordinary'
    const codex = 'Fixture streaming codex ordinary'
    await emit(omp, 'running', 'OMP output while Claude has focus')
    await selectTab(names.get('Fixture streaming codex bot'))
    await assertRightSelection('Codex', true)
    await right.getByTestId('headless-new-bot').locator('button:visible').first().click()
    await right.getByRole('menuitemradio', { name: 'No Bot', exact: true }).click()
    assert.match(await currentTab.textContent(), /^Codex [0-9]+$/)
    await assertRightSelection('Codex')
    await selectTab(names.get(claude))
    await assertRightSelection('Claude Code')
    await emit(claude, 'running', 'Claude partial output')
    await right.getByText('Claude partial output', { exact: true }).waitFor()
    await emit(omp, 'completed', 'OMP completed in background')
    await selectTab(names.get(omp))
    await assertRightSelection('OMP')
    await right.getByText('OMP completed in background', { exact: true }).waitFor()
    assert.equal(await right.getByText('Claude partial output', { exact: true }).isVisible(), false)

    await selectTab(names.get(codex))
    await assertRightSelection('Codex')
    await rightInput.fill('Codex follow-up draft')
    const activeComposer = right.locator('.headless-bot-workspace__composer:visible')
    assert.equal(await activeComposer.getByRole('button', { name: /^(Send|Stop)$/ }).count(), 1)
    assert.equal(await activeComposer.getByRole('button', { name: 'Send', exact: true }).isEnabled(), true)
    await rightInput.press('Enter')
    assert.equal(await rightInput.inputValue(), '')
    const queuedMessages = right.getByRole('region', { name: 'Queued messages', exact: true })
    await queuedMessages.getByText('Queued messages · 1', { exact: true }).waitFor()
    await queuedMessages.getByRole('button', { name: 'Send queued message immediately: Codex follow-up draft' }).click()
    const [queueBox, composerBox] = await Promise.all([queuedMessages.boundingBox(), activeComposer.boundingBox()])
    assert(queueBox && composerBox && queueBox.y + queueBox.height <= composerBox.y)
    assert.equal(await activeComposer.getByRole('button', { name: /^(Send|Stop)$/ }).count(), 1)
    await activeComposer.getByRole('button', { name: 'Stop', exact: true }).waitFor()
    assert.equal(await page.evaluate(() => window.__AIO_PLUGIN_TEST__.calls.some(({ channel, args }) =>
      channel === 'headless:start' && args[0]?.prompt === 'Codex follow-up draft')), false)
    assert.equal(await page.evaluate(() => window.__AIO_PLUGIN_TEST__.calls.some(({ channel }) => channel === 'headless:cancel')), false)
    const secondCodex = await openTab('codex')
    assert.notEqual(secondCodex, names.get(codex))
    assert.equal(await rightInput.inputValue(), '')
    await send('Fixture second Codex')
    await emit(codex, 'completed', 'First Codex completed in background')
    await selectTab(names.get(codex))
    await right.getByText('First Codex completed in background', { exact: true }).waitFor()
    assert.equal(await rightInput.inputValue(), '')
    const resume = await page.evaluate((prompt) => Object.values(window.__AIO_PLUGIN_TEST__.jobs).find((job) => job.prompt === prompt).id, codex)
    await waitForCall('headless:start', { prompt: 'Codex follow-up draft', resume })
    await selectTab(secondCodex)
    await right.getByText('Fixture Bot reply: Fixture second Codex', { exact: true }).waitFor()
    assert.equal(await right.getByText('First Codex completed in background', { exact: true }).isVisible(), false)

    const contextual = 'Fixture streaming with supplemental context'
    await openTab('codex', 'bot')
    await send(contextual)
    await rightInput.fill('More context for the active Bot')
    await rightInput.press('Enter')
    await right.locator('.headless-bot-workspace__messages:visible').getByText('More context for the active Bot', { exact: true }).waitFor()
    await page.waitForFunction(() => window.__AIO_PLUGIN_TEST__.calls.some(({ channel, args }) =>
      channel === 'headless:offer-bot-input' && args[2] === 'More context for the active Bot'))
    assert.equal(await queuedMessages.count(), 0)
    assert.equal(await page.evaluate(() => window.__AIO_PLUGIN_TEST__.calls.some(({ channel, args }) =>
      channel === 'headless:cancel' || (channel === 'headless:start' && args[0]?.prompt === 'More context for the active Bot'))), false)
    await emit(contextual, 'completed', 'Original turn completed with supplemental context')
    await right.getByText('Original turn completed with supplemental context', { exact: true }).waitFor()
    assert.equal(await page.evaluate(() => window.__AIO_PLUGIN_TEST__.calls.some(({ channel, args }) =>
      channel === 'headless:steer' && args[1] === 'More context for the active Bot'
      || channel === 'headless:start' && args[0]?.prompt === 'More context for the active Bot')), false)

    const cmp = 'Fixture streaming claude bot'
    await selectTab(names.get(cmp))
    await right.getByTestId('headless-bot-cancel').click()
    await selectTab(names.get(claude))
    assert.equal(await right.getByTestId('headless-bot-cancel').isVisible(), true)
    await emit(claude, 'completed', 'Claude completed separately')
    await emit('Fixture streaming omp bot', 'completed', 'OMP Bot complete')
    await emit('Fixture streaming codex bot', 'completed', 'Codex Bot complete')
    await selectTab(names.get(cmp))
    await right.getByRole('button', { name: new RegExp('^Close ' + names.get(cmp)) }).click()
    assert.equal(await right.getByRole('tab', { name: names.get(cmp), exact: true }).count(), 0)

    const stable = await openTab('omp')
    await rightInput.fill('Independent right draft')
    await page.getByTestId('toggle-terminal-workspace').click()
    assert.equal(await leftInput.isVisible(), false)
    assert.equal(await rightInput.inputValue(), 'Independent right draft')
    await page.getByTestId('toggle-terminal-workspace').click()
    assert.equal(await leftInput.inputValue(), 'Independent left draft')
    const folded = 'Fixture streaming folded'
    await openTab('claude', 'bot')
    await send(folded)
    await page.getByTestId('toggle-headless-workspace').click()
    assert.equal(await rightInput.isVisible(), false)
    await emit(folded, 'completed', 'Fixture completed while folded')
    await page.getByTestId('toggle-headless-workspace').click()
    await right.getByText('Fixture completed while folded', { exact: true }).waitFor()
    await assertBottomDock(right, '.headless-bot-workspace__composer:visible')
    for (const role of [undefined, 'bot']) {
      const kind = role ?? 'ordinary'
      const prompt = `Fixture streaming long ${kind} reply`
      const lastLine = `End of long ${kind} reply`
      await openTab('omp', role)
      const composer = right.locator('.headless-bot-workspace__composer:visible')
      const idleComposer = await composer.boundingBox()
      await page.evaluate(() => { window.__AIO_PLUGIN_TEST__.holdHeadlessAdmission = true })
      await send(prompt)
      assert.deepEqual(await composer.boundingBox(), idleComposer, 'Starting a reply must not expand the composer')
      assert.equal(await composer.getByRole('status').count(), 0)
      await page.evaluate(() => {
        const state = window.__AIO_PLUGIN_TEST__
        state.holdHeadlessAdmission = false
        state.releaseHeadlessAdmission()
      })
      await right.getByTestId('headless-bot-cancel').waitFor()
      assert.deepEqual(await composer.boundingBox(), idleComposer, 'Waiting for a reply must not expand the composer')
      assert.equal(await composer.getByRole('status').count(), 0)
      const body = Array.from({ length: 100 }, (_, i) => `Paragraph ${i + 1}`).join('\n\n')
      await emit(prompt, 'completed', body + '\n\n' + lastLine)
      const last = right.getByText(lastLine, { exact: true })
      await last.waitFor()
      const transcript = right.locator('.headless-bot-workspace__messages:visible')
      const [messagesBox, composerBefore, lastBefore] = await Promise.all([
        transcript.boundingBox(), composer.boundingBox(), last.boundingBox(),
      ])
      assert(messagesBox && composerBefore && lastBefore)
      assert.equal(await transcript.evaluate((element) => getComputedStyle(element).overflowY), 'auto')
      assert(lastBefore.y > messagesBox.y + messagesBox.height, 'The reply must exceed the visible page')
      await page.mouse.move(messagesBox.x + messagesBox.width / 2, messagesBox.y + messagesBox.height / 2)
      await page.mouse.wheel(0, 8000)
      await page.waitForFunction((text) => {
        const messages = document.querySelector('.headless-bot-workspace__messages')
        const end = [...(messages?.querySelectorAll('p') ?? [])].find((paragraph) => paragraph.textContent === text)
        if (!messages || !end || messages.scrollTop <= 0) return false
        const clip = messages.getBoundingClientRect()
        const line = end.getBoundingClientRect()
        return line.top >= clip.top && line.bottom <= clip.bottom
      }, lastLine)
      assert.deepEqual(await composer.boundingBox(), composerBefore, 'Scrolling a reply must keep its composer fixed')
    }
    await selectTab(stable)
    assert.equal(await rightInput.inputValue(), 'Independent right draft')
    assert.equal(await terminalCount(), terminalCountBeforeHeadless, 'Right pane must not create PTYs')
    await page.getByTestId('sidebar-hover-trigger').hover()
    await page.locator('.sidebar .project-row__main').getByText('Second project', { exact: true }).click()
    await page.locator('.title-toolbar__identity strong').getByText('Second project', { exact: true }).waitFor()
    assert.equal(await leftInput.inputValue(), '')
    assert.equal(await right.getByRole('tab').count(), 0, 'New project must not inherit the previous tabs')
    await page.locator('.sidebar .project-row__main').getByText('First project', { exact: true }).click()
    await right.getByRole('tab', { name: stable, exact: true }).waitFor()
    await selectTab(stable)
    assert.equal(await rightInput.inputValue(), 'Independent right draft')
    await page.addInitScript(() => {
      window.__AIO_SAVED_HISTORY__ = ['omp', 'claude', 'codex'].map((pluginId) => ({
        id: 'history-' + pluginId,
        projectId: 'project-one',
        cwd: 'C:\\fixtures\\first',
        pluginId,
        title: 'Saved ' + pluginId + ' task',
        updatedAt: '2026-11-29T00:00:00.000Z',
        resume: 'resume-' + pluginId,
        messages: [{ role: 'user', text: 'Earlier question' }, { role: 'assistant', text: 'Earlier answer from ' + pluginId }],
      }))
    })
    await page.reload()
    await page.locator('.app-shell[data-ready="true"]').waitFor()
    await page.getByTestId('sidebar-hover-trigger').hover()
    const projectGroup = page.locator('.project-group').filter({ has: page.getByRole('button', { name: 'First project', exact: true }) })
    const expand = projectGroup.locator('.project-row__collapse')
    if (await expand.getAttribute('aria-expanded') !== 'true') await expand.click()
    for (const provider of plugins) {
      const title = 'Saved ' + provider.id + ' task'
      await projectGroup.getByText(title, { exact: true }).click()
      await right.getByText('Earlier answer from ' + provider.id, { exact: true }).waitFor()
      assert.equal(await right.getByRole('tab', { selected: true }).textContent(), provider.name)
      assert.equal(await right.getByRole('tab', { name: title, exact: true }).count(), 0)
      await send('Continue from ' + provider.id)
      await waitForCall('headless:start', { pluginId: provider.id, resume: 'resume-' + provider.id, prompt: 'Continue from ' + provider.id })
      await page.getByTestId('sidebar-hover-trigger').hover()
    }
    console.log('Dual workspaces: repeated PTYs, six headless routes, parallel streams, resume, cancellation, folding and project isolation verified')
  } finally {
    await page.close()
  }
}

async function verifyPredictions(browser, catalog) {
  const page = await openScenario(browser, catalog.map((item) => ({ ...item, installed: true, enabled: true, ready: true })), undefined, false, {}, 'false', {
    'C:\\fixtures\\first': [{ path: 'src', type: 'directory' }],
    'C:\\fixtures\\first/src': [{ path: 'src/preview.ts', type: 'file' }],
  })
  try {
    const verifyPermissions = async (master, input) => {
      const channels = ['headless:set-prediction-enabled', 'headless:set-input-prediction-enabled']
      await page.waitForFunction((names) => names.every((name) =>
        window.__AIO_PLUGIN_TEST__.calls.some(({ channel }) => channel === name)), channels)
      const values = await page.evaluate((names) => names.map((name) => window.__AIO_PLUGIN_TEST__.calls
        .filter(({ channel }) => channel === name).map(({ args }) => args[0])), channels)
      assert.deepEqual(values.map((items) => [...new Set(items)]), [[master], [input]])
    }
    await verifyPermissions(true, true)
    const input = page.locator('[data-workspace-pane="headless"] [data-testid="headless-bot-input"]:visible')
    const git = page.locator('#workbench-git-pane')
    const followUps = () => page.evaluate(() => window.__AIO_PLUGIN_TEST__.calls
      .filter((call) => call.channel === 'headless:predict-after-action').map((call) => call.args))
    for (const key of ['Escape', 'Tab']) {
      await input.fill('Folder')
      await input.press('Enter')
      await page.locator('.prediction-card:visible').waitFor()
      await input.press(key)
      await page.locator('.prediction-card').waitFor({ state: 'hidden' })
      if (key === 'Escape') {
        assert.deepEqual(await followUps(), [])
        continue
      }
      await page.getByText('preview.ts', { exact: true }).first().waitFor()
      await page.locator('.prediction-ghost:visible').waitFor()
      assert.equal(await input.inputValue(), '')
      await page.keyboard.press('Tab')
      assert.equal(await input.inputValue(), 'Review this folder')
      assert.deepEqual(await followUps(), [['headless-2', { type: 'directory', path: 'src' }]])
    }
    for (const [prompt, kind, key] of [
      ['Draft', 'ghost', 'Tab'], ['Note', 'info', 'Escape'], ['Act', 'card', 'Escape'], ['Act', 'card', 'Tab'],
    ]) {
      await input.fill(prompt)
      await input.press('Enter')
      const candidate = page.locator('.prediction-' + kind + ':visible')
      await candidate.waitFor()
      assert.equal(await input.inputValue(), '')
      await input.press(key)
      await candidate.waitFor({ state: 'hidden' })
      if (kind === 'ghost') assert.equal(await input.inputValue(), 'Continue draft')
      if (kind === 'card') await git.waitFor({ state: key === 'Tab' ? 'visible' : 'hidden' })
    }
    await page.evaluate(() => { window.__AIO_PLUGIN_TEST__.settings.showFileChangesPopup = true })
    await page.locator('#workbench-git-button').click()
    await input.fill('Act')
    await input.press('Enter')
    await page.locator('.prediction-card:visible').waitFor()
    await input.press('Tab')
    await git.waitFor({ state: 'visible' })
    await page.locator('.prediction-ghost:visible').waitFor()
    await page.keyboard.press('Tab')
    assert.equal(await input.inputValue(), 'Review changes')
    assert.deepEqual(await followUps(), [
      ['headless-2', { type: 'directory', path: 'src' }],
      ['headless-7', { type: 'git' }],
    ])
    assert.equal(await page.evaluate(() => window.__AIO_PLUGIN_TEST__.jobSequence), 7)
    // Finish with focus elsewhere. Restoring focus must not ask the Agent again.
    await input.fill('Fixture streaming focus')
    await input.press('Enter')
    await page.waitForFunction(() => window.__AIO_PLUGIN_TEST__.jobs['headless-8']?.status === 'running')
    const other = page.locator('#workbench-files-button')
    await other.focus()
    await page.evaluate(() => {
      const state = window.__AIO_PLUGIN_TEST__
      const job = state.jobs['headless-8']
      Object.assign(job, { status: 'completed', text: 'Background completion' })
      for (const entry of state.listeners) entry.listener({ payload: { event: 'headless:event', payload: job } })
    })
    await page.getByText('Background completion', { exact: true }).first().waitFor({ timeout: 6000 })
    assert(await other.evaluate((element) => document.activeElement === element))
    const calls = () => page.evaluate(() => window.__AIO_PLUGIN_TEST__.calls.filter(({ channel }) =>
      ['headless:start', 'headless:predict-input', 'headless:predict-after-action'].includes(channel)).length)
    const beforeFocus = await calls()
    await input.focus()
    const restored = page.locator('.prediction-ghost:visible')
    await restored.waitFor({ timeout: 4000 })
    await page.evaluate(() => window.dispatchEvent(new Event('blur')))
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await restored.waitFor({ timeout: 4000 })
    assert.equal(await calls(), beforeFocus)
    await input.press('Escape')
    await other.focus()
    await input.focus()
    assert.equal(await restored.count(), 0)
    assert.equal(await calls(), beforeFocus)
    console.log('Background completion and focus recovery passed without duplicate requests')
    await page.evaluate(() => localStorage.setItem('aio.prediction.input', 'false'))
    await page.reload()
    await verifyPermissions(true, false)
    await page.evaluate(() => {
      localStorage.removeItem('aio.prediction.input')
      localStorage.setItem('aio.prediction.enabled', 'false')
    })
    await page.reload()
    await verifyPermissions(false, false)
    console.log('Prediction defaults and saved opt-outs passed')
    console.log('Prediction preview, draft acceptance, information, cancellation and Git navigation passed')
  } finally {
    await page.close()
  }
}

async function verifyDualTyping(browser, catalog) {
  const sample = (values) => {
    const sorted = [...values].sort((a, b) => a - b)
    const percentile = (p) => Number(sorted[Math.ceil(sorted.length * p) - 1].toFixed(2))
    return { p50: percentile(.5), p95: percentile(.95), max: percentile(1) }
  }
  for (const count of [0, 5, 10, 15, 20]) {
    const page = await openScenario(browser, catalog.map((item) => ({ ...item, installed: true, enabled: true, ready: true })), undefined, false)
    const right = page.locator('[data-workspace-pane="headless"]')
    const input = right.locator('[data-testid="headless-bot-input"]:visible')
    try {
      const tabNames = []
      for (let index = 0; index < Math.max(1, count); index++) {
        await chooseHeadless(right, catalog[index % catalog.length].id, index % 2 ? 'bot' : undefined)
        tabNames.push((await right.getByRole('tab', { selected: true }).textContent()).trim())
        if (count) {
          await input.fill('Fixture load ' + index)
          await input.press('Enter')
        }
      }
      await page.waitForFunction((count) => Object.values(window.__AIO_PLUGIN_TEST__.jobs).filter(({ status }) => status === 'running').length === count, count)
      await input.focus()
      await page.evaluate(() => {
        const state = window.__AIO_PLUGIN_TEST__
        const jobs = Object.values(state.jobs)
        const timings = { input: [], frame: [], ticks: 0 }
        const draft = document.querySelector('[data-testid="headless-bot-input"]')
        let start
        draft.addEventListener('keydown', (event) => { if (event.key.length === 1) start = performance.now() })
        draft.addEventListener('input', () => {
          if (start === undefined) return
          const keydown = start
          start = undefined
          timings.input.push(performance.now() - keydown)
          requestAnimationFrame(() => requestAnimationFrame(() => timings.frame.push(performance.now() - keydown)))
        })
        const timer = setInterval(() => {
          timings.ticks++
          for (const job of jobs) {
            job.text = (job.text + '### Streaming Markdown\n\n- **Chunk** ' + timings.ticks + '\n\n').slice(-4096)
            for (const entry of state.listeners) entry.listener({ payload: { event: 'headless:event', payload: job } })
          }
        }, 50)
        state.typingBenchmark = { timings, timer }
      })
      const text = 'abcdefghijklmnopqrstuvwxyz0123456789'
      for (const key of text) {
        await page.keyboard.press(key)
        await page.waitForFunction((expected) => window.__AIO_PLUGIN_TEST__.typingBenchmark.timings.frame.length >= expected,
          text.indexOf(key) + 1)
      }
      assert.equal(await input.inputValue(), text, 'All typed characters must reach the draft')
      const measurements = await page.evaluate(() => {
        const state = window.__AIO_PLUGIN_TEST__
        clearInterval(state.typingBenchmark.timer)
        for (const job of Object.values(state.jobs)) {
          job.status = 'completed'
          job.text = 'Completed isolated ' + job.prompt
          for (const entry of state.listeners) entry.listener({ payload: { event: 'headless:event', payload: job } })
        }
        return state.typingBenchmark.timings
      })
      assert.equal(measurements.input.length, text.length)
      assert.equal(measurements.frame.length, text.length)
      console.log('Headless typing', JSON.stringify({ concurrent: count, keys: text.length, streamTicks: measurements.ticks, keydownToInputMs: sample(measurements.input), keydownToNextPaintUpperBoundMs: sample(measurements.frame) }))
      for (let index = 0; index < count; index++) {
        await right.getByRole('tab', { name: tabNames[index], exact: true }).click()
        await right.getByText('Completed isolated Fixture load ' + index, { exact: true }).waitFor()
      }
      await right.getByRole('tab', { name: tabNames.at(-1), exact: true }).click()
      assert.equal(await input.inputValue(), text, 'The draft must survive tab switches and job completion')
    } finally { await page.close() }
  }
}

async function verifyMenuFrequency(browser, catalog) {
  const plugins = catalog.map((entry) => ({ ...entry, installed: true, enabled: true, ready: true }))
  const page = await openScenario(browser, plugins, undefined, false)
  const left = page.locator('[data-workspace-pane="terminal"]')
  const right = page.locator('[data-workspace-pane="headless"]')
  const terminalMenu = left.getByRole('button', { name: 'Select terminal agent', exact: true })
  const leftBot = left.getByTestId('bot-selector')
  const order = async (container, button) => {
    await button.click()
    const names = await container.getByRole('menuitemradio').allTextContents()
    await button.press('Escape')
    return names.map((name) => name.trim())
  }
  try {
    for (const name of ['Claude Code', 'OMP', 'Claude Code', 'Codex', 'Claude Code', 'OMP']) {
      await terminalMenu.click()
      await left.getByRole('menuitemradio', { name, exact: true }).click()
    }
    for (const name of ['Codex Bot', 'OMP Bot', 'Codex Bot', 'Claude Code Bot', 'Codex Bot', 'OMP Bot']) await chooseTerminalBot(left, name)
    for (const agent of ['codex', 'claude', 'codex', 'omp', 'codex', 'claude']) await chooseHeadless(right, agent)
    for (const agent of ['omp', 'claude', 'omp', 'codex', 'omp', 'claude']) await chooseHeadless(right, agent, 'bot')
    await page.reload()
    await page.locator('.app-shell[data-ready="true"]').waitFor()
    assert.deepEqual(await order(left, terminalMenu), ['Claude Code', 'OMP', 'Codex'])
    assert.deepEqual(await order(leftBot, leftBot.getByRole('button')), ['Codex Bot', 'OMP Bot', 'Claude Code Bot', 'No Bot'])
    const rightCli = right.getByTestId('headless-new-runtime')
    const rightBot = right.getByTestId('headless-new-bot')
    assert.deepEqual(await order(rightCli, rightCli.getByRole('button')), ['Codex', 'Claude Code', 'OMP'])
    assert.deepEqual(await order(rightBot, rightBot.getByRole('button')), ['OMP Bot', 'Claude Code Bot', 'Codex Bot', 'No Bot'])
    console.log('All four CLI/Bot menus retain their independent descending usage order after reload')
  } finally { await page.close() }
}

async function verifyDualPluginIsolation(browser, catalog) {
  for (const missing of catalog) for (const installed of [true, false]) {
    const plugins = catalog.map((item) => item.id === missing.id
      ? { ...item, installed, enabled: false, ready: false }
      : { ...item, installed: true, enabled: true, ready: true })
    const page = await openScenario(browser, plugins, undefined, false)
    const left = page.locator('[data-workspace-pane="terminal"]')
    const right = page.locator('[data-workspace-pane="headless"]')
    try {
      for (const plugin of plugins.filter(({ ready }) => ready)) {
        await left.getByRole('button', { name: 'Select terminal agent', exact: true }).click()
        assert(await left.getByRole('menuitemradio', { name: new RegExp('^' + missing.name) }).isDisabled())
        await left.getByRole('menuitemradio', { name: plugin.name, exact: true }).click()
        await page.waitForFunction((id) => window.__AIO_PLUGIN_TEST__.calls.some(({ channel, args }) =>
          channel === 'terminal:create' && args[0]?.agent === id), plugin.id)
        for (const selector of ['headless-new-runtime', 'headless-new-bot']) {
          const menu = right.getByTestId(selector)
          await menu.getByRole('button').click()
          const unavailable = await menu.getByRole('menuitemradio', { name: new RegExp('^' + missing.name) }).isDisabled()
          assert.equal(unavailable, true, `${missing.id} must be unavailable in ${selector} (${installed ? 'disabled' : 'uninstalled'})`)
          await menu.getByRole('menuitemradio', { name: plugin.name + (selector === 'headless-new-bot' ? ' Bot' : ''), exact: true }).click()
          const input = right.getByTestId('headless-bot-input')
          const prompt = 'Available ' + plugin.id + ' ' + selector
          await input.fill(prompt)
          await input.press('Enter')
          await right.getByText('Fixture Bot reply: ' + prompt, { exact: true }).waitFor()
        }
      }
    } finally { await page.close() }
  }
  console.log('Six independent plugin disable/uninstall scenarios passed in both workspaces')
}

await stat(join(root, 'index.html'))
const indexHtml = await readFile(join(root, 'index.html'), 'utf8')
assert.match(indexHtml, /<html[^>]+data-theme=["']dark["']/, 'built workbench should render a dark first frame')
async function verifyHeadlessMemory(browser, catalog) {
  const plugins = catalog.map((entry) => ({ ...entry, installed: true, enabled: true, ready: true }))
  const page = await openScenario(browser, plugins)
  try {
    await page.addInitScript(() => {
      window.__AIO_SAVED_HISTORY__ = [{
        id: 'six-worker-memory',
        projectId: 'project-one',
        cwd: 'C:/fixtures/first',
        pluginId: 'claude',
        title: 'Six worker memory fixture',
        updatedAt: new Date().toISOString(),
        get messages() {
          const text = 'BEGIN_MEMORY_FIXTURE\n\n' + Array.from({ length: 108_000 }, (_, i) =>
            '- **Worker ' + (i % 6) + '** command step ' + i + ' ran node --test with PASS results.\n').join('') + 'END_MEMORY_FIXTURE'
          const activities = Array.from({ length: 23 }, (_, i) => ({
            id: 'command-' + i, kind: 'command', command: 'node --test', output: '', status: 'completed',
            textOffset: text.indexOf('\n', Math.floor(text.length * (i + 1) / 24)) + 1,
          }))
          return [{ role: 'user', text: 'Measure rendering' }, { role: 'assistant', text, activities }]
        },
      }]
    })
    await page.reload()
    await page.locator('.app-shell[data-ready="true"]').waitFor()
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('HeapProfiler.collectGarbage')
    const baseline = await cdp.send('Runtime.getHeapUsage')
    await page.getByTestId('sidebar-hover-trigger').hover()
    const group = page.locator('.project-group').filter({ has: page.getByRole('button', { name: 'First project', exact: true }) })
    const expand = group.locator('.project-row__collapse')
    if (await expand.getAttribute('aria-expanded') !== 'true') await expand.click()
    await group.getByText('Six worker memory fixture', { exact: true }).click()
    const pager = page.getByTestId('paged-message-text')
    await pager.getByText('BEGIN_MEMORY_FIXTURE', { exact: false }).waitFor()
    assert((await pager.locator('pre').textContent()).length <= 8193)
    await pager.getByRole('button', { name: 'Next page' }).click()
    assert(!(await pager.locator('pre').textContent()).includes('BEGIN_MEMORY_FIXTURE'))
    const nodes = await page.locator('.headless-bot-workspace__messages *').count()
    assert(nodes <= 10_000, 'The six worker fixture must keep the mounted DOM bounded')
    await cdp.send('HeapProfiler.collectGarbage')
    const loaded = await cdp.send('Runtime.getHeapUsage')
    const heapDelta = loaded.usedSize - baseline.usedSize
    assert(heapDelta < 50_000_000, 'Renderer JS heap grew by ' + heapDelta + ' bytes')
    let rendererWorkingSets
    if (process.platform === 'win32') {
      const browserCdp = await browser.newBrowserCDPSession()
      try {
        const { processInfo } = await browserCdp.send('SystemInfo.getProcessInfo')
        const ids = processInfo.filter(({ type }) => type === 'renderer').map(({ id }) => id)
        assert(ids.length > 0 && ids.every(Number.isSafeInteger))
        const command = 'Get-Process -Id ' + ids.join(',') +
          ' | Select-Object Id,WorkingSet64,PeakWorkingSet64 | ConvertTo-Json -Compress'
        rendererWorkingSets = JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-Command', command], {
          encoding: 'utf8', windowsHide: true,
        }))
      } finally {
        await browserCdp.detach()
      }
    }
    console.log(JSON.stringify({ scenario: 'six-worker-history', nodes, heapDelta, rendererWorkingSets }))
  } finally {
    await page.close()
  }
}

async function verifySidebarScrollbar(browser, catalog) {
  const page = await openScenario(browser, catalog)
  try {
    await page.evaluate(() => {
      window.__AIO_SAVED_HISTORY__ = Array.from({ length: 7 }, (_, index) => ({
        id: `gutter-task-${index}`, projectId: 'project-one', pluginId: 'codex', title: `Saved task ${index}`,
        cwd: 'C:\\fixtures\\first', updatedAt: '2026-12-10T00:00:00.000Z',
      }))
      const scroll = document.querySelector('.sidebar__scroll')
      const lastProject = [...scroll.querySelectorAll('.project-group')].at(-1)
      scroll.style.maxHeight = `${Math.ceil(lastProject.getBoundingClientRect().bottom - scroll.getBoundingClientRect().top) + 16}px`
    })
    const scroll = page.locator('.sidebar__scroll')
    const expand = scroll.locator('.project-row__collapse').first()
    const geometry = () => scroll.evaluate((element) => {
      const left = element.getBoundingClientRect().left
      const relativeBounds = (selector) => {
        const { x, width } = element.querySelector(selector).getBoundingClientRect()
        return { x: x - left, width }
      }
      return {
        overflowing: element.scrollHeight > element.clientHeight,
        width: element.clientWidth,
        heading: relativeBounds('.sidebar__section-heading'),
        title: relativeBounds('.project-row__main span'),
        add: relativeBounds('[data-testid="sidebar-add-project"]'),
      }
    })
    const { overflowing: before, ...position } = await geometry()
    assert.equal(before, false)
    assert.equal(await scroll.evaluate((element) => getComputedStyle(element).scrollbarGutter), 'stable')
    await expand.click()
    await scroll.getByText('Saved task 0', { exact: true }).waitFor()
    const { overflowing: expanded, ...expandedPosition } = await geometry()
    assert.equal(expanded, true)
    assert.deepEqual(expandedPosition, position)
    await expand.click()
    await scroll.getByText('Saved task 0', { exact: true }).waitFor({ state: 'hidden' })
    const { overflowing: collapsed, ...collapsedPosition } = await geometry()
    assert.equal(collapsed, false)
    assert.deepEqual(collapsedPosition, position)
    console.log('Project list horizontal positions stay fixed with and without vertical overflow.')
  } finally {
    await page.close()
  }
}

async function verifyProjectHistoryLatency(browser, catalog) {
  const plugins = catalog.map((plugin) => ({ ...plugin, installed: true, enabled: true, ready: true }))
  const page = await openScenario(browser, plugins)
  try {
    await page.evaluate(() => {
      window.__AIO_PLUGIN_TEST__.projectHistoryDelay = 70
      window.__AIO_SAVED_HISTORY__ = ['project-one', 'project-two'].map((projectId) => ({
        id: `history-${projectId}`, projectId, pluginId: 'codex', title: `Saved task for ${projectId}`,
        cwd: `C:\\fixtures\\${projectId === 'project-one' ? 'first' : 'second'}`,
        updatedAt: '2026-12-10T00:00:00.000Z',
      }))
    })
    const results = {}
    const sweptRow = page.locator('.project-group').filter({ has: page.getByRole('button', { name: 'Second project', exact: true }) }).locator('.project-row')
    const sweptRequests = await sweptRow.evaluate(async (row) => {
      const countReads = () => window.__AIO_PLUGIN_TEST__.calls.filter(({ channel }) => channel === 'headless:list-sessions').length
      const initialReads = countReads()
      row.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }))
      row.dispatchEvent(new PointerEvent('pointerout', { bubbles: true }))
      await new Promise((resolve) => setTimeout(resolve, 120))
      return countReads() - initialReads
    })
    assert.equal(sweptRequests, 0, 'A pointer passing over a project should not start a request')
    for (const [projectId, name, prefetch] of [['project-two', 'Second project', false], ['project-one', 'First project', true]]) {
      const group = page.locator('.project-group').filter({ has: page.getByRole('button', { name, exact: true }) })
      if (prefetch) {
        await group.locator('.project-row__main').hover()
        await page.waitForFunction((expected) => window.__AIO_PLUGIN_TEST__.lastProjectHistoryRead === expected, projectId)
      }
      const measurement = await group.evaluate((element, sessionId) => new Promise((resolve) => {
        let showedEmpty = false
        let showedLoading = false
        const started = performance.now()
        element.querySelector('.project-row__collapse').click()
        const inspect = () => {
          const elapsed = performance.now() - started
          showedEmpty ||= !!element.querySelector('.session-row--empty')
          showedLoading ||= !!element.querySelector('.session-history-loading')
          if (element.querySelector(`[data-headless-session-id="${sessionId}"]`) || elapsed > 1000) {
            resolve({ elapsed, showedEmpty, showedLoading })
          } else requestAnimationFrame(inspect)
        }
        requestAnimationFrame(inspect)
      }), `history-${projectId}`)
      assert.ok(measurement.elapsed < 200, `${name} took ${measurement.elapsed}ms`)
      assert.equal(measurement.showedEmpty, false, `${name} briefly showed an empty history`)
      if (prefetch) assert.equal(measurement.showedLoading, false, `${name} briefly showed a spinner`)
      results[name] = Math.round(measurement.elapsed)
    }
    console.log('Project history click-to-visible (ms):', results)
  } finally {
    await page.close()
  }
}

async function verifyWorktreeTrash(browser, catalog) {
  const plugins = catalog.map((entry) => ({ ...entry, installed: true, enabled: true, ready: true }))
  const page = await openScenario(browser, plugins, undefined, true, { showFileChangesPopup: true })
  const sidebar = page.locator('.sidebar')
  const pane = page.locator('[data-workspace-pane="headless"]')
  const dialog = page.getByRole('region', { name: 'Worktree recycle bin', exact: true })
  const trashButton = page.locator('.sidebar-rail').getByRole('button', { name: 'Worktree recycle bin', exact: true })
  const clear = dialog.getByRole('button', { name: 'Clean up all', exact: true })
  const group = (name) => dialog.locator('section.project-group').filter({ has: page.getByRole('button', { name, exact: true }) })
  const revealSidebar = async () => {
    const trigger = page.getByTestId('sidebar-hover-trigger')
    if (await trigger.getAttribute('aria-expanded') !== 'true') await trigger.hover()
    await sidebar.waitFor()
  }
  const selectProject = async (name) => {
    await revealSidebar()
    await sidebar.locator('.project-row__main').getByText(name, { exact: true }).click()
    await page.waitForFunction((expected) =>
      document.querySelector('.sidebar .project-row.is-selected .project-row__main')?.textContent === expected, name)
  }
  const openTrash = async () => {
    assert.equal(await sidebar.getByRole('button', { name: 'Worktree recycle bin', exact: true }).count(), 0)
    assert.equal(await trashButton.evaluate((button) => button.nextElementSibling?.id), 'workbench-gateway-button')
    const trashPosition = await trashButton.boundingBox()
    const gatewayPosition = await page.locator('#workbench-gateway-button').boundingBox()
    assert.ok(trashPosition && gatewayPosition && gatewayPosition.y - trashPosition.y <= 40 && gatewayPosition.y > trashPosition.y)
    await trashButton.click()
    await dialog.waitFor()
    const [rail, panel] = await Promise.all([page.locator('.sidebar-rail').boundingBox(), dialog.boundingBox()])
    assert.ok(rail && panel && Math.abs(panel.x - rail.x - rail.width) < 2)
  }
  const createAndTrash = async (provider) => {
    await chooseHeadless(pane, provider)
    const row = pane.locator('.headless-workspace-tab.is-active[data-worktree-id]')
    await row.waitFor()
    const id = await row.getAttribute('data-worktree-id')
    const label = await row.getByRole('tab', { selected: true }).getAttribute('aria-label')
    await row.getByRole('button', { name: 'Close ' + label, exact: true }).click()
    const archived = await page.waitForFunction((id) =>
      window.__AIO_PLUGIN_TEST__.trashedWorktrees.find((entry) => entry.id === id), id)
    await pane.locator(`.headless-workspace-tab[data-worktree-id="${id}"]`).waitFor({ state: 'detached' })
    return archived.jsonValue()
  }

  try {
    await selectProject('First project')
    const first = await createAndTrash('codex')
    await selectProject('Second project')
    const second = await createAndTrash('claude')
    const third = await createAndTrash('omp')
    assert.equal(first.ownerProjectId, 'project-one')
    assert.equal(second.ownerProjectId, 'project-two')
    assert.equal(await page.evaluate(() => window.__AIO_PLUGIN_TEST__.agentWorktrees.length), 3, 'Closing a tab leaves its worktree intact')

    await openTrash()
    const firstGroup = group('First project')
    const secondGroup = group('Second project')
    const toggle = firstGroup.locator('.project-row button')
    const restore = firstGroup.getByRole('button', { name: 'Restore ' + first.branch, exact: true })
    await restore.waitFor()
    assert.equal(await firstGroup.locator('li').count(), 1)
    assert.equal(await secondGroup.locator('li').count(), 2)
    await toggle.click()
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false')
    await restore.waitFor({ state: 'detached' })
    await toggle.click()
    await restore.click()
    await dialog.waitFor({ state: 'hidden' })
    const tab = pane.locator(`.headless-workspace-tab[data-worktree-id="${first.id}"]`).getByRole('tab', { selected: true })
    await tab.waitFor()
    assert.equal(await pane.locator(`[data-headless-tab="${first.tab.id}"]`).isVisible(), true)
    assert.match(await tab.getAttribute('title'), /fixtures\\first/)
    await revealSidebar()
    assert.equal(await sidebar.locator('.project-row.is-selected .project-row__main').textContent(), 'First project')

    await page.evaluate((id) => { window.__AIO_PLUGIN_TEST__.busyTrashedWorktrees = [id] }, second.id)
    await openTrash()
    await secondGroup.getByText(third.branch, { exact: true }).waitFor()
    assert.equal(await firstGroup.count(), 0)
    await clear.click()
    await dialog.getByText('Cleaned up 1. Kept 1.', { exact: true }).waitFor()
    await secondGroup.getByText('The worktree is still in use.', { exact: true }).waitFor()
    assert.deepEqual(await secondGroup.locator('li strong').allTextContents(), [second.branch])
    await page.evaluate(() => { window.__AIO_PLUGIN_TEST__.busyTrashedWorktrees = [] })
    await clear.click()
    await dialog.getByText('The recycle bin is empty.', { exact: true }).waitFor()
    assert.equal(await clear.isDisabled(), true)
    assert.deepEqual(await page.evaluate(() => window.__AIO_PLUGIN_TEST__.agentWorktrees.map(({ id }) => id)), [first.id])
    console.log('Worktree recycle bin passed: sidebar entry, close without deletion, grouped collapse/expand, cross-project tab restore, and cleanup retention through empty')
  } finally {
    await page.close()
  }
}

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

  if (fileTreeActionsOnly) {
    await verifyFileTreeActions(browser, catalog)
  } else if (agentInstallOnly) {
    await verifyAgentInstallEntries(browser)
  } else if (worktreeTrashOnly) {
    await verifyWorktreeTrash(browser, catalog)
  } else if (sidebarPersistenceOnly) {
    await verifySidebarPersistence(browser, catalog)
  } else if (sidebarScrollbarOnly) {
    await verifySidebarScrollbar(browser, catalog)
  } else if (projectHistoryLatency) {
    await verifyProjectHistoryLatency(browser, catalog)
  } else if (headlessMemoryOnly) {
    await verifyHeadlessMemory(browser, catalog)
  } else if (rightClickPasteOnly) {
    await verifyRightClickPaste(browser, catalog)
  } else if (headlessImagesOnly) {
    await verifyHeadlessImages(browser, catalog)
  } else if (terminalEditOnly) {
    await verifyTerminalEditMode(browser, catalog)
  } else if (terminalTargetOnly) {
    await verifyDualWorkspaces(browser, catalog)
  } else if (dualOnly) {
    await verifyDualWorkspaces(browser, catalog)
    await verifyMenuFrequency(browser, catalog)
  } else if (process.argv.includes('--predictions')) {
    await verifyPredictions(browser, catalog)
  } else if (dualTyping) {
    await verifyDualTyping(browser, catalog)
  } else if (dualPlugins) {
    await verifyDualPluginIsolation(browser, catalog)
  } else if (sidebarOnly) {
    await verifySidebarTerminalResize(browser, catalog)
  } else if (pluginOnly) {
    await verifyClaudeExecutableConfiguration(browser, catalog)
    console.log('Claude executable selection, validation, and automatic detection recovery passed')
  } else if (workspaceOnly) {
    await verifyOpenProjects(browser, catalog)
  } else if (layoutOnly) {
    await verifyPanelStartupGrace(browser, catalog)
    await verifyToolbarPanelToggles(browser, catalog)
    await verifyComposerLayout(browser, catalog)
    await verifySidebarTerminalResize(browser, catalog)
    await verifyTerminalLaunchFeedback(browser, catalog)
    await verifyTerminalKeyboardPriority(browser, catalog)
  } else if (activityOnly) {
    await verifyLazyActivityHistory(browser, catalog)
    console.log('Tauri Activity history stays lazy until the Activity view opens')
  } else if (mode === 'baseline') {
    const baseline = await openScenario(browser, catalog)
    assert.equal(await baseline.locator('[data-testid="manage-coding-plugins"]').count(), 0)
    assert.deepEqual(await runtimeOptions(baseline), ['OMP', 'Claude Code', 'Codex'])
    await baseline.locator('.panel-edge-trigger--sidebar').hover()
    await baseline.locator('.sidebar').waitFor()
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
  const claudeCard = empty.locator('.runtime-card').filter({ hasText: 'Claude Code' })
  await claudeCard.getByRole('button', { name: 'Choose file' }).click()
  await claudeCard.getByText('CLI version: 2.1.321').waitFor()
  assert.equal(await claudeCard.getByLabel('Executable path').inputValue(), 'C:\\fixtures\\claude.exe')
  await claudeCard.getByRole('button', { name: 'Use automatic detection' }).click()
  await claudeCard.getByText('Source: Native installation').waitFor()
  await empty.locator('.project-row__main').filter({ hasText: 'First project' }).click()
  assert.deepEqual(await runtimeOptions(empty), ['Claude Code'])
  await empty.locator('.panel-edge-trigger--sidebar').hover()
  await empty.locator('.sidebar').waitFor()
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
  await disable.getByRole('button', { name: 'Plugins' }).click()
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
