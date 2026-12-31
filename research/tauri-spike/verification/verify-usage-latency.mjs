import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFile, copyFile, cp, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const usageButton = '#workbench-usage-button'
const settingsButton = '#workbench-settings-button'
const fixtureProvider = 'aio-latency-fixture'
const guestInput = 'C:\\AioLatencyInput'
const guestOutput = 'C:\\AioLatencyOutput'
const guestRuntime = 'C:\\AioLatencyWebView2'
const coldRows = 128
const syncRows = 4096

function expectedCards(rows) {
  const number = new Intl.NumberFormat('en')
  const currency = new Intl.NumberFormat('en', {
    style: 'currency', currency: 'USD', currencyDisplay: 'narrowSymbol', maximumFractionDigits: 6,
  })
  return [currency.format(rows / 100), number.format(rows), number.format(rows * 43), '0%']
}

function summarize(samples) {
  assert.equal(samples.length, 30, 'Expected exactly 30 samples')
  const groups = { cold: 1, warm: 19, 'sync-reopen': 10 }
  for (const sample of samples) {
    assert(Number.isFinite(sample.ms) && sample.ms > 0, 'Invalid paint latency')
    assert.equal(sample.duringSync, sample.kind === 'sync-reopen', 'Missing or unexpected sync overlap')
  }
  function stats(group) {
    const ordered = group.map(({ ms }) => ms).sort((a, b) => a - b)
    const percentile = (p) => Number(ordered[Math.ceil(ordered.length * p) - 1].toFixed(2))
    return { count: ordered.length, p50Ms: percentile(0.5), p95Ms: percentile(0.95), maxMs: percentile(1) }
  }
  const report = { all: stats(samples) }
  for (const [kind, count] of Object.entries(groups)) {
    const group = samples.filter((sample) => sample.kind === kind)
    assert.equal(group.length, count, 'Unexpected count for ' + kind)
    report[kind] = stats(group)
  }
  return report
}

function sandboxConfig(root, runtime) {
  const xml = (value) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  const mapping = (host, guest, readOnly) =>
    `<MappedFolder><HostFolder>${xml(host)}</HostFolder><SandboxFolder>${guest}</SandboxFolder><ReadOnly>${readOnly}</ReadOnly></MappedFolder>`
  return `<Configuration>
  <Networking>Disable</Networking>
  <ClipboardRedirection>Disable</ClipboardRedirection>
  <PrinterRedirection>Disable</PrinterRedirection>
  <MappedFolders>
    ${mapping(join(root, 'input'), guestInput, true)}
    ${mapping(join(root, 'output'), guestOutput, false)}
    ${runtime ? mapping(runtime, guestRuntime, true) : ''}
  </MappedFolders>
  <LogonCommand><Command>cmd.exe /d /c ${guestInput}\\run.cmd</Command></LogonCommand>
</Configuration>`
}

async function waitFor(check, label, timeout = 30_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const result = await check()
    if (result) return result
    await delay(25)
  }
  throw new Error('Timed out waiting for ' + label)
}

async function reservePort() {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  await new Promise((done) => server.close(done))
  return port
}

async function attach(url) {
  const socket = new WebSocket(url)
  try {
    await once(socket, 'open', { signal: AbortSignal.timeout(10_000) })
  } catch (error) {
    socket.close()
    throw error
  }
  let sequence = 0
  const pending = new Map()
  socket.addEventListener('message', ({ data }) => {
    const reply = JSON.parse(data)
    pending.get(reply.id)?.(reply)
  })
  function call(method, params = {}) {
    return new Promise((done, fail) => {
      const id = ++sequence
      const timeout = setTimeout(() => {
        pending.delete(id)
        fail(new Error('CDP timeout: ' + method))
      }, 10_000)
      pending.set(id, (reply) => {
        clearTimeout(timeout)
        pending.delete(id)
        if (reply.error) fail(new Error(JSON.stringify(reply.error)))
        else done(reply.result)
      })
      try {
        socket.send(JSON.stringify({ id, method, params }))
      } catch (error) {
        clearTimeout(timeout)
        pending.delete(id)
        fail(error)
      }
    })
  }
  async function evaluate(fn, ...args) {
    const expression = `(${fn})(...${JSON.stringify(args)})`
    const reply = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (reply.exceptionDetails) {
      throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text)
    }
    return reply.result.value
  }
  return { call, evaluate, close: () => socket.close() }
}

