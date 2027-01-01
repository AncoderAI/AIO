import { randomInt, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { GitStatus, ProjectResource } from '../../../../src/types/api'
import { openPackages, packageDigest } from './packages'
import { runPluginProbe } from './plugin-probe'
import { createResourceRpc } from './resource-rpc'
import { runPluginReview } from './review-runner'

// The host owns both the payload and its identity. No code, paths or permissions from the renderer.
const resources = ([
  { id: 'review-checklist', title: 'Code review · 代码审查', text: '检查需求覆盖、权限边界、失败恢复及回归测试。\nCheck requirements, permission boundaries, recovery and regression tests.' },
  { id: 'handoff-checklist', title: 'Task handoff · 任务交接', text: '记录目标、改动文件、验证结果和未决事项。\nRecord the goal, changed files, verification results and open issues.' },
  { id: 'onboarding-guide', title: 'Onboarding guide · 新手引导', text: '根据当前项目、CLI 检测与模型提供方配置生成下一步检查清单；不验证实际连接，不读取凭据，也不会自动执行命令。\nBuilds a next-step checklist from the current project, CLI detection and model provider configuration; it does not verify live connectivity, read credentials or run commands.' },
  { id: 'wiki-search', title: 'Wiki search · Wiki 检索', text: '在当前面板中手动选择本地 Markdown 文件，仅对本次导入的内存快照进行中英文只读检索；不上传、不持久化，不读取项目磁盘或传递文件路径，也不会执行命令。\nManually choose local Markdown files in this panel to run read-only Chinese/English search over this imported in-memory snapshot only; nothing is uploaded, persisted, read from project disk, passed as file paths or executed.' },
  { id: 'trace-summary', title: 'Trace summary · Trace 摘要', text: '在当前面板中手动选择本地 JSONL 文件，仅统计步骤、错误、已知用量、未知用量、损坏行与不支持行；支持 step/error 事件与 Claude Code assistant 的 message.usage，并按消息 ID 去重；不上传、不持久化、不执行命令，也不显示或记录日志原文。\nManually choose a local JSONL file in this panel to count steps, errors, known and unknown usage, malformed lines and unsupported lines; supports step/error events and Claude Code assistant message.usage with message-ID deduplication; nothing is uploaded, persisted, executed, displayed or logged as raw line text.' },
] as const).map(resource => {
  const version = '1.0.0'
  const json = JSON.stringify({
    publisher: 'aio', id: resource.id, version, hostApi: 1,
    contributions: [{
      id: resource.id, kind: 'skill', entry: resource.text, activation: 'manual',
      permissions: [], provides: [], requires: [], optional: [],
    }],
  })
  return { ...resource, version, json, digest: packageDigest(json) }
})
const trusted = new Set(resources.map(item => item.digest))

type Authorize = (id: string, path: string) => Promise<void>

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
  if (Reflect.ownKeys(input).some(key => typeof key !== 'string' || !keys.includes(key))) {
    throw new TypeError('Invalid resource request')
  }
  const requestId = field('requestId')
  if (Object.hasOwn(input, 'requestId') && (typeof requestId !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId))) {
    throw new TypeError('Invalid review request ID')
  }
  const action = kind === 'resource' ? field('action') : 'list'
  const id = field('id')
  const target = resources.find(item => item.id === id)
  if (typeof projectId !== 'string' || !projectId.trim() || projectId.length > 256
    || typeof projectPath !== 'string' || !projectPath || (kind !== 'resource' && !projectPath.trim())
    || (action === 'list' ? id !== undefined : !target || (action !== 'bind' && action !== 'unbind'))) {
    throw new TypeError('Invalid resource request')
  }
  return { projectId, projectPath, action, target, requestId: typeof requestId === 'string' ? requestId : undefined }
}

function bindingsFor(root: string, { projectId, action, target }: ReturnType<typeof parseRequest>) {
  const db = new DatabaseSync(join(root, 'project-resources.sqlite3'))
  try {
    const catalog = openPackages(db, trusted)
    if (catalog.readOnly) throw Error('Resource catalog needs a compatible host')
    const state = target
      ? catalog.apply(projectId, action === 'bind' ? { bind: [target.json] } : { unbind: [target.digest] })
      : catalog.project(projectId)
    return new Set(state.packages.map(item => item.digest))
  } finally {
    db.close()
  }
}

export function createProjectResourceHost(
  root: string, authorize: Authorize, current: (id: string, path: string) => boolean,
  probeExe?: string,
  gitStatus?: (path: string, signal: AbortSignal) => Promise<GitStatus>,
) {
  const rpc = createResourceRpc(async ({ id }, signal) => {
    signal.throwIfAborted()
    const resource = resources.find(item => item.id === id)
    if (!resource) throw Error('Unknown resource')
    return resource.text
  })
  const pending = new Set<{ request: ReturnType<typeof parseRequest>, cancel: () => void }>()
  let closed = false

  function revokeProject(id: string) {
    for (const active of pending) if (active.request.projectId === id) active.cancel()
  }

  function reset() {
    for (const request of pending) request.cancel()
  }

  async function authorized<T>(
    request: ReturnType<typeof parseRequest>,
    perform: (bindings: Set<string>, allowed: () => boolean, channels: Set<() => void>) => Promise<T>,
    authorizationTimeout?: string,
  ): Promise<T> {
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
      const bindings = bindingsFor(root, request)
      if (request.action === 'unbind') {
        for (const other of pending) {
          if (other !== active && other.request.projectId === projectId) other.cancel()
        }
      }

      const result = await perform(bindings, allowed, channels)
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
    return authorized(request, async (bindings, allowed, channels) => {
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
      return await authorized(request, async (bindings, allowed, channels) => {
        if (!resources.some(item => bindings.has(item.digest))) throw Error('No bound resource')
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
      if (request.requestId === identity.requestId && request.projectId === identity.projectId
        && request.projectPath === identity.projectPath) {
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
      return await authorized(request, async (bindings, allowed, channels) => {
        if (!resources.some(item => item.id === 'review-checklist' && bindings.has(item.digest))) {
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
      }, 'Review authorization timed out')
    } finally {
      reviewing = false
    }
  }

  function close() {
    closed = true
    reset()
  }

  return { handle, probe, review, cancelReview, revokeProject, reset, close }
}

export function projectResources(root: string, input: unknown, authorize: Authorize): Promise<ProjectResource[]> {
  return createProjectResourceHost(root, authorize, () => true).handle(input)
}
