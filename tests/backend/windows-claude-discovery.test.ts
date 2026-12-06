import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WindowsClaudeDiscovery } from '../../research/tauri-spike/coding/windows-claude-discovery'

const mocks = vi.hoisted(() => ({
  files: new Map<string, bigint>(),
  versions: new Map<string, string>(),
  registryPath: '',
  wingetFolders: [] as string[],
  execute: vi.fn(),
}))

vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  execFile: Object.assign(() => undefined, { [Symbol.for('nodejs.util.promisify.custom')]: mocks.execute }),
}))

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:fs/promises')>(),
  readdir: async () => mocks.wingetFolders.map((name) => ({ name, isDirectory: () => true })),
  realpath: async (path: string) => path,
  stat: async (path: string) => {
    const timestamp = mocks.files.get(path)
    if (!timestamp) throw new Error('missing fixture file')
    return { isFile: () => true, ino: 1n, size: 1n, mtimeNs: timestamp, ctimeNs: timestamp }
  },
}))

const home = 'C:\\Users\\测试 User'
const native = `${home}\\.local\\bin\\claude.exe`
const custom = 'C:\\Custom Files\\测试\\claude.exe'
const local = `${home}\\AppData\\Local`

function executable(path: string, version = '2.1.302 (Claude Code)', timestamp = 1n) {
  mocks.files.set(path, timestamp)
  mocks.versions.set(path, version)
}

describe('Windows Claude Code discovery', () => {
  beforeEach(() => {
    vi.stubEnv('PATH', 'C:\\Windows\\System32')
    vi.stubEnv('USERPROFILE', home)
    vi.stubEnv('LOCALAPPDATA', local)
    vi.stubEnv('APPDATA', `${home}\\AppData\\Roaming`)
    vi.stubEnv('NPM_CONFIG_PREFIX', '')
    vi.stubEnv('AIO_CLAUDE_BINARY', '')
    mocks.files.clear()
    mocks.versions.clear()
    mocks.registryPath = ''
    mocks.wingetFolders = []
    mocks.execute.mockReset().mockImplementation(async (file: string, args: string[]) => {
      if (args[0] === '-NoProfile') return { stdout: `${mocks.registryPath}\r\n`, stderr: '' }
      if (!mocks.versions.has(file)) throw new Error('failed to start')
      return { stdout: mocks.versions.get(file), stderr: '' }
    })
  })

  afterEach(() => vi.unstubAllEnvs())

  it('finds the native install outside all PATH values after an invalid environment override', async () => {
    vi.stubEnv('AIO_CLAUDE_BINARY', 'C:\\gone\\claude.exe')
    executable(native)
    expect(await new WindowsClaudeDiscovery().detect()).toEqual({ path: native, version: '2.1.302', source: 'native' })
  })

  it('re-reads persisted PATH on refresh and skips a different executable in process PATH', async () => {
    executable('C:\\Windows\\System32\\claude.exe', 'v24.15.0')
    executable(native)
    executable(custom)
    const discovery = new WindowsClaudeDiscovery()
    expect(await discovery.detect()).toMatchObject({ path: native, source: 'native' })
    mocks.registryPath = '"C:\\Custom Files\\测试"'
    expect(await discovery.detect({ refresh: true })).toMatchObject({ path: custom, source: 'windows-path' })
  })

  it('finds a native WinGet package even when Links and PATH are empty', async () => {
    const folder = 'Anthropic.ClaudeCode_Microsoft.Winget.Source_8wekyb3d8bbwe'
    const winGet = `${local}\\Microsoft\\WinGet\\Packages\\${folder}\\claude.exe`
    mocks.wingetFolders = [folder]
    executable(winGet)
    expect(await new WindowsClaudeDiscovery().detect()).toMatchObject({ path: winGet, source: 'winget' })
  })

  it('revalidates replaced explicit files and keeps an invalid configured path distinct from discovery', async () => {
    executable(native)
    executable(custom)
    const discovery = new WindowsClaudeDiscovery()
    expect(await discovery.detect({ explicitPath: custom })).toMatchObject({ path: custom, source: 'configured' })
    expect(await discovery.detect({ explicitPath: custom })).toMatchObject({ version: '2.1.302' })
    expect(mocks.execute).toHaveBeenCalledTimes(1)
    executable(custom, '2.1.303 (Claude Code)', 2n)
    expect(await discovery.detect({ explicitPath: custom })).toMatchObject({ version: '2.1.303' })
    mocks.files.delete(custom)
    expect(await discovery.detect({ explicitPath: custom })).toEqual({ issue: 'invalid-path' })
    expect(await discovery.detect()).toMatchObject({ path: native })
  })

  it('distinguishes a script-only npm install, a broken executable and a missing CLI', async () => {
    const shim = `${home}\\AppData\\Roaming\\npm\\claude.cmd`
    mocks.files.set(shim, 1n)
    const discovery = new WindowsClaudeDiscovery()
    expect(await discovery.detect()).toEqual({ issue: 'script-only' })
    mocks.files.delete(shim)
    mocks.files.set(native, 1n)
    expect(await discovery.detect({ refresh: true })).toEqual({ issue: 'cannot-run' })
    mocks.files.delete(native)
    expect(await discovery.detect({ refresh: true })).toEqual({ issue: 'not-found' })
  })

  it('keeps a discovered executable when the version probe times out', async () => {
    executable(native)
    mocks.execute.mockImplementation(async (_file: string, args: string[]) => {
      if (args[0] === '-NoProfile') return { stdout: '', stderr: '' }
      throw Object.assign(new Error('probe timed out'), { killed: true, code: 'ETIMEDOUT' })
    })
    expect(await new WindowsClaudeDiscovery().detect()).toMatchObject({ path: native, source: 'native' })
  })
})
