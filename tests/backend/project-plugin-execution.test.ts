import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import {
  type ControlledRunRequest,
  normalizePluginExecutionTarget,
  type PluginExecutionConfig,
  parsePluginRunMetrics,
  runControlledPlugin,
} from '../../research/tauri-spike/platform/plugins/plugin-runner'
import { createProjectResourceHost, loadPluginExecutionConfig } from '../../research/tauri-spike/platform/plugins/project-resources'
import type { PluginRunMetrics } from '../../src/types/api'

const hostExe = 'C:\\Program Files\\AIO\\aio-terminal-host.exe'

function metrics(status: PluginRunMetrics['status'] = 'exited'): PluginRunMetrics {
  return {
    schemaVersion: 1,
    status,
    exitCode: status === 'exited' ? 0 : null,
    durationMs: 12,
    prepareMs: 3,
    launchMs: 4,
    runMs: 3,
    cleanupMs: 2,
    peakCommitBytes: 1_048_576,
    outputBytes: 10,
    stdoutBytes: 8,
    stderrBytes: 2,
    eventCount: 2,
  }
}

async function setupExecution(overrides: Partial<PluginExecutionConfig> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'aio-execution-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const authorize = vi.fn(async (id: string, path: string) => {
    if (path !== join(root, id)) throw Error('wrong project')
  })
  const current = vi.fn((_id: string, _path: string) => true)
  const targetRoot = join(root, 'packages', 'demo')
  const config: PluginExecutionConfig = {
    hostExe,
    enabled: true,
    platform: 'win32',
    targets: [{ id: 'demo', root: targetRoot, entry: 'plugin.exe' }],
    selfTest: vi.fn(async () => undefined),
    runner: vi.fn(async () => metrics()),
    ...overrides,
  }
  const host = createProjectResourceHost(root, authorize, current, config.hostExe, undefined, config)
  onTestFinished(() => host.close())
  const input = (projectId = 'a') => ({ projectId, projectPath: join(root, projectId), targetId: 'demo' })
  const requestId = () => randomUUID()
  return { root, targetRoot, authorize, current, config, host, input, requestId }
}

it('keeps third-party execution disabled by default and rejects non-Windows hosts', async () => {
  const disabled = await setupExecution({ enabled: false })
  await expect(disabled.host.bindExecution({ ...disabled.input(), action: 'bind' })).rejects.toThrow('disabled')
  await expect(disabled.host.execute(disabled.input())).rejects.toThrow('disabled')
  expect(disabled.config.selfTest).not.toHaveBeenCalled()
  expect(disabled.config.runner).not.toHaveBeenCalled()
  expect(await readdir(disabled.root)).not.toContain('plugin-execution.sqlite3')

  const linux = await setupExecution({ platform: 'linux' })
  await expect(linux.host.bindExecution({ ...linux.input(), action: 'bind' })).rejects.toThrow('Windows AppContainer isolation')
  await expect(linux.host.execute(linux.input())).rejects.toThrow('Windows AppContainer isolation')
  expect(linux.config.selfTest).not.toHaveBeenCalled()
})

it('requires a successful isolation self-test, caches it and gates binding and execution', async () => {
  const selfTest = vi.fn(async () => undefined)
  selfTest.mockRejectedValueOnce(Error('probe failed'))
  const fixture = await setupExecution({ selfTest })
  const bind = { ...fixture.input(), action: 'bind' }
  await expect(fixture.host.bindExecution(bind)).rejects.toThrow('self-test failed: probe failed')
  expect(await readdir(fixture.root)).not.toContain('plugin-execution.sqlite3')
  await expect(fixture.host.execute(fixture.input())).rejects.toThrow('not bound')
  await expect(fixture.host.bindExecution(bind)).resolves.toEqual({ targetId: 'demo', bound: true })
  expect(selfTest).toHaveBeenCalledTimes(2)
  await expect(fixture.host.execute(fixture.input())).resolves.toMatchObject({ targetId: 'demo', projectId: 'a' })
  expect(selfTest).toHaveBeenCalledTimes(2)
})

