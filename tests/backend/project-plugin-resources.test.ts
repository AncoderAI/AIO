import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createProjectResourceHost, projectResources } from '../../research/tauri-spike/platform/plugins/project-resources'
import * as rpc from '../../research/tauri-spike/platform/plugins/resource-rpc'

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'aio-resources-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const authorize = vi.fn(async (id: string, path: string) => {
    if (path !== join(root, id)) throw Error('wrong project')
  })
  const run = (id: string, args = {}) => projectResources(root, {
    projectId: id, projectPath: join(root, id), action: 'list', ...args,
  }, authorize)
  return { root, run, authorize }
}

const bindReview = { action: 'bind', id: 'review-checklist' }

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(accept => { resolve = accept })
  return { promise, resolve }
}

async function setupHost() {
  const { root, authorize, run } = await setup()
  const current = vi.fn((_id: string, _path: string) => true)
  const host = createProjectResourceHost(root, authorize, current)
  onTestFinished(() => host.close())
  const request = (id: string, args = {}) => host.handle({
    projectId: id, projectPath: join(root, id), action: 'list', ...args,
  })
  return { root, authorize, current, host, request, run }
}

it('rejects external identity and direct RPC, and checks authorization before opening storage', async () => {
  const { root, authorize, current, request } = await setupHost()
  for (const patch of [{ subject: 'external' }, { generation: 1 }, { method: 'resource.read' }, { action: 'read' }]) {
    await expect(request('a', { ...bindReview, ...patch })).rejects.toThrow()
  }
  expect(authorize).not.toHaveBeenCalled()
  authorize.mockRejectedValueOnce(Error('denied'))
  await expect(request('a', bindReview)).rejects.toThrow('denied')
  current.mockReturnValue(false)
  await expect(request('a', bindReview)).rejects.toThrow()
  expect(await readdir(root)).toEqual([])
})

it.each(['revokeProject', 'reset', 'close'] as const)('cancels authorization on %s before a late bind', async action => {
  const { host, authorize, request, run } = await setupHost()
  const gate = deferred<void>()
  authorize.mockImplementationOnce(() => gate.promise)
  const pending = request('a', bindReview)
  host[action]('a')
  await expect(pending).rejects.toThrow()
  gate.resolve()
  if (action === 'close') {
    host.reset()
    await expect(request('a')).rejects.toThrow()
  } else {
    expect((await request('a'))[0].bound).toBe(false)
  }
  expect((await run('a'))[0].bound).toBe(false)
})

it.each(['unbind', 'revokeProject', 'reset', 'close', 'stale'] as const)('aborts real RPC reads on %s and rejects obsolete channels', async action => {
  const create = rpc.createResourceRpc
  const started = deferred<AbortSignal>()
  const other = deferred<AbortSignal>()
  const gate = deferred<void>()
  const scopes: rpc.ResourceBinding[] = []
  const channels: ReturnType<ReturnType<typeof create>['bind']>[] = []
  const spy = vi.spyOn(rpc, 'createResourceRpc').mockImplementation(read => {
    const router = create(async (scope, signal) => {
      scopes.push(scope)
      if (scope.projectId === 'a' && scopes.length === 1) {
        started.resolve(signal)
        await gate.promise
      } else if (scope.projectId === 'b') {
        other.resolve(signal)
        await gate.promise
      }
      return read(scope, signal)
    })
    return { bind(...args) {
      const channel = router.bind(...args)
      channels.push(channel)
      return channel
    } }
  })
  onTestFinished(() => {
    gate.resolve()
    spy.mockRestore()
  })
  const { host, request, run, current } = await setupHost()
  const pending = request('a', bindReview)
  const signal = await started.promise
  const isolated = action === 'unbind' || action === 'revokeProject'
  const second = isolated ? request('b', bindReview) : undefined
  const secondSignal = second && await other.promise
  if (action === 'stale') {
    current.mockReturnValue(false)
    gate.resolve()
  } else if (action === 'unbind') {
    await request('a', { ...bindReview, action })
  } else {
    host[action]('a')
  }
  await expect(pending).rejects.toThrow()
  expect(signal.aborted).toBe(true)
  current.mockReturnValue(true)
  if (secondSignal) expect(secondSignal.aborted).toBe(false)
  gate.resolve()
  if (second) expect((await second)[0].text).toBeTruthy()
  expect(scopes[0]).toMatchObject({ projectId: 'a', id: bindReview.id })
  if (action !== 'close') {
    expect(await request('a', bindReview)).toEqual(await run('a'))
    const latest = scopes[scopes.length - 1]
    expect(latest.subject).not.toBe(scopes[0].subject)
    expect(latest.generation).not.toBe(scopes[0].generation)
  }
  await expect(channels[0].dispatch({ ...scopes[0], method: 'resource.read', version: 1 }))
    .resolves.toEqual({ ok: false, error: 'denied' })
})

it('keeps static text local to its binding across database reopens and revocation', async () => {
  const { run } = await setup()
  const [item] = await run('a')
  expect(item.bound).toBe(false)
  expect(item.text).toBeUndefined()
  const bind = { id: item.id, action: 'bind' }
  await run('a', bind)
  const active = await run('a', bind)
  expect(active[0].text).toBeTruthy()
  expect(await run('a')).toEqual(active)
  expect((await run('b'))[0]).toEqual(item)
  await run('b', bind)
  await run('a', { ...bind, action: 'unbind' })
  expect((await run('a'))[0]).toEqual(item)
  expect(await run('b')).toEqual(active)
})

it('rejects caller-provided manifests, executable contributions and unauthorized paths', async () => {
  const { run, authorize } = await setup()
  const [item] = await run('a')
  for (const patch of [{ manifest: {} }, { action: 'execute' }, { id: '../other' }, { projectPath: 'foreign' }]) {
    await expect(run('a', { action: 'bind', id: item.id, ...patch })).rejects.toThrow()
  }
  authorize.mockRejectedValueOnce(Error('revoked'))
  await expect(run('a', { action: 'bind', id: item.id })).rejects.toThrow('revoked')
  expect((await run('a'))[0]).toEqual(item)
})
