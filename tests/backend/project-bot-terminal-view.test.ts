import { describe, expect, it } from 'vitest'
import { ProjectBotTerminalView } from '../../research/tauri-spike/project-bot-terminal-view'

describe('Project Bot terminal excerpts', () => {
  it('keeps a reused live ID when old exits expire', () => {
    const terminals = new ProjectBotTerminalView()
    terminals.register('worker', { cwd: '/old' })
    terminals.exit({ terminalId: 'worker', exitCode: 0 })
    terminals.register('worker', { cwd: '/new' })
    for (let i = 0; i < 100; i++) {
      terminals.register(String(i), { cwd: '/old' })
      terminals.exit({ terminalId: String(i), exitCode: 0 })
    }
    terminals.output({ terminalId: 'worker', data: 'new' })
    expect(terminals.excerpt('worker')).toMatchObject({ text: 'new' })
  })

  it('keeps bounded output and exit status for a registered terminal', () => {
    const terminals = new ProjectBotTerminalView()
    terminals.output({ terminalId: 'unknown', data: 'unregistered output' })
    terminals.register('worker', { projectId: 'worktree-grant', cwd: '/worktree', agent: 'codex', role: 'bot' })
    terminals.output({ terminalId: 'worker', data: 'x'.repeat(5000) })
    terminals.output({ terminalId: 'worker', data: '\x1b[31mfailed\x1b[0m' })
    terminals.exit({ terminalId: 'worker', exitCode: 1 })
    expect(terminals.list()).toEqual([{
      id: 'worker', projectId: 'worktree-grant', cwd: '/worktree', agent: 'codex', role: 'bot', exit: { exitCode: 1 },
    }])
    const excerpt = terminals.excerpt('worker')
    expect(excerpt).toMatchObject({ available: true, truncated: true })
    expect(excerpt.text?.length).toBeLessThanOrEqual(4096)
    expect(excerpt.text?.endsWith('failed')).toBe(true)
    expect(excerpt.text).not.toContain('\x1b')
    expect(terminals.excerpt('unknown')).toEqual({ available: false })
  })
})
