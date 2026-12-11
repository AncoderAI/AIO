import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join, win32 } from 'node:path'
import { runProcess, safeChildEnvironment } from '../../../electron/main/process-utils'
import type { CodingCliPluginStatus, TerminalAgent } from '../../../src/types/api'
import { isTerminalAgent } from './adapters'

const recipes = {
  omp: { windows: 'https://omp.sh/install.ps1', unix: 'https://omp.sh/install', shell: '/bin/sh' },
  claude: { windows: 'https://claude.ai/install.ps1', unix: 'https://claude.ai/install.sh', shell: '/bin/bash' },
  codex: { windows: 'https://chatgpt.com/codex/install.ps1', unix: 'https://chatgpt.com/codex/install.sh', shell: '/bin/sh' },
  pi: { windows: 'https://pi.dev/install.ps1', unix: 'https://pi.dev/install.sh', shell: '/bin/sh' },
} satisfies Record<TerminalAgent, { windows: string; unix: string; shell: string }>

// https://nodejs.org/dist/v24.15.0/SHASUMS256.txt
const nodeArchives: Record<string, string> = {
  'win-x64': 'cc5149eabd53779ce1e7bdc5401643622d0c7e6800ade18928a767e940bb0e62',
  'win-arm64': 'c9eb7402eda26e2ba7e44b6727fc85a8de56c5095b1f71ebd3062892211aa116',
  'darwin-x64': 'ffd5ee293467927f3ee731a553eb88fd1f48cf74eebc2d74a6babe4af228673b',
  'darwin-arm64': '372331b969779ab5d15b949884fc6eaf88d5afe87bde8ba881d6400b9100ffc4',
  'linux-x64': '44836872d9aec49f1e6b52a9a922872db9a2b02d235a616a5681b6a85fec8d89',
  'linux-arm64': '73afc234d558c24919875f51c2d1ea002a2ada4ea6f83601a383869fefa64eed',
}
const curlArgs = ['--disable', '--fail', '--silent', '--show-error', '--location', '--max-redirs', '5', '--proto', '=https', '--proto-redir', '=https']

interface InstallerRuntime {
  bin: string
  dispose(): Promise<void>
}

async function preparePiRuntime(run: typeof runProcess, platform: NodeJS.Platform, curl: string, systemDirectory: string): Promise<InstallerRuntime | undefined> {
  const windows = platform === 'win32'
  const probe = { cwd: homedir(), timeoutMs: 5_000, maxBytes: 16 * 1024 }
  const [node, npm] = await Promise.all([
    run('node', ['--version'], probe).catch(() => undefined),
    run(windows ? 'npm.cmd' : 'npm', ['--version'], probe).catch(() => undefined),
  ])
  const version = /^v(\d+)\.(\d+)\./.exec(node?.stdout.trim() ?? '')
  if (node?.code === 0 && npm?.code === 0 && version && (Number(version[1]) > 22 || (Number(version[1]) === 22 && Number(version[2]) >= 19))) return

  const target = `${windows ? 'win' : platform}-${process.arch}`
  if (!Object.hasOwn(nodeArchives, target)) throw new Error('Pi needs Node.js 22.19 or newer and npm on this platform.')
  const base = `node-v24.15.0-${target}`
  const archive = `${base}.${windows ? 'zip' : 'tar.gz'}`
  const directory = await mkdtemp(join(tmpdir(), 'aio-pi-node-'))
  const dispose = () => rm(directory, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined)
  try {
    const file = join(directory, archive)
    const downloaded = await run(curl, [...curlArgs, '--max-time', '100', '--max-filesize', '67108864', '--output', file,
      `https://nodejs.org/dist/v24.15.0/${archive}`], { cwd: homedir(), timeoutMs: 105_000, maxBytes: 64 * 1024 })
    if (downloaded.code !== 0 || downloaded.timedOut || downloaded.outputExceeded) throw new Error('Pi could not download its Node.js prerequisite.')
    const hash = createHash('sha256')
    for await (const bytes of createReadStream(file)) hash.update(bytes)
    if (hash.digest('hex') !== nodeArchives[target]) throw new Error('The Node.js prerequisite checksum did not match.')
    const extracted = await run(windows ? win32.join(systemDirectory, 'tar.exe') : '/usr/bin/tar',
      ['-xf', file, '-C', directory], { cwd: homedir(), timeoutMs: 30_000, maxBytes: 64 * 1024 })
    if (extracted.code !== 0 || extracted.timedOut || extracted.outputExceeded) throw new Error('Pi could not unpack its Node.js prerequisite.')
    return { bin: windows ? join(directory, base) : join(directory, base, 'bin'), dispose }
  } catch (error) {
    await dispose()
    throw error
  }
}

