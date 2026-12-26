import { describe, expect, it, vi } from 'vitest'

import { OMP_RPC_ADAPTER } from '../../electron/main/agent-rpc/harness-adapter'
import { CODING_CLI_IDS, type CodingCliExecutableHost, codingCliAdapter } from '../../research/tauri-spike/cli-plugins/adapters'

describe('coding CLI adapters', () => {
  it('uses the selected OMP approval policy for RPC', () => {
    const cwd = 'D:/projects/fixture'
    expect(OMP_RPC_ADAPTER.buildStartArgs({ cwd, environment: {} })).not.toContain('--approval-mode')
    for (const approvalMode of ['always-ask', 'write', 'yolo']) {
      const args = OMP_RPC_ADAPTER.buildStartArgs({ cwd, approvalMode, environment: {} })
      expect(args.slice(args.indexOf('--approval-mode'), args.indexOf('--approval-mode') + 2)).toEqual(['--approval-mode', approvalMode])
    }

  })

  it('keeps each plugin launch, restore and interaction policy independent', () => {
    expect(CODING_CLI_IDS).toEqual(['omp', 'claude', 'codex', 'pi'])

    const pi = codingCliAdapter('pi')
    expect(pi.headless).toEqual({ transport: 'pi-rpc' })
    expect(pi.launch({ sessionDirectory: 'D:/sessions/pi', restoring: true }).args).toEqual(['--session-dir', 'D:/sessions/pi', '--continue'])

    const omp = codingCliAdapter('omp')
    expect(omp.headless).toEqual({ transport: 'omp-rpc' })
    expect(omp.executable).toMatchObject({ configurable: false, preferCached: true })
    expect(omp.restoreSelectionRequired({})).toBe(false)
    const ompPermissions = ['--approval-mode', 'yolo']
    expect(omp.launch({ restoring: false }).args).toEqual(ompPermissions)
    expect(omp.launch({ sessionDirectory: 'D:/sessions/omp', restoring: false }).args).toEqual([...ompPermissions, '--session-dir', 'D:/sessions/omp'])
    expect(omp.launch({ sessionDirectory: 'D:/sessions/omp', restoring: true }).args).toEqual([...ompPermissions, '--session-dir', 'D:/sessions/omp', '--continue'])
    expect(omp.systemPromptArgs('coordinate')).toEqual(['--append-system-prompt=coordinate'])
    expect(omp.interaction.readyTexts).toEqual(['╰─'])
    expect(omp.interaction.formatSubmission('task', true)).toBe('\x1b[200~task\x1b[201~\x1b[C\r')

    const claude = codingCliAdapter('claude')
    expect(claude.headless).toMatchObject({ transport: 'coding-service', provider: 'claude' })
    const identity = claude.createSessionIdentity()
    expect(claude.restoreSelectionRequired(identity)).toBe(false)
    expect(claude.executable).toMatchObject({ configurable: true, preferCached: false })
    if (!claude.executable.configurable) throw new Error('Claude executable policy must be configurable')
    expect(claude.executable.issueMessage('script-only')).toMatch(/launcher script/)
    const claudePermissions = ['--permission-mode', 'bypassPermissions']
    expect(identity.sessionId).toMatch(/^[0-9a-f-]{36}$/)
    expect(claude.launch({ session: identity, sessionDirectory: '', restoring: false }).args).toEqual([...claudePermissions, '--session-id', identity.sessionId])
    expect(claude.launch({ session: identity, sessionDirectory: '', restoring: true }).args).toEqual([...claudePermissions, '--resume', identity.sessionId])
    expect(claude.launch({ sessionDirectory: '', restoring: false, fresh: false })).toEqual({ args: [...claudePermissions, '--continue'], retryWithoutArgsOnExit: 'No conversation found to continue', retryArgs: claudePermissions })
    expect(claude.launch({ sessionDirectory: '', restoring: false, fresh: true })).toEqual({ args: claudePermissions })
    expect(claude.systemPromptArgs('coordinate')).toEqual(['--append-system-prompt', 'coordinate'])
    expect(claude.interaction.formatSubmission('task', true)).toBe('\x1b[200~task\x1b[201~\x1b[C\r')

    const codex = codingCliAdapter('codex')
    expect(codex.headless).toMatchObject({ transport: 'coding-service', provider: 'codex' })
    expect(codex.restoreSelectionRequired({})).toBe(true)
    expect(codex.executable).toMatchObject({ configurable: false, preferCached: true })
    expect(codex.restoreSelectionRequired({ sessionId: 'thread-id' })).toBe(false)
    expect(codex.launch({ session: { sessionId: 'thread-id' }, sessionDirectory: '', restoring: true }).args).toEqual(['--sandbox', 'danger-full-access', '--ask-for-approval', 'never', '-c', 'disable_paste_burst=true', 'resume', 'thread-id'])
    expect(codex.interaction.readyTexts).toEqual(['Ask Codex to do anything', 'esc to edit previous message'])
    expect(codex.interaction.busyTexts).toEqual(['esc to interrupt'])
    expect(codex.interaction.formatSubmission('task', true)).toBe('\x1b[200~task\x1b[201~\x1b[C\r')
    expect(codex.interaction.formatSubmission('task', false)).toBe('task\r')
    expect(codex.systemPromptArgs('coordinate')).toEqual(['-c', 'developer_instructions="coordinate"'])
  })

  it('delegates executable discovery through each plugin declaration', async () => {
    const host: CodingCliExecutableHost = {
      detectOmp: vi.fn(async () => ({ path: 'omp.exe' })),
      detectClaude: vi.fn(async () => ({ path: 'claude.exe' })),
      detectCoding: vi.fn(async () => ({ path: 'codex.exe' })),
    }
    const options = { refresh: true, explicitPath: 'configured.exe' }

    await expect(codingCliAdapter('omp').detectExecutable(options, host)).resolves.toEqual({ path: 'omp.exe' })
    await expect(codingCliAdapter('claude').detectExecutable(options, host)).resolves.toEqual({ path: 'claude.exe' })
    await expect(codingCliAdapter('codex').detectExecutable(options, host)).resolves.toEqual({ path: 'codex.exe' })
    expect(host.detectOmp).toHaveBeenCalledWith(options)
    expect(host.detectClaude).toHaveBeenCalledWith(options)
    expect(host.detectCoding).toHaveBeenCalledWith('codex', options)
  })

  it('owns model, system prompt and native first-task arguments per plugin', () => {
    expect(codingCliAdapter('omp').workerArgs({ model: 'cheap', systemPrompt: 'work' })).toEqual(['--model', 'cheap', '--append-system-prompt=work'])
    expect(codingCliAdapter('claude').workerArgs({ model: 'sonnet', systemPrompt: 'work', initialPrompt: 'first' })).toEqual(['--model', 'sonnet', '--append-system-prompt', 'work', '--', 'first'])
    expect(codingCliAdapter('codex').workerArgs({ model: 'codex', systemPrompt: 'work', initialPrompt: 'first' })).toEqual(['--model', 'codex', '-c', 'developer_instructions="work"', '--', 'first'])
  })

  it('finds native coding CLIs from common macOS desktop-app locations', () => {
    const environment = { HOME: '/Users/example', PATH: '/usr/bin' }
    const claude = codingCliAdapter('claude').headless
    const codex = codingCliAdapter('codex').headless
    if (claude.transport !== 'coding-service' || codex.transport !== 'coding-service') throw new Error('Missing coding adapters')

    expect(claude.executableCandidates(environment, 'darwin')).toContain('/Users/example/.local/bin/claude')
    expect(claude.executableCandidates(environment, 'darwin')).toContain('/opt/homebrew/bin/claude')
    expect(codex.executableCandidates(environment, 'darwin')).toContain('/Users/example/.local/bin/codex')
    expect(codex.executableCandidates(environment, 'darwin')).toContain('/usr/local/bin/codex')
  })
})
