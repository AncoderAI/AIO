import { randomInt, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { ProjectResource } from '../../../../src/types/api'
import { openPackages, packageDigest } from './packages'
import { runPluginProbe } from './plugin-probe'
import { createResourceRpc } from './resource-rpc'

// The host owns both the payload and its identity. No code, paths or permissions from the renderer.
const resources = ([
  { id: 'review-checklist', title: 'Code review · 代码审查', text: '检查需求覆盖、权限边界、失败恢复及回归测试。\nCheck requirements, permission boundaries, recovery and regression tests.' },
  { id: 'handoff-checklist', title: 'Task handoff · 任务交接', text: '记录目标、改动文件、验证结果和未决事项。\nRecord the goal, changed files, verification results and open issues.' },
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

function parseRequest(input: unknown, probe = false) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Invalid resource request')
  const prototype = Object.getPrototypeOf(input)
  if (prototype !== null && prototype !== Object.prototype) throw new TypeError('Invalid resource request')
  const field = (key: string) => Object.getOwnPropertyDescriptor(input, key)?.value as unknown
  const projectId = field('projectId')
  const projectPath = field('projectPath')
  const keys = probe ? ['projectId', 'projectPath'] : ['projectId', 'projectPath', 'action', 'id']
  if (Reflect.ownKeys(input).some(key => typeof key !== 'string' || !keys.includes(key))) {
    throw new TypeError('Invalid resource request')
  }
  const action = probe ? 'list' : field('action')
  const id = field('id')
  const target = resources.find(item => item.id === id)
  if (typeof projectId !== 'string' || !projectId.trim() || projectId.length > 256
    || typeof projectPath !== 'string' || !projectPath || (probe && !projectPath.trim())
    || (action === 'list' ? id !== undefined : !target || (action !== 'bind' && action !== 'unbind'))) {
    throw new TypeError('Invalid resource request')
  }
  return { projectId, projectPath, action, target }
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
) {
  const rpc = createResourceRpc(async ({ id }, signal) => {
    signal.throwIfAborted()
    const resource = resources.find(item => item.id === id)
    if (!resource) throw Error('Unknown resource')
    return resource.text
  })
  const pending = new Set<{ projectId: string, cancel: () => void }>()
  let closed = false

  function revokeProject(id: string) {
    for (const request of pending) if (request.projectId === id) request.cancel()
  }

  function reset() {
    for (const request of pending) request.cancel()
  }

  async function authorized<T>(
    request: ReturnType<typeof parseRequest>,
    perform: (bindings: Set<string>, allowed: () => boolean, channels: Set<() => void>) => Promise<T>,
  ): Promise<T> {
    if (closed) throw Error('Resource host closed')
    const { projectId, projectPath } = request
    let rejectAuthorization: (error: Error) => void
    const channels = new Set<() => void>()
    const active = { projectId, cancel }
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
      await new Promise<void>((resolve, reject) => {
        rejectAuthorization = reject
        pending.add(active)
        authorize(projectId, projectPath).then(resolve, reject)
      })
      if (!allowed()) throw Error('Project authorization changed')
      const bindings = bindingsFor(root, request)
      if (request.action === 'unbind') {
        for (const other of pending) {
          if (other !== active && other.projectId === projectId) other.cancel()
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
    const request = parseRequest(input, true)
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

  function close() {
    closed = true
    reset()
  }

  return { handle, probe, revokeProject, reset, close }
}

export function projectResources(root: string, input: unknown, authorize: Authorize): Promise<ProjectResource[]> {
  return createProjectResourceHost(root, authorize, () => true).handle(input)
}
