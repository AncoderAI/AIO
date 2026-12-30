import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'

import { call, control, inBot } from './control.mjs'

function checkAgent(agent) {
  if (!['omp', 'claude', 'codex', 'grok-build', 'pi'].includes(agent))
    throw new Error('Invalid agent')
}

function taskPath(task) {
  if (typeof task !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(task)) {
    throw new Error('Invalid task name')
  }
  return `/v1/tasks/${task}`
}

async function continueTurn(auth, path, body) {
  const send = () => call(auth, path + '/input', 'POST', body, 30000)
  try {
    return await send()
  } catch (error) {
    if (!['ECONNRESET', 'EPIPE', 'ETIMEDOUT'].includes(error.code)) throw error
    // Older desktops silently ignore requestId. Never replay writes against them.
    let supported = false
    await call(auth, path, 'GET', undefined, 10000, (headers) => {
      supported = headers['aio-continuation-idempotency'] === '1'
    })
    if (!supported) throw error
    return send()
  }
}

async function turn(session, task, timeoutMs = 0, body, start = false) {
  const path = taskPath(task)
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 86400000) {
    throw new Error('Invalid task timeout')
  }
  if (body && (typeof body.prompt !== 'string' || !body.prompt.trim()))
    throw new Error('Missing prompt')
  if (body && !start && (typeof body.requestId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(body.requestId)))
    throw new Error('Invalid request ID')
  const auth = await session()
  const receipt = body
    ? start ? await call(auth, '/v1/tasks', 'POST', body, 30000) : await continueTurn(auth, path, body)
    : await call(auth, path)
  const { generation, status } = receipt
  if (receipt.task !== task) throw new Error('AIO returned a different task')
  if (!body && (status === 'idle' || status === 'failed')) return receipt
  if (body && !start && receipt.replayed === true && Number.isSafeInteger(generation)
    && generation > 0 && (status === 'idle' || status === 'failed')) return receipt
  if (!Number.isSafeInteger(generation) || generation < 1 || status !== 'running') {
    throw new Error('Invalid task receipt')
  }
  const result = await call(
    auth,
    `${path}?generation=${generation}&waitMs=${timeoutMs}`,
    'GET',
    undefined,
    timeoutMs ? timeoutMs + 2000 : 0,
  )
  if (result.task !== task || result.generation !== generation)
    throw new Error('Task changed while waiting')
  if (result.status === 'idle' || result.status === 'failed') return result
  if (result.status === 'running') {
    if (result.inputPending === true) return result
    if (timeoutMs) return { ...result, timedOut: true }
  }
  throw new Error('Invalid task status')
}

export function createAioClient(options) {
  const { session, ...connection } = control(options)
  const cli = inBot() && process.env.AIO_BOT_CLI
  const node = process.env.AIO_BOT_NODE || process.execPath

  async function run(command, args = [], input) {
    if (!cli) throw new Error(`${command} requires the AIO Bot CLI`)
    return new Promise((resolve, reject) => {
      let stdinError
      const child = execFile(
        node,
        [cli, command, ...args, '--json'],
        {
          encoding: 'utf8',
          maxBuffer: 64 * 1024 * 1024,
          shell: false,
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          if (error || stdinError) {
            const cause = error ?? stdinError
            reject(new Error(stderr.trim() || `aio-bot ${command}: ${cause.message}`, { cause }))
            return
          }
          try {
            resolve(JSON.parse(stdout))
          } catch (cause) {
            reject(new Error(`aio-bot ${command} returned invalid JSON`, { cause }))
          }
        },
      )
      child.stdin.on('error', (error) => {
        stdinError = error
      })
      child.stdin.end(input, 'utf8')
    })
  }

  return {
    ...connection,
    listAgents: async () => call(await session(), '/v1/agents'),
    async listModels(agent) {
      checkAgent(agent)
      return call(await session(), `/v1/agents/${agent}/models`)
    },
    listTasks: async () => call(await session(), '/v1/tasks'),
    async getTask(task) {
      const result = await call(await session(), taskPath(task))
      if (result.task !== task) throw new Error('AIO returned a different task')
      return result
    },
    async startTask({ task, agent, prompt, model, timeoutMs }) {
      checkAgent(agent)
      if (model !== undefined && (typeof model !== 'string' || !model.trim()))
        throw new Error('Invalid model')
      return turn(session, task, timeoutMs, { task, agent, prompt, model }, true)
    },
    continueTask: ({ task, prompt, timeoutMs, requestId = randomUUID() }) =>
      turn(session, task, timeoutMs, { prompt, requestId }),
    waitTask: (task, timeoutMs) => turn(session, task, timeoutMs),
    planTasks: (tasks) => run('task-plan', ['--stdin'], JSON.stringify({ tasks })),
    runTeam: (tasks) => run('task-team', ['--stdin'], JSON.stringify({ tasks })),
    events: () => run('events'),
  }
}
