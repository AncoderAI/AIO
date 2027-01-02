import { needsReview, reviewOperation } from '../../platform/agent-review'
import { createAgentGuard, safetyMessage } from '../../platform/agent-safety'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import type { AgentOptions, LocalAgentStore, Run, SDKAgent } from '@cursor/sdk'
import type { SqliteLocalAgentStore } from '@cursor/sdk/sqlite'
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import type { GrokBuildModel } from '../../../../src/types/api'
import type { CodingReceipt } from '../../coding/types'
import { recordUsage } from '../../usage/capture'
import { GrokBuildCredentialStore, type GrokBuildCredentials } from './credential-store'
import { diagnosticLine, isGrokBuildLoginUrl, sdkExecutionFailure, type GrokBuildStatus, type WireTurn, type WorkerRequest } from './protocol'

type Sdk = typeof import('@cursor/sdk')
const MAX_REPLY_BYTES = 4 * 1024 * 1024
class GrokBuildRunError extends Error {}
class RetryConnection extends Error {
  constructor(readonly nativeId?: string) { super('Grok Build lost its connection.') }
}

function networkFailure(error: unknown) {
  return error instanceof Error && (error.name === 'NetworkError' ||
    /connection stalled|network request failed|fetch failed|ECONNRESET|ETIMEDOUT|socket hang up/i.test(error.message))
}

function completedReceipt(record: { status: string; runId: string; agentId: string; result?: string | null; model?: { id: string } | null } | null | undefined,
  nativeId: string, runId: string, model: string): CodingReceipt | undefined {
  if (record?.status !== 'finished' || record.agentId !== nativeId || record.runId !== runId ||
    !record.result?.trim() || Buffer.byteLength(record.result) > MAX_REPLY_BYTES ||
    (record.model?.id && record.model.id !== model) || (model.startsWith('claude-') && !record.model?.id)) return
  return { nativeId, text: record.result, finalText: record.result, actualModel: record.model?.id }
}

const profile = process.argv[2]
if (!profile || !process.send) throw new Error('Missing Grok Build worker connection')
const credentials = new GrokBuildCredentialStore(profile)
const storeRoot = join(profile, 'grok-build-sdk')
let legacy: ReturnType<typeof sessionStorageFor> | undefined
let sdk: Promise<Sdk> | undefined
let login: { controller: AbortController; done: Promise<GrokBuildStatus> } | undefined
let loginUrl: string | undefined
let signingOut = false
const runs = new Map<number, { controller: AbortController; done: Promise<CodingReceipt>; run?: Run; steered?: boolean }>()
const localId = /^agent-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const send = (id: number, event: string, value?: unknown): void => {
  if (process.connected) process.send?.({ id, event, value }, () => undefined)
}

