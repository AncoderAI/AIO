import { spawn } from 'node:child_process'
import type { GitStatus } from '../../../../src/types/api'

const maxBytes = 65536
const maxFiles = 200
const prefix = 'REVIEW '
// Rust's plugin_probe::LIMIT plus five seconds for Job cleanup.
const supervisorLimitMs = 15_000 + 5_000
let supervisorActive = false

function validCount(value: number) {
  return Number.isInteger(value) && value >= 0 && value <= 2147483647
}

function encodeReview(status: GitStatus) {
  if (status.isRepo !== true || status.error || !Array.isArray(status.files)) {
    throw Error('Git status unavailable')
  }
  const files = []
  let body = ''
  for (const file of status.files) {
    if (files.length === maxFiles) break
    const { path, additions, deletions } = file
    if (!validCount(additions) || !validCount(deletions) || typeof path !== 'string'
      || !path || path.includes('\0')) throw Error('Invalid review file')
    const counts = `${additions}\t${deletions}\t`
    // All wire characters are ASCII. Reserve both the row LF and the final blank line.
    if (body.length + counts.length + 2 * Buffer.byteLength(path) + 2 > maxBytes) break
    const bytes = Buffer.from(path)
    if (bytes.toString() !== path) throw Error('Invalid review path')
    body += `${counts}${bytes.toString('hex')}\n`
    files.push({ path, additions, deletions })
  }
  return { body: `${body}\n`, files, truncated: status.truncated === true || files.length < status.files.length }
}

export async function runPluginReview(exe: string, status: GitStatus, signal: AbortSignal) {
  if (process.platform !== 'win32' || typeof exe !== 'string'
    || !/^[a-z]:[\\/][^:*?"<>|\p{Cc}]+\.exe$/iu.test(exe)) {
    throw Error('Invalid plugin review executable')
  }
  const { body, files, truncated } = encodeReview(status)
  signal.throwIfAborted()
  if (supervisorActive) throw Error('Plugin review busy')
  const flags = await new Promise<string>((resolve, reject) => {
    const child = spawn(exe, ['--aio-plugin-review-v1'], {
      shell: false, windowsHide: true, stdio: 'pipe',
    })
    supervisorActive = true
    let output = ''
    let failure: Error | undefined
    let closed = false
    let grace: NodeJS.Timeout | undefined
    const deadline = setTimeout(() => fail('Plugin review timed out'), 5000)
    const watchdog = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // Termination can race with exit. Only close releases the slot.
      }
    }, supervisorLimitMs)
    child.once('exit', () => clearTimeout(watchdog))

    function cancel() {
      fail('Plugin review revoked')
    }
    function cleanup() {
      clearTimeout(deadline)
      clearTimeout(grace)
      signal.removeEventListener('abort', cancel)
    }
    function fail(message = 'Plugin review failed') {
      if (closed || failure) return
      failure = Error(message)
      // EOF requests cleanup. The supervisor owns the Job and the slot until close.
      grace = setTimeout(() => {
        cleanup()
        reject(failure)
      }, 250)
      try {
        if (!child.stdin.writableEnded) child.stdin.end()
      } catch {
        // Keep the watchdog armed if the pipe is already broken.
      }
    }

    signal.addEventListener('abort', cancel, { once: true })
    for (const stream of [child, child.stdin, child.stdout, child.stderr]) {
      stream.on('error', () => fail())
    }
    child.stderr.on('data', () => fail())
    child.stdout.on('data', (chunk: Buffer) => {
      if (failure) return
      if (output.length + chunk.length > prefix.length + files.length + 1) return fail()
      // latin1 preserves the high bit, unlike Node's ASCII decoder.
      output += chunk.toString('latin1')
      if (!output.startsWith(prefix.slice(0, output.length))
        || /[^0-9a-f]/.test(output.slice(prefix.length, prefix.length + files.length))
        || (output.length > prefix.length + files.length && !output.endsWith('\n'))) fail()
    })
    child.once('close', (code, reason) => {
      closed = true
      clearTimeout(watchdog)
      supervisorActive = false
      cleanup()
      if (failure || code !== 0 || reason || !child.stdout.readableEnded
        || output.length !== prefix.length + files.length + 1) {
        reject(failure ?? Error('Plugin review failed'))
      } else {
        resolve(output.slice(prefix.length, -1))
      }
    })
    try {
      child.stdin.write(body)
    } catch {
      fail()
    }
  })
  return { truncated, files: files.map((file, i) => ({ ...file, flags: Number.parseInt(flags[i], 16) })) }
}