it('rejects malformed requests, unknown targets and invalid target configuration', async () => {
  const fixture = await setupExecution()
  const authorize = fixture.authorize
  for (const bad of [
    null,
    [],
    { ...fixture.input(), action: 'list' },
    { ...fixture.input(), action: 'bind', extra: 1 },
    { ...fixture.input(), targetId: 'Bad' },
    { ...fixture.input(), targetId: '../x' },
    {
      ...fixture.input(),
      action: 'bind',
      get targetId() {
        throw Error('getter')
      },
    },
  ]) {
    await expect(fixture.host.bindExecution(bad)).rejects.toThrow()
  }
  for (const bad of [
    { ...fixture.input(), requestId: 'bad' },
    { ...fixture.input(), requestId: `${randomUUID()} ` },
    { ...fixture.input(), action: 'run' },
  ]) {
    await expect(fixture.host.execute(bad)).rejects.toThrow()
  }
  expect(fixture.host.cancelExecution({ ...fixture.input(), targetId: 'other', requestId: randomUUID() })).toBe(false)
  expect(fixture.host.cancelExecution({ ...fixture.input(), requestId: 'bad' })).toBe(false)
  expect(authorize).not.toHaveBeenCalled()
  await expect(fixture.host.bindExecution({ ...fixture.input(), targetId: 'other', action: 'bind' })).rejects.toThrow('Unknown plugin execution target')
  expect(() => setupTargetConfig([{ id: 'demo', root: 'relative', entry: 'a.exe' }])).toThrow()
  expect(() =>
    setupTargetConfig([
      { id: 'demo', root: 'C:\\a', entry: 'a.exe' },
      { id: 'demo', root: 'C:\\b', entry: 'a.exe' },
    ]),
  ).toThrow()
  expect(() => setupTargetConfig([{ id: 'demo', root: 'C:\\a', entry: '../a.exe' }])).toThrow()
  expect(() => setupTargetConfig([{ id: 'demo', root: 'C:\\a', entry: 'a.exe', timeoutMs: 5_000 }])).toThrow()
})

function setupTargetConfig(targets: unknown) {
  const config: PluginExecutionConfig = {
    hostExe,
    enabled: true,
    platform: 'win32',
    targets: targets as PluginExecutionConfig['targets'],
  }
  createProjectResourceHost(
    'C:\\tmp',
    async () => undefined,
    () => true,
    hostExe,
    undefined,
    config,
  )
  return normalizePluginExecutionTarget
}

it('binds per project, isolates projects, unbinds and records structured metrics', async () => {
  const runner = vi.fn(async () => metrics())
  const fixture = await setupExecution({
    runner,
    targets: [
      {
        id: 'demo',
        root: 'C:\\plugins\\demo',
        entry: 'plugin.exe',
        args: ['--mode', 'check'],
        timeoutMs: 1_500,
        memoryBytes: 32 << 20,
        readOnlyPaths: ['C:\\readonly'],
      },
    ],
  })
  await expect(fixture.host.execute(fixture.input('a'))).rejects.toThrow('not bound')
  await expect(fixture.host.bindExecution({ ...fixture.input('a'), action: 'bind' })).resolves.toEqual({ targetId: 'demo', bound: true })
  await expect(fixture.host.execute(fixture.input('b'))).rejects.toThrow('not bound')
  const id = fixture.requestId()
  const result = await fixture.host.execute({ ...fixture.input('a'), requestId: id })
  expect(result).toMatchObject({
    targetId: 'demo',
    projectId: 'a',
    requestId: id,
    schemaVersion: 1,
    status: 'exited',
    exitCode: 0,
  })
  expect(runner).toHaveBeenCalledTimes(1)
  const [, runRequest] = runner.mock.calls[0] as unknown as [string, ControlledRunRequest]
  expect(runRequest).toMatchObject({
    packageRoot: 'C:\\plugins\\demo',
    entry: 'plugin.exe',
    args: ['--mode', 'check'],
    timeoutMs: 1_500,
    memoryBytes: 32 << 20,
    readOnlyPaths: ['C:\\readonly'],
  })
  expect(runRequest.signal).toBeInstanceOf(AbortSignal)
  const log = (await readFile(join(fixture.root, 'plugin-execution-metrics.jsonl'), 'utf8')).trim().split('\n')
  expect(log).toHaveLength(1)
  expect(JSON.parse(log[0])).toEqual(result)

  await fixture.host.bindExecution({ ...fixture.input('b'), action: 'bind' })
  await expect(fixture.host.execute(fixture.input('b'))).resolves.toMatchObject({ projectId: 'b' })
  await expect(fixture.host.bindExecution({ ...fixture.input('a'), action: 'unbind' })).resolves.toEqual({ targetId: 'demo', bound: false })
  await expect(fixture.host.execute(fixture.input('a'))).rejects.toThrow('not bound')
  await expect(fixture.host.execute(fixture.input('b'))).resolves.toMatchObject({ projectId: 'b' })
  expect(runner).toHaveBeenCalledTimes(3)
})

