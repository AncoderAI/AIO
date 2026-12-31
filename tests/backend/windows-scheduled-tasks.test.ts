import { describe, expect, it, vi } from 'vitest'
import {
  buildHiddenLauncherArguments,
  extractWorktreePaths,
  isManagedScheduledTask,
  scheduledTaskReferencesWorktree,
  createWindowsScheduledTaskHost,
  WindowsScheduledTasksService,
  type WindowsScheduledTask,
  type WindowsScheduledTaskHost,
} from '../../electron/main/windows-scheduled-tasks'

const launcher = 'C:\\Users\\test\\AppData\\Local\\AIO\\hidden-launcher\\aio-hidden-launch.exe'

function task(overrides: Partial<WindowsScheduledTask>): WindowsScheduledTask {
  return {
    taskName: 'AIO-test',
    taskPath: '\\',
    state: 'Ready',
    execute: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    arguments: '-NoProfile -File "C:\\Users\\test\\AppData\\Local\\AIO\\run.ps1"',
    workingDirectory: 'D:\\repo\\AIO.worktrees\\worktree-a',
    ...overrides,
  }
}

class FakeHost implements WindowsScheduledTaskHost {
  tasks: WindowsScheduledTask[] = []
  files = new Map<string, string>()
  existing = new Set<string>()
  removed: WindowsScheduledTask[][] = []
  wrapped: { task: WindowsScheduledTask; launcher: string; argumentsLine: string }[] = []
  listCalls = 0
  registeredCalls = 0
  blockList?: Promise<void>

  async list() {
    this.listCalls++
    await this.blockList
    return this.tasks.map((item) => ({ ...item }))
  }

  async listRegistered() {
    this.registeredCalls++
    return this.tasks.map((item) => ({ ...item }))
  }

  async remove(tasks: WindowsScheduledTask[]) {
    this.removed.push(tasks)
    const keys = new Set(tasks.map((item) => `${item.taskPath}${item.taskName}`))
    this.tasks = this.tasks.filter((item) => !keys.has(`${item.taskPath}${item.taskName}`))
  }

  async wrap(target: WindowsScheduledTask, launcherPath: string, argumentsLine: string) {
    this.wrapped.push({ task: target, launcher: launcherPath, argumentsLine })
    const current = this.tasks.find((item) => item.taskPath === target.taskPath && item.taskName === target.taskName)
    if (current) {
      current.execute = launcherPath
      current.arguments = argumentsLine
    }
  }

  async ensureLauncher() {
    return launcher
  }

  async pathExists(path: string) {
    return this.existing.has(path.replaceAll('/', '\\').toLowerCase()) || this.existing.has(path.toLowerCase())
  }

  async readTextFile(path: string) {
    return this.files.get(path) ?? this.files.get(path.toLowerCase())
  }
}

describe('windows scheduled task ownership and paths', () => {
  it('manages AIO and ATF tasks while protecting system tasks', () => {
    expect(isManagedScheduledTask(task({ taskName: 'AIO-project-bot' }))).toBe(true)
    expect(isManagedScheduledTask(task({ taskName: 'ATF-Bode-Astra', workingDirectory: 'D:\\repo\\AIO.worktrees\\worktree-a' }))).toBe(true)
    expect(isManagedScheduledTask(task({ taskName: 'AIO-system', taskPath: '\\Microsoft\\Windows\\' }))).toBe(false)
    expect(isManagedScheduledTask(task({ taskName: 'Unrelated', workingDirectory: 'D:\\Other', arguments: '-File C:\\Other\\run.ps1' }))).toBe(false)
  })

  it('extracts quoted and unquoted worktree paths without joining commands', () => {
    expect(extractWorktreePaths("Set-Location 'D:\\Github\\AIO with space.worktrees\\feature-a'")).toEqual(['D:\\Github\\AIO with space.worktrees\\feature-a'])
    expect(extractWorktreePaths('C:\\Windows\\x.exe D:\\repo\\AIO.worktrees\\feature-b')).toEqual(['D:\\repo\\AIO.worktrees\\feature-b'])
    expect(extractWorktreePaths('C:\\Users\\test\\AppData\\Roaming\\AIO\\session-worktrees\\old')).toEqual(['C:\\Users\\test\\AppData\\Roaming\\AIO\\session-worktrees\\old'])
  })

  it('preserves the original arguments when wrapping through the hidden launcher', () => {
    expect(buildHiddenLauncherArguments('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', '-NoProfile -File "C:\\a b\\run.ps1"')).toBe(
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoProfile -File "C:\\a b\\run.ps1"',
    )
    expect(buildHiddenLauncherArguments('C:\\a\\b.exe', '')).toBe('C:\\a\\b.exe')
  })

  it('matches worktree references at path boundaries across metadata and scripts', () => {
    const target = 'D:\\repo\\AIO.worktrees\\feature-a'
    expect(scheduledTaskReferencesWorktree(task({ workingDirectory: target }), target)).toBe(true)
    expect(scheduledTaskReferencesWorktree(task({ workingDirectory: 'D:\\repo\\AIO.worktrees\\feature-ab' }), target)).toBe(false)
    expect(scheduledTaskReferencesWorktree(task({ workingDirectory: 'C:\\other', arguments: `-File "${target}\\run.ps1"` }), target)).toBe(true)
    expect(scheduledTaskReferencesWorktree(task({ workingDirectory: 'C:\\other' }), target, ["Set-Location 'D:\\repo\\AIO.worktrees\\feature-a'"])).toBe(true)
  })
})

