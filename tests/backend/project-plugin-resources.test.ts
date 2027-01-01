import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createProjectResourceHost, projectResources } from '../../research/tauri-spike/platform/plugins/project-resources'
import * as rpc from '../../research/tauri-spike/platform/plugins/resource-rpc'
import type { GitStatus } from '../../src/types/api'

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

async function setupHost(exe?: string, gitStatus?: (path: string) => Promise<GitStatus>) {
  const { root, authorize, run } = await setup()
  const current = vi.fn((_id: string, _path: string) => true)
  const host = createProjectResourceHost(root, authorize, current, exe, gitStatus)
  onTestFinished(() => host.close())
  const request = (id: string, args = {}) => host.handle({
    projectId: id, projectPath: join(root, id), action: 'list', ...args,
  })
  return { root, authorize, current, host, request, run }
}

it('keeps the built-in resource order and summaries while appending the new resources', async () => {
  const { run } = await setup()
  const listed = await run('a')
  expect(listed).toHaveLength(5)
  expect(listed.map(({ id, title, version }) => ({ id, title, version }))).toEqual([
    { id: 'review-checklist', title: 'Code review · 代码审查', version: '1.0.0' },
    { id: 'handoff-checklist', title: 'Task handoff · 任务交接', version: '1.0.0' },
    { id: 'onboarding-guide', title: 'Onboarding guide · 新手引导', version: '1.0.0' },
    { id: 'wiki-search', title: 'Wiki search · Wiki 检索', version: '1.0.0' },
    { id: 'trace-summary', title: 'Trace summary · Trace 摘要', version: '1.0.0' },
  ])
  expect(listed.every(item => !item.bound && item.text === undefined)).toBe(true)

  await run('a', { action: 'bind', id: 'review-checklist' })
  expect((await run('a'))[0].text).toBe('检查需求覆盖、权限边界、失败恢复及回归测试。\nCheck requirements, permission boundaries, recovery and regression tests.')
  await run('a', { action: 'bind', id: 'handoff-checklist' })
  expect((await run('a'))[1].text).toBe('记录目标、改动文件、验证结果和未决事项。\nRecord the goal, changed files, verification results and open issues.')

  await run('a', { action: 'bind', id: 'onboarding-guide' })
  const bound = await run('a')
  expect(bound.map(item => item.bound)).toEqual([true, true, true, false, false])
  expect(bound[2].text).toContain('当前项目')
  expect(bound[2].text).toContain('CLI 检测')
  expect(bound[2].text).toContain('模型提供方配置')
  expect(bound[2].text).toContain('不验证实际连接')
  expect(bound[2].text).toContain('不读取凭据')
  expect(bound[2].text).toContain('不会自动执行命令')
  expect(bound[2].text).toContain('CLI detection')
  expect(bound[2].text).toContain('model provider configuration')
  expect(bound[2].text).toContain('does not verify live connectivity')
  expect(bound[2].text).toContain('read credentials or run commands')

  await run('a', { action: 'bind', id: 'wiki-search' })
  const boundWiki = (await run('a'))[3]
  expect(boundWiki.text).toContain('Markdown')
  expect(boundWiki.text).toContain('本次导入的内存快照')
  expect(boundWiki.text).toContain('imported in-memory snapshot')
  expect(boundWiki.text).toContain('不上传')
  expect(boundWiki.text).toContain('nothing is uploaded')
  expect(boundWiki.text).toContain('传递文件路径')
  expect(boundWiki.text).toContain('file paths')
  await run('a', { action: 'bind', id: 'trace-summary' })
  const boundTrace = (await run('a'))[4]
  expect(boundTrace.text).toContain('step/error')
  expect(boundTrace.text).toContain('Claude Code')
  expect(boundTrace.text).toContain('message.usage')
  expect(boundTrace.text).toContain('去重')
  expect(boundTrace.text).toContain('不显示或记录日志原文')
  expect(boundTrace.text).toContain('raw line text')

  await run('a', { action: 'unbind', id: 'onboarding-guide' })
  await run('a', { action: 'unbind', id: 'wiki-search' })
  await run('a', { action: 'unbind', id: 'trace-summary' })
  const unbound = await run('a')
  expect(unbound.map(item => item.bound)).toEqual([true, true, false, false, false])
  expect(unbound[2].text).toBeUndefined()
  expect(unbound[3].text).toBeUndefined()
  expect(unbound[4].text).toBeUndefined()
})