it('cancels, revokes, and clears authorization while recording revoked metrics', async () => {
  let runnerCalls = 0
  const runner = vi.fn(
    (_exe: string, request: ControlledRunRequest) =>
      new Promise<PluginRunMetrics>((resolve) => {
        runnerCalls += 1
        const finish = () => resolve(metrics(request.signal?.aborted ? 'revoked' : 'exited'))
        if (request.signal?.aborted) finish()
        else request.signal?.addEventListener('abort', finish, { once: true })
      }),
  )
  const fixture = await setupExecution({ runner })
  await fixture.host.bindExecution({ ...fixture.input('a'), action: 'bind' })
  const firstId = fixture.requestId()
  const pending = fixture.host.execute({ ...fixture.input('a'), requestId: firstId })
  await vi.waitFor(() => expect(runnerCalls).toBe(1))
  expect(fixture.host.cancelExecution({ ...fixture.input('a'), requestId: randomUUID() })).toBe(false)
  expect(fixture.host.cancelExecution({ ...fixture.input('a'), requestId: firstId })).toBe(true)
  expect(fixture.host.cancelExecution({ ...fixture.input('a'), requestId: firstId })).toBe(false)
  await expect(pending).rejects.toThrow('authorization changed')
  const firstLog = (await readFile(join(fixture.root, 'plugin-execution-metrics.jsonl'), 'utf8')).trim().split('\n')
  expect(JSON.parse(firstLog[0])).toMatchObject({ status: 'revoked', requestId: firstId })

  const secondId = fixture.requestId()
  const next = fixture.host.execute({ ...fixture.input('a'), requestId: secondId })
  await vi.waitFor(() => expect(runnerCalls).toBe(2))
  fixture.host.revokeProject('a')
  await expect(next).rejects.toThrow('authorization changed')
  const secondLog = (await readFile(join(fixture.root, 'plugin-execution-metrics.jsonl'), 'utf8')).trim().split('\n')
  expect(JSON.parse(secondLog[1])).toMatchObject({ status: 'revoked', requestId: secondId })
  await expect(fixture.host.execute(fixture.input('a'))).rejects.toThrow('not bound')

  await fixture.host.bindExecution({ ...fixture.input('a'), action: 'bind' })
  const thirdId = fixture.requestId()
  const closing = fixture.host.execute({ ...fixture.input('a'), requestId: thirdId })
  await vi.waitFor(() => expect(runnerCalls).toBe(3))
  fixture.host.close()
  await expect(closing).rejects.toThrow('authorization changed')
  await expect(fixture.host.execute(fixture.input('a'))).rejects.toThrow('closed')
})

