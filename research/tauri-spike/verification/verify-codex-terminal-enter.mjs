import assert from 'node:assert/strict'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, isAbsolute, join, resolve } from 'node:path'

const cli = process.argv[2]
if (process.platform !== 'win32' || !cli || !isAbsolute(cli)) {
  throw new Error('Usage from the repository root: node research/tauri-spike/verification/verify-codex-terminal-enter.mjs <absolute Codex executable>')
}
const root = await mkdtemp(resolve('.aio-enter-test-'))
const profile = join(root, 'profile')
const project = join(root, 'project')
const codexHome = join(root, 'codex-home')
const requests = []
const paths = []
const model = 'gpt-6.2-astra'
const server = createServer(async (request, response) => {
  paths.push(request.url)
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  if (new URL(request.url, 'http://127.0.0.1').pathname.endsWith('/responses')) {
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const result = { id: 'resp_' + requests.length, object: 'response', status: 'completed', model, output: [], usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 } }
    for (const type of ['response.created', 'response.completed']) {
      response.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, response: result }) + '\n\n')
    }
    response.end()
    return
  }
  response.writeHead(404).end()
})
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
async function wait(check, title, ms = 20000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const result = await check()
    if (result) return result
    await sleep(100)
  }
  throw new Error('Timed out: ' + title)
}
let child, socket, diagnostic
try {
  await Promise.all([mkdir(project), mkdir(codexHome)])
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const mock = 'http://127.0.0.1:' + server.address().port + '/v1'
  await writeFile(join(codexHome, 'config.toml'), `model = "${model}"\nmodel_provider = "aio_fixture"\n[model_providers.aio_fixture]\nname = "Local mock"\nbase_url = "${mock}"\nenv_key = "OPENAI_API_KEY"\nwire_api = "responses"\n[projects.'${project}']\ntrust_level = "trusted"\n`)
  await writeFile(join(codexHome, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'local-test-fixture' }))
  const reserve = createServer().listen(0, '127.0.0.1')
  await once(reserve, 'listening')
  const port = reserve.address().port
  await new Promise(r => reserve.close(r))
  child = spawn(resolve('research/tauri-spike/src-tauri/target/debug/ancoder-tauri-spike.exe'),
    ['--terminal-automation', profile, project], {
      env: { ...process.env, CODEX_HOME: codexHome, OPENAI_API_KEY: 'local-test-fixture',
        Path: dirname(cli) + ';' + process.env.Path,
        OPENAI_BASE_URL: mock, NO_PROXY: 'localhost,127.0.0.1', HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '',
        WEBVIEW2_USER_DATA_FOLDER: join(root, 'webview'),
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=' + port },
      windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
    })
  let stderr = ''
  child.stderr.on('data', data => { stderr = (stderr + data).slice(-1000) })
  const page = await wait(async () => {
    if (child.exitCode !== null) throw new Error('AIO exited ' + child.exitCode + ': ' + stderr)
    try { return (await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()).find(p => p.type === 'page') } catch { return undefined }
  }, 'WebView2 debugging page')
  socket = new WebSocket(page.webSocketDebuggerUrl)
  await once(socket, 'open')
  let id = 0
  const pending = new Map()
  socket.addEventListener('message', ({ data }) => {
    const msg = JSON.parse(data)
    pending.get(msg.id)?.(msg)
  })
  const cdp = (method, params = {}) => new Promise((resolve, reject) => {
    const requestId = ++id
    const timer = setTimeout(() => { pending.delete(requestId); reject(new Error('CDP timeout: ' + method)) }, 5000)
    pending.set(requestId, reply => {
      clearTimeout(timer)
      pending.delete(requestId)
      if (reply.error) reject(new Error(JSON.stringify(reply.error)))
      else resolve(reply.result)
    })
    socket.send(JSON.stringify({ id: requestId, method, params }))
  })
  const evaluate = async expression => {
    const reply = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text)
    return reply.result.value
  }
  diagnostic = () => evaluate('({title: document.title, prime:Boolean(window.prime), keys:window.keyEvents, text: document.body.innerText.slice(0,650)})')
  await wait(() => evaluate('Boolean(window.prime && document.querySelector(".app-shell[data-ready=true]"))'), 'workbench')
  await evaluate(`(async () => {
    const args = (channel, args) => window.__TAURI__.core.invoke('desktop_request', { channel, args })
    try {
      await args('coding-plugins:set', ['codex', 'install'])
    } catch (error) { throw new Error(String(error)) }
  })()`)
  await cdp('Page.reload')
  await wait(() => evaluate('Boolean(document.querySelector("[data-testid=coding-runtime-select] button, [data-testid=terminal-workspace-input] button[aria-haspopup=menu]"))'), 'runtime picker')
  await evaluate(`window.aioTestOutput = ''; window.prime.terminal.onData(event => { window.aioTestOutput += event.data }); (document.querySelector('[data-testid=coding-runtime-select] button') || document.querySelector('[data-testid=terminal-workspace-input] button[aria-haspopup=menu]')).click()`)
  await wait(() => evaluate(`[...document.querySelectorAll('[role=menuitemradio], [role=menuitem]')].find(node => node.textContent.trim() === 'Codex' && !node.disabled)?.click() ?? Boolean([...document.querySelectorAll('[role=tab]')].find(node => node.textContent.includes('Codex')))`), 'Codex terminal')
  await wait(() => evaluate(`Boolean(document.querySelector('.terminal-surface:not([hidden]) .xterm-helper-textarea') && window.aioTestOutput.includes('Ask Codex'))`), 'Codex editor')
  await evaluate(`document.querySelector('.terminal-surface:not([hidden]) .xterm-helper-textarea').focus()`)
  await evaluate(`window.keyEvents = []; for (const name of ['keydown','compositionstart','compositionend']) window.addEventListener(name, e => window.keyEvents.push([e.type,e.key,e.keyCode,e.isComposing,e.isTrusted]), true)`)
  const key = async (name, code, vk, text, modifiers = 0) => {
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: name, code, windowsVirtualKeyCode: vk, text, modifiers })
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code, windowsVirtualKeyCode: vk, modifiers })
  }
  const english = 'aioqwerty'
  for (const ch of english) await key(ch, 'Key' + ch.toUpperCase(), ch.toUpperCase().charCodeAt(0), ch)
  const chinese = '中文输入验证'
  await cdp('Input.imeSetComposition', { text: 'zhongwen', selectionStart: 8, selectionEnd: 8 })
  await cdp('Input.insertText', { text: chinese })
  await wait(() => evaluate(`document.body.innerText.includes(${JSON.stringify(chinese)})`), 'Chinese composition commit')
  await key('Enter', 'Enter', 13)
  const wanted = english + chinese
  const latestUser = request => request.input?.findLast(item => item.role === 'user')?.content?.map(item => item.text).join('') ?? ''
  const matches = text => requests.filter(request => latestUser(request).includes(text))
  await wait(() => matches(wanted).length > 0, 'exact keyboard prompt in local Responses request')
  await sleep(500)
  assert.ok(matches(wanted).length >= 1)
  const composerPrompt = 'AIO 外层 Composer 中文提交验证'
  const composerSelector = 'document.querySelector("[data-testid=terminal-workspace-draft], .composer textarea")'
  await wait(() => evaluate(`Boolean(${composerSelector})`), 'outer Composer')
  await evaluate(`(() => {
    const input = document.querySelector('[data-testid=terminal-workspace-draft], .composer textarea')
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    setter.call(input, ${JSON.stringify(composerPrompt)})
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new Event('change', { bubbles: true }))
    return input.value
  })()`)
  await wait(() => evaluate(`document.querySelector('[data-testid=terminal-workspace-draft], .composer textarea')?.value === ${JSON.stringify(composerPrompt)}`), 'outer Composer draft')
  await evaluate(`document.querySelector('[data-testid=terminal-workspace-draft], .composer textarea')?.focus()`)
  const composerMatchesBefore = matches(composerPrompt).length
  await key('Enter', 'Enter', 13)
  await wait(() => matches(composerPrompt).length > composerMatchesBefore, 'outer Composer task in local Responses request')
  await sleep(500)
  assert.equal(matches(composerPrompt).length - composerMatchesBefore, 1)
  console.log('WebView2 terminal keyboard and outer Composer CJK Enter each produced one exact local Responses request')
} catch (error) {
  console.error(JSON.stringify({ paths, user: requests.map(r => r.input?.filter(i => i.role === 'user').map(i => i.content)) }, null, 2))
  if (diagnostic) console.error(await diagnostic().catch(() => {}))
  throw error
} finally {
  socket?.close()
  if (child && child.exitCode === null) {
    child.kill()
    await Promise.race([once(child, 'exit'), sleep(2000)])
  }
  server.closeAllConnections()
  server.close()
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