it('binds the onboarding guide only for its authorized project and forgets it after unbind', async () => {
  const { run } = await setup()
  const bindGuide = { action: 'bind', id: 'onboarding-guide' }
  expect((await run('a'))[2].bound).toBe(false)
  expect((await run('b'))[2].bound).toBe(false)
  expect((await run('a', bindGuide))[2].bound).toBe(true)
  expect((await run('a'))[2].text).toBeTruthy()
  expect((await run('b'))[2]).toMatchObject({ id: 'onboarding-guide', bound: false })
  expect((await run('b'))[2].text).toBeUndefined()
  await run('a', { ...bindGuide, action: 'unbind' })
  expect((await run('a'))[2].bound).toBe(false)
  expect((await run('b'))[2].bound).toBe(false)
})

it('binds wiki search and trace summary independently and forgets each after unbind', async () => {
  const { run } = await setup()
  const bindWiki = { action: 'bind', id: 'wiki-search' }
  const bindTrace = { action: 'bind', id: 'trace-summary' }
  expect((await run('a'))[3].bound).toBe(false)
  expect((await run('a'))[4].bound).toBe(false)
  expect((await run('a', bindWiki))[3].bound).toBe(true)
  expect((await run('a'))[4].bound).toBe(false)
  expect((await run('b'))[3]).toMatchObject({ id: 'wiki-search', bound: false })
  expect((await run('b'))[3].text).toBeUndefined()
  expect((await run('a', bindTrace))[4].bound).toBe(true)
  expect((await run('b'))[4].bound).toBe(false)
  await run('a', { ...bindWiki, action: 'unbind' })
  expect((await run('a'))[3].bound).toBe(false)
  expect((await run('a'))[4].bound).toBe(true)
  expect((await run('b'))[4]).toMatchObject({ id: 'trace-summary', bound: false })
  await run('a', { ...bindTrace, action: 'unbind' })
  expect((await run('a'))[4].bound).toBe(false)
})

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

