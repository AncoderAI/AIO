import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, it, vi } from 'vitest'
import { BotControlService } from '../../research/tauri-spike/bots/bot-control'
import { NamedBotTaskService, type NamedBotTaskRunner } from '../../research/tauri-spike/bots/named-bot-tasks'

it('pairs the external CLI with the real control service and isolates task ownership', async () => {
  const home = await mkdtemp(join(tmpdir(), 'aio-cli-'))
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^AIO_BOT_/i.test(key)))
  const runner = vi.fn<NamedBotTaskRunner>(async ({ prompt }) => ({ text: prompt, resume: 'saved-turn' }))
  const runners = { codex: runner, omp: runner, claude: runner, pi: runner, 'grok-build': runner }
  const state = join(home, 'tasks.json')
  const openTasks = () => new NamedBotTaskService(state, runners, async () => ({
    version: 1, kind: 'directory', realPath: home, device: '1', inode: '2', birthtimeMs: 100,
  }))
  const openService = (tasks: NamedBotTaskService) => new BotControlService(undefined, {
    directory: home,
    discoveryFile: join(home, '.aio', 'control-v1.json'),
    createWorkspace: vi.fn(),
    namedTasks: tasks,
  })
  const tasks = openTasks()
  let service = openService(tasks)
  function run(args: string[], input?: string) {
    return new Promise<string>((accept, reject) => {
      const child = execFile(process.execPath, [resolve('packages/aio-sdk/cli.mjs'), ...args], {
        env: { ...env, HOME: home, USERPROFILE: home },
        windowsHide: true,
        timeout: 45_000,
      }, (error, stdout) => error ? reject(error) : accept(stdout))
      child.stdin?.end(input)
    })
  }
  try {
    const bot = await service.prepare(home, 'project', 'existing-bot')
    const { code } = await service.issuePairingCode(home, 'project')
    const output = await run(['connect', '--stdin'], code)
    expect(output).not.toContain(code)
    expect(output).not.toContain(bot.env.AIO_BOT_CAPABILITY)
    expect(JSON.parse(await run(['task', 'list', '--json']))).toEqual({ tasks: [] })
    const first = JSON.parse(await run(['task-start', 'review', 'codex', 'review', 'current', 'changes']))
    expect(first).toMatchObject({ status: 'idle', generation: 1, lastResult: 'review current changes' })
    expect(await tasks.list('existing-bot')).toEqual([])
    const [active] = await service.listPairingOwners(home, 'project')
    const mismatch = await service.issuePairingCode(home, 'project', active.ownerId)
    await expect(run(['connect', '--stdin', '--expected-project-id', 'other'], mismatch.code)).rejects.toThrow()
    expect(JSON.parse(await run(['task', 'list', '--expected-project-id', 'project'])).tasks)
      .toMatchObject([{ task: 'review', generation: 1 }])
    await service.stop()
    service = openService(openTasks())
    expect(await service.listPairingOwners(home, 'other')).toEqual([])
    const [owner] = await service.listPairingOwners(home, 'project')
    expect(owner.tasks).toEqual(['review'])
    const recovery = await service.issuePairingCode(home, 'project', owner.ownerId)
    await run(['connect', '--stdin'], recovery.code)
    const second = JSON.parse(await run(['task-continue', 'review', 'follow', 'up']))
    expect(second).toMatchObject({ status: 'idle', generation: 2, lastResult: 'follow up' })
    expect(runner.mock.calls[1][0].resume).toBe('saved-turn')
    expect(JSON.parse(await run(['task', 'list'])).tasks).toHaveLength(1)
    await run(['disconnect'])
    await expect(run(['task', 'list'])).rejects.toThrow()
    expect(runner).toHaveBeenCalledTimes(2)
  } finally {
    await service.stop()
    await rm(home, { recursive: true, force: true })
  }
}, 180_000)
