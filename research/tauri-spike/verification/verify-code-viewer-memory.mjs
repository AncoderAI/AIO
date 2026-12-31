import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, open, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { isAbsolute, join, resolve } from 'node:path'

const executable = process.argv[2]
const caseFilter = process.argv[3]
const iterations = Number(process.argv[4] ?? '2')
if (process.platform !== 'win32' || !executable || !isAbsolute(executable)) {
  throw new Error('Usage on Windows: node research/tauri-spike/verification/verify-code-viewer-memory.mjs <absolute debug AIO executable>')
}

const memoryLimit = 50_000_000
const scratch = await mkdtemp(resolve('.aio-code-viewer-memory-'))
const project = join(scratch, 'project')
const results = []
const fixtures = [
  { name: 'large-source.ts', mode: 'range', bytes: 64 * 1024 * 1024, topMarker: 'AIO_RANGE_TOP', marker: 'AIO_RANGE_END' },
  { name: 'small-source.ts', mode: 'range', bytes: 256 * 1024, topMarker: 'AIO_SOURCE_TOP', marker: 'AIO_SOURCE_END' },
  { name: 'guide.md', mode: 'range', bytes: 16 * 1024, topMarker: 'AIO_MARKDOWN_TOP', marker: 'AIO_MARKDOWN_END' },
  { name: 'data.json', mode: 'range', bytes: 32 * 1024, topMarker: 'AIO_JSON_TOP', marker: 'AIO_JSON_END' },
  { name: '.gitignore', mode: 'range', bytes: 16 * 1024, topMarker: 'AIO_IGNORE_TOP', marker: 'AIO_IGNORE_END' },
  { name: 'Legacy.sln', mode: 'range', bytes: 16 * 1024, topMarker: 'AIO_SOLUTION_TOP', marker: 'AIO_SOLUTION_END', encoding: 'utf16le' },
  { name: 'navigation.ts', mode: 'range', bytes: 16 * 1024, topMarker: 'AIO_NAVIGATION_TOP', marker: 'AIO_NAVIGATION_END', navigation: true },
]
const verifyTreeRefresh = caseFilter === 'tree-refresh'
const verifySidebarPicker = caseFilter === 'sidebar-picker'
const selectedFixtures = verifyTreeRefresh || verifySidebarPicker ? fixtures.filter(({ name }) => name === 'small-source.ts')
  : caseFilter ? fixtures.filter((fixture) => fixture.name === caseFilter || fixture.mode === caseFilter) : fixtures
if (!selectedFixtures.length || !Number.isInteger(iterations) || iterations < 1 || iterations > 10) {
  throw new Error('Optional arguments: [case name, mode, tree-refresh, or sidebar-picker] [iterations 1..10]')
}

const sleep = (ms) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms))

async function waitFor(check, title, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await sleep(100)
  }
  throw new Error('Timed out: ' + title)
}