async function probeFixture(path = exe, gitStatus?: (path: string) => Promise<GitStatus>) {
  const fixture = await setupHost(path, gitStatus)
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

function change(path = 'a', additions = 0, deletions = 0) {
  return { path, additions, deletions, staged: false, status: 'M' }
}

async function reviewFixture(files = [change()], truncated = false) {
  const status: GitStatus = { isRepo: true, files, truncated }
  const gitStatus = vi.fn(async (_path: string) => status)
  const fixture = await probeFixture(exe, gitStatus)
  return { ...fixture, gitStatus, status }
}

it('requires host configuration, exact project identity, authorization and a bound review checklist', async () => {
  const { host, input, request, authorize, gitStatus } = await reviewFixture()
  await expect((await setupHost(exe)).host.review(input)).rejects.toThrow('unavailable')
  for (const requestId of [undefined, null, 1, '', 'invalid', `${randomUUID()} `]) {
    await expect(host.review({ ...input, requestId })).rejects.toThrow()
  }
  await expect(host.probe({ ...input, requestId: randomUUID() })).rejects.toThrow()
  await expect(request('a', { requestId: randomUUID() })).rejects.toThrow()
  for (const patch of [{ files: [] }, { args: [] }, { exe }, { id: undefined }, { action: 'review' }, { [Symbol()]: 1 }]) {
    await expect(host.review({ ...input, ...patch })).rejects.toThrow()
  }
  expect(authorize).not.toHaveBeenCalled()
  authorize.mockRejectedValueOnce(Error('denied'))
  await expect(host.review(input)).rejects.toThrow('denied')
  await request('a', { action: 'bind', id: 'handoff-checklist' })
  await request('b', bindReview)
  await expect(host.review(input)).rejects.toThrow('bound')
  expect(gitStatus).not.toHaveBeenCalled()
  expect(spawn).not.toHaveBeenCalled()
})

it('cancels only the exact pending authorization and isolates subsequent and legacy reviews', async () => {
  const { host, input, authorize, request, gitStatus } = await reviewFixture()
  await request('a', bindReview)
  const gate = deferred<void>()
  authorize.mockImplementation(() => gate.promise)
  const first = { ...input, requestId: randomUUID() }
  const pending = host.review(first)
  for (const patch of [{ projectId: 'b' }, { projectPath: `${input.projectPath}/` }, { requestId: randomUUID() },
    { requestId: 'invalid' }, { action: 'cancel' }]) {
    expect(host.cancelReview({ ...first, ...patch })).toBe(false)
  }
  expect(host.cancelReview(input)).toBe(false)
  expect(host.cancelReview(first)).toBe(true)
  expect(host.cancelReview(first)).toBe(false)
  await expect(pending).rejects.toThrow('revoked')
  const next = { ...input, requestId: randomUUID() }
  const replacement = host.review(next)
  expect(host.cancelReview(first)).toBe(false)
  expect(host.cancelReview(next)).toBe(true)
  await expect(replacement).rejects.toThrow('revoked')
  const legacy = host.review(input)
  expect(host.cancelReview(input)).toBe(false)
  expect(host.cancelReview(next)).toBe(false)
  host.reset()
  await expect(legacy).rejects.toThrow('revoked')
  gate.resolve()
  await gate.promise
  expect(gitStatus).not.toHaveBeenCalled()
})

it('discards late Git data after explicit cancellation', async () => {
  const { host, input, request, gitStatus, status } = await reviewFixture()
  await request('a', bindReview)
  const gate = deferred<GitStatus>()
  const reading = deferred<void>()
  gitStatus.mockImplementationOnce(() => {
    reading.resolve()
    return gate.promise
  })
  const identity = { ...input, requestId: randomUUID() }
  const pending = host.review(identity)
  await reading.promise
  expect(host.cancelReview(identity)).toBe(true)
  await expect(pending).rejects.toThrow('revoked')
  gate.resolve(status)
  await request('a')
  expect(spawn).not.toHaveBeenCalled()
})

it.runIf(process.platform === 'win32')('cancels the matching running review by EOF', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  onTestFinished(() => { vi.useRealTimers() })
  const { host, input, request, started, child, finish } = await reviewFixture()
  await request('a', bindReview)
  const identity = { ...input, requestId: randomUUID() }
  const pending = host.review(identity)
  await started
  expect(host.cancelReview({ ...input, requestId: randomUUID() })).toBe(false)
  expect(child.stdin.writableEnded).toBe(false)
  expect(host.cancelReview(identity)).toBe(true)
  expect(child.stdin.writableEnded).toBe(true)
  expect(child.kill).not.toHaveBeenCalled()
  expect(host.cancelReview(identity)).toBe(false)
  await expect(host.review(input)).rejects.toThrow('busy')
  vi.advanceTimersByTime(19_000)
  await expect(pending).rejects.toThrow('revoked')
  await finish()

  const next = await startReview()
  child.emit('error', Error('late error'))
  vi.advanceTimersByTime(1_000)
  expect(child.kill).not.toHaveBeenCalled()
  expect(next.child.kill).not.toHaveBeenCalled()
  next.child.stdout.write('REVIEW 0\n')
  await next.finish()
  await expect(next.pending).resolves.toMatchObject({ files: [{ flags: 0 }] })
})

