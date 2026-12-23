import { createHash } from 'node:crypto'
import type { AgentOptions, Run, SDKAgent } from '@cursor/sdk'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { GrokBuildModel } from '../../../../src/types/api'
import type { CodingReceipt } from '../../coding/types'
import { recordUsage } from '../../usage/capture'
import { GrokBuildCredentialStore, type GrokBuildCredentials } from './credential-store'
import { isGrokBuildLoginUrl, sdkExecutionFailure, type GrokBuildStatus, type WireTurn, type WorkerRequest } from './protocol'

type Sdk = typeof import('@cursor/sdk')
const MAX_REPLY_BYTES = 4 * 1024 * 1024
class GrokBuildRunError extends Error {}

const profile = process.argv[2]
if (!profile || !process.send) throw new Error('Missing Grok Build worker connection')
const credentials = new GrokBuildCredentialStore(profile)
let sdk: Promise<Sdk> | undefined
let login: { controller: AbortController; done: Promise<GrokBuildStatus> } | undefined
let loginUrl: string | undefined
let signingOut = false
const runs = new Map<number, { controller: AbortController; done: Promise<CodingReceipt>; run?: Run }>()
const localId = /^agent-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const send = (id: number, event: string, value?: unknown): void => {
  if (process.connected) process.send?.({ id, event, value }, () => undefined)
}

async function loadSdk(): Promise<Sdk> {
  const moduleName = '@cursor/sdk'
  sdk ??= import(moduleName).then((value: Sdk) => {
    value.Cursor.configure({ local: { store: new value.JsonlLocalAgentStore(join(profile, 'grok-build-sdk')) } })
    return value
  }).catch(() => {
    sdk = undefined
    throw new Error('The packaged Grok Build SDK could not be loaded.')
  })
  return sdk
}

function credentialStatus(value: GrokBuildCredentials | undefined): GrokBuildStatus {
  if (!value) return { status: 'logged-out' }
  const expiresAt = value.apiKeyExpiresAtMs
  return {
    status: expiresAt !== undefined && expiresAt <= Date.now() ? 'expired' : 'logged-in',
    email: value.email,
    expiresAt,
  }
}

async function startLogin(id: number): Promise<GrokBuildStatus> {
  if (process.platform !== 'win32') return { status: 'failed', error: 'Grok Build login requires Windows in this release.' }
  if (signingOut) return { status: 'logged-out' }
  if (login) return { status: 'waiting', url: loginUrl }
  const controller = new AbortController()
  let invalidUrl = false
  const done = (async (): Promise<GrokBuildStatus> => {
    try {
      const { Cursor } = await loadSdk()
      controller.signal.throwIfAborted()
      const received = await Cursor.auth.login({
        signal: controller.signal,
        openBrowser: false,
        store: null,
        apiKeyName: 'AIO Grok Build',
        onLoginUrl(url) {
          if (controller.signal.aborted) return
          if (!isGrokBuildLoginUrl(url)) {
            invalidUrl = true
            controller.abort()
            return
          }
          loginUrl = url
          send(id, 'url', url)
        },
      })
      controller.signal.throwIfAborted()
      if (!received.apiKey) throw new Error('Login returned no credential')
      const identity = await Cursor.me({ apiKey: received.apiKey }).catch(() => undefined)
      controller.signal.throwIfAborted()
      const previous = await credentials.load().catch(() => undefined)
      controller.signal.throwIfAborted()
      const confirmed = { ...received, userId: identity?.userId, email: identity?.userEmail ?? received.email }
      await credentials.save(confirmed)
      if (controller.signal.aborted) {
        if (previous) await credentials.save(previous)
        else await credentials.clear()
        return credentialStatus(previous)
      }
      return credentialStatus(confirmed)
    } catch {
      if (invalidUrl) return { status: 'failed', error: 'Grok Build returned an unrecognized sign-in address.' }
      if (controller.signal.aborted) return credentialStatus(await credentials.load().catch(() => undefined))
      return { status: 'failed', error: 'Grok Build sign-in failed. Reopen Providers and try again.' }
    }
  })()
  login = { controller, done }
  try { return await done } finally {
    loginUrl = undefined
    login = undefined
  }
}

