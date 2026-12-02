import { spawn as spawnProcess, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'

import type { DesktopIde, DesktopIdeId } from '../../shared/types/api'

interface DesktopIdeDefinition {
  id: DesktopIdeId
  name: string
  commands: string[]
  windowsExecutables: string[]
  windows: (environment: NodeJS.ProcessEnv, userHome: string) => string[]
  macos: (userHome: string) => string[]
}

export interface DesktopIdeHost {
  platform?: NodeJS.Platform
  environment?: NodeJS.ProcessEnv
  userHome?: string
  executableExists?(path: string): Promise<boolean>
  spawn?(executable: string, args: string[]): ChildProcess
}

const definitions: DesktopIdeDefinition[] = [
  {
    id: 'vscode', name: 'Visual Studio Code', commands: ['code'], windowsExecutables: ['Code.exe'],
    windows: (env, home) => [
      win32.join(env.LOCALAPPDATA ?? win32.join(home, 'AppData/Local'), 'Programs/Microsoft VS Code/Code.exe'),
      win32.join(env.ProgramFiles ?? 'C:/Program Files', 'Microsoft VS Code/Code.exe'),
      win32.join(env['ProgramFiles(x86)'] ?? 'C:/Program Files (x86)', 'Microsoft VS Code/Code.exe'),
    ],
    macos: (home) => [
      '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code',
      posix.join(home, 'Applications/Visual Studio Code.app/Contents/Resources/app/bin/code'),
    ],
  },
  {
    id: 'cursor', name: 'Cursor', commands: ['cursor'], windowsExecutables: ['Cursor.exe'],
    windows: (env, home) => [
      win32.join(env.LOCALAPPDATA ?? win32.join(home, 'AppData/Local'), 'Programs/cursor/Cursor.exe'),
      win32.join(env.ProgramFiles ?? 'C:/Program Files', 'Cursor/Cursor.exe'),
    ],
    macos: (home) => [
      '/Applications/Cursor.app/Contents/Resources/app/bin/cursor',
      posix.join(home, 'Applications/Cursor.app/Contents/Resources/app/bin/cursor'),
    ],
  },
  {
    id: 'trae', name: 'TRAE', commands: ['trae'], windowsExecutables: ['Trae.exe', 'Trae CN.exe'],
    windows: (env, home) => [
      win32.join(env.LOCALAPPDATA ?? win32.join(home, 'AppData/Local'), 'Programs/Trae/Trae.exe'),
      win32.join(env.LOCALAPPDATA ?? win32.join(home, 'AppData/Local'), 'Programs/trae/Trae.exe'),
      win32.join(env.LOCALAPPDATA ?? win32.join(home, 'AppData/Local'), 'Programs/Trae CN/Trae CN.exe'),
      win32.join(env.LOCALAPPDATA ?? win32.join(home, 'AppData/Local'), 'Programs/trae-cn/Trae CN.exe'),
      win32.join(env.ProgramFiles ?? 'C:/Program Files', 'Trae/Trae.exe'),
    ],
    macos: (home) => [
      '/Applications/Trae.app/Contents/Resources/app/bin/trae',
      '/Applications/Trae.app/Contents/MacOS/Trae',
      posix.join(home, 'Applications/Trae.app/Contents/Resources/app/bin/trae'),
      posix.join(home, 'Applications/Trae.app/Contents/MacOS/Trae'),
    ],
  },
]

function isDesktopIdeId(value: unknown): value is DesktopIdeId {
  return value === 'vscode' || value === 'cursor' || value === 'trae'
}

export function desktopIdeSpawnOptions(environment: NodeJS.ProcessEnv): SpawnOptions {
  const env = { ...environment }
  // A desktop editor must start as an Electron app even if AIO was launched by an editor CLI.
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'ELECTRON_RUN_AS_NODE') delete env[key]
  }
  return {
    detached: true,
    shell: false,
    stdio: 'ignore',
    // Windows creates the first window of a GUI process started with windowsHide as SW_HIDE.
    // VS Code keeps that window hidden, so the editor must be launched visibly.
    windowsHide: false,
    env,
  }
}