it.each(['authorization', 'Git status'])('expires pending review %s and ignores late results', async phase => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  onTestFinished(() => { vi.useRealTimers() })
  const { host, input, request, authorize, gitStatus, status } = await reviewFixture()
  await request('a', bindReview)
  const gate = deferred<void>()
  const reading = deferred<void>()
  if (phase === 'authorization') authorize.mockImplementationOnce(() => gate.promise)
  else gitStatus.mockImplementationOnce(async () => {
    reading.resolve()
    await gate.promise
    return status
  })
  const pending = host.review(input)
  if (phase === 'Git status') await reading.promise
  await expect(host.review(input)).rejects.toThrow('busy')
  vi.advanceTimersByTime(5000)
  await expect(pending).rejects.toThrow('timed out')
  gate.resolve()
  await request('a')
  expect(spawn).not.toHaveBeenCalled()
})

it('discards revoked or stale Git results before starting review', async () => {
  const { host, input, request, gitStatus, current, status } = await reviewFixture()
  await request('a', bindReview)
  const gate = deferred<GitStatus>()
  const reading = deferred<void>()
  gitStatus.mockImplementationOnce(() => {
    reading.resolve()
    return gate.promise
  })
  const pending = host.review(input)
  await reading.promise
  await expect(host.review(input)).rejects.toThrow('busy')
  await request('a', { ...bindReview, action: 'unbind' })
  await expect(pending).rejects.toThrow('revoked')
  gate.resolve(status)
  await request('a', bindReview)
  gitStatus.mockImplementationOnce(async () => {
    current.mockReturnValue(false)
    return status
  })
  await expect(host.review(input)).rejects.toThrow('authorization')
  expect(spawn).not.toHaveBeenCalled()
})

it.runIf(process.platform === 'win32')('rejects invalid Git status, counts and paths before spawn', async () => {
  const { host, request, input, gitStatus, status } = await reviewFixture()
  await request('a', bindReview)
  for (const patch of [{ isRepo: false }, { error: 'failed' }, ...[
    change(''), change('x\0y'), change('\ud800'), change('a', -1), change('b', 0, 2147483648),
    change('c', 0.5), change('d', NaN),
  ].map(file => ({ files: [file] }))]) {
    gitStatus.mockResolvedValueOnce({ ...status, ...patch })
    await expect(host.review(input)).rejects.toThrow()
  }
  expect(spawn).not.toHaveBeenCalled()
})

async function startReview(files = [change()], truncated = false) {
  const fixture = await reviewFixture(files, truncated)
  await fixture.request('a', bindReview)
  const pending = fixture.host.review(fixture.input)
  await fixture.started
  return { ...fixture, pending }
}

it.skipIf(process.platform !== 'win32').each(['hung', 'exited', 'throw'] as const)(
  'waits for review supervisor close and recovers after EOF (%s)', async state => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    onTestFinished(() => { vi.useRealTimers() })
    const { host, input, child, pending, finish } = await startReview()
    if (state === 'throw') {
      child.stdin.end = () => { throw Error('broken pipe') }
      child.kill.mockImplementation(() => { throw Error('already gone') })
    }
    host.revokeProject('a')
    if (state !== 'throw') expect(child.stdin.writableEnded).toBe(true)
    vi.advanceTimersByTime(250)
    await expect(pending).rejects.toThrow('revoked')
    if (state === 'exited') child.emit('exit', 1, null)
    vi.advanceTimersByTime(20_000 - 250 - 1)
    expect(child.kill).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(child.kill).toHaveBeenCalledTimes(state === 'exited' ? 0 : 1)
    child.emit('error', Error('late error'))
    await expect(host.review(input)).rejects.toThrow('busy')
    await finish(1)

    const next = await startReview()
    child.emit('close', 1, null)
    child.stdin.emit('error', Error('late pipe error'))
    await expect(host.review(input)).rejects.toThrow('busy')
    next.child.stdout.write('REVIEW 1\n')
    await next.finish()
    await expect(next.pending).resolves.toMatchObject({ files: [{ flags: 1 }] })
    expect(next.child.kill).not.toHaveBeenCalled()
  },
)