function powerShellJson(script) {
  const result = spawnSync('powershell.exe', ['-NoProfile', '-Command', script], {
    encoding: 'utf8', windowsHide: true, maxBuffer: 2 * 1024 * 1024,
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(result.stderr.trim() || 'PowerShell exited ' + result.status)
  return JSON.parse(result.stdout)
}

function processTreeMemory(rootPid) {
  const script = [
    '$rows = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId',
    '$children = @{}',
    'foreach ($row in $rows) { if (-not $children.ContainsKey([int]$row.ParentProcessId)) { $children[[int]$row.ParentProcessId] = @() }; $children[[int]$row.ParentProcessId] += [int]$row.ProcessId }',
    '$queue = [Collections.Generic.Queue[int]]::new()',
    '$queue.Enqueue(' + rootPid + ')',
    '$ids = [Collections.Generic.HashSet[int]]::new()',
    'while ($queue.Count) { $id = $queue.Dequeue(); if (-not $ids.Add($id)) { continue }; if ($children.ContainsKey($id)) { foreach ($child in $children[$id]) { $queue.Enqueue($child) } } }',
    '$rss = 0L; $private = 0L; $processes = @()',
    'foreach ($id in $ids) { try { $process = Get-Process -Id $id -ErrorAction Stop; $rss += [long]$process.WorkingSet64; $private += [long]$process.PrivateMemorySize64; $processes += [pscustomobject]@{ id = $id; name = $process.ProcessName; rss = [long]$process.WorkingSet64; private = [long]$process.PrivateMemorySize64 } } catch {} }',
    '[pscustomobject]@{ rss = $rss; private = $private; count = $processes.Count; processes = $processes } | ConvertTo-Json -Depth 4 -Compress',
  ].join('\n')
  return powerShellJson(script)
}

async function createFixture({ name, bytes, topMarker, marker, encoding, navigation }) {
  const path = join(project, name)
  if (navigation) {
    await mkdir(join(project, 'src'), { recursive: true })
    const lines = Array.from({ length: 240 }, (_, index) => `const value${index + 1} = ${index + 1}`)
    lines[159] = 'const selected = "😀中文 AIO_CODE_NAV_NEEDLE nav-target.ts"'
    await writeFile(join(project, 'src', 'nav-target.ts'), lines.join('\n'))
  }
  if (encoding === 'utf16le') {
    const prefix = '\ufeffMicrosoft Visual Studio Solution File, Format Version 12.00\r\n# ' + topMarker + '\r\n'
    const suffix = '# ' + marker + '\r\n'
    const line = '# Unicode fixture 项目\r\n'
    const count = Math.max(0, Math.floor((bytes / 2 - prefix.length - suffix.length) / line.length))
    await writeFile(path, prefix + line.repeat(count) + suffix, encoding)
    return
  }
  if (name.endsWith('.json')) {
    const finalRow = JSON.stringify({ marker })
    let payload = '[\n' + JSON.stringify({ topMarker }) + ',\n'
    for (let index = 0; ; index++) {
      const row = JSON.stringify({ index, name: 'item-' + index, enabled: index % 2 === 0, note: 'UTF-8 fixture' })
      if (Buffer.byteLength(payload + row + ',\n' + finalRow + '\n]') > bytes) break
      payload += row + ',\n'
    }
    payload += finalRow + '\n]'
    await writeFile(path, payload)
    return
  }
  const line = name === '.gitignore'
    ? 'build/cache/\r\n'
    : name.endsWith('.md')
    ? '## Read-only section\n\nParagraph with code and bold text.\n\n'
    : 'export function readValue(key: string) { return key?.length ?? 0 } // fixture\r\n'
  const handle = await open(path, 'wx')
  try {
    const block = Buffer.from(line.repeat(4096))
    let offset = 0
    if (topMarker) {
      const topBytes = Buffer.from(topMarker + '\r\n')
      await handle.write(topBytes, 0, topBytes.length, offset)
      offset += topBytes.length
    }
    const unicodePrefix = Buffer.from(name.endsWith('.md') ? '# 多语言宽字符文档\n\n' : 'const unicode = "多语言宽字符"\r\n')
    await handle.write(unicodePrefix, 0, unicodePrefix.length, offset)
    offset += unicodePrefix.length
    const markerBytes = Buffer.from('\n' + marker + '\n')
    const limit = bytes - markerBytes.length
    while (offset < limit) {
      const remaining = limit - offset
      if (remaining < block.length) {
        const finalBlock = block.subarray(0, remaining)
        await handle.write(finalBlock, 0, finalBlock.length, offset)
        offset += finalBlock.length
      } else {
        await handle.write(block, 0, block.length, offset)
        offset += block.length
      }
    }
    await handle.write(markerBytes, 0, markerBytes.length, offset)
  } finally {
    await handle.close()
  }
}

async function reservePort() {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  await new Promise((resolveClose) => server.close(resolveClose))
  return port
}

async function runScenario(fixture, iteration) {
  const runRoot = join(scratch, 'run-' + fixture.mode + '-' + fixture.name + '-' + iteration)
  await mkdir(runRoot)
  const debugPort = await reservePort()
  const child = spawn(executable, ['--terminal-automation', join(runRoot, 'profile'), project], {
    env: { ...process.env, WEBVIEW2_USER_DATA_FOLDER: join(runRoot, 'webview'), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=' + debugPort },
    windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
  })
  let stderr = ''
  let socket
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-32 * 1024) })
  try {
    const page = await waitFor(async () => {
      if (child.exitCode !== null) throw new Error('AIO exited ' + child.exitCode + ': ' + stderr)
      try {
        const pages = await (await fetch('http://127.0.0.1:' + debugPort + '/json/list')).json()
        return pages.find((candidate) => candidate.type === 'page')
      } catch { return undefined }
    }, 'WebView2 debugging page')
    socket = new WebSocket(page.webSocketDebuggerUrl)
    await once(socket, 'open')
    let sequence = 0
    const pending = new Map()
    socket.addEventListener('message', ({ data }) => { const message = JSON.parse(data); pending.get(message.id)?.(message) })
    const cdp = (method, params = {}) => new Promise((resolveReply, reject) => {
      const id = ++sequence
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('CDP timeout: ' + method)) }, 10_000)
      pending.set(id, (reply) => { clearTimeout(timer); pending.delete(id); reply.error ? reject(new Error(JSON.stringify(reply.error))) : resolveReply(reply.result) })
      socket.send(JSON.stringify({ id, method, params }))
    })
    const evaluate = async (expression) => {
      const reply = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
      if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text)
      return reply.result.value
    }
    await cdp('Emulation.setFocusEmulationEnabled', { enabled: true })
    await waitFor(() => evaluate('Boolean(window.prime && document.querySelector(".app-shell[data-ready=true]"))'), 'workbench readiness')
    await sleep(750)
    await evaluate('window.prime.settings.update({ locale: "en" })')
    const pointFor = (selector) => evaluate(`(() => {
      const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + Math.min(r.height / 2, 180) }
    })()`)
    const moveTo = async (selector) => cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...await pointFor(selector) })
    const drag = async (handle, measured, dimension = 'width') => {
      const read = `document.querySelector(${JSON.stringify(measured)}).getBoundingClientRect().${dimension}`
      const before = await evaluate(read)
      const point = await pointFor(handle)
      if (dimension === 'height') point.x = await evaluate(`document.querySelector(${JSON.stringify(handle)}).getBoundingClientRect().left + 12`)
      const destination = { x: point.x - (dimension === 'width' ? 32 : 0), y: point.y - (dimension === 'height' ? 32 : 0) }
      await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point })
      await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', buttons: 1, clickCount: 1 })
      await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...destination, buttons: 1 })
      await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', ...destination, button: 'left', clickCount: 1 })
      await waitFor(() => evaluate(`${read} < ${before - 8}`), 'resizing ' + measured)
    }
    if (verifySidebarPicker) {
      const sidebarToggle = 'document.querySelector("[data-testid=sidebar-hover-trigger]")'
      for (let attempt = 0; attempt < 2 && await evaluate(`${sidebarToggle}.getAttribute('aria-expanded') === 'true'`); attempt += 1) {
        await evaluate(`${sidebarToggle}.click()`)
        await evaluate('new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))')
      }
      await waitFor(() => evaluate('Boolean(document.querySelector("[data-testid=toolbar-new-terminal]"))'), 'desktop terminal button')
      await evaluate('document.querySelector("[data-testid=toolbar-new-terminal]").click()')
      await waitFor(() => evaluate('Boolean(document.querySelector(".app-shell[data-terminal-visible] .dual-workspace"))'), 'dual workspace with an active terminal')
      const botAligned = (sidebarOpen) => evaluate(`(() => {
        const edge = document.querySelector(${JSON.stringify(sidebarOpen ? '#workbench-sidebar' : '.sidebar-rail')})?.getBoundingClientRect()
        const bot = document.querySelector('[data-workspace-pane="headless"]')?.getBoundingClientRect()
        return Boolean(edge?.width && bot?.width && Math.abs(bot.left - edge.right) <= 1)
      })()`)
      await waitFor(() => botAligned(false), 'Bot workspace next to the collapsed sidebar rail')
      await evaluate(`${sidebarToggle}.click()`)
      await waitFor(() => botAligned(true), 'Bot workspace next to the expanded sidebar while the terminal is open')
      await evaluate(`${sidebarToggle}.click()`)
      await waitFor(() => botAligned(false), 'Bot workspace returns to the sidebar rail on collapse')
      return { name: fixture.name, mode: 'sidebar-picker', iteration, pass: true }
    }
    if (fixture.navigation) {
      const left = '[data-testid=sidebar-hover-trigger]'
      const right = '[data-testid=inspector-hover-trigger]'
      const leftOpen = () => evaluate('document.querySelector("[data-testid=sidebar-hover-trigger]").getAttribute("aria-expanded") === "true"')
      const rightOpen = () => evaluate('Boolean(document.querySelector(".auto-hide-panel--inspector"))')
      await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 260 })
      assert.equal(await leftOpen(), false)
      await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: (await evaluate('innerWidth')) - 2, y: 260 })
      assert.equal(await rightOpen(), false)
      await moveTo(left)
      await waitFor(leftOpen, 'project sidebar opens from its button')
      const railEdge = await evaluate(`(() => {
        const rail = document.querySelector('.sidebar-rail').getBoundingClientRect()
        const trigger = document.querySelector('[data-testid=sidebar-hover-trigger]').getBoundingClientRect()
        return { x: rail.right - 1, y: trigger.top + trigger.height / 2 }
      })()`)
      await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...railEdge })
      assert.equal(await leftOpen(), true, 'The project sidebar stays open while crossing the rail gutter')
      await moveTo('.auto-hide-panel--sidebar > .sidebar')
      assert.equal(await leftOpen(), true, 'The project sidebar stays open while the pointer is inside it')
      await moveTo('.title-toolbar__identity')
      await waitFor(async () => !await leftOpen(), 'project sidebar hides only after leaving its region')
      await moveTo(right)
      await waitFor(rightOpen, 'inspector opens from its button')
      await moveTo('.title-toolbar__identity')
      await waitFor(async () => !await rightOpen(), 'inspector hides when leaving its button')
    }
    await waitFor(() => evaluate('Boolean(document.querySelector(".sidebar-rail #workbench-files-button"))'), 'files button in the left rail')
    assert.equal(await evaluate('document.querySelector(".title-toolbar .lucide-panel-left")'), null)
    await evaluate('document.getElementById("workbench-files-button").click()')
    const fileSelector = '(() => [...document.querySelectorAll(".file-tree__item.is-file")].some((node) => node.textContent.includes(' + JSON.stringify(fixture.name) + ')))()'
    await waitFor(() => evaluate(fileSelector), 'fixture listing ' + fixture.name)
    if (verifyTreeRefresh) {
      const folder = 'aio-live-tree-' + iteration
      const directory = join(project, folder)
      const item = (name) => "[...document.querySelectorAll('.file-tree__item')].find((node) => node.querySelector('.file-tree__name')?.textContent === " + JSON.stringify(name) + ')'
      const exists = (name) => evaluate('Boolean(' + item(name) + ')')
      const expanded = () => evaluate(item(folder) + "?.getAttribute('aria-expanded') === 'true'")
      const toggleTree = () => evaluate('document.getElementById("workbench-files-button").click()')
      const activePreview = () => evaluate('document.querySelector("[data-testid=file-preview-tabs] [aria-selected=true]")?.textContent')
      await evaluate(item(fixture.name) + '.click()')
      await waitFor(async () => (await activePreview()) === fixture.name, 'open preview before updating tree')
      const preview = await activePreview()
      assert.equal(preview, fixture.name)
      await mkdir(directory)
      await waitFor(() => exists(folder), 'new project directory in open tree', 10_000)
      await evaluate(item(folder) + '.click()')
      await waitFor(expanded, 'expand live project directory')
      const original = join(directory, 'new-file.html')
      const renamed = join(directory, 'renamed-file.html')
      await writeFile(original, '<p>new file</p>')
      await waitFor(() => exists('new-file.html'), 'new file in expanded directory', 10_000)
      await rename(original, renamed)
      await waitFor(async () => await exists('renamed-file.html') && !await exists('new-file.html'), 'rename in expanded directory', 10_000)
      await rm(renamed)
      await waitFor(async () => !await exists('renamed-file.html'), 'removed file in expanded directory', 10_000)
      assert.equal(await expanded(), true)
      assert.equal(await activePreview(), preview)
      await toggleTree()
      await waitFor(() => evaluate('Boolean(document.querySelector("#inspector-panel-files[hidden]"))'), 'hide file tree')
      await writeFile(join(directory, 'created-while-closed.txt'), 'created while hidden')
      await toggleTree()
      await waitFor(() => exists('created-while-closed.txt'), 'new file after reopening the tree', 10_000)
      assert.equal(await expanded(), true)
      assert.equal(await activePreview(), preview)
      console.log('AIO native file tree addition, rename, removal and reopening verified')
      return { name: fixture.name, mode: 'tree-refresh', iteration, pass: true }
    }
    assert.equal(await evaluate('document.querySelectorAll(".file-tree__item.is-file svg").length'), 0, 'File rows must render without file-type icons')
    const toolbarPoint = await evaluate(`(() => {
      const terminalButton = document.querySelector('.title-toolbar button:has(.lucide-terminal)')
      terminalButton.focus()
      const rect = terminalButton.getBoundingClientRect()
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
    })()`)
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...toolbarPoint })
    assert.equal(await evaluate('document.getElementById("workbench-files-button").getAttribute("aria-expanded")'), 'true')
    assert.equal(await evaluate(fileSelector), true, 'The file tree must stay open after pointer and focus leave')
    await waitFor(() => evaluate('!document.querySelector(".app-shell[data-native-titlebar]") || Boolean(document.querySelector(".auto-hide-panel--sidebar[data-collapsed]"))'), 'project sidebar to close')
    if (fixture.navigation) {
      const sidebarToggle = 'document.querySelector(".sidebar-rail button[aria-controls=workbench-sidebar]")'
      const checkDock = (sidebarOpen) => evaluate(`(() => {
        const sidebar = document.querySelector(${JSON.stringify(sidebarOpen ? '#workbench-sidebar' : '.sidebar-rail')})?.getBoundingClientRect()
        const files = document.querySelector('.workbench-files-pane')?.getBoundingClientRect()
        const workbench = document.querySelector('.workbench')?.getBoundingClientRect()
        return Boolean(sidebar?.width && files?.width && workbench?.width && Math.abs(files.left - sidebar.right) <= 1 && Math.abs(workbench.left - files.right) <= 8)
      })()`)
      await waitFor(() => checkDock(false), 'file pane next to the collapsed sidebar rail')
      await evaluate(`${sidebarToggle}.click()`)
      await waitFor(() => checkDock(true), 'file pane next to the expanded project sidebar')
      await evaluate(`${sidebarToggle}.click()`)
      await waitFor(() => checkDock(false), 'file pane stays next to the collapsed sidebar rail')
    }
    await sleep(750)
    const treeOnlyWidth = await evaluate('document.querySelector(".workbench-files-pane").getBoundingClientRect().width')
    const baseline = processTreeMemory(child.pid)
    const openedAt = Date.now()
    const openFile = '(() => { const button = [...document.querySelectorAll(".file-tree__item.is-file")].find((node) => node.textContent.includes(' + JSON.stringify(fixture.name) + ')); if (!button) return false; button.focus(); button.click(); return true })()'
    await waitFor(() => evaluate(openFile), 'opening fixture ' + fixture.name)
    await waitFor(() => evaluate('Boolean(document.querySelector("[data-testid=\\"read-only-code-viewer\\"][data-ready=\\"true\\"]"))'), 'code viewer readiness', 60_000)
    assert((await evaluate('document.querySelector(".workbench-files-pane").getBoundingClientRect().width')) > treeOnlyWidth, 'Opening a file should restore the wider preview pane')
    assert.equal(await evaluate(`(() => {
      const tree = document.querySelector('.file-tree')?.getBoundingClientRect()
      const preview = document.querySelector('[data-testid=read-only-code-viewer]')?.getBoundingClientRect()
      return Boolean(tree?.width && tree.height && preview?.width && preview.height && preview.left >= tree.right - 1)
    })()`), true, 'The file tree and preview must remain visible side by side')
    assert.equal(await evaluate('Boolean(document.querySelector("[data-testid=file-preview-tabs] [role=tab]"))'), true)
    assert.equal(await evaluate('Boolean(document.querySelector(".code-viewer__toolbar, .code-viewer__modes, [data-search-mode]"))'), false)
    const previewPoint = await evaluate(`(() => {
      const rect = document.querySelector('[data-testid=read-only-code-viewer]').getBoundingClientRect()
      return { x: rect.left + rect.width / 2, y: rect.top + Math.min(rect.height / 2, 180) }
    })()`)
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...previewPoint })
    await waitFor(() => evaluate('document.querySelector("[data-testid=\\"read-only-code-viewer\\"]")?.textContent.includes(' + JSON.stringify(fixture.topMarker) + ')'), 'source viewer top marker ' + fixture.topMarker, 60_000)
    const viewerReadyMs = Date.now() - openedAt
    const afterOpen = processTreeMemory(child.pid)
    const memorySamples = [afterOpen]
    const scrollSelector = '[data-testid="code-viewer-scroll"]'
    for (const ratio of [0.15, 0.35, 0.55, 0.75, 1, 0.5, 0]) {
      await evaluate('new Promise((resolve) => { const viewer = document.querySelector(' + JSON.stringify(scrollSelector) + '); if (!viewer) throw new Error("Missing scroll view: " + (document.querySelector("[data-testid=read-only-code-viewer]")?.textContent ?? document.body.innerText).slice(0, 500)); viewer.scrollTop = ' + ratio + ' * Math.max(0, viewer.scrollHeight - viewer.clientHeight); requestAnimationFrame(() => requestAnimationFrame(resolve)) })')
      await sleep(120)
      memorySamples.push(processTreeMemory(child.pid))
    }
    await evaluate('new Promise((resolve) => { const viewer = document.querySelector("[data-testid=\\"code-viewer-scroll\\"]"); viewer.scrollTop = viewer.scrollHeight; requestAnimationFrame(() => requestAnimationFrame(resolve)) })')
    await waitFor(() => evaluate('document.querySelector("[data-testid=\\"read-only-code-viewer\\"]")?.textContent.includes(' + JSON.stringify(fixture.marker) + ')'), 'source viewer marker ' + fixture.marker, 60_000)
    if (fixture.navigation) {
      const fill = (testId, value) => evaluate(`(() => {
        const input = document.querySelector('[data-testid=' + ${JSON.stringify(testId)} + ']')
        if (!(input instanceof HTMLInputElement)) throw new Error('Missing input ' + ${JSON.stringify(testId)})
        input.focus()
        const inputSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
        inputSetter.call(input, ${JSON.stringify(value)})
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })()`)
      const clickResult = (filename, kind) => evaluate(`(() => {
        const result = [...document.querySelectorAll('[data-testid=project-search-result][data-search-kind=${kind}]')]
          .find((entry) => entry.textContent.includes(${JSON.stringify(filename)}))
        if (!result) return false
        result.focus()
        result.click()
        return true
      })()`)
      const currentLine = (snippet) => evaluate(`document.querySelector('.code-viewer__line[aria-current=true]')?.textContent.includes(${JSON.stringify(snippet)})`)
      await fill('project-search-input', 'nav-target.ts:160')
      await waitFor(() => clickResult('nav-target.ts', 'file'), 'file search result')
      await waitFor(() => currentLine('AIO_CODE_NAV_NEEDLE'), 'path and line navigation')
      memorySamples.push(processTreeMemory(child.pid))

      await fill('project-search-input', 'nav-target.ts')
      await waitFor(() => evaluate('Boolean(document.querySelector("[data-testid=project-search-results] [data-search-kind=file]") && document.querySelector("[data-testid=project-search-results] [data-search-kind=code]"))'), 'combined file and content results')
      assert.equal(await evaluate(fileSelector), true, 'Search results must leave the file tree visible')
      await drag('[data-testid=files-search-resize]', '.files-search-results', 'height')
      for (const [toggle, pane] of [['search-results-toggle', 'results'], ['file-tree-toggle', 'tree']]) {
        const heading = `document.querySelector('[data-testid=${toggle}]')`
        await evaluate(`${heading}.click()`)
        await waitFor(() => evaluate(`${heading}.getAttribute('aria-expanded') === 'false'`), 'collapse ' + pane)
        await evaluate(`${heading}.click()`)
        await waitFor(() => evaluate(`${heading}.getAttribute('aria-expanded') === 'true'`), 'restore ' + pane)
      }
      await fill('project-search-input', 'AIO_CODE_NAV_NEEDLE')
      await waitFor(() => clickResult('nav-target.ts', 'code'), 'repository search result')
      await waitFor(() => currentLine('AIO_CODE_NAV_NEEDLE'), 'repository result navigation')
      await waitFor(() => evaluate('document.querySelector(".code-viewer__line[aria-current=true] .code-viewer__located-column")?.textContent === "A"'), 'repository target column after emoji')
      await waitFor(() => evaluate('Boolean(document.querySelector(".code-viewer__line[aria-current=true] .code-highlight--keyword"))'), 'syntax highlighting on target line')
      memorySamples.push(processTreeMemory(child.pid))
      const palette = await evaluate(`(() => {
        const root = document.documentElement
        const theme = root.dataset.theme
        const line = document.querySelector('.code-viewer__line[aria-current=true]')
        const keyword = line.querySelector('.code-highlight--keyword')
        const string = line.querySelector('.code-highlight--string')
        try {
          return ['light', 'dark'].map((mode) => {
            root.dataset.theme = mode
            return [getComputedStyle(keyword).color, getComputedStyle(string).color]
          })
        } finally {
          if (theme === undefined) delete root.dataset.theme
          else root.dataset.theme = theme
        }
      })()`)
      assert.deepEqual(palette, [['rgb(0, 0, 255)', 'rgb(163, 21, 21)'], ['rgb(86, 156, 214)', 'rgb(206, 145, 120)']])
      assert.match(await evaluate('getComputedStyle(document.querySelector(".file-tree__name")).fontFamily'), /Segoe UI/)
      assert.match(await evaluate('getComputedStyle(document.querySelector(".code-viewer__source")).fontFamily'), /Consolas/)
      assert.equal(await evaluate('getComputedStyle(document.querySelector(".code-viewer__line > code")).borderTopWidth'), '0px')
    }
    const afterScroll = processTreeMemory(child.pid)
    memorySamples.push(afterScroll)
    const dom = await evaluate('(() => { const viewer = document.querySelector("[data-testid=\\"read-only-code-viewer\\"]"); return { nodes: viewer?.querySelectorAll("*").length ?? 0, textLength: viewer?.textContent.length ?? 0 } })()')
    if (fixture.navigation) {
      const rail = 'document.getElementById("workbench-files-button")'
      const ideMenu = 'document.querySelector(".sidebar-rail [data-testid=desktop-ide-menu-trigger]")'
      await drag('[data-testid=files-tree-resize]', '.files-panel__left')
      await drag('[data-testid=files-dock-resize]', '.workbench-files-pane')
      const visibleTabs = () => evaluate('Array.from(document.querySelectorAll("[data-testid=file-preview-tabs] [role=tab]"), (tab) => [tab.textContent, tab.getAttribute("aria-selected")])')
      const previousTabs = await visibleTabs()
      assert.equal(previousTabs.length, 2)
      await evaluate(`${rail}.click()`)
      await waitFor(() => evaluate('Boolean(document.querySelector("#inspector-panel-files[hidden]")) && !document.querySelector("[data-testid=read-only-code-viewer]")'), 'explorer hidden and preview reader released')
      await evaluate(`${rail}.click()`)
      await waitFor(async () => (await visibleTabs()).length === 2, 'previous explorer tabs restored')
      assert.deepEqual(await visibleTabs(), previousTabs, 'Tab order and active file should survive reopening the Explorer')
      await evaluate(`document.querySelector('[data-testid=file-preview-tabs] [role=tab]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 85, clientY: 90 }))`)
      await waitFor(() => evaluate('Boolean(document.querySelector(".file-preview-tabs__menu [role=menuitem]"))'), 'tab context menu')
      await evaluate('document.querySelector(".file-preview-tabs__menu [role=menuitem]").click()')
      await waitFor(() => evaluate('document.querySelectorAll("[data-testid=file-preview-tabs] [role=tab]").length === 1'), 'close tabs to the right')
      await evaluate(`(() => {
        Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: async (value) => { window.__aioFixtureClipboard = value } })
        document.querySelector('.file-tree__item.is-file').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 85, clientY: 90 }))
      })()`)
      await waitFor(() => evaluate('Boolean(document.querySelector("[data-testid=copy-path-menu-item]"))'), 'file tree copy path menu')
      await evaluate('document.querySelector("[data-testid=copy-path-menu-item]").click()')
      await waitFor(() => evaluate('typeof window.__aioFixtureClipboard === "string"'), 'copied fixture path')
      assert.equal(await evaluate('window.__aioFixtureClipboard'), join(project, fixture.name))
      if (await evaluate(`Boolean(${ideMenu})`)) {
        const detected = await evaluate('window.prime.app.listDesktopIdes()')
        await evaluate(`${ideMenu}.click()`)
        await waitFor(() => evaluate(`(() => {
          const menu = document.querySelector('.sidebar-rail [role=menu]')
          return Boolean(menu && !menu.querySelector('.spin'))
        })()`), 'desktop IDE menu scan')
        const displayed = await evaluate('Array.from(document.querySelectorAll(".sidebar-rail [role=menuitem]"), (item) => item.innerText.trim())')
        assert.equal(displayed.length, detected.length)
        for (const ide of detected) assert(displayed.some((label) => label.includes(ide.name)))
        const menuRank = await evaluate('document.querySelector(".sidebar-rail [role=menuitem] [data-ide-icon]")?.dataset.ideIcon')
        assert.equal(await evaluate(`${ideMenu}.querySelector('[data-ide-icon]')?.dataset.ideIcon`), menuRank)
        for (const ide of detected.filter(({ id }) => id === 'vscode' || id === 'cursor')) {
          await waitFor(() => evaluate(`Boolean(document.querySelector('.sidebar-rail [role=menuitem] [data-ide-icon="${ide.id}"] img')?.naturalWidth)`), `${ide.name} official icon loaded`)
        }
        assert.equal(await evaluate(`${rail}.getAttribute("aria-expanded")`), 'true')
        await evaluate(`${ideMenu}.click()`)
        dom.detectedIdes = detected.map(({ id }) => id)
      }
      const dockWidth = await evaluate('document.querySelector(".workbench-files-pane").getBoundingClientRect().width')
      const treeWidth = await evaluate('document.querySelector(".files-panel__left").getBoundingClientRect().width')
      await evaluate('document.querySelector(".file-preview-tab__close").click()')
      await waitFor(() => evaluate(`Math.abs(document.querySelector('.workbench-files-pane').getBoundingClientRect().width - ${treeWidth}) <= 2`), 'last tab closes and the explorer returns to tree width')
      await waitFor(() => evaluate(openFile), 'reopening the fixture')
      await waitFor(() => evaluate(`Math.abs(document.querySelector('.workbench-files-pane').getBoundingClientRect().width - ${dockWidth}) <= 2`), 'reopening restores the previous preview width')
      await waitFor(() => evaluate(`(() => { const hit = document.querySelector('[data-search-kind=code]'); if (!hit) return false; hit.click(); return true })()`), 'selecting a second tab again')
      await waitFor(async () => (await visibleTabs()).length === 2, 'two tabs available for closing all')
      await evaluate(`document.querySelector('[data-testid=file-preview-tabs] [role=tab]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 85, clientY: 90 }))`)
      await waitFor(() => evaluate('Boolean(document.querySelector("[data-testid=close-all-file-tabs]"))'), 'close all files menu item')
      await evaluate('document.querySelector("[data-testid=close-all-file-tabs]").click()')
      await waitFor(async () => (await visibleTabs()).length === 0, 'all preview tabs closed')
      await waitFor(() => evaluate(`Math.abs(document.querySelector('.workbench-files-pane').getBoundingClientRect().width - ${treeWidth}) <= 2`), 'closing all tabs restores tree width')
      await evaluate(`${rail}.click()`)
      await waitFor(() => evaluate('!document.querySelector("#inspector-panel-files:not([hidden])")'), 'files panel closed by the left rail')
      assert.equal(await evaluate(`${rail}.getAttribute("aria-expanded")`), 'false')
      assert.equal(await evaluate('Boolean(document.querySelector(".sidebar-rail .lucide-panel-left"))'), true)
    }
    const privatePeakSample = memorySamples.reduce((highest, sample) => sample.private > highest.private ? sample : highest)
    const privatePeak = privatePeakSample.private
    const rssPeak = Math.max(...memorySamples.map((sample) => sample.rss))
    const processBreakdown = (sample) => [...sample.processes]
      .sort((left, right) => right.private - left.private)
      .slice(0, 12)
    const result = {
      name: fixture.name,
      mode: fixture.mode,
      bytes: fixture.bytes,
      iteration,
      viewerReadyMs,
      baseline: { rss: baseline.rss, private: baseline.private, count: baseline.count, processes: processBreakdown(baseline) },
      peak: { rss: rssPeak, private: privatePeak, processes: processBreakdown(privatePeakSample) },
      incremental: { rss: rssPeak - baseline.rss, private: privatePeak - baseline.private },
      pass: privatePeak - baseline.private <= memoryLimit,
      dom,
    }
    return result
  } finally {
    socket?.close()
    if (child.exitCode === null) { child.kill(); await Promise.race([once(child, 'exit'), sleep(3000)]) }
  }
}

