import { spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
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

async function setupHost(exe?: string) {
  const { root, authorize, run } = await setup()
  const current = vi.fn((_id: string, _path: string) => true)
  const host = createProjectResourceHost(root, authorize, current, exe)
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

vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(), spawn: vi.fn(),
}))

const exe = 'C:\\Program Files\\AIO\\aio.exe'

async function probeFixture(path = exe) {
  const fixture = await setupHost(path)
  const input = { projectId: 'a', projectPath: join(fixture.root, 'a') }
  const started = deferred<void>()
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
  })
  vi.mocked(spawn).mockReset().mockImplementation(() => {
    started.resolve()
    return child as unknown as ReturnType<typeof spawn>
  })
  async function finish(code = 0) {
    const ended = once(child.stdout, 'end')
    child.stdout.end()
    await ended
    child.emit('close', code, null)
  }
  return { ...fixture, child, input, started: started.promise, finish }
}

it('rejects caller controls, missing configuration, denied, stale and unbound probes', async () => {
  const { host, input, request, current, authorize } = await probeFixture()
  await expect((await setupHost()).host.probe(input)).rejects.toThrow('unavailable')
  for (const patch of [{ exe }, { args: [] }, { action: undefined }, { id: undefined }, { [Symbol()]: 1 }]) {
    await expect(host.probe({ ...input, ...patch })).rejects.toThrow()
  }
  await expect(request('a', { action: 'probe' })).rejects.toThrow()
  expect(authorize).not.toHaveBeenCalled()
  authorize.mockRejectedValueOnce(Error('denied'))
  await expect(host.probe(input)).rejects.toThrow('denied')
  current.mockReturnValueOnce(false)
  await expect(host.probe(input)).rejects.toThrow('authorization')
  await request('b', bindReview)
  await expect(host.probe(input)).rejects.toThrow('bound')
  expect(spawn).not.toHaveBeenCalled()
})

it.each(['aio.exe', 'C:relative.exe', 'C:\\aio.cmd'])('rejects invalid host path %s', async path => {
  const { host, input, request } = await probeFixture(path)
  await request('a', bindReview)
  await expect(host.probe(input)).rejects.toThrow()
  expect(spawn).not.toHaveBeenCalled()
})

it('limits concurrent authorization and discards late probe approval', async () => {
  const { host, input, request, authorize } = await probeFixture()
  await request('a', bindReview)
  const gate = deferred<void>()
  authorize.mockImplementationOnce(() => gate.promise)
  const pending = host.probe(input)
  await expect(host.probe(input)).rejects.toThrow('busy')
  host.revokeProject('a')
  await expect(pending).rejects.toThrow('revoked')
  gate.resolve()
  expect(spawn).not.toHaveBeenCalled()
})

async function startProbe() {
  const fixture = await probeFixture()
  await fixture.request('a', bindReview)
  const pending = fixture.host.probe(fixture.input)
  await fixture.started
  return { ...fixture, pending }
}

it.runIf(process.platform === 'win32')('runs only the fixed probe and waits for both frames and clean exit', async () => {
  const { host, input, child, pending, finish, authorize } = await startProbe()
  expect(authorize).toHaveBeenCalledTimes(2)
  expect(spawn).toHaveBeenCalledWith(exe, ['--aio-plugin-probe-v1'], {
    shell: false, windowsHide: true, stdio: 'pipe',
  })
  host.revokeProject('b')
  child.stdout.write('READY')
  expect(child.stdin.writableEnded).toBe(false)
  child.stdout.write('\n')
  expect(child.stdin.writableEnded).toBe(true)
  child.stdout.write('STOP')
  child.stdout.write('PED\n')
  await expect(host.probe(input)).rejects.toThrow('busy')
  await finish()
  await expect(pending).resolves.toEqual({ ok: true })
  expect(child.kill).not.toHaveBeenCalled()
})

it.skipIf(process.platform !== 'win32').each(['unbind', 'reset', 'close', 'revokeProject'] as const)(
  'closes probe stdin on %s and rejects even a clean exit', async action => {
    const { host, request, child, pending, finish } = await startProbe()
    if (action === 'unbind') await request('a', { ...bindReview, action })
    else host[action]('a')
    expect(child.stdin.writableEnded).toBe(true)
    await finish()
    await expect(pending).rejects.toThrow('revoked')
    expect(child.kill).not.toHaveBeenCalled()
  },
)

it.skipIf(process.platform !== 'win32').each(['early', 'extra', 'missing', 'overflow', 'stderr', 'error', 'exit', 'stale'])(
  'denies probe on %s', async fault => {
    const { child, current, pending, finish } = await startProbe()
    child.stdout.write(fault === 'early' ? 'READY\nSTOPPED\n' : 'READY\n')
    if (fault !== 'missing') child.stdout.write('STOPPED\n')
    if (fault === 'extra') child.stdout.write('\n')
    if (fault === 'overflow') child.stdout.write(Buffer.alloc(65536))
    if (fault === 'stderr') child.stderr.write('unexpected')
    if (fault === 'error') child.emit('error', Error('failed'))
    if (fault === 'stale') current.mockReturnValue(false)
    await finish(fault === 'exit' ? 1 : 0)
    await expect(pending).rejects.toThrow()
  },
)

it.runIf(process.platform === 'win32').each(['timeout', 'revoke'])('retains the process slot during cleanup on %s', async action => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  onTestFinished(() => { vi.useRealTimers() })
  const { child, pending, host, input } = await startProbe()
  if (action === 'timeout') vi.advanceTimersByTime(5000)
  else host.revokeProject('a')
  await expect(host.probe(input)).rejects.toThrow('busy')
  expect(child.stdin.writableEnded).toBe(true)
  expect(child.kill).not.toHaveBeenCalled()
  vi.advanceTimersByTime(250)
  expect(child.kill).not.toHaveBeenCalled()
  await expect(pending).rejects.toThrow(action === 'timeout' ? 'timed out' : 'revoked')
  await expect(host.probe(input)).rejects.toThrow('busy')
  expect(spawn).toHaveBeenCalledTimes(1)
  child.emit('close', 1, null)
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