describe('WindowsScheduledTasksService', () => {
  it('removes disabled and missing-worktree tasks and wraps live tasks once', async () => {
    const host = new FakeHost()
    host.tasks = [
      task({ taskName: 'AIO-disabled', state: 'Disabled', workingDirectory: 'D:\\repo\\AIO.worktrees\\live' }),
      task({ taskName: 'AIO-missing', workingDirectory: 'D:\\repo\\AIO.worktrees\\gone' }),
      task({ taskName: 'AIO-live', workingDirectory: 'D:\\repo\\AIO.worktrees\\live' }),
      task({ taskName: 'ATF-Bode-Astra', workingDirectory: 'D:\\repo\\AIO.worktrees\\gone' }),
    ]
    host.existing.add('d:\\repo\\aio.worktrees\\live')
    const service = new WindowsScheduledTasksService({ platform: 'win32', host, log: () => undefined })

    await service.reconcile()

    expect(
      host.removed
        .flat()
        .map((item) => item.taskName)
        .sort(),
    ).toEqual(['AIO-disabled', 'AIO-missing', 'ATF-Bode-Astra'])
    expect(host.tasks.map((item) => item.taskName).sort()).toEqual(['AIO-live'])
    expect(host.tasks.find((item) => item.taskName === 'AIO-live')?.execute).toBe(launcher)
    expect(host.wrapped).toHaveLength(1)
    expect(host.wrapped[0].argumentsLine).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoProfile -File "C:\\Users\\test\\AppData\\Local\\AIO\\run.ps1"')

    await service.reconcile()
    expect(host.wrapped).toHaveLength(1)
  })

  it('removes only managed tasks referencing a deleted worktree', async () => {
    const target = 'D:\\repo\\AIO.worktrees\\feature-a'
    const host = new FakeHost()
    host.tasks = [
      task({ taskName: 'AIO-workdir', workingDirectory: target }),
      task({ taskName: 'AIO-args', workingDirectory: 'C:\\other', arguments: `-File "${target}\\run.ps1"` }),
      task({ taskName: 'AIO-script', workingDirectory: 'C:\\other', arguments: '-File "C:\\tasks\\a.ps1"' }),
      task({ taskName: 'AIO-prefix', workingDirectory: 'D:\\repo\\AIO.worktrees\\feature-ab' }),
      task({ taskName: 'ATF-other', workingDirectory: target }),
    ]
    host.files.set('C:\\tasks\\a.ps1', `Set-Location '${target}'`)
    const service = new WindowsScheduledTasksService({ platform: 'win32', host })

    await service.removeForWorktree(target)

    expect(
      host.removed
        .flat()
        .map((item) => item.taskName)
        .sort(),
    ).toEqual(['AIO-args', 'AIO-script', 'AIO-workdir', 'ATF-other'])
    expect(host.tasks.map((item) => item.taskName).sort()).toEqual(['AIO-prefix'])
  })

  it('removes all managed tasks on shutdown and is idempotent', async () => {
    const host = new FakeHost()
    host.tasks = [
      task({ taskName: 'AIO-one', workingDirectory: 'D:\\repo\\AIO.worktrees\\one' }),
      task({ taskName: 'AIO-two', workingDirectory: 'D:\\repo\\AIO.worktrees\\two' }),
      task({ taskName: 'ATF-keep', workingDirectory: 'D:\\repo\\AIO.worktrees\\one' }),
    ]
    const service = new WindowsScheduledTasksService({ platform: 'win32', host })

    await service.shutdown()
    const listCallsAfterFirst = host.listCalls
    await service.shutdown()

    expect(
      host.removed
        .flat()
        .map((item) => item.taskName)
        .sort(),
    ).toEqual(['AIO-one', 'AIO-two', 'ATF-keep'])
    expect(host.tasks).toEqual([])
    expect(host.listCalls).toBe(listCallsAfterFirst)
  })

  it('reconciles once on start without periodic polling', async () => {
    vi.useFakeTimers()
    try {
      const host = new FakeHost()
      host.tasks = [task({ taskName: 'AIO-live', workingDirectory: 'D:\\repo\\AIO.worktrees\\live' })]
      host.existing.add('d:\\repo\\aio.worktrees\\live')
      const service = new WindowsScheduledTasksService({ platform: 'win32', host })

      service.start()
      await vi.advanceTimersByTimeAsync(60_000)

      expect(host.listCalls).toBe(1)
      expect(host.wrapped).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('serializes shutdown behind an in-flight reconcile', async () => {
    const host = new FakeHost()
    host.tasks = [task({ taskName: 'AIO-live', workingDirectory: 'D:\\repo\\AIO.worktrees\\live' })]
    host.existing.add('d:\\repo\\aio.worktrees\\live')
    let release!: () => void
    host.blockList = new Promise<void>((resolve) => {
      release = resolve
    })
    const service = new WindowsScheduledTasksService({ platform: 'win32', host })

    const reconciling = service.reconcile()
    const stopping = service.shutdown()
    release()
    await Promise.all([reconciling, stopping])

    expect(host.tasks).toEqual([])
    expect(host.removed.flat().map((item) => item.taskName)).toEqual(['AIO-live'])
  })

  it('lists every registered task with managed, hidden launcher, scheduler hidden, and missing-worktree flags', async () => {
    const host = new FakeHost()
    const live = 'D:\\repo\\AIO.worktrees\\live'
    const gone = 'D:\\repo\\AIO.worktrees\\gone'
    host.existing.add(live.toLowerCase())
    host.tasks = [
      task({
        taskName: 'AIO-live',
        workingDirectory: live,
        execute: launcher,
        arguments: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -File run.ps1',
        hidden: true,
        lastRunTime: '2026-12-31T01:00:00.0000000Z',
        nextRunTime: '2026-12-31T02:00:00.0000000Z',
        lastTaskResult: 0,
        actions: [{ execute: launcher, arguments: '-File run.ps1', workingDirectory: live }],
        triggers: [{ kind: 'Time', enabled: true, startBoundary: '2026-12-31T00:00:00', interval: 'PT1H', daysInterval: 0, weeksInterval: 0 }],
      }),
      task({ taskName: 'AIO-gone', workingDirectory: gone }),
      task({ taskName: 'Ancoder-Control', execute: 'C:\\Windows\\System32\\cmd.exe', arguments: '/c echo control', workingDirectory: 'C:\\Other' }),
      task({ taskName: 'Unrelated', execute: 'C:\\Windows\\System32\\cmd.exe', arguments: '/c echo unrelated', workingDirectory: 'C:\\Other' }),
    ]
    const service = new WindowsScheduledTasksService({ platform: 'win32', host })

    const listed = await service.listRegistered()

    expect(listed.map((item) => item.taskName)).toEqual(['AIO-live', 'AIO-gone', 'Ancoder-Control', 'Unrelated'])
    expect(host.registeredCalls).toBe(1)
    expect(listed[0]).toMatchObject({
      taskName: 'AIO-live',
      hidden: true,
      managed: true,
      hiddenLauncher: true,
      missingWorktree: false,
      lastTaskResult: 0,
      lastRunTime: '2026-12-31T01:00:00.0000000Z',
      nextRunTime: '2026-12-31T02:00:00.0000000Z',
    })
    expect(listed[0].actions).toHaveLength(1)
    expect(listed[0].triggers).toEqual([
      { kind: 'Time', enabled: true, startBoundary: '2026-12-31T00:00:00', interval: 'PT1H', daysInterval: 0, weeksInterval: 0 },
    ])
    expect(listed[1]).toMatchObject({ managed: true, hiddenLauncher: false, missingWorktree: true })
    expect(listed[2]).toMatchObject({
      taskName: 'Ancoder-Control',
      hidden: false,
      managed: false,
      hiddenLauncher: false,
      missingWorktree: false,
      lastRunTime: '',
      nextRunTime: '',
      lastTaskResult: 0,
    })
    expect(listed[2].actions).toEqual([{ execute: 'C:\\Windows\\System32\\cmd.exe', arguments: '/c echo control', workingDirectory: 'C:\\Other' }])
    expect(listed[2].triggers).toEqual([])
    expect(listed[3]).toMatchObject({ managed: false, missingWorktree: false })
  })

  it('does not run on non-Windows platforms', async () => {
    const host = new FakeHost()
    host.tasks = [task({ taskName: 'AIO-live' })]
    const service = new WindowsScheduledTasksService({ platform: 'linux', host })
    await service.reconcile()
    await service.removeForWorktree('D:\\repo\\AIO.worktrees\\worktree-a')
    await service.shutdown()
    expect(host.listCalls).toBe(0)
    expect(await service.listRegistered()).toEqual([])
    expect(host.registeredCalls).toBe(0)
  })
})

describe('createWindowsScheduledTaskHost', () => {
  it('rejects a missing LOCALAPPDATA root', () => {
    expect(() => createWindowsScheduledTaskHost('')).toThrow('LOCALAPPDATA is unavailable')
  })
})
