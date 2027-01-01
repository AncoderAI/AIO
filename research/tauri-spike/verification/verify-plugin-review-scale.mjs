import { spawn } from 'node:child_process'
import { readdir, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const RUNS = 100
const MODE = '--aio-plugin-review-v1'
const EXPECTED_STDOUT = 'REVIEW 12c08ed\n'
const PROCESS_TIMEOUT_MS = 20_000
const DEFAULT_EXE = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'sidecar', 'aio-terminal-host.exe')

if (process.platform !== 'win32') {
  console.error('This verification only supports Windows')
  process.exit(1)
}

if (process.argv.length > 3) {
  console.error('Usage: node verify-plugin-review-scale.mjs [absolute-path-to-aio-terminal-host.exe]')
  process.exit(1)
}

const requestedExe = process.argv[2]
if (requestedExe !== undefined && !isAbsolute(requestedExe)) {
  console.error('The executable argument must be an absolute path')
  process.exit(1)
}
const exe = requestedExe === undefined ? DEFAULT_EXE : resolve(requestedExe)

const fixtureRows = [
  [0, 0, '.env.local'],
  [1, 498, 'package.json'],
  [250, 250, 'src/test.spec.ts'],
  [12, 0, '中文/文件.rs'],
  [0, 0, '中文\\foo.test.ts'],
  [2147483647, 2147483647, 'tests/Cargo.lock'],
  [500, 0, 'tests/.env'],
]
const frame = fixtureRows
  .map(([added, deleted, path]) => `${added}\t${deleted}\t${Buffer.from(path, 'utf8').toString('hex')}\n`)
  .join('') + '\n'

async function residualDirs(pid) {
  const prefix = `aio.probe.${pid}.`
  const entries = await readdir(tmpdir(), { withFileTypes: true })
  return entries
    .filter((entry) => entry.name.startsWith(prefix))
    .map((entry) => entry.name)
    .sort()
}

function invoke(exePath, requestFrame) {
  return new Promise((resolveInvoke, rejectInvoke) => {
    const started = performance.now()
    const stdout = []
    const stderr = []
    let child
    try {
      child = spawn(exePath, [MODE], {
        cwd: tmpdir(),
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (error) {
      rejectInvoke(error)
      return
    }
    const pid = child.pid
    let timedOut = false
    let pipeError
    let timer
    let settled = false

    const finish = async (exit, error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        child.stdin.destroy()
      } catch {
        // The pipe may already be broken after process exit.
      }
      if (error) {
        rejectInvoke(error)
        return
      }
      const durationMs = performance.now() - started
      let residual = []
      let residualError
      if (pid) {
        try {
          residual = await residualDirs(pid)
        } catch (scanError) {
          residualError = scanError
        }
      }
      resolveInvoke({
        pid,
        durationMs,
        code: exit.code,
        signal: exit.signal,
        stdout: Buffer.concat(stdout).toString('latin1'),
        stderr: Buffer.concat(stderr).toString('utf8'),
        timedOut,
        pipeError,
        residual,
        residualError,
      })
    }

    child.once('error', (error) => finish(null, error))
    child.stdout.on('data', (chunk) => stdout.push(chunk))
    child.stderr.on('data', (chunk) => stderr.push(chunk))
    child.stdin.on('error', (error) => { pipeError = error })
    child.once('exit', () => {
      try {
        child.stdin.destroy()
      } catch {
        // Releasing the parent write handle after exit does not send EOF early.
      }
    })
    child.once('close', (code, signal) => finish({ code, signal }))

    timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill()
      } catch {
        // Exit will report the timeout if termination raced with exit.
      }
    }, PROCESS_TIMEOUT_MS)

    try {
      // Keep stdin open after the frame: Rust cancels on EOF.
      child.stdin.write(requestFrame)
    } catch (error) {
      pipeError = error
      try {
        child.kill()
      } catch {
        // Ignore termination races and settle through the child events.
      }
    }
  })
}

function roundMs(value) {
  return value === null ? null : Number(value.toFixed(2))
}

function median(sorted) {
  if (sorted.length === 0) return null
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0
    ? (sorted[middle - 1] + sorted[middle]) / 2
    : sorted[middle]
}

function p95(sorted) {
  if (sorted.length === 0) return null
  return sorted[Math.ceil(sorted.length * 0.95) - 1]
}

let passed = 0
let attempted = 0
let failure = null
let firstMs = null
const durations = []
const residuals = new Set()

try {
  const info = await stat(exe)
  if (!info.isFile()) throw new Error(`Executable is not a file: ${exe}`)

  for (let index = 1; index <= RUNS; index++) {
    attempted = index
    const result = await invoke(exe, frame)
    const problems = []
    if (result.residualError) problems.push(`residual scan failed: ${result.residualError.message}`)
    if (result.pipeError) problems.push(`stdin failed: ${result.pipeError.message}`)
    if (result.timedOut) problems.push(`timed out after ${PROCESS_TIMEOUT_MS} ms`)
    if (result.code !== 0) problems.push(`exit code ${result.code}`)
    if (result.signal) problems.push(`signal ${result.signal}`)
    if (result.stdout !== EXPECTED_STDOUT) {
      problems.push(`stdout ${JSON.stringify(result.stdout)}`)
    }
    if (result.stderr !== '') problems.push(`stderr ${JSON.stringify(result.stderr)}`)
    for (const name of result.residual) residuals.add(name)
    if (result.residual.length > 0) {
      problems.push(`residual temp dirs ${result.residual.join(', ')}`)
    }

    if (durations.length === 0) firstMs = result.durationMs
    durations.push(result.durationMs)

    if (problems.length > 0) {
      failure = `run ${index} (pid ${result.pid ?? 'unavailable'}): ${problems.join('; ')}`
      break
    }
    passed++
  }
} catch (error) {
  failure = error instanceof Error ? error.message : String(error)
}

const sorted = [...durations].sort((left, right) => left - right)
const residualList = [...residuals].sort()
const report = {
  ok: failure === null && passed === RUNS,
  platform: process.platform,
  exe,
  mode: MODE,
  expectedStdout: EXPECTED_STDOUT,
  total: RUNS,
  attempted,
  passed,
  failed: attempted - passed,
  firstMs: roundMs(firstMs),
  medianMs: roundMs(median(sorted)),
  p95Ms: roundMs(p95(sorted)),
  maxMs: roundMs(sorted.length > 0 ? sorted[sorted.length - 1] : null),
  residualCount: residualList.length,
  residual: residualList,
  fullP5: false,
  scope: 'Sequential Windows host review-mode process scale check with fixed synthetic metadata only; does not establish full P5.',
}
if (failure) report.error = failure

console.log(JSON.stringify(report, null, 2))
if (!report.ok) process.exitCode = 1
