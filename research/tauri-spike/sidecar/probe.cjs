const { createInterface } = require('node:readline')
const { execFile, spawn } = require('node:child_process')
const { mkdir, stat } = require('node:fs/promises')
const { StringDecoder } = require('node:string_decoder')
const path = require('node:path')

const input = createInterface({ input: process.stdin })
input.once('line', async (line) => {
  try {
    const request = JSON.parse(line)
    if (request.id !== 1 || request.type !== 'handshake') throw new Error('Unexpected request')
    const response = { id: request.id, protocol: 1, node: process.version }
    if (process.argv[2] === '--omp-probe') {
      response.omp = await probeOmp(process.argv[3], process.argv[4])
    } else if (process.argv.length > 2) {
      throw new Error('Unexpected arguments')
    }
    process.stdout.write(JSON.stringify(response) + '\n')
  } catch (error) {
    process.stderr.write(boundedMessage(error) + '\n')
    process.exitCode = 1
  } finally {
    input.close()
    process.stdin.pause()
  }
})

async function probeOmp(executable, sandbox) {
  if (!path.isAbsolute(executable ?? '') || !path.isAbsolute(sandbox ?? '')) {
    throw new Error('OMP probe paths must be absolute')
  }
  const [executableStat, sandboxStat] = await Promise.all([stat(executable), stat(sandbox)])
  if (!executableStat.isFile() || !sandboxStat.isDirectory()) throw new Error('Invalid OMP probe paths')

  const agentDir = path.join(sandbox, 'omp-agent')
  const sessionDir = path.join(sandbox, 'sessions')
  await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(sessionDir, { recursive: true })])
  const model = await discoverModel(executable, agentDir, sandbox)

  const child = spawn(executable, [
    '--mode', 'rpc',
    '--model', model,
    '--cwd', sandbox,
    '--session-dir', sessionDir,
    '--no-session',
    '--no-extensions',
    '--no-skills',
    '--no-rules',
    '--no-context-files',
    '--no-tools',
    '--no-lsp',
    '--no-pty',
  ], {
    cwd: sandbox,
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDir,
      NODE_OPTIONS: '',
      NODE_PATH: '',
    },
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  try {
    const rpc = rpcClient(child)
    const ready = await rpc.waitFor((frame) => frame.type === 'ready', 12_000)
    if (!Array.isArray(ready.supportedProtocolVersions)
      || !ready.supportedProtocolVersions.includes(2)) {
      throw new Error('OMP RPC v2 is unavailable')
    }
    const negotiated = await rpc.request('negotiate_protocol', { protocolVersion: 2 }, 5_000)
    if (negotiated.data?.protocolVersion !== 2) throw new Error('OMP negotiated an unexpected protocol')
    const state = await rpc.request('get_state', {}, 5_000)
    return {
      protocol: negotiated.data.protocolVersion,
      pid: child.pid,
      ready: true,
      state: typeof state.data === 'object' && state.data !== null,
      ephemeral: state.data?.sessionFile == null,
    }
  } finally {
    await stopChild(child)
  }
}

async function discoverModel(executable, agentDir, sandbox) {
  const configured = process.env.ANCODER_OMP_PROBE_MODEL
  if (isSafeModelSelector(configured)) return configured
  const stdout = await new Promise((resolve, reject) => {
    execFile(executable, ['models', '--json'], {
      cwd: sandbox,
      encoding: 'utf8',
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: agentDir,
        NODE_OPTIONS: '',
        NODE_PATH: '',
      },
      maxBuffer: 4 * 1024 * 1024,
      timeout: 10_000,
      windowsHide: true,
    }, (error, output) => {
      if (error) reject(new Error('OMP model discovery failed'))
      else resolve(output)
    })
  })
  let catalog
  try {
    catalog = JSON.parse(stdout)
  } catch {
    throw new Error('OMP model discovery returned malformed JSON')
  }
  const selector = catalog?.models?.find((model) => typeof model?.selector === 'string')?.selector
  if (!isSafeModelSelector(selector)) {
    throw new Error('Isolated OMP model discovery returned no usable model')
  }
  return selector
}