async function benchmark(executable, root, runtime) {
  const profile = join(process.env.APPDATA, 'ai.ancoder.work.spike')
  const usage = join(profile, 'usage')
  const measurements = join(usage, 'measurements.jsonl')
  const samples = []
  await mkdir(usage, { recursive: true })
  async function seed(tag, rows) {
    const timestamp = Date.now()
    const lines = Array.from({ length: rows }, (_, index) => JSON.stringify({
      id: `latency-${tag}-${index}`, timestamp, source: 'gateway', app: 'codex',
      provider: fixtureProvider, model: 'latency-fixture', inputTokens: 42, outputTokens: 1,
      cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.01,
    }))
    await appendFile(measurements, lines.join('\n') + '\n')
  }
  await seed('cold', coldRows)
  const port = await reservePort()
  const app = spawn(executable, [], {
    cwd: dirname(executable),
    env: {
      ...process.env,
      WEBVIEW2_USER_DATA_FOLDER: join(root, 'webview'),
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --disable-background-timer-throttling --disable-renderer-backgrounding`,
      ...(runtime && { WEBVIEW2_BROWSER_EXECUTABLE_FOLDER: runtime }),
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let launchError
  let stderr = ''
  let cdp
  app.on('error', (error) => { launchError = error })
  app.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-8000) })
  try {
    const page = await waitFor(async () => {
      if (launchError) throw launchError
      if (app.exitCode !== null) throw new Error(`AIO exited ${app.exitCode}: ${stderr}`)
      try {
        const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(500) })
        const pages = await response.json()
        return pages.find(({ type, url }) => type === 'page' && /^https?:\/\/tauri\.localhost(?:\/|$)/.test(url))
      } catch {
        return undefined
      }
    }, 'Release WebView2 page (check bundled sidecars and guest WebView2 Runtime)', 60_000)
    cdp = await attach(page.webSocketDebuggerUrl)
    const { call, evaluate } = cdp
    await call('Emulation.setFocusEmulationEnabled', { enabled: true })
    await waitFor(() => evaluate((selector) => Boolean(
      window.prime?.usage?.query && document.querySelector('.app-shell[data-ready="true"]')
      && document.querySelector(selector),
    ), usageButton), 'workbench readiness')
    await evaluate(() => window.prime.settings.update({ locale: 'en' }))

    const point = (selector) => evaluate((target) => {
      const button = document.querySelector(target)
      if (!button || button.disabled) throw new Error('Unavailable button: ' + target)
      const rect = button.getBoundingClientRect()
      const x = rect.left + rect.width / 2
      const y = rect.top + rect.height / 2
      if (!button.contains(document.elementFromPoint(x, y))) throw new Error('Obscured button: ' + target)
      return { x, y }
    }, selector)
    async function click(location) {
      await call('Input.dispatchMouseEvent', { type: 'mousePressed', ...location, button: 'left', buttons: 1, clickCount: 1 })
      await call('Input.dispatchMouseEvent', { type: 'mouseReleased', ...location, button: 'left', clickCount: 1 })
    }
    async function closeUsage() {
      await click(await point(settingsButton))
      await waitFor(() => evaluate((selector) => !document.querySelector('.usage-dashboard')
        && !document.querySelector(selector).hasAttribute('aria-current'), usageButton), 'Usage view to unmount')
    }
    let committedRows = coldRows
    async function sample(kind, index) {
      if (index) await closeUsage()
      const sync = kind === 'sync-reopen'
      const nextRows = committedRows + (sync ? syncRows : 0)
      const finalCards = expectedCards(nextRows)
      const acceptedCards = sync ? [expectedCards(committedRows), finalCards] : [finalCards]
      if (sync) await seed(index, syncRows)
      const location = await point(usageButton)
      await evaluate((selector, provider, startSync, accepted, expectedRows) => {
        const probe = { pending: false, sample: undefined, error: undefined }
        window.__aioUsageLatency = probe
        const button = document.querySelector(selector)
        button.addEventListener('click', (event) => {
          if (!event.isTrusted) {
            probe.error = 'Expected trusted CDP mouse input'
            return
          }
          const start = event.timeStamp
          const duringSync = probe.pending
          let consecutive = 0
          const frame = () => {
            const dashboard = document.querySelector('.usage-dashboard')
            const alert = dashboard?.querySelector('[role=alert]')
            if (alert) {
              probe.error = alert.textContent
              return
            }
            const cards = Array.from(dashboard?.querySelectorAll('.usage-cards .usage-panel strong') ?? [])
            const hasFixture = Array.from(dashboard?.querySelectorAll('option') ?? [])
              .some((option) => option.value === provider)
            const visible = cards.length === 4 && cards.every((card) => {
              const rect = card.getBoundingClientRect()
              return card.textContent.trim() && card.checkVisibility({ checkVisibilityCSS: true })
                && rect.width && rect.height && rect.top >= 0 && rect.bottom <= innerHeight
            })
            const values = cards.map((card) => card.textContent.trim())
            const fixtureTotals = accepted.some((expected) => expected.every((value, index) => values[index] === value))
            consecutive = visible && hasFixture && fixtureTotals ? consecutive + 1 : 0
            // The render opportunity between these callbacks allows the first visible frame to paint.
            if (consecutive === 2) probe.sample = { ms: performance.now() - start, duringSync, cards: values }
            else requestAnimationFrame(frame)
          }
          requestAnimationFrame(frame)
        }, { capture: true, once: true })
        if (startSync) {
          probe.pending = true
          window.prime.usage.query({ range: '24h', page: 1, pageSize: 25, refresh: true }).then(
            ({ overview }) => {
              if (overview.requests !== expectedRows || overview.totalTokens !== expectedRows * 43
                || Math.abs(overview.costUsd - expectedRows / 100) > 0.000001) {
                probe.error = 'Background refresh returned unexpected fixture totals'
              }
              probe.pending = false
            },
            (error) => {
              probe.error = String(error)
              probe.pending = false
            },
          )
        }
      }, usageButton, fixtureProvider, sync, acceptedCards, nextRows)
      await click(location)
      const result = await waitFor(async () => {
        const probe = await evaluate(() => window.__aioUsageLatency)
        if (probe.error) throw new Error(probe.error)
        return probe.sample
      }, `painted Usage cards for sample ${index + 1}`, 60_000)
      assert.equal(result.duringSync, sync, `Unexpected sync overlap for sample ${index + 1}`)
      await waitFor(() => evaluate((expected) => {
        const probe = window.__aioUsageLatency
        const alert = document.querySelector('.usage-dashboard [role=alert]')
        if (probe.error || alert) throw new Error(probe.error ?? alert.textContent)
        const values = Array.from(document.querySelectorAll('.usage-cards .usage-panel strong'), (card) => card.textContent.trim())
        const refresh = document.querySelector('.usage-refresh')
        return !probe.pending && refresh && !refresh.disabled && expected.every((value, index) => values[index] === value)
      }, finalCards), 'refresh and final fixture totals', 60_000)
      committedRows = nextRows
      samples.push({ index: index + 1, kind, ...result })
    }
    const schedule = ['cold', ...Array(19).fill('warm'), ...Array(10).fill('sync-reopen')]
    for (const [index, kind] of schedule.entries()) await sample(kind, index)
    return { measurement: 'trusted click to second frame with visible fixture cards', samples, stats: summarize(samples) }
  } finally {
    cdp?.close()
    if (app.pid && app.exitCode === null && app.signalCode === null) app.kill()
  }
}

async function runGuest() {
  // This mode is called only by the generated Windows Sandbox logon command.
  assert.equal(process.env.USERNAME?.toLowerCase(), 'wdagutilityaccount', 'Guest mode requires the Windows Sandbox account')
  assert.equal(process.env.AIO_USAGE_LATENCY_SANDBOX, '1', 'Guest mode must be started by the sandbox logon command')
  let report
  try {
    const root = await mkdtemp(join(tmpdir(), 'aio-usage-latency-'))
    const config = JSON.parse(await readFile(join(guestInput, 'run.json'), 'utf8'))
    const release = join(root, 'release')
    await cp(join(guestInput, 'release'), release, { recursive: true })
    report = await benchmark(join(release, config.executable), root, config.fixedRuntime ? guestRuntime : undefined)
  } catch (error) {
    report = { error: error.stack ?? String(error) }
  }
  const partial = join(guestOutput, 'report.tmp')
  await writeFile(partial, JSON.stringify(report, null, 2))
  await rename(partial, join(guestOutput, 'report.json'))
  // The disposable guest owns the AIO process tree and its profiles.
  spawn(join(process.env.SystemRoot, 'System32', 'shutdown.exe'), ['/s', '/t', '0'], { stdio: 'ignore' }).unref()
}

async function runHost(args) {
  const [exe, runtimeFlag, runtimeFolder, ...extra] = args
  if (process.platform !== 'win32' || !exe || extra.length
    || (runtimeFlag !== undefined && (runtimeFlag !== '--webview2-runtime' || !runtimeFolder))) {
    throw new Error('Usage on Windows: node verify-usage-latency.mjs <extracted Release AIO executable> [--webview2-runtime <fixed runtime folder>]')
  }
  const executable = resolve(exe)
  const runtime = runtimeFolder && resolve(runtimeFolder)
  const sandbox = join(process.env.SystemRoot, 'System32', 'WindowsSandbox.exe')
  await stat(sandbox).catch(() => { throw new Error('Windows Sandbox is required for Release isolation. Enable it before running this verifier.') })
  assert(/\.exe$/i.test(executable) && (await stat(executable)).isFile(), 'Expected the extracted Release executable')
  const sidecars = join(dirname(executable), 'probe-sidecar')
  assert((await stat(join(sidecars, 'workbench-service.cjs'))).isFile(), 'Place the extracted probe-sidecar directory beside the Release executable')
  if (runtime) assert((await stat(join(runtime, 'msedgewebview2.exe'))).isFile(), 'Expected a fixed WebView2 Runtime folder')
  const temp = resolve(tmpdir())
  const root = await mkdtemp(join(temp, 'aio-usage-latency-'))
  let launcher
  try {
    const input = join(root, 'input')
    const release = join(input, 'release')
    await mkdir(release, { recursive: true })
    await mkdir(join(root, 'output'))
    await cp(sidecars, join(release, 'probe-sidecar'), { recursive: true, dereference: true })
    await copyFile(executable, join(release, basename(executable)))
    await copyFile(process.execPath, join(input, 'node.exe'))
    await copyFile(fileURLToPath(import.meta.url), join(input, 'verify.mjs'))
    await writeFile(join(input, 'run.json'), JSON.stringify({ executable: basename(executable), fixedRuntime: Boolean(runtime) }))
    await writeFile(join(input, 'run.cmd'), [
      '@echo off',
      'set AIO_USAGE_LATENCY_SANDBOX=1',
      `${guestInput}\\node.exe ${guestInput}\\verify.mjs --sandbox-guest > ${guestOutput}\\guest.log 2>&1`,
      `if errorlevel 1 echo failed > ${guestOutput}\\failed.txt`,
      '',
    ].join('\r\n'))
    const config = join(root, 'usage-latency.wsb')
    await writeFile(config, sandboxConfig(root, runtime))
    launcher = spawn(sandbox, [config], { stdio: 'ignore' })
    let launchError
    launcher.on('error', (error) => { launchError = error })
    const readOptional = (path) => readFile(path, 'utf8').catch((error) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    const report = await waitFor(async () => {
      if (launchError) throw launchError
      if (launcher.exitCode) throw new Error('Windows Sandbox launcher exited ' + launcher.exitCode)
      if (await readOptional(join(root, 'output', 'failed.txt'))) throw new Error('Sandbox guest command failed')
      const result = await readOptional(join(root, 'output', 'report.json'))
      return result && JSON.parse(result)
    }, 'Sandbox results', 15 * 60_000).catch(async (error) => {
      const log = await readOptional(join(root, 'output', 'guest.log'))
      throw new Error(error.message + (log ? '\n' + log : ''))
    })
    if (report.error) throw new Error(report.error)
    summarize(report.samples)
    console.log(JSON.stringify(report, null, 2))
  } finally {
    if (launcher?.pid && launcher.exitCode === null && launcher.signalCode === null) {
      await Promise.race([once(launcher, 'exit'), delay(15_000)])
      if (launcher.exitCode === null && launcher.signalCode === null) launcher.kill()
    }
    assert.equal(dirname(resolve(root)), temp)
    assert(basename(root).startsWith('aio-usage-latency-'))
    await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 })
  }
}

// Run with --self-test to exercise the acceptance checks without launching Windows Sandbox.
function selfTest() {
  const samples = [
    { kind: 'cold', ms: 10, duringSync: false },
    ...Array.from({ length: 19 }, () => ({ kind: 'warm', ms: 20, duringSync: false })),
    ...Array.from({ length: 10 }, () => ({ kind: 'sync-reopen', ms: 30, duringSync: true })),
  ]
  assert.deepEqual(summarize(samples).all, { count: 30, p50Ms: 20, p95Ms: 30, maxMs: 30 })
  assert.throws(() => summarize(samples.slice(1)), /30 samples/)
  assert.throws(() => summarize([...samples.slice(0, -1), { ...samples.at(-1), duringSync: false }]), /overlap/)
  assert.throws(() => summarize([{ ...samples[0], ms: NaN }, ...samples.slice(1)]), /latency/)
  assert.deepEqual(expectedCards(128), ['$1.28', '128', '5,504', '0%'])
  const config = sandboxConfig('C:\\TEMP\\A & B')
  assert.match(config, /A &amp; B/)
  assert.match(config, /<Networking>Disable<\/Networking>/)
  assert.equal((config.match(/<ReadOnly>false<\/ReadOnly>/g) ?? []).length, 1)
}

const args = process.argv.slice(2)
if (args[0] === '--self-test') {
  selfTest()
  console.log('Usage latency verifier self-test passed')
} else if (args[0] === '--sandbox-guest') {
  await runGuest()
} else {
  await runHost(args)
}
