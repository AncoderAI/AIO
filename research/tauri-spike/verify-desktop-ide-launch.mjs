import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { dirname, isAbsolute, join } from 'node:path'

const [executable, ...options] = process.argv.slice(2)
if (process.platform !== 'win32' || !executable || !isAbsolute(executable)) {
  throw new Error('Usage on Windows: node verify-desktop-ide-launch.mjs <absolute debug AIO executable> [--electron-node-env]')
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const parent = await realpath(process.cwd())
const root = await mkdtemp(join(parent, '.aio-desktop-ide-test-'))
const projectName = 'aio-ide-project-' + root.slice(-6)
const project = join(root, projectName)
const ideData = join(root, 'vscode')
const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')

function codeWindows() {
  const json = execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command',
    '@(Get-Process -Name Code -ErrorAction SilentlyContinue | Where-Object MainWindowHandle -ne 0 | Select-Object Id,MainWindowTitle) | ConvertTo-Json -Compress',
  ], { encoding: 'utf8', timeout: 5_000, windowsHide: true })
  const result = JSON.parse(json.trim() || '[]')
  return Array.isArray(result) ? result : [result]
}

async function waitFor(check, title, timeout = 30_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const result = await check()
    if (result) return result
    await delay(200)
  }
  throw new Error('Timed out waiting for ' + title)
}

let child, socket, ideProcess
try {
  await Promise.all([mkdir(project), mkdir(ideData)])
  const portServer = createServer()
  portServer.listen(0, '127.0.0.1')
  await once(portServer, 'listening')
  const debugPort = portServer.address().port
  await new Promise((resolve, reject) => portServer.close((error) => error ? reject(error) : resolve()))
  const env = {
    ...process.env,
    VSCODE_APPDATA: ideData,
    VSCODE_PORTABLE: ideData,
    WEBVIEW2_USER_DATA_FOLDER: join(root, 'webview'),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=' + debugPort,
  }
  if (options.includes('--electron-node-env')) env.ELECTRON_RUN_AS_NODE = '1'
  child = spawn(executable, ['--terminal-automation', join(root, 'profile'), project], { env, windowsHide: true, stdio: 'ignore' })

  await once(child, 'spawn')

  const page = await waitFor(async () => {
    if (child.exitCode !== null) throw new Error('AIO exited ' + child.exitCode)
    try {
      const pages = await (await fetch('http://127.0.0.1:' + debugPort + '/json/list')).json()
      return pages.find(({ type }) => type === 'page')
    } catch { return undefined }
  }, 'AIO WebView2')
  socket = new WebSocket(page.webSocketDebuggerUrl)
  await once(socket, 'open')
  let sequence = 0
  const pending = new Map()
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data)
    pending.get(message.id)?.(message)
  })
  const evaluate = (expression) => new Promise((resolve, reject) => {
    const id = ++sequence
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('CDP evaluation timed out')) }, 5_000)
    pending.set(id, ({ result, error }) => {
      clearTimeout(timer)
      pending.delete(id)
      if (error || result.exceptionDetails) reject(new Error(error?.message ?? result.exceptionDetails.text))
      else resolve(result.result.value)
    })
    socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }))
  })
  const launchMenu = 'document.querySelector("[data-testid=desktop-ide-menu-trigger]")'
  const vscodeItem = '[...document.querySelectorAll(".desktop-ide-menu [role=menuitem]")].find((item) => item.textContent.includes("Visual Studio Code"))'
  await waitFor(() => evaluate('Boolean(document.querySelector(".app-shell[data-ready=true]") && ' + launchMenu + ')'), 'AIO IDE menu')
  await waitFor(() => evaluate('document.querySelector(".title-toolbar__identity strong")?.textContent === ' + JSON.stringify(projectName)), 'active fixture project')
  await evaluate(launchMenu + '.click()')
  await waitFor(() => evaluate('Boolean(' + vscodeItem + ')'), 'Visual Studio Code menu item')
  await evaluate(vscodeItem + '.click()')

  ideProcess = await waitFor(async () => {
    const error = await evaluate('document.querySelector(".desktop-ide-menu [role=alert]")?.textContent')
    if (error) throw new Error('AIO IDE menu reported ' + error)
    return codeWindows().find(({ MainWindowTitle }) => MainWindowTitle?.includes(projectName))
  }, 'a visible VS Code window for ' + projectName)
  assert.match(ideProcess.MainWindowTitle, /Visual Studio Code/)
  console.log('AIO IDE menu opened the authorized project in a visible VS Code window' +
    (options.includes('--electron-node-env') ? ' with an inherited Electron CLI environment' : ''))
} finally {
  socket?.close()
  if (ideProcess) {
    const stillOwned = codeWindows().some(({ Id, MainWindowTitle }) => Id === ideProcess.Id && MainWindowTitle?.includes(projectName))
    if (stillOwned) execFileSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'),
      ['/PID', String(ideProcess.Id), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
  }
  if (child && child.exitCode === null) {
    child.kill()
    await Promise.race([once(child, 'exit'), delay(2_000)])
  }
  if (dirname(root) === parent && await realpath(root) === root) {
    await rm(root, { recursive: true, maxRetries: 8, retryDelay: 150 })
  }
}
