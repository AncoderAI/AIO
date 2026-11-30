import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { describe, expect, it, vi } from 'vitest'

import { DesktopIdeService, desktopIdeSpawnOptions } from '../../electron/main/desktop-ides'

function childProcess(exitCode = 0) {
  const child = new EventEmitter() as ChildProcess
  queueMicrotask(() => {
    child.emit('spawn')
    child.emit('exit', exitCode, null)
  })
  return child
}

describe('DesktopIdeService', () => {
  it('launches desktop editors as visible graphical processes', () => {
    const options = desktopIdeSpawnOptions({ PATH: 'C:\\bin', ELECTRON_RUN_AS_NODE: '1', electron_run_as_node: '1' })

    expect(options).toMatchObject({ detached: true, shell: false, stdio: 'ignore', windowsHide: false })
    expect(Object.keys(options.env ?? {}).map((key) => key.toUpperCase())).not.toContain('ELECTRON_RUN_AS_NODE')
    expect(options.env?.PATH).toBe('C:\\bin')
  })

  it('detects supported Windows editors from fixed install locations', async () => {
    const vscode = 'C:\\Users\\test\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe'
    const trae = 'C:\\Program Files\\Trae\\Trae.exe'
    const service = new DesktopIdeService(async (root) => root, {
      platform: 'win32', userHome: 'C:\\Users\\test',
      environment: { LOCALAPPDATA: 'C:\\Users\\test\\AppData\\Local', ProgramFiles: 'C:\\Program Files' },
      executableExists: async (path) => path === vscode || path === trae,
    })

    await expect(service.list()).resolves.toEqual([
      { id: 'vscode', name: 'Visual Studio Code' },
      { id: 'trae', name: 'TRAE' },
    ])
  })

  it('finds portable Windows editors through absolute PATH directories', async () => {
    const portable = 'D:\\Tools\\VS Code\\Code.exe'
    const service = new DesktopIdeService(async (root) => root, {
      platform: 'win32', userHome: 'C:\\Users\\test',
      environment: { PATH: `relative;D:\\Tools\\VS Code\\bin` },
      executableExists: async (path) => path === portable,
    })

    await expect(service.list()).resolves.toEqual([{ id: 'vscode', name: 'Visual Studio Code' }])
  })

  it('launches only detected IDE definitions with an authorized root as one argument', async () => {
    const authorize = vi.fn(async () => 'D:\\Projects\\A project')
    const spawn = vi.fn(() => childProcess())
    const service = new DesktopIdeService(authorize, {
      platform: 'win32', userHome: 'C:\\Users\\test',
      environment: { LOCALAPPDATA: 'C:\\Users\\test\\AppData\\Local' },
      executableExists: async (path) => path.endsWith('Programs\\cursor\\Cursor.exe'),
      spawn,
    })

    await service.open('cursor', 'D:\\Projects\\A project')
    expect(authorize).toHaveBeenCalledWith('D:\\Projects\\A project')
    expect(spawn).toHaveBeenCalledWith(expect.stringMatching(/Cursor\.exe$/), ['D:\\Projects\\A project'])
    await service.open('cursor')
    expect(spawn).toHaveBeenLastCalledWith(expect.stringMatching(/Cursor\.exe$/), [])
    await expect(service.open('custom-editor')).rejects.toThrow(/Unknown desktop IDE/)
  })

  it('tries the next installed VS Code when the first process exits unsuccessfully after spawning', async () => {
    const installed = 'C:\\Users\\test\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe'
    const portable = 'D:\\Tools\\VS Code\\Code.exe'
    const spawn = vi.fn().mockImplementationOnce(() => childProcess(1)).mockImplementationOnce(() => childProcess())
    const service = new DesktopIdeService(async (root) => root, {
      platform: 'win32', userHome: 'C:\\Users\\test',
      environment: { PATH: 'D:\\Tools\\VS Code\\bin' },
      executableExists: async (path) => path === installed || path === portable, spawn,
    })

    await service.open('vscode', 'D:\\Project')
    expect(spawn.mock.calls).toEqual([[installed, ['D:\\Project']], [portable, ['D:\\Project']]])
  })

  it('reports an early editor exit when there is no working alternate installation', async () => {
    const service = new DesktopIdeService(async (root) => root, {
      platform: 'win32', userHome: 'C:\\Users\\test',
      executableExists: async (path) => path.endsWith('Microsoft VS Code\\Code.exe'),
      spawn: () => childProcess(7),
    })
    await expect(service.open('vscode')).rejects.toThrow('exited during startup (7)')
  })

  it('does not start an IDE when project authorization fails', async () => {
    const spawn = vi.fn(() => childProcess())
    const service = new DesktopIdeService(async () => { throw new TypeError('unauthorized root') }, {
      platform: 'win32', userHome: 'C:\\Users\\test',
      environment: { LOCALAPPDATA: 'C:\\Users\\test\\AppData\\Local' },
      executableExists: async (path) => path.endsWith('Microsoft VS Code\\Code.exe'),
      spawn,
    })

    await expect(service.open('vscode', 'D:\\outside')).rejects.toThrow(/unauthorized root/)
    expect(spawn).not.toHaveBeenCalled()
  })

  it('detects PATH commands on Linux and reports missing applications', async () => {
    const service = new DesktopIdeService(async (root) => root, {
      platform: 'linux', environment: { PATH: '/opt/bin:/usr/bin' }, userHome: '/home/test',
      executableExists: async (path) => path === '/opt/bin/code',
    })

    await expect(service.list()).resolves.toEqual([{ id: 'vscode', name: 'Visual Studio Code' }])
    await expect(service.open('trae')).rejects.toThrow(/TRAE is not installed/)
  })
})