export function canInstallAgentCli(platform = process.platform): boolean {
  return platform === 'win32' || platform === 'darwin' || platform === 'linux'
}

export async function runAgentCliInstaller(id: TerminalAgent, run = runProcess, platform = process.platform, prepareRuntime = preparePiRuntime): Promise<void> {
  if (!canInstallAgentCli(platform) || !isTerminalAgent(id)) throw new Error('Automatic CLI installation is unavailable')
  const recipe = recipes[id]
  const windows = platform === 'win32'
  const systemDirectory = win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32')
  const curl = windows ? win32.join(systemDirectory, 'curl.exe') : '/usr/bin/curl'
  const downloaded = await run(curl, [
    ...curlArgs, '--max-time', '45', windows ? recipe.windows : recipe.unix,
  ], { cwd: homedir(), timeoutMs: 50_000, maxBytes: 256 * 1024 })
  if (downloaded.code !== 0 || downloaded.timedOut || downloaded.outputExceeded || !downloaded.stdout.trim()) {
    throw new Error(`Official installer download failed (exit ${downloaded.code}).`)
  }

  const shell = windows ? win32.join(systemDirectory, 'WindowsPowerShell', 'v1.0', 'powershell.exe') : recipe.shell
  const args = windows ? [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
    '$ErrorActionPreference = "Stop"; [Console]::InputEncoding = [Text.Encoding]::UTF8; & ([ScriptBlock]::Create([Console]::In.ReadToEnd())); if ($LASTEXITCODE) { exit $LASTEXITCODE }',
  ] : ['-s']
  const runtime = id === 'pi' ? await prepareRuntime(run, platform, curl, systemDirectory) : undefined
  try {
    const env = safeChildEnvironment(id === 'codex' ? { CODEX_NON_INTERACTIVE: '1' } : {})
    if (runtime) {
      const currentPath = env.PATH ?? env.Path ?? ''
      for (const key of Object.keys(env)) if (windows && key.toLowerCase() === 'path') delete env[key]
      env.PATH = [runtime.bin, currentPath].filter(Boolean).join(windows ? win32.delimiter : delimiter)
    }
    const result = await run(shell, args, { cwd: homedir(), env, input: downloaded.stdout, timeoutMs: 240_000, maxBytes: 512 * 1024 })
    if (result.timedOut) throw new Error('The CLI installer timed out. Detect again before retrying.')
    if (result.outputExceeded) throw new Error('The CLI installer exceeded its output limit. Detect again before retrying.')
    if (result.code !== 0) throw new Error(`The official CLI installer exited with code ${result.code}.`)
  } finally {
    await runtime?.dispose()
  }
}

interface InstallerOptions {
  detect(): Promise<CodingCliPluginStatus[]>
  installPlugin(id: TerminalAgent): Promise<CodingCliPluginStatus[]>
  run?(id: TerminalAgent): Promise<void>
}

export class AgentCliInstaller {
  private busy = false

  constructor(private readonly options: InstallerOptions) {}

  async install(args: readonly unknown[]): Promise<CodingCliPluginStatus[]> {
    const [id] = args
    if (args.length !== 1 || !isTerminalAgent(id)) throw new TypeError('Select a supported coding agent')
    if (this.busy) throw new Error('Another CLI installation is in progress')
    this.busy = true
    try {
      let statuses = await this.options.detect()
      const previous = statuses.find((plugin) => plugin.id === id)
      if (!previous?.compatible) throw new Error('This agent is incompatible with this AIO version')
      if (!previous.available) {
        await (this.options.run ?? runAgentCliInstaller)(id)
        statuses = await this.options.detect()
      }
      const installed = statuses.find((plugin) => plugin.id === id)
      if (installed?.available && !installed.installed) return await this.options.installPlugin(id)
      return statuses
    } finally {
      this.busy = false
    }
  }
}