function sessionStorageFor(storeDirectory: string, store: LocalAgentStore) {
  let eventStore: Promise<SqliteLocalAgentStore> | undefined
  // SQLite's OS locks disappear on worker death. Never expire a live lease by age.
  // A per-agent lock spans resume/send/stream/wait. The short catalog lock also
  // covers ordinary SDK writes since 1.4.2 serializes NDJSON rewrites only in-process.
  async function lock(name: string, wait = false): Promise<DatabaseSync> {
    await mkdir(storeDirectory, { recursive: true })
    const db = new DatabaseSync(join(storeDirectory, name + '.lock'))
    const deadline = Date.now() + 15_000
    for (;;) {
      try {
        db.exec('BEGIN IMMEDIATE')
        return db
      } catch (error) {
        if ((error as { errcode?: number }).errcode !== 5 || !wait || Date.now() >= deadline) {
          db.close()
          throw new GrokBuildRunError(wait ? 'Grok Build could not lock the SDK store.' : 'Grok Build session is busy or locked.')
        }
        await delay(25)
      }
    }
  }

  async function catalog<T>(action: () => Promise<T>): Promise<T> {
    const db = await lock('catalog', true)
    try { return await action() } finally { db.close() }
  }

  // SDK 1.4.2 awaits appendRunMessage for every text/thinking/tool update.
  // JsonlLocalAgentStore.append rewrites all historical events on each call.
  // Keep the existing agent, run and checkpoint formats, but index new streams
  // by (runId, seq) in the SDK's SQLite log. A follow-up always gets a new runId.
  function openEventStore() {
    eventStore ??= import('@cursor/sdk/sqlite').then(({ SqliteLocalAgentStore }) =>
      SqliteLocalAgentStore.open({ workspaceRef: profile, stateRoot: join(storeDirectory, 'events') }),
    ).catch(() => {
      eventStore = undefined
      throw new GrokBuildRunError('Grok Build could not open the SDK event log.')
    })
    return eventStore
  }

  function sharedStore(raw: LocalAgentStore): LocalAgentStore {
    const { agents, runs } = raw
    return {
      checkpoints: {
        get: input => raw.checkpoints.get(input),
        list: input => raw.checkpoints.list(input),
        create: input => catalog(() => raw.checkpoints.create(input)),
        update: input => catalog(() => raw.checkpoints.update(input)),
        delete: input => catalog(() => raw.checkpoints.delete(input)),
      },
      runEvents: {
        append: async (input) => (await openEventStore()).runEvents.append(input),
        async list(input) {
          const events = (await openEventStore()).runEvents
          const page = await events.list(input)
          if (page.items.length) return page
          // An empty tail of a new stream must not trigger a legacy file scan.
          if (input.afterOffset && (await events.list({ runId: input.runId, limit: 1 })).items.length) return page
          return raw.runEvents.list(input)
        },
        async delete(input) {
          await (await openEventStore()).runEvents.delete(input)
          await catalog(() => raw.runEvents.delete(input))
        },
      },
      agents: {
        get: (input) => agents.get(input), list: (input) => agents.list(input),
        create: (input) => catalog(() => agents.create(input)),
        update: (input) => catalog(() => agents.update(input)),
        delete: (input) => catalog(() => agents.delete(input)),
      },
      runs: {
        get: (input) => runs.get(input), list: (input) => runs.list(input),
        create: (input) => catalog(async () => {
          const { agentId, runId } = input.run
          // The SDK has no owner field. Publish the owner before the new run
          // can become active, keeping one small record per local session.
          if (localId.test(agentId)) {
            await writeFile(join(storeDirectory, agentId + '.owner'), JSON.stringify({
              runId, pid: process.pid, host: hostname(),
            }), { mode: 0o600 })
          }
          return runs.create(input)
        }),
        update: (input) => catalog(() => runs.update(input)),
        delete: (input) => catalog(() => runs.delete(input)),
      },
    }
  }

  // Older AIO workers don't hold leases. The Windows-only credential provider
  // launches them as Node processes. Fail closed if another possible owner was
  // alive when this run was created, or if process inspection is unavailable.
  async function legacyOwnerExcluded(createdAt: number): Promise<boolean> {
    if (process.platform !== 'win32' || !Number.isSafeInteger(createdAt) || createdAt <= 0) return false
    const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const script = `$ErrorActionPreference='Stop'
      $owners = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
        $_.ProcessId -ne ${process.pid} -and (!$_.CommandLine -or $_.CommandLine -like '*grok-build-worker.cjs*') -and
        (!$_.CreationDate -or ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() -le ${createdAt})
      }
      if (!$owners) { 'clear' }`
    try {
      const { stdout } = await promisify(execFile)(powershell, ['-NoProfile', '-NonInteractive', '-Command', script],
        { windowsHide: true, timeout: 8_000 })
      return stdout.trim() === 'clear'
    } catch { return false }
  }

  async function ownerGone(agentId: string, runId: string, createdAt: number): Promise<boolean> {
    try {
      const owner = JSON.parse(await readFile(join(storeDirectory, agentId + '.owner'), 'utf8'))
      if (owner.runId === runId) {
        if (owner.host !== hostname() || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) return false
        // The caller holds this agent's exclusive lease, so a previous turn in
        // this worker cannot still be consuming the run.
        if (owner.pid === process.pid) return true
        try {
          process.kill(owner.pid, 0)
          return false
        } catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH' }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false
    }
    return legacyOwnerExcluded(createdAt)
  }

  // Caller holds the agent lease. Match SDK cancelRun's terminal transition,
  // writing the run first so even an interrupted repair unblocks createFollowUpRun.
  async function reconcile(agentId: string): Promise<boolean> {
    return catalog(async () => {
      const agent = await store.agents.get({ agentId })
      if (!agent || agent.agentId !== agentId || !agent.activeRunId || !['running', 'idle'].includes(agent.status)) return false
      const run = await store.runs.get({ agentId, runId: agent.activeRunId })
      if (!run || run.agentId !== agentId || run.runId !== agent.activeRunId || run.endedAt != null ||
        !['running', 'queued'].includes(run.status) || !await ownerGone(agentId, run.runId, run.createdAt)) return false
      const now = Date.now()
      await store.runs.update({ run: { ...run, status: 'cancelled', updatedAt: now, endedAt: now } })
      await store.agents.update({ agent: { ...agent, status: 'idle', activeRunId: null, updatedAt: now } })
      return true
    })
  }

  return {
    lock, reconcile, openEventStore, store: sharedStore(store),
    async dispose() {
      if (eventStore) await (await eventStore).dispose()
      eventStore = undefined
    },
  }
}

async function loadSdk(): Promise<Sdk> {
  sdk ??= import('@cursor/sdk').catch(() => {
    sdk = undefined
    throw new GrokBuildRunError('The packaged Grok Build SDK could not be loaded.')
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
  if (signingOut) throw new GrokBuildRunError('Grok Build is signing out.')
  const controller = new AbortController()
  const done = (async () => {
    try { return await executeRun(id, turn, controller.signal, true) }
    catch (error) {
      if (!(error instanceof RetryConnection) || controller.signal.aborted) throw error
      send(id, 'reconnecting')
      await delay(1_000, undefined, { signal: controller.signal })
      const pending = runs.get(id)
      if (pending) pending.run = undefined
      return executeRun(id, { ...turn, nativeId: error.nativeId ?? turn.nativeId }, controller.signal)
    }
  })()
  runs.set(id, { controller, done })
  try { return await done } finally { runs.delete(id) }
}

async function executeRun(id: number, turn: WireTurn, signal: AbortSignal, retry = false, receiptId?: string): Promise<CodingReceipt> {
  const credential = await credentials.load()
  if (!credential || credentialStatus(credential).status !== 'logged-in') throw new GrokBuildRunError('Sign in to Grok Build in Providers first.')
  const cwd = await realpath(turn.cwd)
  const identity = credential.userId === undefined ? `key:${credential.apiKey}` : `user:${credential.userId}`
  const account = createHash('sha256').update(identity).digest('hex')
  const binding = { cwd: process.platform === 'win32' ? cwd.toLowerCase() : cwd, account }
  const stateDirectory = join(profile, 'grok-build-sessions')
  if (turn.nativeId?.startsWith('claude-')) {
    throw new GrokBuildRunError('This Claude Code session cannot resume in Grok Build. Start a new Grok Build session.')
  }
  let storeId: string | undefined
  if (turn.nativeId) {
    try {
      if (!localId.test(turn.nativeId)) throw new Error()
      const saved = JSON.parse(await readFile(join(stateDirectory, turn.nativeId + '.json'), 'utf8'))
      if (saved.cwd !== binding.cwd || saved.account !== account) throw new Error()
      if (saved.version === 1 && typeof saved.storeId === 'string' && /^[a-f0-9]{32}$/.test(saved.storeId)) {
        storeId = saved.storeId
      } else if (saved.version !== undefined || saved.storeId !== undefined) throw new Error()
    } catch {
      throw new GrokBuildRunError('The Grok Build session belongs to a different account or working directory.')
    }
  } else {
    storeId = randomUUID().replaceAll('-', '')
  }
  const { Agent, JsonlLocalAgentStore } = await loadSdk()
  const directory = storeId ? join(storeRoot, 'sessions', storeId) : storeRoot
  const storage = storeId ? sessionStorageFor(directory, new JsonlLocalAgentStore(directory))
    : (legacy ??= sessionStorageFor(storeRoot, new JsonlLocalAgentStore(storeRoot)))
  const { lock, reconcile } = storage
  let published = Boolean(turn.nativeId)
  const model = { id: turn.model ?? 'grok-4.7' }
  // SDK 1.4.2 has no Windows filesystem sandbox. Install the same pre-execution
  // guard in the parent and each Task session, including on native resume.
  let blocked = false
  let observedAction = false
  let lastOutputAt = 0
  const denied = new Map<string, number>()
  const guardedResources = {
    suppressDefaultShellExecutor: false,
    ...createAgentGuard(cwd, (reason, operation) => {
      if (blocked) return
      observedAction = true
      const key = createHash('sha256').update(reason + ':' + operation.trim().toLowerCase()).digest('hex')
      const count = (denied.get(key) ?? 0) + 1
      denied.set(key, count)
      console.warn('[agent-safety] denied ' + reason)
      send(id, 'activity', { type: 'upsert', activity: { id: 'safety-' + id, kind: 'tool', name: safetyMessage, status: 'failed' } })
      // The SDK reports a rejected tool to the agent so it can choose a safe alternative.
      if (count < 3 && denied.size < 32) return
      blocked = true
      const pending = runs.get(id)
      pending?.controller.abort()
      void pending?.run?.cancel().catch(() => undefined)
    }, async command => {
      observedAction = true
      signal.throwIfAborted()
      if (!needsReview(command)) return true
      return reviewOperation('Run command', command, model.id, signal, {
        model: model.id,
        async run(prompt, reviewSignal) {
          const reviewer = await Agent.create({
            apiKey: credential.apiKey, model, tools: [], mcpServers: {},
            local: { cwd, settingSources: [], resourceProviderOptions: { suppressDefaultShellExecutor: true } },
          })
          try {
            reviewSignal.throwIfAborted()
            const review = await reviewer.send(prompt, { model })
            const stop = () => { void review.cancel().catch(() => undefined) }
            reviewSignal.addEventListener('abort', stop, { once: true })
            try {
              if (reviewSignal.aborted) stop()
              const result = await review.wait()
              return result.status === 'finished' ? result.result ?? '' : ''
            } finally { reviewSignal.removeEventListener('abort', stop) }
          } finally { reviewer.close() }
        },
      })
    }, () => {
      const now = Date.now()
      if (now - lastOutputAt < 30_000 || signal.aborted) return
      lastOutputAt = now
      send(id, 'progress')
    }),
  }
  const options: AgentOptions = {
    apiKey: credential.apiKey,
    model,
    local: {
      cwd, store: storage.store, settingSources: [], enableAgentRetries: true,
      onConnectionStateChange: state => {
        if (state.state === 'reconnecting' && !signal.aborted) send(id, 'reconnecting')
      },
      resourceProviderOptions: guardedResources,
      subagentInherit: { resourceProviderOptions: guardedResources },
    },
    disallowedTools: ['delete'],
    mcpServers: {},
  }
  let agent: SDKAgent | undefined
  let lease: DatabaseSync | undefined
  let stage = 'preparing the local session'
  try {
    // Open before dispatch because the SDK swallows append failures.
    if (turn.nativeId) lease = await lock(turn.nativeId)
    await storage.openEventStore()
    signal.throwIfAborted()
    if (receiptId && turn.nativeId) {
      const saved = await storage.store.runs.get({ agentId: turn.nativeId, runId: receiptId })
      const receipt = completedReceipt(saved, turn.nativeId, receiptId, model.id)
      if (receipt) return receipt
      throw new GrokBuildRunError('Grok Build worker stopped. Delivery is uncertain; the request was not repeated.')
    }
    if (turn.nativeId) {
      await reconcile(turn.nativeId)
      signal.throwIfAborted()
      stage = 'resuming the session'
      agent = await Agent.resume(turn.nativeId, options)
    } else {
      stage = 'creating the session'
      agent = await Agent.create(options)
    }
    stage = 'preparing the local session'
    if (!localId.test(agent.agentId) || (turn.nativeId && turn.nativeId !== agent.agentId)) {
      throw new GrokBuildRunError('Grok Build returned an invalid local session identity.')
    }
    if (!turn.nativeId) {
      lease = await lock(agent.agentId)
      await mkdir(stateDirectory, { recursive: true })
      await writeFile(join(stateDirectory, `${agent.agentId}.json`), JSON.stringify({ ...binding, version: 1, storeId }), { flag: 'wx', mode: 0o600 })
      published = true
    }
    send(id, 'native', agent.agentId)
    signal.throwIfAborted()
    stage = 'submitting the request'
    const prompt = turn.images?.length ? { text: turn.prompt, images: turn.images } : turn.prompt
    let run: Run
    try {
      run = await agent.send(prompt, { model })
    } catch (error) {
      if (!turn.nativeId || signal.aborted || !(error instanceof Error) ||
        !/already has active run/i.test(error.message) || !await reconcile(turn.nativeId)) throw error
      signal.throwIfAborted()
      run = await agent.send(prompt, { model })
    }
    const pending = runs.get(id)
    if (pending) pending.run = run
    signal.throwIfAborted()
    send(id, 'ready', run.id)
    let failureMessage = ''
    let streamModel: string | undefined
    const exactClaude = model.id === 'claude-opus-5-6' || model.id === 'claude-sonnet-5-6'
    let partial = ''
    let replyBytes = 0
    const totals = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
    stage = 'reading SDK events'
    for await (const event of run.stream()) {
      if (signal.aborted) break
      if (!['usage', 'status', 'thinking', 'request', 'system'].includes(event.type)) observedAction = true
      if (exactClaude && event.type === 'system' && event.agent_id === agent.agentId && event.run_id === run.id && event.model) {
        streamModel = event.model.id
        if (streamModel !== model.id) throw new GrokBuildRunError('Grok Build selected a different model than ' + model.id + '.')
      } else if (event.type === 'usage' && event.run_id === run.id && event.agent_id === agent.agentId && event.usage) {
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
      } else if (event.type === 'thinking') {
        if (event.text) send(id, 'activity', { type: 'reasoning-delta', id: run.id + ':thinking', delta: event.text })
      } else if (event.type === 'status') {
        const status = event.status === 'FINISHED' ? 'completed' : event.status === 'CANCELLED' ? 'interrupted'
          : event.status === 'ERROR' || event.status === 'EXPIRED' ? 'failed' : 'running'
        if (status === 'failed' && event.message) failureMessage = event.message
        const name = diagnosticLine(event.message ?? '', credential.apiKey) || 'Grok Build ' + event.status.toLowerCase()
        send(id, 'activity', { type: 'upsert', activity: { id: run.id + ':status', kind: 'tool', name, status } })
      } else if (event.type === 'tool_call') {
        const status = event.status === 'completed' ? 'completed' : event.status === 'error' ? 'failed' : 'running'
        send(id, 'activity', { type: 'upsert', activity: { id: event.call_id, kind: 'tool', name: event.name, status } })
      }
    }
    stage = 'waiting for the result'
    if (blocked) throw new GrokBuildRunError(safetyMessage)
    const result = await run.wait()
    if (blocked) throw new GrokBuildRunError(safetyMessage)
    if (signal.aborted || result.status === 'cancelled') throw new GrokBuildRunError('Grok Build run cancelled.')
    if (result.status !== 'finished') {
      const error = result.error ?? run.error
      const persisted = !error?.message && !failureMessage
        ? await storage.store.runs.get({ agentId: agent.agentId, runId: run.id }).catch(() => null) : null
      const reason = failureMessage || persisted?.error || `Run ended with status ${result.status} for ${model.id}`
      throw new GrokBuildRunError(sdkExecutionFailure(stage, error, credential.apiKey, reason))
    }
    // Check only successful runs so provider errors retain their original cause.
    if (exactClaude) {
      const reported = [result.model?.id, run.model?.id, streamModel].filter(id => id !== undefined)
      if (!reported.length) throw new GrokBuildRunError('Grok Build did not confirm the requested model ' + model.id + '.')
      if (reported.some(id => id !== model.id)) throw new GrokBuildRunError('Grok Build returned a different model than ' + model.id + '.')
    }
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
    const text = result.result || partial
    return { nativeId: agent.agentId, text, finalText: text, ...(exactClaude ? { actualModel: model.id } : {}) }
  } catch (error) {
    const run = runs.get(id)?.run
    if (!receiptId && !blocked && !signal.aborted && networkFailure(error)) {
      if (!run && (stage === 'creating the session' || stage === 'resuming the session') && retry) throw new RetryConnection()
      if (run && agent) {
        const saved = await storage.store.runs.get({ agentId: agent.agentId, runId: run.id }).catch(() => null)
        signal.throwIfAborted()
        const receipt = completedReceipt(saved, agent.agentId, run.id, model.id)
        if (receipt && !denied.size) return receipt
        // Only retry a terminal failed run with a fully consumed, tool-free stream.
        // Never re-send on a broken stream, a lost submit acknowledgement, or a steered turn.
        if (retry && !observedAction && stage === 'waiting for the result' && run.status === 'error'
          && saved?.status === 'error' && saved.agentId === agent.agentId && saved.runId === run.id
          && saved.endedAt != null && !saved.result && !runs.get(id)?.steered) throw new RetryConnection(agent.agentId)
      }
    }
    if (run?.status === 'running') await run.cancel().catch(() => undefined)
    // Agent.create can leave a queued record before send returns a Run handle.
    if (!run && !turn.nativeId && lease && agent) await reconcile(agent.agentId).catch(() => undefined)
    if (blocked) throw new GrokBuildRunError(safetyMessage)
    // SDK errors may contain credentials or request headers.
    if (signal.aborted) throw new GrokBuildRunError('Grok Build run cancelled.')
    if (error instanceof GrokBuildRunError || stage === 'preparing the local session') throw error
    throw new GrokBuildRunError(sdkExecutionFailure(stage, error, credential.apiKey))
  } finally {
    try {
      agent?.close()
    } finally {
      try {
        if (storeId) await storage.dispose().catch(() => undefined)
      } finally { lease?.close() }
      // Only an unpublished, newly allocated store can be discarded.
      if (storeId && !published) await rm(directory, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined)
    }
  }
}

async function listModels(): Promise<GrokBuildModel[]> {
  const credential = await credentials.load()
  if (signingOut || !credential || credentialStatus(credential).status !== 'logged-in') {
    throw new GrokBuildRunError('Sign in to Grok Build in Providers first.')
  }
  const { Cursor } = await loadSdk()
  try {
    const catalog = await Cursor.models.list({ apiKey: credential.apiKey })
    return catalog.filter(({ id }) => id.trim() === id && id.length > 0 && id.length <= 256)
      .map(({ id, displayName, description }) => ({ id, displayName, description }))
  } catch (error) {
    throw new GrokBuildRunError(sdkExecutionFailure('loading the model catalog', error, credential.apiKey))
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
        if (request.method === 'close' && legacy) {
          await legacy.dispose()
          legacy = undefined
        }
        if (request.method === 'logout') await credentials.clear()
        return { status: 'logged-out' }
      } finally { signingOut = false }
    }
    case 'receipt': {
      if (!request.nativeId || !request.runId) throw new GrokBuildRunError('Grok Build receipt unavailable.')
      return executeRun(request.id, { nativeId: request.nativeId, cwd: request.cwd, model: request.model, prompt: '' },
        new AbortController().signal, false, request.runId)
    }
    case 'run': return startRun(request.id, request.turn)
    case 'cancel': {
      const pending = runs.get(request.runId)
      pending?.controller.abort()
      await pending?.run?.cancel()
      return Boolean(pending)
    }
    case 'steer': {
      const pending = runs.get(request.runId)
      if (pending) pending.steered = true
      return await pending?.run?.steer?.(request.text) === 'complete_delivered'
    }
  }
}

process.on('message', (value: WorkerRequest) => {
  if (!value || !Number.isSafeInteger(value.id)) return
  void handle(value).then((result) => {
    send(value.id, 'result', result)
    if (value.method === 'close') process.disconnect?.()
  }, (error) => {
    const message = error instanceof GrokBuildRunError || (error instanceof Error && [
      'Windows could not access the Grok Build credential store.',
      'Grok Build credential storage requires Windows.',
      'The Grok Build credential store is invalid.',
    ].includes(error.message))
      ? error.message : 'Grok Build worker request failed.'
    send(value.id, 'error', message)
  })
})

process.on('disconnect', () => process.exit())