async function startRun(id: number, turn: WireTurn): Promise<CodingReceipt> {
  if (signingOut) throw new Error('Grok Build is signing out.')
  const controller = new AbortController()
  const done = executeRun(id, turn, controller.signal)
  runs.set(id, { controller, done })
  try { return await done } finally { runs.delete(id) }
}

async function executeRun(id: number, turn: WireTurn, signal: AbortSignal): Promise<CodingReceipt> {
  const credential = await credentials.load()
  if (!credential || credentialStatus(credential).status !== 'logged-in') throw new Error('Sign in to Grok Build in Providers first.')
  const cwd = await realpath(turn.cwd)
  const identity = credential.userId === undefined ? `key:${credential.apiKey}` : `user:${credential.userId}`
  const account = createHash('sha256').update(identity).digest('hex')
  const binding = JSON.stringify({ cwd: process.platform === 'win32' ? cwd.toLowerCase() : cwd, account })
  const stateDirectory = join(profile, 'grok-build-sessions')
  if (turn.nativeId && (!localId.test(turn.nativeId) ||
    await readFile(join(stateDirectory, `${turn.nativeId}.json`), 'utf8').catch(() => '') !== binding)) {
    throw new Error('The Grok Build session belongs to a different account or working directory.')
  }
  const { Agent } = await loadSdk()
  signal.throwIfAborted()
  const model = { id: turn.model ?? 'grok-4.7' }
  // AIO has authorized the session directory. The provider uses the SDK's
  // full-access mode with built-in tools and without ambient MCP servers.
  const options: AgentOptions = {
    apiKey: credential.apiKey,
    model,
    local: { cwd, sandboxOptions: { enabled: false }, settingSources: [] },
    mcpServers: {},
  }
  let agent: SDKAgent
  try { agent = turn.nativeId ? await Agent.resume(turn.nativeId, options) : await Agent.create(options) } catch (error) {
    throw new Error(sdkExecutionFailure(turn.nativeId ? 'resuming the session' : 'creating the session', error))
  }
  let stage = 'preparing the local session'
  try {
    if (!localId.test(agent.agentId) || (turn.nativeId && turn.nativeId !== agent.agentId)) {
      throw new GrokBuildRunError('Grok Build returned an invalid local session identity.')
    }
    if (!turn.nativeId) {
      await mkdir(stateDirectory, { recursive: true })
      await writeFile(join(stateDirectory, `${agent.agentId}.json`), binding, { flag: 'wx', mode: 0o600 })
    }
    send(id, 'native', agent.agentId)
    signal.throwIfAborted()
    stage = 'submitting the request'
    const run = await agent.send(turn.images?.length ? { text: turn.prompt, images: turn.images } : turn.prompt, { model })
    const pending = runs.get(id)
    if (pending) pending.run = run
    if (signal.aborted) await run.cancel()
    send(id, 'ready')
    let partial = ''
    let replyBytes = 0
    const totals = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
    stage = 'reading SDK events'
    for await (const event of run.stream()) {
      if (signal.aborted) break
      if (event.type === 'usage' && event.run_id === run.id && event.agent_id === agent.agentId && event.usage) {
        for (const key of Object.keys(totals) as (keyof typeof totals)[]) {
          const count = event.usage[key] ?? 0
          totals[key] += Number.isSafeInteger(count) && count >= 0 ? count : Number.NaN
        }
      } else if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
        const text = event.message.content
          .map((block) => block.type === 'text' && typeof block.text === 'string' ? block.text : '').join('')
        if (text) {
          replyBytes += Buffer.byteLength(text)
          if (replyBytes > MAX_REPLY_BYTES) throw new GrokBuildRunError('Grok Build reply exceeded the output limit.')
          partial += text
          send(id, 'delta', text)
        }
      } else if (event.type === 'tool_call') {
        const status = event.status === 'completed' ? 'completed' : event.status === 'error' ? 'failed' : 'running'
        send(id, 'activity', { type: 'upsert', activity: { id: event.call_id, kind: 'tool', name: event.name, status } })
      }
    }
    stage = 'waiting for the result'
    const result = await run.wait()
    if (signal.aborted || result.status === 'cancelled') throw new GrokBuildRunError('Grok Build run cancelled.')
    if (result.status !== 'finished') throw new GrokBuildRunError(sdkExecutionFailure(stage, result.error))
    if (result.result && Buffer.byteLength(result.result) > MAX_REPLY_BYTES) throw new GrokBuildRunError('Grok Build reply exceeded the output limit.')
    // The result and handle are cumulative snapshots of the same turns.
    const usage = result.usage ?? run.usage ?? totals
    if (usage.inputTokens || usage.outputTokens || usage.cacheReadTokens || usage.cacheWriteTokens) {
      void recordUsage(profile, {
        id: run.id, timestamp: Date.now(), app: 'grok-build', provider: 'xai',
        model: result.model?.id ?? model.id, source: 'grok-sdk',
        inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadTokens ?? 0, cacheWriteTokens: usage.cacheWriteTokens ?? 0,
      }).catch(() => undefined)
    }
    return { nativeId: agent.agentId, text: result.result ?? partial, finalText: result.result ?? '' }
  } catch (error) {
    // SDK errors may contain credentials or request headers.
    if (signal.aborted) throw new Error('Grok Build run cancelled.')
    if (error instanceof GrokBuildRunError) throw error
    throw new Error(sdkExecutionFailure(stage, error))
  } finally {
    agent.close()
  }
}

