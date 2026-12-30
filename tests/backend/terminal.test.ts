import { accessSync, constants, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { WebContents } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TerminalService, windowsCommandLineLength } from '../../electron/main/terminal'

const dirs: string[] = []
// ConPTY initialization and starting Node can each take several seconds on Windows.
const startupMs = process.platform === 'win32' ? 12_000 : 4_000
const ptyTestMs = process.platform === 'win32' ? 30_000 : 15_000
const testShell = process.platform === 'win32' ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe') : ['/bin/zsh', '/bin/bash', '/bin/sh'].find((shell) => {
  try { accessSync(shell, constants.X_OK); return true } catch { return false }
}) ?? '/bin/sh'
afterEach(() => {
  vi.useRealTimers()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const waitFor = async (predicate: () => boolean, timeout = 4_000) => {
  const started = Date.now()
  while (Date.now() - started < timeout) { if (predicate()) return; await new Promise((resolve) => setTimeout(resolve, 30)) }
  throw new Error('Timed out waiting for terminal child')
}

async function waitForPid(service: TerminalService, pidFile: string): Promise<number> {
  try {
    await waitFor(() => {
      try { return Number(readFileSync(pidFile, 'utf8').trim()) > 0 } catch { return false }
    }, startupMs)
    return Number(readFileSync(pidFile, 'utf8').trim())
  } catch (error) {
    await service.killAll()
    throw error
  }
}

function childCommand(pidFile: string): string {
  const script = 'terminal-child.cjs'
  writeFileSync(join(dirname(pidFile), script), `
    require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
    setInterval(() => {}, 1000)
  `)
  return `"${process.execPath}" ${script}\r`
}

describe('TerminalService', () => {
  it('measures quoted Windows argv without truncating UTF-16 prompt units', () => {
    expect(windowsCommandLineLength('C:\\Program Files\\Codex\\codex.exe', ['--', 'line one\nline "two"'])).toBe(62)
    expect(windowsCommandLineLength('codex.exe', ['--', '😀'.repeat(16_384)])).toBeGreaterThan(32_767)
  })

  it.skipIf(process.platform !== 'win32')('rejects an oversized terminal argv before spawning', async () => {
    const service = new TerminalService(async (cwd) => cwd, () => process.execPath, async (path) => path, 'C:\\fake\\aio-terminal-host.exe')
    await expect(service.create({ id: 98, isDestroyed: () => false, send: vi.fn() }, { cwd: process.cwd() }, {
      executable: process.execPath,
      args: ['--', 'x'.repeat(33_000)],
      label: 'Codex',
      agent: 'codex',
    })).rejects.toThrow(/32,767 UTF-16/)
  })

  it('restarts a missing Claude conversation in the same terminal', async () => {
    const cwd = process.cwd()
    const owner = { id: 39, isDestroyed: () => false, send: vi.fn() }
    const service = new TerminalService(async () => cwd, () => testShell)
    const message = 'No conversation found to continue'
    const { terminalId } = await service.create(owner, { cwd }, {
      executable: process.execPath,
      args: ['-e', `console.error(${JSON.stringify(message)}); process.exitCode = 1`],
      label: 'Claude Code',
      agent: 'claude',
      retryWithoutArgsOnExit: message,
      retryArgs: ['-e', "console.log('AIO-RETRY-OK'); setInterval(() => {}, 1000)"],
    })
    const output = () => owner.send.mock.calls.filter(([channel]) => channel === 'terminal:data')
      .map(([, event]) => event.data).join('')
    try {
      // Output after the reset comes from the newly spawned process.
      await vi.waitFor(() => {
        const text = output()
        expect(text).toContain('\x1bc')
        expect(text).toContain('AIO-RETRY-OK')
      }, 2 * startupMs)
      expect(owner.send.mock.calls.some(([channel]) => channel === 'terminal:exit')).toBe(false)
    } finally {
      await service.kill(owner, terminalId)
    }
  }, ptyTestMs)

  it('publishes only explicit composer tasks for live agent terminals', async () => {
    const cwd = process.cwd()
    const owner = { id: 37, isDestroyed: () => false, send: vi.fn() }
    const service = new TerminalService(async () => cwd, () => testShell)
    const { terminalId } = await service.create(owner, { cwd }, {
      executable: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      label: 'Codex',
      agent: 'codex',
    })
    try {
      service.input(owner, terminalId, 'ordinary terminal keystrokes')
      expect(service.taskSummaries()).toEqual(new Map())

      service.input(owner, terminalId, 'Review the process cleanup fix\r', true)
      const [pid, first] = [...service.taskSummaries()][0]
      expect(Number.isSafeInteger(pid)).toBe(true)
      expect(first).toEqual({ agent: 'codex', summary: 'Review the process cleanup fix' })

      service.input(owner, terminalId, '\x1b[200~Implement tests\rfor retry handling\x1b[201~\r', true)
      expect(service.taskSummaries().get(pid)).toEqual({ agent: 'codex', summary: 'Implement tests for retry handling' })

      service.input(owner, terminalId, '   \r', true)
      expect(service.taskSummaries()).toEqual(new Map())

      expect(() => service.input(owner, terminalId, 'invalid\r', 'yes')).toThrow('boolean')
      expect(() => service.input(owner, terminalId, 'missing submit marker', true)).toThrow('one submitted prompt')
    } finally {
      await service.kill(owner, terminalId)
    }
    expect(service.taskSummaries()).toEqual(new Map())
  }, ptyTestMs)

  it('submits Bot tasks with an explicit key boundary after each paste', async () => {
    const cwd = process.cwd()
    const owner = { id: 35, isDestroyed: () => false, send: vi.fn() }
    const service = new TerminalService(async () => cwd, () => testShell)
    const program = [
      "process.stdin.setRawMode?.(true)",
      "process.stdin.resume()",
      "process.stdout.write('\\x1b[?2004hREADY')",
      "let enters = 0",
      "process.stdin.on('data', (chunk) => {",
      "  process.stdout.write('CHUNK:' + chunk.toString('hex') + '\\n')",
      // Carriage returns inside a multiline paste are not submit keys.
      "  if (chunk.length !== 1 || chunk[0] !== 13) return",
      "  enters++",
      "  if (enters === 1) {",
      "    process.stdout.write('BUSY')",
      "    setTimeout(() => process.stdout.write('READY'), 200)",
      "  }",
      "  if (enters === 2) setTimeout(() => process.exit(0), 30)",
      "})",
    ].join(';')
    const { terminalId } = await service.create(owner, { cwd }, {
      executable: process.execPath,
      args: ['-e', program],
      label: 'Codex',
      agent: 'codex',
      interaction: {
        bracketedPasteExpected: true,
        readyTexts: ['READY'],
        busyTexts: ['BUSY'],
        formatSubmission: (text, bracketed) => bracketed ? `\x1b[200~${text}\x1b[201~\x1b[C\r` : `${text}\r`,
      },
    })
    const longTask = '@\n这是一个用于验证 AIO Bot 提交路径的长多行中文请求。\n第一段要求分析终端输入是否真正执行。\n第二段包含较长内容，并保留多个换行。\n第三段要求完整保留头尾符号。\n@\n'
    try {
      await Promise.all([
        service.submitTask(owner, terminalId, longTask),
        service.submitTask(owner, terminalId, 'second task'),
      ])
      await vi.waitFor(() => {
        const output = owner.send.mock.calls.filter(([channel]) => channel === 'terminal:data')
          .map(([, event]) => event.data).join('')
        const chunks = [...output.matchAll(/CHUNK:([0-9a-f]+)/g)].map((match) => match[1])
        expect(chunks).toEqual([
          Buffer.from(`\x1b[200~${longTask.replaceAll('\n', '\r')}\x1b[201~\x1b[C`).toString('hex'),
          '0d',
          Buffer.from('\x1b[200~second task\x1b[201~\x1b[C').toString('hex'),
          '0d',
        ])
        expect(output.indexOf(chunks[2])).toBeGreaterThan(output.lastIndexOf('READY'))
      }, 4_000)
    } finally {
      await service.kill(owner, terminalId)
    }
  }, ptyTestMs)

  it('starts the readiness timeout after queued submissions and reports the missing signals', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const owner = { id: 46, isDestroyed: () => false, send: vi.fn() }
    const service = new TerminalService(async (cwd) => cwd, () => testShell)
    const terminalId = 'readiness-fixture'
    let releasePrevious: () => void = () => {}
    const previous = new Promise<void>((resolve) => { releasePrevious = resolve })
    const write = vi.fn()
    const terminal = {
      terminal: { write, pid: 1234 },
      owner,
      ownerId: owner.id,
      cwd: process.cwd(),
      shell: testShell,
      agent: 'omp',
      taskSubmission: previous,
      bracketedPasteExpected: true,
      bracketedPasteMode: true,
      editorReadyTexts: ['READY'],
      editorBusyTexts: [],
      editorReady: false,
      editorOutputWindow: '',
      modeScanTail: '',
      formatSubmission: (text: string) => `${text}\r`,
      outputWindowStartedAt: 0,
      outputWindowBytes: 0,
      pendingOutput: '',
      pendingOutputBytes: 0,
      terminating: false,
      exited: false,
    }
    ;(service as unknown as { terminals: Map<string, unknown> }).terminals.set(terminalId, terminal)

    const submission = service.submitTask(owner, terminalId, 'queued task')
    const submissionFailure = submission.then(() => undefined, (error: Error) => error)
    let settled = false
    void submission.then(() => { settled = true }, () => { settled = true })
    await vi.advanceTimersByTimeAsync(9_000)
    expect(settled).toBe(false)
    releasePrevious()
    await vi.advanceTimersByTimeAsync(7_999)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(21)
    const firstFailure = await submissionFailure
    expect(firstFailure).toBeInstanceOf(Error)
    if (!(firstFailure instanceof Error)) throw new Error('Expected the queued submission to fail')
    expect(firstFailure.message).toMatch(/editor prompt was not detected/)
    expect(firstFailure.message).toMatch(/terminalId=readiness-fixture, agent=omp, queueWaitMs=9000, readyWaitMs=8000/)
    expect(firstFailure.message).toMatch(/bracketedPasteMode=true, editorReady=false/)
    expect(write).not.toHaveBeenCalled()

    ;(terminal as { taskSubmission?: Promise<void> }).taskSubmission = undefined
    terminal.bracketedPasteMode = false
    terminal.editorReady = false
    const missingBoth = service.submitTask(owner, terminalId, 'second task')
    const missingBothFailure = missingBoth.then(() => undefined, (error: Error) => error)
    await vi.advanceTimersByTimeAsync(8_020)
    const secondFailure = await missingBothFailure
    expect(secondFailure).toBeInstanceOf(Error)
    if (!(secondFailure instanceof Error)) throw new Error('Expected the second submission to fail')
    expect(secondFailure.message).toMatch(/bracketed paste mode is off and editor prompt was not detected/)
    expect(secondFailure.message).toMatch(/queueWaitMs=0, readyWaitMs=8000/)
    expect(secondFailure.message).not.toContain('second task')
    expect(write).not.toHaveBeenCalled()
  })

  it('cancels a queued readiness wait before writing terminal input', async () => {
    vi.useFakeTimers()
    const owner = { id: 47, isDestroyed: () => false, send: vi.fn() }
    const service = new TerminalService(async (cwd) => cwd, () => testShell)
    const terminalId = 'cancel-readiness-fixture'
    let releasePrevious: () => void = () => {}
    const previous = new Promise<void>((resolve) => { releasePrevious = resolve })
    const write = vi.fn()
    const terminal = {
      terminal: { write, pid: 1235 }, owner, ownerId: owner.id, cwd: process.cwd(), shell: testShell, agent: 'omp',
      taskSubmission: previous,
      bracketedPasteExpected: true, bracketedPasteMode: false, editorReadyTexts: ['READY'], editorBusyTexts: [], editorReady: false,
      editorOutputWindow: '', modeScanTail: '', formatSubmission: (text: string) => `${text}\r`, outputWindowStartedAt: 0,
      outputWindowBytes: 0, pendingOutput: '', pendingOutputBytes: 0, terminating: false, exited: false,
    }
    ;(service as unknown as { terminals: Map<string, unknown> }).terminals.set(terminalId, terminal)
    const controller = new AbortController()
    const submission = service.submitTask(owner, terminalId, 'cancelled task', controller.signal)
    const failure = submission.then(() => undefined, (error: Error) => error)
    controller.abort()
    releasePrevious()
    await vi.advanceTimersByTimeAsync(0)
    const error = await failure
    expect(error).toBeInstanceOf(Error)
    if (!(error instanceof Error)) throw new Error('Expected cancellation error')
    expect(error.message).toMatch(/^Terminal submission cancelled/)
    expect(write).not.toHaveBeenCalled()
  })

  it('does not interrupt a send after its first write and marks write failures as uncertain', async () => {
    vi.useFakeTimers()
    const owner = { id: 48, isDestroyed: () => false, send: vi.fn() }
    const service = new TerminalService(async (cwd) => cwd, () => testShell)
    const terminalId = 'post-write-fixture'
    const write = vi.fn()
    const terminal = {
      terminal: { write, pid: 1236 }, owner, ownerId: owner.id, cwd: process.cwd(), shell: testShell, agent: 'omp',
      bracketedPasteExpected: true, bracketedPasteMode: true, editorReadyTexts: ['READY'], editorBusyTexts: [], editorReady: true,
      editorOutputWindow: '', modeScanTail: '', formatSubmission: (text: string) => `${text}\r`, outputWindowStartedAt: 0,
      outputWindowBytes: 0, pendingOutput: '', pendingOutputBytes: 0, terminating: false, exited: false,
    }
    ;(service as unknown as { terminals: Map<string, unknown> }).terminals.set(terminalId, terminal)
    const controller = new AbortController()
    const submission = service.submitTask(owner, terminalId, 'submitted task', controller.signal)
    await vi.advanceTimersByTimeAsync(0)
    expect(write).toHaveBeenCalledTimes(1)
    controller.abort()
    await vi.advanceTimersByTimeAsync(200)
    await expect(submission).resolves.toBeUndefined()
    expect(write).toHaveBeenCalledTimes(2)

    ;(terminal as { taskSubmission?: Promise<void> }).taskSubmission = undefined
    write.mockReset()
    write.mockImplementationOnce(() => { throw new Error('PTY write failed') })
    const failed = service.submitTask(owner, terminalId, 'uncertain task')
    const failedOutcome = failed.then(() => undefined, (error: Error) => error)
    await vi.advanceTimersByTimeAsync(0)
    const uncertain = await failedOutcome
    expect(uncertain).toBeInstanceOf(Error)
    if (!(uncertain instanceof Error)) throw new Error('Expected uncertain submission error')
    expect(uncertain.message).toBe('Terminal submission status unknown: PTY write failed')
  })

  it('submits plain text and a separate Enter when bracketed paste is disabled', async () => {
    const cwd = process.cwd()
    const owner = { id: 34, isDestroyed: () => false, send: vi.fn() }
    const service = new TerminalService(async () => cwd, () => testShell)
    const program = [
      "process.stdin.setRawMode?.(true)",
      "process.stdin.resume()",
      "process.stdout.write('READY')",
      "process.stdin.on('data', (chunk) => {",
      "  process.stdout.write('CHUNK:' + chunk.toString('hex') + '\\n')",
      "  if (chunk.includes(13)) setTimeout(() => process.exit(0), 30)",
      "})",
    ].join(';')
    const { terminalId } = await service.create(owner, { cwd }, {
      executable: process.execPath,
      args: ['-e', program],
      label: 'Codex',
      agent: 'codex',
    })
    try {
      await vi.waitFor(() => {
        const output = owner.send.mock.calls.filter(([channel]) => channel === 'terminal:data')
          .map(([, event]) => event.data).join('')
        expect(output).toContain('READY')
      }, startupMs)
      await service.submitTask(owner, terminalId, 'plain task')
      await vi.waitFor(() => {
        const output = owner.send.mock.calls.filter(([channel]) => channel === 'terminal:data')
          .map(([, event]) => event.data).join('')
        const chunks = [...output.matchAll(/CHUNK:([0-9a-f]+)/g)].map((match) => match[1])
        expect(chunks).toEqual([Buffer.from('plain task').toString('hex'), '0d'])
      }, 4_000)
    } finally {
      await service.kill(owner, terminalId)
    }
  }, ptyTestMs)

  it('clears a task summary when a missing Claude conversation retries', async () => {
    const cwd = process.cwd()
    const owner = { id: 36, isDestroyed: () => false, send: vi.fn() }
    const service = new TerminalService(async () => cwd, () => testShell)
    const message = 'No conversation found to continue'
    const { terminalId } = await service.create(owner, { cwd }, {
      executable: process.execPath,
      args: ['-e', `setTimeout(() => { console.error(${JSON.stringify(message)}); process.exitCode = 1 }, 150)`],
      label: 'Claude Code',
      agent: 'claude',
      retryWithoutArgsOnExit: message,
    })
    try {
      service.input(owner, terminalId, 'Continue the previous task\r', true)
      expect(service.taskSummaries().size).toBe(1)
      await vi.waitFor(() => {
        const output = owner.send.mock.calls.filter(([channel]) => channel === 'terminal:data')
          .map(([, event]) => event.data).join('')
        expect(output).toContain('\x1bc')
      }, startupMs)
      expect(service.taskSummaries()).toEqual(new Map())
    } finally {
      await service.kill(owner, terminalId)
    }
  }, ptyTestMs)

  it.skipIf(process.platform !== 'win32')('stops a Windows terminal and its detached child process on close', async () => {
    const cwd = process.cwd()
    const owner = { id: 38, isDestroyed: () => false, send: vi.fn() }
    const service = new TerminalService(async () => cwd, () => testShell)
    const fixtureDir = mkdtempSync(join(tmpdir(), 'prime-work-pty-tree-')); dirs.push(fixtureDir)
    const fixture = join(fixtureDir, 'process-tree.cjs')
    writeFileSync(fixture, `
      const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        detached: true, windowsHide: true, stdio: 'ignore',
      })
      console.log(['AIO_OWNED', process.pid, child.pid, process.env.CLAUDE_CODE_DISABLE_AGENT_VIEW].join(' '))
      setInterval(() => {}, 1000)
    `)
    const { terminalId } = await service.create(owner, { cwd }, {
      executable: process.execPath,
      args: [fixture],
      label: 'Claude Code',
    })
    try {
      const [rootPid, childPid] = await vi.waitFor(() => {
        const output = owner.send.mock.calls.filter(([channel]) => channel === 'terminal:data')
          .map(([, event]) => event.data).join('')
        const pids = /AIO_OWNED (\d+) (\d+) 1/.exec(output)
        expect(pids, output).not.toBeNull()
        return [Number(pids![1]), Number(pids![2])]
      }, startupMs)
      expect(await service.kill(owner, terminalId)).toBe(true)
      await vi.waitFor(() => {
        expect(() => process.kill(rootPid, 0)).toThrow()
        expect(() => process.kill(childPid, 0)).toThrow()
      }, 4_000)
    } finally {
      await service.kill(owner, terminalId)
    }
  }, ptyTestMs)

  it('publishes only the active terminal snapshot for its session', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'prime-work-pty-context-')); dirs.push(cwd)
    const owner = { id: 40, isDestroyed: () => false, send: vi.fn() } as unknown as WebContents
    const service = new TerminalService(async () => cwd, () => testShell, async (path) => path)
    const first = await service.create(owner, { cwd, shell: testShell, cols: 80, rows: 24 })
    const second = await service.create(owner, { cwd, sessionPath: '/sessions/one.jsonl', shell: testShell, cols: 80, rows: 24 })
    await service.bindSession(owner, first.terminalId, '/sessions/one.jsonl')
    service.setActiveContext(owner, first.terminalId, { label: 'zsh 1', content: '$ first', truncated: false })
    expect(service.readActive('/sessions/one.jsonl')).toMatchObject({ label: 'zsh 1', content: '$ first', cwd })
    service.clearActiveContext(owner, first.terminalId)
    expect(service.readActive('/sessions/one.jsonl')).toBeUndefined()
    service.setActiveContext(owner, first.terminalId, { label: 'zsh 1', content: '$ first', truncated: false })
    service.setActiveContext(owner, second.terminalId, { label: 'zsh 2', content: '$ second', truncated: false })
    expect(service.readActive('/sessions/one.jsonl')).toMatchObject({ label: 'zsh 2', content: '$ second', cwd })
    await service.kill(owner, second.terminalId)
    expect(service.readActive('/sessions/one.jsonl')).toBeUndefined()
    await expect(service.bindSession(owner, first.terminalId, '/sessions/two.jsonl')).rejects.toThrow('another task')
    await service.kill(owner, first.terminalId)
  })

  it('kills descendant processes when a terminal closes', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'prime-work-pty-')); dirs.push(cwd)
    const pidFile = join(cwd, 'background.pid')
    const owner = { id: 41, isDestroyed: () => false, send: vi.fn() } as unknown as WebContents
    const service = new TerminalService(async () => cwd, () => testShell)
    const created = await service.create(owner, { cwd, shell: testShell, cols: 80, rows: 24 })
    service.input(owner, created.terminalId, childCommand(pidFile))
    const childPid = await waitForPid(service, pidFile)
    try {
      expect(await service.kill(owner, created.terminalId)).toBe(true)
      await waitFor(() => { try { process.kill(childPid, 0); return false } catch { return true } })
    } finally { try { process.kill(childPid, 'SIGKILL') } catch { /* test cleanup */ } }
  }, ptyTestMs)

  it('kills dev-server descendants only for terminals bound to the archived session', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'prime-work-pty-session-')); dirs.push(cwd)
    const pidFile = join(cwd, 'dev-server.pid')
    const owner = { id: 47, isDestroyed: () => false, send: vi.fn() } as unknown as WebContents
    const service = new TerminalService(async () => cwd, () => testShell, async (path) => path)
    const archived = await service.create(owner, { cwd, sessionPath: '/sessions/archived.jsonl', shell: testShell, cols: 80, rows: 24 })
    const retained = await service.create(owner, { cwd, sessionPath: '/sessions/retained.jsonl', shell: testShell, cols: 80, rows: 24 })
    service.input(owner, archived.terminalId, childCommand(pidFile))
    const childPid = await waitForPid(service, pidFile)
    try {
      await service.killForSession('/sessions/./archived.jsonl')
      await waitFor(() => { try { process.kill(childPid, 0); return false } catch { return true } })
      expect(await service.kill(owner, archived.terminalId)).toBe(false)
      expect(await service.kill(owner, retained.terminalId)).toBe(true)
    } finally { try { process.kill(childPid, 'SIGKILL') } catch { /* test cleanup */ } }
  }, ptyTestMs)

  it('escalates against a PTY leader that ignores HUP and TERM', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'prime-work-pty-leader-')); dirs.push(cwd)
    const pidFile = join(cwd, 'leader.pid')
    const owner = { id: 42, isDestroyed: () => false, send: vi.fn() } as unknown as WebContents
    const service = new TerminalService(async () => cwd, () => testShell)
    const created = process.platform === 'win32'
      ? await service.create(owner, { cwd }, {
        executable: process.execPath,
        args: ['-e', `process.on('SIGHUP', () => {}); process.on('SIGTERM', () => {}); require('node:fs').writeFileSync('leader.pid', String(process.pid)); setInterval(() => {}, 1000)`],
        label: 'Stubborn leader',
      })
      : await service.create(owner, { cwd, shell: testShell, cols: 80, rows: 24 })
    if (process.platform !== 'win32') service.input(owner, created.terminalId, `trap '' HUP TERM; echo $$ > ${JSON.stringify(pidFile)}; while true; do sleep 1; done\r`)
    const leaderPid = await waitForPid(service, pidFile)
    try {
      expect(await service.kill(owner, created.terminalId)).toBe(true)
      await waitFor(() => { try { process.kill(leaderPid, 0); return false } catch { return true } })
    } finally { try { process.kill(leaderPid, 'SIGKILL') } catch { /* test cleanup */ } }
  }, process.platform === 'win32' ? ptyTestMs : 10_000)


  it('kills only terminals whose cwd is inside a removed project root', async () => {
    const project = mkdtempSync(join(tmpdir(), 'prime-work-pty-project-')); dirs.push(project)
    const outside = mkdtempSync(join(tmpdir(), 'prime-work-pty-outside-')); dirs.push(outside)
    const owner = { id: 43, isDestroyed: () => false, send: vi.fn() } as unknown as WebContents
    const service = new TerminalService(async (cwd) => cwd, () => testShell)
    const projectTerminal = await service.create(owner, { cwd: project, shell: testShell, cols: 80, rows: 24 })
    const outsideTerminal = await service.create(owner, { cwd: outside, shell: testShell, cols: 80, rows: 24 })

    await service.killForProjectRoots([project])

    expect(await service.kill(owner, projectTerminal.terminalId)).toBe(false)
    expect(await service.kill(owner, outsideTerminal.terminalId)).toBe(true)
  })


  it('short-circuits termination without signalling anything when the pty already exited', async () => {
    const service = new TerminalService(async (cwd) => cwd, () => testShell)
    const killSpy = vi.spyOn(process, 'kill')
    const owned = {
      terminal: { pid: process.pid, kill: vi.fn() },
      owner: { isDestroyed: () => true },
      ownerId: 45,
      cwd: '/',
      shell: testShell,
      outputWindowStartedAt: Date.now(),
      outputWindowBytes: 0,
      pendingOutput: '',
      pendingOutputBytes: 0,
      terminating: true,
      exited: true,
    }
    try {
      const started = Date.now()
      await (service as unknown as { terminateProcess(id: string, owned: unknown): Promise<void> }).terminateProcess('gone', owned)
      expect(Date.now() - started).toBeLessThan(400)
      expect(owned.terminal.kill).not.toHaveBeenCalled()
      expect(killSpy).not.toHaveBeenCalled()
    } finally { killSpy.mockRestore() }
  })

  it('makes concurrent app shutdown await an owner teardown already in progress', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'prime-work-pty-shutdown-')); dirs.push(cwd)
    const owner = { id: 44, isDestroyed: () => false, send: vi.fn() } as unknown as WebContents
    const service = new TerminalService(async () => cwd, () => testShell)
    const created = await service.create(owner, { cwd, shell: testShell, cols: 80, rows: 24 })

    const ownerTeardown = service.killOwner(owner.id)
    let shutdownFinished = false
    const shutdown = service.killAll().then(() => { shutdownFinished = true })
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(shutdownFinished).toBe(false)
    await Promise.all([ownerTeardown, shutdown])
    expect(await service.kill(owner, created.terminalId)).toBe(false)
  })

  it('short-circuits kill for a terminal that already exited on its own', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'prime-work-pty-exited-')); dirs.push(cwd)
    const exits: unknown[] = []
    const owner = {
      id: 45,
      isDestroyed: () => false,
      send: vi.fn((channel: string, payload: unknown) => { if (channel === 'terminal:exit') exits.push(payload) }),
    } as unknown as WebContents
    const service = new TerminalService(async () => cwd, () => testShell)
    const created = await service.create(owner, { cwd, shell: testShell, cols: 80, rows: 24 })
    service.input(owner, created.terminalId, 'exit\r')
    await waitFor(() => exits.length > 0, startupMs)

    // The exit handler already removed the terminal, so kill neither finds it
    // nor runs the HUP/TERM/KILL escalation ladder.
    const started = Date.now()
    expect(await service.kill(owner, created.terminalId)).toBe(false)
    expect(Date.now() - started).toBeLessThan(100)
    expect(exits).toHaveLength(1)
    expect(exits[0]).toMatchObject({ terminalId: created.terminalId })

    // Shutdown after a natural exit has nothing left to escalate either.
    await service.killAll()
  }, ptyTestMs)

  it('deduplicates overlapping kill requests for the same terminal', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'prime-work-pty-dedupe-')); dirs.push(cwd)
    const owner = { id: 46, isDestroyed: () => false, send: vi.fn() } as unknown as WebContents
    const service = new TerminalService(async () => cwd, () => testShell)
    const created = await service.create(owner, { cwd, shell: testShell, cols: 80, rows: 24 })

    // terminate() removes the terminal from the registry synchronously, so a
    // second kill issued while the first escalation ladder is still running
    // short-circuits to false instead of signaling the process tree again.
    const first = service.kill(owner, created.terminalId)
    const second = service.kill(owner, created.terminalId)
    await expect(second).resolves.toBe(false)
    await expect(first).resolves.toBe(true)
  }, ptyTestMs)

  // NOTE(Phase 6 item 6): the win32 termination branch has no
  // killProcessTree/taskkill implementation on this base (Phase 5.2 has not
  // merged); processTree() returns [] on win32 and signalTerminalTree() falls
  // back to terminal.kill(). A mocked-taskkill unit test is deferred until
  // that path exists. The current escalation ladder also snapshots the
  // descendant tree once before SIGHUP and reuses it for SIGTERM/SIGKILL
  // (no re-snapshot before SIGKILL exists to test on this base).
})
