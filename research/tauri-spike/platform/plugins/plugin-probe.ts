import { spawn } from 'node:child_process'

const ready = Buffer.from('READY\n')
const stopped = Buffer.from('STOPPED\n')
// Keep the process slot until close, even if the caller has already timed out.
let supervisorActive = false

export async function runPluginProbe(exe: string, signal: AbortSignal): Promise<void> {
  if (process.platform !== 'win32' || typeof exe !== 'string'
    || !/^[a-z]:[\\/][^:*?"<>|\p{Cc}]+\.exe$/iu.test(exe)) {
    throw Error('Invalid plugin probe executable')
  }
  signal.throwIfAborted()
  if (supervisorActive) throw Error('Plugin probe busy')
  return new Promise((resolve, reject) => {
    const child = spawn(exe, ['--aio-plugin-probe-v1'], {
      shell: false, windowsHide: true, stdio: 'pipe',
    })
    supervisorActive = true
    let expected = ready
    let offset = 0
    let failure: Error | undefined
    let grace: NodeJS.Timeout | undefined
    const deadline = setTimeout(() => fail('Plugin probe timed out'), 5000)

    function cancel() {
      fail('Plugin probe revoked')
    }
    function cleanup() {
      clearTimeout(deadline)
      clearTimeout(grace)
      signal.removeEventListener('abort', cancel)
    }
    function fail(message = 'Plugin probe failed') {
      if (failure) return
      failure = Error(message)
      grace = setTimeout(() => {
        cleanup()
        // The supervisor owns the Job deadline and must finish profile cleanup.
        reject(failure)
      }, 250)
      if (!child.stdin.writableEnded) child.stdin.end()
    }

    signal.addEventListener('abort', cancel, { once: true })
    for (const stream of [child, child.stdin, child.stdout, child.stderr]) {
      stream.on('error', () => fail())
    }
    child.stderr.on('data', () => fail())
    child.stdout.on('data', (chunk: Buffer) => {
      if (failure) return
      // Never buffer arbitrary output or accept STOPPED in the READY frame.
      if (!expected.subarray(offset, offset + chunk.length).equals(chunk)) return fail()
      offset += chunk.length
      if (expected === ready && offset === ready.length) {
        expected = stopped
        offset = 0
        child.stdin.end()
      }
    })
    child.once('close', (code, reason) => {
      supervisorActive = false
      cleanup()
      if (failure || code !== 0 || reason || expected !== stopped || offset !== stopped.length
        || !child.stdout.readableEnded || !child.stdin.writableFinished) {
        reject(failure ?? Error('Plugin probe failed'))
      } else {
        resolve()
      }
    })
  })
}