function defaultSpawn(executable: string, args: string[]): ChildProcess {
  const child = spawnProcess(executable, args, desktopIdeSpawnOptions(process.env))
  child.unref()
  return child
}

export class DesktopIdeService {
  private readonly platform: NodeJS.Platform
  private readonly environment: NodeJS.ProcessEnv
  private readonly userHome: string
  private readonly executableExists: (path: string) => Promise<boolean>
  private readonly spawn: (executable: string, args: string[]) => ChildProcess

  constructor(
    private readonly authorizeProjectRoot: (root: string) => Promise<string>,
    host: DesktopIdeHost = {},
  ) {
    this.platform = host.platform ?? process.platform
    this.environment = host.environment ?? process.env
    this.userHome = host.userHome ?? homedir()
    this.executableExists = host.executableExists ?? (async (path) => {
      const info = await stat(path).catch(() => undefined)
      if (!info?.isFile()) return false
      if (this.platform !== 'win32') return access(path, constants.X_OK).then(() => true, () => false)
      return true
    })
    this.spawn = host.spawn ?? defaultSpawn
  }

  async list(): Promise<DesktopIde[]> {
    const detected: DesktopIde[] = []
    for (const definition of definitions) {
      if (await this.findExecutable(definition)) detected.push({ id: definition.id, name: definition.name })
    }
    return detected
  }

  async open(idValue: unknown, rootValue?: unknown): Promise<void> {
    if (!isDesktopIdeId(idValue)) throw new TypeError('Unknown desktop IDE')
    if (rootValue !== undefined && typeof rootValue !== 'string') throw new TypeError('Project root must be a string')
    const definition = definitions.find(({ id }) => id === idValue)!
    const root = rootValue === undefined ? undefined : await this.authorizeProjectRoot(rootValue)
    const args = root ? [root] : []
    const failures: string[] = []
    for (const executable of this.candidates(definition)) {
      if (!await this.executableExists(executable)) continue
      try {
        await this.start(executable, args)
        return
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error))
      }
    }
    if (!failures.length) throw new Error(`${definition.name} is not installed`)
    throw new Error(`${definition.name} could not start. ${failures.join(' ')}`)
  }

  private async start(executable: string, args: string[]): Promise<void> {
    const child = this.spawn(executable, args)
    return new Promise((resolve, reject) => {
      let startupTimer: ReturnType<typeof setTimeout> | undefined
      const finish = (error?: Error) => {
        clearTimeout(startupTimer)
        child.off('spawn', onSpawn)
        child.off('exit', onExit)
        child.off('error', finish)
        if (error) reject(error)
        else resolve()
      }
      // Starting the process is not sufficient to detect a failed desktop launch.
      const onSpawn = () => { startupTimer = setTimeout(finish, 1_000) }
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        // Electron can exit successfully after forwarding the folder to an existing instance.
        finish(code === 0 ? undefined : new Error(`${executable} exited during startup (${code ?? signal ?? 'unknown'}).`))
      }
      child.once('spawn', onSpawn)
      child.once('exit', onExit)
      child.once('error', finish)
    })
  }

  private async findExecutable(definition: DesktopIdeDefinition): Promise<string | undefined> {
    for (const candidate of this.candidates(definition)) {
      if (await this.executableExists(candidate)) return candidate
    }
    return undefined
  }

  private candidates(definition: DesktopIdeDefinition): string[] {
    const separator = this.platform === 'win32' ? ';' : ':'
    const pathApi = this.platform === 'win32' ? win32 : posix
    const directories = (this.environment.PATH ?? '').split(separator)
      .filter((directory) => pathApi.isAbsolute(directory))
    const pathCandidates = this.platform === 'win32'
      ? directories.flatMap((directory) => definition.windowsExecutables.flatMap((executable) => [
        win32.join(directory, executable),
        win32.resolve(directory, '..', executable),
        win32.resolve(directory, '../../..', executable),
      ]))
      : definition.commands.flatMap((command) => directories.map((directory) => posix.join(directory, command)))
    const fixed = this.platform === 'win32'
      ? definition.windows(this.environment, this.userHome)
      : this.platform === 'darwin' ? definition.macos(this.userHome) : []
    return [...new Set([...fixed, ...pathCandidates])]
  }
}
