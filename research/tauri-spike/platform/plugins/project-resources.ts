import { randomInt, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { appendFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { GitStatus, PluginExecutionResult, ProjectResource } from '../../../../src/types/api'
import { openPackages, packageDigest } from './packages'
import { runPluginProbe } from './plugin-probe'
import { loadPluginExecutionConfig, normalizePluginExecutionTarget, type PluginExecutionConfig, type PluginExecutionTarget, runControlledPlugin, validExecutionTargetId } from './plugin-runner'
import { createResourceRpc } from './resource-rpc'
import { runPluginReview } from './review-runner'

// The host owns both the payload and its identity. No code, paths or permissions from the renderer.
const resources = (
  [
    { id: 'review-checklist', title: 'Code review · 代码审查', text: '检查需求覆盖、权限边界、失败恢复及回归测试。\nCheck requirements, permission boundaries, recovery and regression tests.' },
    { id: 'handoff-checklist', title: 'Task handoff · 任务交接', text: '记录目标、改动文件、验证结果和未决事项。\nRecord the goal, changed files, verification results and open issues.' },
    {
      id: 'onboarding-guide',
      title: 'Onboarding guide · 新手引导',
      text: '根据当前项目、CLI 检测与模型提供方配置生成下一步检查清单；不验证实际连接，不读取凭据，也不会自动执行命令。\nBuilds a next-step checklist from the current project, CLI detection and model provider configuration; it does not verify live connectivity, read credentials or run commands.',
    },
    {
      id: 'wiki-search',
      title: 'Wiki search · Wiki 检索',
      text: '在当前面板中手动选择本地 Markdown 文件，仅对本次导入的内存快照进行中英文只读检索；不上传、不持久化，不读取项目磁盘或传递文件路径，也不会执行命令。\nManually choose local Markdown files in this panel to run read-only Chinese/English search over this imported in-memory snapshot only; nothing is uploaded, persisted, read from project disk, passed as file paths or executed.',
    },
    {
      id: 'trace-summary',
      title: 'Trace summary · Trace 摘要',
      text: '在当前面板中手动选择本地 JSONL 文件，仅统计步骤、错误、已知用量、未知用量、损坏行与不支持行；支持 step/error 事件与 Claude Code assistant 的 message.usage，并按消息 ID 去重；不上传、不持久化、不执行命令，也不显示或记录日志原文。\nManually choose a local JSONL file in this panel to count steps, errors, known and unknown usage, malformed lines and unsupported lines; supports step/error events and Claude Code assistant message.usage with message-ID deduplication; nothing is uploaded, persisted, executed, displayed or logged as raw line text.',
    },
  ] as const
).map((resource) => {
  const version = '1.0.0'
  const json = JSON.stringify({
    publisher: 'aio',
    id: resource.id,
    version,
    hostApi: 1,
    contributions: [
      {
        id: resource.id,
        kind: 'skill',
        entry: resource.text,
        activation: 'manual',
        permissions: [],
        provides: [],
        requires: [],
        optional: [],
      },
    ],
  })
  return { ...resource, version, json, digest: packageDigest(json) }
})
const trusted = new Set(resources.map((item) => item.digest))

export type Authorize = (id: string, path: string) => Promise<void>

interface AuthRequest {
  projectId: string
  projectPath: string
  action?: string
  requestId?: string
  targetId?: string
  kind?: 'execution'
}

function withDeadline<T>(work: Promise<T>, message: string) {
  return new Promise<T>((resolve, reject) => {
    const deadline = setTimeout(() => reject(Error(message)), 5000)
    work.then(resolve, reject).finally(() => clearTimeout(deadline))
  })
}

function parseRequest(input: unknown, kind: 'resource' | 'probe' | 'review' = 'resource') {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Invalid resource request')
  const prototype = Object.getPrototypeOf(input)
  if (prototype !== null && prototype !== Object.prototype) throw new TypeError('Invalid resource request')
  const field = (key: string) => Object.getOwnPropertyDescriptor(input, key)?.value as unknown
  const projectId = field('projectId')
  const projectPath = field('projectPath')
  const keys = ['projectId', 'projectPath']
  if (kind === 'resource') keys.push('action', 'id')
  if (kind === 'review') keys.push('requestId')
  if (Reflect.ownKeys(input).some((key) => typeof key !== 'string' || !keys.includes(key))) {
    throw new TypeError('Invalid resource request')
  }
  const requestId = field('requestId')
  if (Object.hasOwn(input, 'requestId') && (typeof requestId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId))) {
    throw new TypeError('Invalid review request ID')
  }
  const rawAction = kind === 'resource' ? field('action') : 'list'
  const id = field('id')
  const target = resources.find((item) => item.id === id)
  if (
    typeof projectId !== 'string' ||
    !projectId.trim() ||
    projectId.length > 256 ||
    typeof projectPath !== 'string' ||
    !projectPath ||
    (kind !== 'resource' && !projectPath.trim()) ||
    (rawAction === 'list' ? id !== undefined : !target || (rawAction !== 'bind' && rawAction !== 'unbind'))
  ) {
    throw new TypeError('Invalid resource request')
  }
  const action = rawAction as 'list' | 'bind' | 'unbind'
  return { projectId, projectPath, action, target, requestId: typeof requestId === 'string' ? requestId : undefined }
}

function parseExecutionRequest(input: unknown, kind: 'bind' | 'run' | 'cancel') {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Invalid plugin execution request')
  const prototype = Object.getPrototypeOf(input)
  if (prototype !== null && prototype !== Object.prototype) throw new TypeError('Invalid plugin execution request')
  const field = (key: string) => Object.getOwnPropertyDescriptor(input, key)?.value as unknown
  const keys = ['projectId', 'projectPath', 'targetId']
  if (kind === 'bind') keys.push('action')
  if (kind === 'run' || kind === 'cancel') keys.push('requestId')
  if (Reflect.ownKeys(input).some((key) => typeof key !== 'string' || !keys.includes(key))) {
    throw new TypeError('Invalid plugin execution request')
  }
  const projectId = field('projectId')
  const projectPath = field('projectPath')
  const targetId = field('targetId')
  if (
    typeof projectId !== 'string' ||
    !projectId.trim() ||
    projectId.length > 256 ||
    typeof projectPath !== 'string' ||
    !projectPath.trim() ||
    projectPath.length > 4096 ||
    !validExecutionTargetId(targetId)
  ) {
    throw new TypeError('Invalid plugin execution request')
  }
  if (kind === 'bind') {
    const action = field('action')
    if (action !== 'bind' && action !== 'unbind') throw new TypeError('Invalid plugin execution request')
    return { kind: 'execution' as const, action, projectId, projectPath, targetId, requestId: undefined }
  }
  const requestId = field('requestId')
  if (Object.hasOwn(input, 'requestId') && (typeof requestId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId))) {
    throw new TypeError('Invalid plugin execution request')
  }
  if (kind === 'cancel' && typeof requestId !== 'string') throw new TypeError('Invalid plugin execution request')
  return {
    kind: 'execution' as const,
    action: kind,
    projectId,
    projectPath,
    targetId,
    requestId: typeof requestId === 'string' ? requestId : undefined,
  }
}