it.runIf(process.platform === 'win32')('writes only host rows and keeps stdin open through the exact review reply', async () => {
  const path = '目录/\t\n.ts'
  const { host, input, gitStatus, child, pending, finish } = await startReview([change(path, 2147483647, 3), change()])
  expect(gitStatus).toHaveBeenCalledWith(input.projectPath, expect.any(AbortSignal))
  expect(spawn).toHaveBeenCalledWith(exe, ['--aio-plugin-review-v1'], {
    shell: false, windowsHide: true, stdio: 'pipe',
  })
  expect(child.stdin.read().toString()).toBe(`2147483647\t3\t${Buffer.from(path).toString('hex')}\n0\t0\t61\n\n`)
  host.revokeProject('b')
  child.stdout.write('REV')
  child.stdout.write('IEW f')
  child.stdout.write('0\n')
  expect(child.stdin.writableEnded).toBe(false)
  await expect(host.review(input)).rejects.toThrow('busy')
  await finish()
  await expect(pending).resolves.toEqual({ truncated: false, files: [
    { path, additions: 2147483647, deletions: 3, flags: 15 },
    { path: 'a', additions: 0, deletions: 0, flags: 0 },
  ] })
})

it.runIf(process.platform === 'win32')('preserves complete rows, upstream truncation and the final LF at both limits', async () => {
  const exact = `${'界'.repeat(10921)}ab`
  for (const [files, upstream, count, size, truncated] of [
    [[], false, 0, 1, false], [[], true, 0, 1, true],
    [[change(exact)], false, 1, 65536, false],
    [[change(`${exact}a`), change()], false, 0, 1, true],
    [[change(), change(exact)], false, 1, 8, true],
    [Array.from({ length: 201 }, () => change()), false, 200, 1401, true],
  ] as const) {
    const { child, pending, finish } = await startReview([...files], upstream)
    const body: Buffer = child.stdin.read()
    expect(body.length).toBe(size)
    expect(body.toString().endsWith(count ? '\n\n' : '\n')).toBe(true)
    child.stdout.write(`REVIEW ${'4'.repeat(count)}\n`)
    await finish()
    const result = await pending
    expect(result.files).toHaveLength(count)
    expect(result.truncated).toBe(truncated)
  }
})

it.skipIf(process.platform !== 'win32').each([
  'REVIEW A\n', 'REVIEW 0\r\n', 'REVIEW 00\n', 'REVIEW \n', 'REVIEW 1', 'REVIEW 1\nextra',
  'REVIEW á\n', 'review 0\n', 'stderr', 'error', 'exit', 'stale', 'overflow',
])('fails closed on review fault %j', async fault => {
  const { child, current, pending, finish } = await startReview()
  if (fault === 'overflow') child.stdout.write(Buffer.alloc(65536))
  else child.stdout.write(Buffer.from(fault.includes(' ') ? fault : 'REVIEW 1\n', 'latin1'))
  if (fault === 'stderr') child.stderr.write('unexpected')
  if (fault === 'error') child.stdin.emit('error', Error('broken pipe'))
  if (fault === 'stale') current.mockReturnValue(false)
  await finish(fault === 'exit' ? 1 : 0)
  await expect(pending).rejects.toThrow()
})

it.skipIf(process.platform !== 'win32').each(['timeout', 'revokeProject', 'reset', 'unbind', 'close'] as const)(
  'cancels review by EOF and holds the slot until close on %s', async action => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    onTestFinished(() => { vi.useRealTimers() })
    const { host, request, child, pending, finish, input } = await startReview()
    if (action === 'timeout') vi.advanceTimersByTime(5000)
    else if (action === 'unbind') await request('a', { ...bindReview, action })
    else host[action]('a')
    expect(child.stdin.writableEnded).toBe(true)
    vi.advanceTimersByTime(250)
    await expect(pending).rejects.toThrow(action === 'timeout' ? 'timed out' : 'revoked')
    if (action === 'timeout' || action === 'reset') await expect(host.review(input)).rejects.toThrow('busy')
    expect(spawn).toHaveBeenCalledTimes(1)
    expect(child.kill).not.toHaveBeenCalled()
    child.stdout.write('REVIEW 0\n')
    await finish()
  },
)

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
