import { spawn } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

const [hostExe, fixtureExe, roundsArg, modeArg, rawJsonArg] = process.argv.slice(2)
const rounds = Number(roundsArg ?? 100)
const mode = modeArg ?? 'echo'
if (!hostExe || !fixtureExe || !Number.isInteger(rounds) || rounds < 1 || !['echo', 'output'].includes(mode)) {
  console.error('Usage: node verify-plugin-run-scale.mjs <aio-terminal-host.exe> <plugin_run test exe> [rounds] [echo|output] [rawJsonPath]')
  process.exit(2)
}
if (process.platform !== 'win32') {
  console.error('Windows only')
  process.exit(1)
}

const base = mkdtempSync(join(tmpdir(), 'aio-run-scale-'))
const packageRoot = join(base, 'packages', 'demo')
const readonly = join(base, 'readonly')
mkdirSync(readonly, { recursive: true })
mkdirSync(packageRoot, { recursive: true })
copyFileSync(fixtureExe, join(packageRoot, 'plugin.exe'))
writeFileSync(join(readonly, 'authorized.txt'), 'authorized\n')
writeFileSync(join(base, 'private.txt'), 'private\n')

const fixtureName = mode === 'output' ? 'fixture_output' : 'fixture_echo'
const args = ['--exact', fixtureName, '--ignored', '--test-threads=1', '--nocapture']
const hex = (value) => Buffer.from(value, 'utf8').toString('hex')
const frame = [`RUN\t4000\t${64 << 20}\t${args.length}\t1`, hex(packageRoot), hex(join(packageRoot, 'plugin.exe')), ...args.map(hex), hex(readonly), ''].join('\n') + '\n'

function profileNames() {
  try {
    const root = join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'Packages')
    return new Set(readdirSync(root).filter((name) => name.startsWith('aio.run.')))
  } catch {
    return new Set()
  }
}
function percentile(values, p) {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]
}
function stats(values) {
  return {
    min: values.length ? Math.min(...values) : 0,
    median: percentile(values, 0.5),
    p95: percentile(values, 0.95),
    max: values.length ? Math.max(...values) : 0,
  }
}

const beforeProfiles = profileNames()
const results = []
let failed = 0
const started = Date.now()
for (let index = 0; index < rounds; index += 1) {
  const t0 = Date.now()
  const child = spawn(hostExe, ['--aio-plugin-run-v1'], { shell: false, windowsHide: true, stdio: 'pipe' })
  let stdout = ''
  let stderr = ''
  let settled = false
  const done = new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        child.kill()
      } catch {}
      resolve({ code: null, reason: 'timeout', elapsedMs: Date.now() - t0, stdout, stderr })
    }, 10_000)
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8')
    })
    child.once('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code: null, reason: error.message, elapsedMs: Date.now() - t0, stdout, stderr })
    })
    child.once('close', (code, reason) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, reason, elapsedMs: Date.now() - t0, stdout, stderr })
    })
  })
  child.stdin.on('error', () => undefined)
  child.stdin.write(frame)
  const outcome = await done
  const elapsedMs = Date.now() - t0
  let parsed
  try {
    const line = outcome.stdout.trimEnd().split('\n').at(-1) ?? ''
    if (!line.startsWith('RESULT ')) throw Error(line || outcome.stderr || 'missing RESULT')
    parsed = JSON.parse(line.slice('RESULT '.length))
    if (parsed.schemaVersion !== 1 || parsed.status !== 'exited' || parsed.exitCode !== 0) {
      throw Error(`unexpected result ${line}`)
    }
  } catch (error) {
    failed += 1
    console.error(`run ${index + 1} failed after ${elapsedMs}ms: ${error}`)
    continue
  }
  results.push({ elapsedMs, ...parsed, hostOverheadMs: elapsedMs - parsed.durationMs })
}

const afterProfiles = profileNames()
const residual = [...afterProfiles].filter((name) => !beforeProfiles.has(name))
const durations = results.map((item) => item.durationMs)
const launches = results.map((item) => item.launchMs)
const peaks = results.map((item) => item.peakCommitBytes)
const events = results.map((item) => item.eventCount)
const slowest = [...results].sort((a, b) => b.durationMs - a.durationMs)[0]
const output = {
  ok: failed === 0 && residual.length === 0,
  platform: process.platform,
  exe: hostExe,
  fixture: fixtureExe,
  mode: '--aio-plugin-run-v1',
  fixtureMode: mode,
  total: rounds,
  passed: results.length,
  failed,
  elapsedMs: Date.now() - started,
  firstMs: results[0]?.durationMs ?? 0,
  durationMs: stats(durations),
  launchMs: stats(launches),
  peakCommitBytes: stats(peaks),
  eventCount: stats(events),
  outputBytesMax: results.length ? Math.max(...results.map((item) => item.outputBytes)) : 0,
  slowest: slowest ?? null,
  residualCount: residual.length,
  residual,
  fullP5: false,
  scope: 'Sequential Windows controlled-run AppContainer scale check with fixture events; does not establish full P5.',
}

// AppContainer profile teardown can briefly hold the fixture directory, so retry transient removal errors.
let tempCleanupError = null
for (let attempt = 0; attempt < 5; attempt += 1) {
  try {
    rmSync(base, { recursive: true, force: true })
    tempCleanupError = null
    break
  } catch (error) {
    tempCleanupError = String(error)
    const code = error?.code
    if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'ENOTEMPTY') break
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150 * (attempt + 1))
  }
}
output.tempCleanupError = tempCleanupError
if (rawJsonArg) writeFileSync(rawJsonArg, JSON.stringify({ ...output, results }, null, 2) + '\n')
console.log(JSON.stringify(output, null, 2))
process.exit(output.ok && tempCleanupError === null ? 0 : 1)
