import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { agentCommandRisk, createAgentGuard, agentEnvironment } from '../../research/tauri-spike/platform/agent-safety'

describe('Agent cleanup boundaries', () => {
  it.each([
    'Stop-Process -Id 42712 -Force',
    'Get-Process -Name ancoder-tauri-spike,msedgewebview2 | Where-Object { $_.Path -like "*aio-p43run*" } | Stop-Process -Force',
    'Get-Process python,ancoder_offline_core | Stop-Process -Force',
    'Stop-Process -Id 6284 -Force\nGet-Process -Id 8832 | Stop-Process',
    'foreach ($proc in $leftover) { Stop-Process -Id $proc.ProcessId -Force }',
    'powershell.exe -c "sToP-pRoCeSs -Name node"', 'taskkill.exe /T /F /PID 12',
    'Remove-Item -Recurse -Force C:\\Users\\other\\work', 'rm -rf ../other', 'Stop-Service Example',
    'kill -9 99', 'tskill 44', 'wmic process where name="python.exe" delete',
    'Get-Process | % { $_.Kill() }', 'Stop-Computer', 'shutdown.exe /s',
    'git -C ../repo worktree remove --force tree', 'git reset --hard HEAD', 'git clean -fdx',
    'node -e "process.kill(123)"', 'powershell -EncodedCommand XXX',
  ])('rejects risky command before any shell call: %s', async command => {
    const blocked = vi.fn()
    const inner = { execute: vi.fn(), getCwd: () => 'here' }
    const wrapped = createAgentGuard(process.cwd(), blocked).shellCoreWrapper(inner)
    await expect(async () => {
      for await (const _ of wrapped.execute({}, { command })) { /* must never run */ }
    }).rejects.toThrow('AIO')
    expect(inner.execute).not.toHaveBeenCalled()
    expect(blocked).toHaveBeenCalledOnce()
  })

  it('retains normal shell execution and the SDK receiver', async () => {
    for (const command of ['Get-Process node', 'git status --short', 'npm run build', 'cargo test', 'git diff --stat', 'python -m pytest', 'Get-CimInstance Win32_Process']) {
      expect(agentCommandRisk(command)).toBeUndefined()
    }
    const inner = { getCwd: () => 'here', async *execute() { yield this.getCwd() } }
    const guard = createAgentGuard(process.cwd(), vi.fn())
    const wrapped = guard.shellCoreWrapper(inner)
    expect(wrapped.getCwd()).toBe('here')
    const results = []
    for await (const e of wrapped.execute({}, { command: 'git status' })) results.push(e)
    expect(results).toEqual(['here'])
  })

  it('rejects outside writes and junction traversal, including new files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aio-guard-'))
    try {
      const cwd = join(dir, 'work')
      await mkdir(cwd)
      await symlink(dir, join(cwd, 'escape'), 'junction')
      const guard = createAgentGuard(cwd, vi.fn())
      const write = vi.fn(async () => {})
      await guard.writeFileMutationGuard.runExclusive(join(cwd, 'new', 'ok.ts'), write)
      for (const path of [join(dir, 'outside'), join(cwd, 'escape', 'file'), join(cwd, '.git', 'config')]) {
        await expect(guard.writeFileMutationGuard.runExclusive(path, write)).rejects.toThrow('AIO')
      }
      expect(write).toHaveBeenCalledOnce()
    } finally { await rm(dir, { recursive: true, force: true }) }
  })

  it('does not leak a previous Bot capability or Node injection options', () => {
    const env = agentEnvironment({ PATH: 'bin', Aio_Bot_Capability: 'stale', node_options: 'stale', NODE_PATH: 'x' }, { AIO_BOT_SESSION_ID: 'this' })
    expect(env).toEqual({ PATH: 'bin', AIO_BOT_SESSION_ID: 'this' })
  })
})
