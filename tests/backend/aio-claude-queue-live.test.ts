import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { expect, it } from 'vitest'
import { createBotClient } from '../../research/tauri-spike/bots/bot-cli'
import { BotControlService } from '../../research/tauri-spike/bots/bot-control'
import { createClaudeRunner } from '../../research/tauri-spike/cli-plugins/claude/coding'

// Run this file with AIO_CLAUDE_QUEUE_TEST_EXE and AIO_CLAUDE_QUEUE_TEST_INPUT
// set to the native executable and the archived Bot queue JSON respectively.
const executable = process.env.AIO_CLAUDE_QUEUE_TEST_EXE
const replayFile = process.env.AIO_CLAUDE_QUEUE_TEST_INPUT
const timeoutMs = 300_000

it.skipIf(!executable || !replayFile)('runs the historical Claude task through the real CLI and records where it stops', async () => {
  expect(isAbsolute(executable!)).toBe(true)
  const historical = JSON.parse(await readFile(replayFile!, 'utf8')) as {
    tasks: Array<{ id: string; agent: string; prompt: string; workspace?: { cwd: string } }>
  }
  const replay = historical.tasks.find(({ id, agent }) => id === 'claude' && agent === 'claude')
  if (!replay?.workspace || !isAbsolute(replay.workspace.cwd)) throw new Error('The replay must contain the Claude worker prompt and its absolute worktree path')
  const cwd = await realpath(replay.workspace.cwd)
  const controller = await realpath(resolve('research/tauri-spike/sidecar/aio-bot-cli.cjs'))
  const tempRoot = await realpath(tmpdir())
  const directory = await mkdtemp(join(tempRoot, 'aio-claude-queue-live-'))
  const tasks = [
    { id: 'control', prompt: 'Reply exactly AIO-QUEUE-READY. Do not use any tools.' },
    { id: 'historical', prompt: replay.prompt },
  ]
  const started = performance.now()
  const phases = new Map<string, Set<string>>()
  const activity = new Map<string, Map<string, { name: string; status: string }>>()
  const print = (value: object) => process.stdout.write(JSON.stringify(value) + '\n')
  const log = (taskId: string, phase: string) => {
    const seen = phases.get(taskId) ?? new Set<string>()
    if (seen.has(phase)) return
    seen.add(phase)
    phases.set(taskId, seen)
    print({ taskId, phase, elapsedMs: Math.round(performance.now() - started) })
  }
  let taskId = ''
  const terminalUnexpected = async () => { throw new Error('Claude queue worker unexpectedly used a terminal') }
  const service = new BotControlService({
    create: terminalUnexpected, submit: terminalUnexpected, kill: terminalUnexpected,
  }, {
    directory,
    createWorkspace: async () => ({ cwd, projectId: 'replay-worktree' }),
    runClaude: async ({ prompt, signal, environment }) => {
      const attempt = taskId
      log(attempt, 'runner-started')
      signal.addEventListener('abort', () => log(attempt, 'runner-aborted'), { once: true })
      const runner = createClaudeRunner({ onLaunch: () => log(attempt, 'process-spawned') })
      try {
        const result = await runner.run({
          executable: executable!, cwd, prompt, signal,
          environment: { ...environment, AIO_BOT_CLI: controller, AIO_BOT_NODE: process.execPath },
          onProgress: (phase) => log(attempt, phase),
          onNativeSession: () => log(attempt, 'session-id-received'),
          onActivity: (update) => {
            if (update.type !== 'upsert' || update.activity.kind === 'reasoning') return
            const entry = update.activity
            const calls = activity.get(attempt) ?? new Map()
            const name = entry.kind === 'command'
              ? /\bAIO_BOT_CLI\b.*\breport\b/s.test(entry.command) ? 'bot-report' : 'shell'
              : entry.name
            calls.set(entry.id, { name, status: entry.status })
            activity.set(attempt, calls)
            log(attempt, 'tool-activity-received')
            if (name === 'bot-report') {
              log(attempt, 'report-command-' + entry.status)
              if (entry.kind === 'command' && entry.status === 'failed' && entry.output.includes('unexpected EOF while looking for matching')) {
                log(attempt, 'report-shell-quoting-error')
              }
            }
          },
          onDelta: () => log(attempt, 'response-text-received'),
        })
        log(attempt, 'native-result-received')
        return result.text
      } catch (error) {
        log(attempt, signal.aborted ? 'runner-cancelled' : 'runner-rejected')
        throw error
      } finally {
        await runner.close()
      }
    },
  })

  try {
    const { env } = await service.prepare(cwd, 'replay-project')
    const bot = createBotClient(env)
    for (const task of tasks) {
      taskId = task.id
      await bot.queueStart(task.id, { tasks: [{ ...task, agent: 'claude', workflow: 'single' }] })
      const batch = await bot.queueWait(task.id, timeoutMs + 15_000)
      const detail = await bot.queueStatus(task.id, task.id)
      const fromNativeResult = phases.get(task.id)?.has('native-result-received') ?? false
      const calls = [...activity.get(task.id)?.values() ?? []]
      const { exceptions: _exceptions, ...waited } = batch as Record<string, unknown>
      print({
        taskId: task.id, status: detail.status, fromNativeResult,
        summaryLength: typeof detail.summary === 'string' ? detail.summary.length : 0,
        toolCount: calls.length,
        pendingTools: calls.filter(({ status }) => status === 'running').map(({ name }) => name),
        waited,
      })
      expect(detail.status, `${task.id} stopped after ${[...phases.get(task.id) ?? []].join(', ')}`).toBe('completed')
      if (task.id === 'control') expect(detail.summary).toContain('AIO-QUEUE-READY')
      else {
        expect(String(detail.summary).length).toBeGreaterThan(200)
        expect(fromNativeResult).toBe(true)
        expect(calls.filter(({ name }) => name === 'bot-report')).toEqual([])
      }
    }
  } finally {
    await service.stop()
    if (dirname(directory) === tempRoot && await realpath(directory) === directory) {
      await rm(directory, { recursive: true, force: true })
    }
  }
}, 670_000)