try {
  await mkdir(project)
  await Promise.all(selectedFixtures.map(createFixture))
  for (let iteration = 1; iteration <= iterations; iteration++) {
    for (const fixture of selectedFixtures) {
      try {
        const result = await runScenario(fixture, iteration)
        results.push(result)
        console.log(JSON.stringify(result))
      } catch (error) {
        const result = { name: fixture.name, mode: fixture.mode, bytes: fixture.bytes, iteration, pass: false, error: error instanceof Error ? error.stack ?? error.message : String(error) }
        results.push(result)
        console.error(JSON.stringify(result))
      }
    }
  }
  const report = { schemaVersion: 1, generatedAt: new Date().toISOString(), memoryLimitBytes: memoryLimit, metric: 'Incremental sum of PrivateMemorySize64 for the exact AIO descendant process tree. WorkingSet64 is secondary evidence.', fixtures: selectedFixtures.map(({ name, mode, bytes }) => ({ name, mode, bytes })), results }
  const reportName = caseFilter ? 'code-viewer-memory-results-' + caseFilter.replace(/[^a-z0-9.-]+/gi, '-') + '.json' : 'code-viewer-memory-results.json'
  await writeFile(join('research/tauri-spike', reportName), JSON.stringify(report, null, 2))
  const failed = results.filter((result) => !result.pass)
  assert.deepEqual(failed.map(({ name, mode, iteration, incremental, error }) => ({ name, mode, iteration, incremental, error })), [])
  console.log('AIO code viewer memory verification passed')
} finally {
  await rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