function bindingsFor(root: string, { projectId, action, target }: ReturnType<typeof parseRequest>) {
  const db = new DatabaseSync(join(root, 'project-resources.sqlite3'))
  try {
    const catalog = openPackages(db, trusted)
    if (catalog.readOnly) throw Error('Resource catalog needs a compatible host')
    const state = target ? catalog.apply(projectId, action === 'bind' ? { bind: [target.json] } : { unbind: [target.digest] }) : catalog.project(projectId)
    return new Set(state.packages.map((item) => item.digest))
  } finally {
    db.close()
  }
}

function openExecutionDb(root: string) {
  const db = new DatabaseSync(join(root, 'plugin-execution.sqlite3'))
  db.exec(`CREATE TABLE IF NOT EXISTS execution_bindings(
    project TEXT NOT NULL, target TEXT NOT NULL, session TEXT NOT NULL,
    PRIMARY KEY(project, target)
  )`)
  return db
}

export function executionBindingsFor(root: string, projectId: string, session: string) {
  const db = openExecutionDb(root)
  try {
    const rows = db.prepare('SELECT target FROM execution_bindings WHERE project = ? AND session = ?').all(projectId, session)
    return new Set(rows.map((row) => String(row.target)))
  } finally {
    db.close()
  }
}

export function setExecutionBinding(root: string, projectId: string, targetId: string, session: string, bound: boolean) {
  const db = openExecutionDb(root)
  try {
    if (bound) {
      db.prepare('INSERT OR REPLACE INTO execution_bindings(project, target, session) VALUES(?, ?, ?)').run(projectId, targetId, session)
    } else {
      db.prepare('DELETE FROM execution_bindings WHERE project = ? AND target = ?').run(projectId, targetId)
    }
  } finally {
    db.close()
  }
}