function isSafeModelSelector(value) {
  return typeof value === 'string'
    && value.length <= 512
    && /^[^\s\u0000-\u001f\u007f]+\/[^\s\u0000-\u001f\u007f]+$/.test(value)
}

function rpcClient(child) {
  const frames = []
  const waiters = []
  const decoder = new StringDecoder('utf8')
  let pendingText = ''
  let nextId = 1
  let totalBytes = 0
  let failure

  const rejectAll = (error) => {
    failure = error
    while (waiters.length) waiters.shift().reject(error)
  }
  child.once('error', rejectAll)
  child.stdin.on('error', rejectAll)
  child.once('close', (code, signal) => {
    if (!failure) rejectAll(new Error('OMP RPC exited (' + (code ?? signal ?? 'unknown') + ')'))
  })
  child.stderr.on('data', () => {})
  child.stdout.on('data', (chunk) => {
    totalBytes += chunk.length
    if (totalBytes > 1024 * 1024) return rejectAll(new Error('OMP RPC output exceeded the probe limit'))
    pendingText += decoder.write(chunk)
    while (pendingText.includes('\n')) {
      const newline = pendingText.indexOf('\n')
      const line = pendingText.slice(0, newline)
      pendingText = pendingText.slice(newline + 1)
      if (!line || line.length > 256 * 1024) continue
      let frame
      try {
        frame = JSON.parse(line)
      } catch {
        return rejectAll(new Error('OMP RPC emitted malformed JSON'))
      }
      if (!frame || typeof frame !== 'object' || Array.isArray(frame)) {
        return rejectAll(new Error('OMP RPC emitted an invalid frame'))
      }
      const waiterIndex = waiters.findIndex((waiter) => waiter.predicate(frame))
      if (waiterIndex >= 0) waiters.splice(waiterIndex, 1)[0].resolve(frame)
      else frames.push(frame)
    }
  })

  const waitFor = (predicate, timeoutMs) => {
    if (failure) return Promise.reject(failure)
    const frameIndex = frames.findIndex(predicate)
    if (frameIndex >= 0) return Promise.resolve(frames.splice(frameIndex, 1)[0])
    return new Promise((resolve, reject) => {
      const waiter = {
        predicate,
        resolve: (frame) => {
          clearTimeout(timer)
          resolve(frame)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      }
      const timer = setTimeout(() => {
        const index = waiters.indexOf(waiter)
        if (index >= 0) waiters.splice(index, 1)
        reject(new Error('Timed out waiting for OMP RPC'))
      }, timeoutMs)
      waiters.push(waiter)
    })
  }
  const request = async (type, values, timeoutMs) => {
    const id = nextId++
    const response = waitFor((frame) => frame.type === 'response' && frame.id === id, timeoutMs)
    child.stdin.write(JSON.stringify({ id, type, ...values }) + '\n')
    const frame = await response
    if (frame.success !== true) throw new Error('OMP ' + type + ' failed')
    return frame
  }
  return { request, waitFor }
}

async function stopChild(child) {
  try {
    if (!Number.isInteger(child.pid)) return
    child.stdin.end()
    if (await waitForExit(child, 1_000)) return

    if (process.platform === 'win32') {
      const taskkill = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe')
      await new Promise((resolve) => {
        execFile(taskkill, ['/pid', String(child.pid), '/t', '/f'], {
          timeout: 2_000,
          windowsHide: true,
        }, resolve)
      })
    }
    if (await waitForExit(child, 500)) return
    child.kill('SIGKILL')
    if (!await waitForExit(child, 2_000)) throw new Error('Owned OMP process did not exit')
  } finally {
    child.stdin.destroy()
    child.stdout.destroy()
    child.stderr.destroy()
  }
}

function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true)
  return new Promise((resolve) => {
    const onExit = () => {
      clearTimeout(timer)
      resolve(true)
    }
    const timer = setTimeout(() => {
      child.removeListener('exit', onExit)
      resolve(false)
    }, timeoutMs)
    child.once('exit', onExit)
  })
}

function boundedMessage(error) {
  return (error instanceof Error ? error.message : String(error))
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, 400)
}