it('requires a fresh binding session after restart and rejects old request identities', async () => {
  const first = await setupExecution()
  await first.host.bindExecution({ ...first.input('a'), action: 'bind' })
  const oldId = first.requestId()
  first.host.close()
  const restarted = createProjectResourceHost(first.root, first.authorize, first.current, hostExe, undefined, first.config)
  onTestFinished(() => restarted.close())
  await expect(restarted.execute({ ...first.input('a'), requestId: oldId })).rejects.toThrow('not bound')
  expect(restarted.cancelExecution({ ...first.input('a'), requestId: oldId })).toBe(false)
  await expect(restarted.bindExecution({ ...first.input('a'), action: 'bind' })).resolves.toEqual({ targetId: 'demo', bound: true })
  await expect(restarted.execute(first.input('a'))).resolves.toMatchObject({ status: 'exited' })
})

it('loads strict host configuration with opt-in switch and defaults', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aio-execution-config-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  expect(await loadPluginExecutionConfig(root, hostExe, 'win32')).toEqual({
    hostExe,
    enabled: false,
    targets: [],
    platform: 'win32',
  })
  const target = { id: 'demo', root: 'C:\\plugins\\demo', entry: 'plugin.exe' }
  await writeFile(join(root, 'plugin-execution.json'), JSON.stringify({ schemaVersion: 1, enabled: true, targets: [target] }))
  const loaded = await loadPluginExecutionConfig(root, hostExe, 'win32')
  expect(loaded).toMatchObject({ hostExe, enabled: true, platform: 'win32' })
  expect(loaded.targets).toEqual([{ ...target, timeoutMs: 4_000, memoryBytes: 64 << 20 }])
  for (const bad of [
    { schemaVersion: 2, enabled: true, targets: [] },
    { schemaVersion: 1, enabled: 'yes', targets: [] },
    { schemaVersion: 1, enabled: true, targets: [target], extra: 1 },
    { schemaVersion: 1, enabled: true, targets: [target, target] },
    { schemaVersion: 1, enabled: true, targets: [{ ...target, root: 'relative' }] },
  ]) {
    await writeFile(join(root, 'plugin-execution.json'), JSON.stringify(bad))
    await expect(loadPluginExecutionConfig(root, hostExe, 'win32')).rejects.toThrow()
  }
})

it('parses strict structured host metrics and validates runner input before spawning', async () => {
  const valid = 'RESULT ' + JSON.stringify(metrics())
  expect(parsePluginRunMetrics(valid)).toEqual(metrics())
  for (const bad of [
    'RESULT {}',
    'RESULT []',
    'RESULT ' + JSON.stringify({ ...metrics(), extra: 1 }),
    'RESULT ' + JSON.stringify({ ...metrics(), schemaVersion: 2 }),
    'RESULT ' + JSON.stringify({ ...metrics(), status: 'ok' }),
    'RESULT ' + JSON.stringify({ ...metrics(), exitCode: -1 }),
    'RESULT ' + JSON.stringify({ ...metrics(), outputBytes: 99 }),
    'RESULT ' + JSON.stringify({ ...metrics(), durationMs: -1 }),
    'RESULT\n',
    'OK ' + JSON.stringify(metrics()),
    'RESULT ' + JSON.stringify(metrics()) + ' '.repeat(8_200),
    'RESULT ' + JSON.stringify(metrics()) + '\nRESULT ' + JSON.stringify(metrics()),
    JSON.stringify(metrics()) + ' '.repeat(8_200),
  ]) {
    expect(() => parsePluginRunMetrics(bad)).toThrow()
  }
  const base: ControlledRunRequest = {
    packageRoot: 'C:\\plugins\\demo',
    entry: 'plugin.exe',
    timeoutMs: 1_000,
    memoryBytes: 64 << 20,
    readOnlyPaths: ['C:\\readonly'],
  }
  for (const bad of [
    { ...base, packageRoot: 'relative' },
    { ...base, entry: '../evil.exe' },
    { ...base, entry: 'C:\\absolute.exe' },
    { ...base, timeoutMs: 5_000 },
    { ...base, memoryBytes: 1_024 },
    { ...base, readOnlyPaths: ['relative'] },
    { ...base, args: ['ok', ''] },
    { ...base, args: ['a\0b'] },
  ]) {
    await expect(runControlledPlugin('C:\\host\\aio-terminal-host.exe', bad)).rejects.toThrow()
  }
  const aborted = new AbortController()
  aborted.abort()
  await expect(runControlledPlugin('C:\\host\\aio-terminal-host.exe', { ...base, signal: aborted.signal })).rejects.toThrow('revoked')
})

