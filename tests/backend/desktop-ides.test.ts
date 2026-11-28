import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { describe, expect, it, vi } from 'vitest'

import { DesktopIdeService } from '../../electron/main/desktop-ides'

function childProcess() {
  const child = new EventEmitter() as ChildProcess
  queueMicrotask(() => child.emit('spawn'))
  return child
}

describe('DesktopIdeService', () => {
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