function clearProjectExecutionBindings(root: string, projectId: string) {
  const file = join(root, 'plugin-execution.sqlite3')
  if (!existsSync(file)) return
  const db = new DatabaseSync(file)
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS execution_bindings(
      project TEXT NOT NULL, target TEXT NOT NULL, session TEXT NOT NULL,
      PRIMARY KEY(project, target)
    )`)
    db.prepare('DELETE FROM execution_bindings WHERE project = ?').run(projectId)
  } finally {
    db.close()
  }
}

export function createProjectResourceHost(
  root: string,
  authorize: Authorize,
  current: (id: string, path: string) => boolean,
  probeExe?: string,
  gitStatus?: (path: string, signal: AbortSignal) => Promise<GitStatus>,
  executionConfig: PluginExecutionConfig = {},
) {
  const rpc = createResourceRpc(async ({ id }, signal) => {
    signal.throwIfAborted()
    const resource = resources.find((item) => item.id === id)
    if (!resource) throw Error('Unknown resource')
    return resource.text
  })
  const pending = new Set<{ request: AuthRequest; cancel: () => void }>()
  let closed = false
  const session = randomUUID()
  const platform = executionConfig.platform ?? process.platform
  const executionEnabled = executionConfig.enabled === true
  const executionHostExe = executionConfig.hostExe ?? probeExe
  const targets = new Map<string, PluginExecutionTarget>()
  const seenTargets = new Set<string>()
  for (const rawTarget of executionConfig.targets ?? []) {
    const target = normalizePluginExecutionTarget(rawTarget)
    if (seenTargets.has(target.id)) throw Error('Invalid plugin execution configuration')
    seenTargets.add(target.id)
    targets.set(target.id, target)
  }
  let selfTestPassed = false
  let selfTestPromise: Promise<void> | undefined
  let selfTestController: AbortController | undefined

  function revokeProject(id: string) {
    for (const active of pending) if (active.request.projectId === id) active.cancel()
    clearProjectExecutionBindings(root, id)
  }

  function resetSelfTest() {
    selfTestController?.abort()
    selfTestController = undefined
    selfTestPromise = undefined
    selfTestPassed = false
  }

  function reset() {
    for (const request of pending) request.cancel()
    resetSelfTest()
  }

  function ensureExecutionPlatform() {
    if (platform !== 'win32') throw Error('Plugin execution requires Windows AppContainer isolation')
  }

  function ensureSelfTest(signal: AbortSignal): Promise<void> {
    if (selfTestPassed) return Promise.resolve()
    if (!selfTestPromise) {
      const controller = new AbortController()
      selfTestController = controller
      const test = executionConfig.selfTest ?? (executionHostExe ? (testSignal: AbortSignal) => runPluginProbe(executionHostExe, testSignal) : undefined)
      if (!test) return Promise.reject(Error('Plugin execution isolation self-test unavailable'))
      const abortTimer = setTimeout(() => controller.abort(), 5_000)
      selfTestPromise = withDeadline(test(controller.signal), 'Plugin execution isolation self-test timed out')
        .then(
          () => {
            if (controller.signal.aborted) throw Error('Plugin execution isolation self-test revoked')
            selfTestPassed = true
          },
          (error) => {
            throw Error('Plugin execution isolation self-test failed: ' + (error instanceof Error ? error.message : String(error)))
          },
        )
        .finally(() => {
          clearTimeout(abortTimer)
          if (!selfTestPassed) {
            selfTestPromise = undefined
            selfTestController = undefined
          }
        })
    }
    const promise = selfTestPromise
    if (signal.aborted) {
      selfTestController?.abort()
      return Promise.reject(Error('Plugin execution revoked'))
    }
    const abort = () => selfTestController?.abort()
    signal.addEventListener('abort', abort, { once: true })
    return promise.finally(() => signal.removeEventListener('abort', abort))
  }

  async function authorized<T>(request: AuthRequest, perform: (allowed: () => boolean, channels: Set<() => void>) => Promise<T>, authorizationTimeout?: string): Promise<T> {
    if (closed) throw Error('Resource host closed')
    const { projectId, projectPath } = request
    let rejectAuthorization: (error: Error) => void
    const channels = new Set<() => void>()
    const active = { request, cancel }
    function cancel() {
      pending.delete(active)
      for (const revoke of channels) revoke()
      rejectAuthorization(Error('Resource request revoked'))
    }
    function allowed() {
      return current(projectId, projectPath) === true && pending.has(active)
    }

    // Register before authorization so a late approval cannot resurrect an old request.
    try {
      const approval = new Promise<void>((resolve, reject) => {
        rejectAuthorization = reject
        pending.add(active)
        authorize(projectId, projectPath).then(resolve, reject)
      })
      await (authorizationTimeout ? withDeadline(approval, authorizationTimeout) : approval)
      if (!allowed()) throw Error('Project authorization changed')
      if (request.action === 'unbind') {
        for (const other of pending) {
          if (other !== active && other.request.projectId === projectId) other.cancel()
        }
      }

      const result = await perform(allowed, channels)
      if (!allowed()) throw Error('Project authorization changed')
      return result
    } finally {
      pending.delete(active)
      for (const revoke of channels) revoke()
    }
  }

  async function handle(input: unknown): Promise<ProjectResource[]> {
    const request = parseRequest(input)
    const { projectId } = request
    return authorized(request, async (allowed, channels) => {
      const bindings = bindingsFor(root, request)
      const result: ProjectResource[] = []
      for (const { id, title, version, digest } of resources) {
        const item: ProjectResource = { id, title, version, bound: bindings.has(digest) }
        if (item.bound) {
          const scope = { subject: randomUUID(), generation: randomInt(2 ** 47), projectId, id }
          const channel = rpc.bind(scope, allowed)
          channels.add(channel.revoke)
          const reply = await channel.dispatch({ ...scope, version: 1, method: 'resource.read' })
          if (!reply.ok || typeof reply.text !== 'string') throw Error('Resource read denied')
          item.text = reply.text
        }
        result.push(item)
      }
      return result
    })
  }

  let probing = false
  async function probe(input: unknown) {
    const request = parseRequest(input, 'probe')
    if (!probeExe) throw Error('Plugin probe unavailable')
    if (probing) throw Error('Plugin probe busy')
    probing = true
    try {
      return await authorized(request, async (allowed, channels) => {
        const bindings = bindingsFor(root, request)
        if (!resources.some((item) => bindings.has(item.digest))) throw Error('No bound resource')
        const controller = new AbortController()
        channels.add(() => controller.abort())
        if (!allowed()) throw Error('Project authorization changed')
        await runPluginProbe(probeExe, controller.signal)
        return { ok: true } as const
      })
    } finally {
      probing = false
    }
  }

  function cancelReview(input: unknown) {
    let identity: ReturnType<typeof parseRequest>
    try {
      identity = parseRequest(input, 'review')
    } catch {
      return false
    }
    if (!identity.requestId) return false
    for (const { request, cancel } of pending) {
      if (request.kind !== 'execution' && request.requestId === identity.requestId && request.projectId === identity.projectId && request.projectPath === identity.projectPath) {
        cancel()
        return true
      }
    }
    return false
  }

  let reviewing = false
  async function review(input: unknown) {
    const request = parseRequest(input, 'review')
    if (!probeExe || !gitStatus) throw Error('Plugin review unavailable')
    if (reviewing) throw Error('Plugin review busy')
    reviewing = true
    try {
      return await authorized(
        request,
        async (allowed, channels) => {
          const bindings = bindingsFor(root, request)
          if (!resources.some((item) => item.id === 'review-checklist' && bindings.has(item.digest))) {
            throw Error('Review checklist not bound')
          }
          const controller = new AbortController()
          channels.add(() => controller.abort())
          const reading = new Promise<GitStatus>((resolve, reject) => {
            channels.add(() => reject(Error('Plugin review revoked')))
            gitStatus(request.projectPath, controller.signal).then(resolve, reject)
          })
          const status = await withDeadline(reading, 'Git status timed out')
          if (!allowed()) throw Error('Project authorization changed')
          return runPluginReview(probeExe, status, controller.signal)
        },
        'Review authorization timed out',
      )
    } finally {
      reviewing = false
    }
  }

  async function bindExecution(input: unknown) {
    const request = parseExecutionRequest(input, 'bind')
    ensureExecutionPlatform()
    return authorized(request, async (allowed, channels) => {
      if (request.action === 'unbind') {
        setExecutionBinding(root, request.projectId, request.targetId, session, false)
        return { targetId: request.targetId, bound: false }
      }
      if (!executionEnabled) throw Error('Third-party plugin execution is disabled')
      const target = targets.get(request.targetId)
      if (!target) throw Error('Unknown plugin execution target')
      const controller = new AbortController()
      channels.add(() => controller.abort())
      if (!allowed()) throw Error('Project authorization changed')
      await ensureSelfTest(controller.signal)
      if (!allowed()) throw Error('Project authorization changed')
      setExecutionBinding(root, request.projectId, target.id, session, true)
      return { targetId: target.id, bound: true }
    })
  }

  function cancelExecution(input: unknown) {
    let identity: ReturnType<typeof parseExecutionRequest>
    try {
      identity = parseExecutionRequest(input, 'cancel')
    } catch {
      return false
    }
    for (const { request, cancel } of pending) {
      if (
        request.kind === 'execution' &&
        request.action === 'run' &&
        request.requestId === identity.requestId &&
        request.projectId === identity.projectId &&
        request.projectPath === identity.projectPath &&
        request.targetId === identity.targetId
      ) {
        cancel()
        return true
      }
    }
    return false
  }

  async function execute(input: unknown): Promise<PluginExecutionResult> {
    const request = parseExecutionRequest(input, 'run')
    ensureExecutionPlatform()
    const { projectId } = request
    return authorized(request, async (allowed, channels) => {
      if (!executionEnabled) throw Error('Third-party plugin execution is disabled')
      const target = targets.get(request.targetId)
      if (!target) throw Error('Unknown plugin execution target')
      if (!executionBindingsFor(root, projectId, session).has(target.id)) {
        throw Error('Plugin execution not bound')
      }
      const controller = new AbortController()
      channels.add(() => controller.abort())
      if (!allowed()) throw Error('Project authorization changed')
      await ensureSelfTest(controller.signal)
      if (!allowed()) throw Error('Project authorization changed')
      if (!executionHostExe) throw Error('Plugin execution host unavailable')
      const runner = executionConfig.runner ?? runControlledPlugin
      const metrics = await runner(executionHostExe, {
        packageRoot: target.root,
        entry: target.entry,
        args: target.args,
        timeoutMs: target.timeoutMs ?? 4_000,
        memoryBytes: target.memoryBytes ?? 64 << 20,
        readOnlyPaths: target.readOnlyPaths,
        signal: controller.signal,
      })
      const record: PluginExecutionResult = {
        ...metrics,
        targetId: target.id,
        projectId,
        ...(request.requestId ? { requestId: request.requestId } : {}),
      }
      await appendFile(join(root, 'plugin-execution-metrics.jsonl'), JSON.stringify(record) + '\n', 'utf8')
      return record
    })
  }

  function close() {
    closed = true
    reset()
  }

  return {
    session,
    handle,
    probe,
    review,
    cancelReview,
    bindExecution,
    execute,
    cancelExecution,
    revokeProject,
    reset,
    close,
  }
}

export function projectResources(root: string, input: unknown, authorize: Authorize): Promise<ProjectResource[]> {
  return createProjectResourceHost(root, authorize, () => true).handle(input)
}

export { loadPluginExecutionConfig }