const realHost = process.env.AIO_TERMINAL_HOST_EXE
const realFixture = process.env.AIO_PLUGIN_FIXTURE_EXE

function testArgs(name: string, nocapture: boolean) {
  const args = ['--exact', name, '--ignored', '--test-threads=1']
  if (nocapture) args.push('--nocapture')
  return args
}

async function realFixtureRoot() {
  const base = await mkdtemp(join(tmpdir(), 'aio-exec-real-'))
  onTestFinished(() => rm(base, { recursive: true, force: true }))
  const root = join(base, 'packages', 'demo')
  await mkdir(join(base, 'readonly'), { recursive: true })
  await mkdir(root, { recursive: true })
  await copyFile(realFixture!, join(root, 'plugin.exe'))
  await writeFile(join(base, 'readonly', 'authorized.txt'), 'authorized\n')
  await writeFile(join(base, 'private.txt'), 'private\n')
  return { base, root }
}

it.skipIf(!realHost || !realFixture || process.platform !== 'win32')('runs a real AppContainer plugin through the production host, self-test and metrics log', async () => {
  const { base, root: packageRoot } = await realFixtureRoot()
  const appData = await mkdtemp(join(tmpdir(), 'aio-exec-app-'))
  onTestFinished(() => rm(appData, { recursive: true, force: true }))
  const authorize = vi.fn(async () => undefined)
  const readonly = join(base, 'readonly')
  const host = createProjectResourceHost(appData, authorize, () => true, realHost, undefined, {
    hostExe: realHost,
    enabled: true,
    platform: 'win32',
    targets: [
      { id: 'echo', root: packageRoot, entry: 'plugin.exe', args: testArgs('fixture_echo', true), timeoutMs: 4_000, readOnlyPaths: [readonly] },
      { id: 'sleep', root: packageRoot, entry: 'plugin.exe', args: testArgs('fixture_sleep', false), timeoutMs: 600 },
    ],
  })
  onTestFinished(() => host.close())
  const input = { projectId: 'p', projectPath: appData, targetId: 'echo' }
  await host.bindExecution({ ...input, action: 'bind' })
  const result = await host.execute(input)
  expect(result).toMatchObject({
    targetId: 'echo',
    projectId: 'p',
    schemaVersion: 1,
    status: 'exited',
    exitCode: 0,
  })
  expect(result.eventCount).toBeGreaterThanOrEqual(4)
  expect(result.stderrBytes).toBeGreaterThan(0)
  expect(result.peakCommitBytes).toBeGreaterThan(0)
  expect(result.durationMs).toBeGreaterThan(0)
  const metricsLog = await readFile(join(appData, 'plugin-execution-metrics.jsonl'), 'utf8')
  expect(JSON.parse(metricsLog.trim())).toEqual(result)
  await host.bindExecution({ ...input, targetId: 'sleep', action: 'bind' })
  const timedOut = await host.execute({ ...input, targetId: 'sleep' })
  expect(timedOut).toMatchObject({ targetId: 'sleep', status: 'timed_out', exitCode: null })
  expect(timedOut.runMs).toBeGreaterThanOrEqual(350)
  expect(timedOut.peakCommitBytes).toBeGreaterThan(0)
})