async function listModels(): Promise<GrokBuildModel[]> {
  const credential = await credentials.load()
  if (signingOut || !credential || credentialStatus(credential).status !== 'logged-in') {
    throw new Error('Sign in to Grok Build in Providers first.')
  }
  const { Cursor } = await loadSdk()
  try {
    const catalog = await Cursor.models.list({ apiKey: credential.apiKey })
    return catalog.filter(({ id }) => id.trim() === id && id.length > 0 && id.length <= 256)
      .map(({ id, displayName, description }) => ({ id, displayName, description }))
  } catch (error) {
    throw new Error(sdkExecutionFailure('loading the model catalog', error))
  }
}

async function stopRuns(): Promise<void> {
  const current = [...runs.values()]
  await Promise.allSettled(current.map(async ({ controller, done, run }) => {
    controller.abort()
    await run?.cancel().catch(() => undefined)
    await done.catch(() => undefined)
  }))
}

async function handle(request: WorkerRequest): Promise<unknown> {
  switch (request.method) {
    case 'status':
      if (process.platform !== 'win32') return { status: 'failed', error: 'Grok Build login requires Windows in this release.' }
      return login ? { status: 'waiting', url: loginUrl } : credentialStatus(await credentials.load())
    case 'listModels': return listModels()
    case 'login': return startLogin(request.id)
    case 'cancelLogin':
      login?.controller.abort()
      return login ? login.done : credentialStatus(await credentials.load())
    case 'logout':
    case 'close': {
      signingOut = true
      try {
        login?.controller.abort()
        await Promise.all([login?.done, stopRuns()])
        if (request.method === 'logout') await credentials.clear()
        return { status: 'logged-out' }
      } finally { signingOut = false }
    }
    case 'run': return startRun(request.id, request.turn)
    case 'cancel': {
      const pending = runs.get(request.runId)
      pending?.controller.abort()
      await pending?.run?.cancel()
      return Boolean(pending)
    }
    case 'steer': return await runs.get(request.runId)?.run?.steer?.(request.text) === 'complete_delivered'
  }
}

process.on('message', (value: WorkerRequest) => {
  if (!value || !Number.isSafeInteger(value.id)) return
  void handle(value).then((result) => {
    send(value.id, 'result', result)
    if (value.method === 'close') process.disconnect?.()
  }, (error) => {
    const message = error instanceof Error && /^(?:Sign in to|Grok Build|The Grok Build) /.test(error.message)
      ? error.message : 'Grok Build worker request failed.'
    send(value.id, 'error', message)
  })
})

process.on('disconnect', () => process.exit())
