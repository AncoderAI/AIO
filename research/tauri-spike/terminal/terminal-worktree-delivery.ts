import { randomUUID } from 'node:crypto'
import type { AgentWorktreeRecord } from '../../../src/types/api'
import { runWorktreeGit } from '../../../electron/main/git'

export interface TerminalPendingTask {
  prompt: string
  token: string
}

interface TerminalBinding {
  record: AgentWorktreeRecord
  restoreId?: string
}

interface TerminalDelivery extends TerminalBinding, TerminalPendingTask {}

export class TerminalWorktreeDelivery {
  private readonly terminals = new Map<string, TerminalBinding>()
  private readonly pending = new Map<string, TerminalDelivery>()
  private timer?: ReturnType<typeof setInterval>
  private checking = false
  private stopping = false

  constructor(
    private readonly deliver: (record: AgentWorktreeRecord, commit: string) => Promise<void>,
    private readonly onError: (error: unknown) => void,
    private readonly persist?: (restoreId: string, task?: TerminalPendingTask, token?: string) => Promise<void>,
  ) {}

  attach(terminalId: string, record: AgentWorktreeRecord, restoreId?: string): void {
    this.terminals.set(terminalId, { record, restoreId })
  }

  async prepare(terminalId: string, prompt: string): Promise<string> {
    const binding = this.terminals.get(terminalId)
    if (!binding) return prompt
    const task = { prompt, token: randomUUID() }
    if (binding.restoreId) await this.persist?.(binding.restoreId, task)
    this.watch(terminalId, { ...binding, ...task })
    return this.instructions(task)
  }

  async recover(terminalId: string, task: TerminalPendingTask): Promise<string | undefined> {
    const binding = this.terminals.get(terminalId)
    if (!binding) return undefined
    this.watch(terminalId, { ...binding, ...task })
    return await this.inspect(terminalId) ? undefined : this.instructions(task)
  }

  stop(): void {
    this.stopping = true
    clearInterval(this.timer)
    this.timer = undefined
  }

  async detach(terminalId: string): Promise<void> {
    const binding = this.terminals.get(terminalId)
    this.terminals.delete(terminalId)
    if (this.stopping) return
    if (!await this.inspect(terminalId) && binding?.restoreId) await this.persist?.(binding.restoreId)
    this.clear(terminalId)
  }

  private watch(terminalId: string, delivery: TerminalDelivery): void {
    this.pending.set(terminalId, delivery)
    this.timer ??= setInterval(() => { void this.sweep() }, 3000).unref()
  }

  private instructions(task: TerminalPendingTask): string {
    return [
      task.prompt,
      'AIO session delivery: Work inside this session worktree and keep the task changes on its current branch.',
      'When the requested changes are complete, review them, commit only the intended task changes, and then report completion.',
      `Use this exact Git commit trailer on the final commit: AIO-Session-Delivery: ${task.token}`,
      'Use a new commit for this turn; do not amend earlier commits. For a question with no changes, no delivery commit is needed.',
      'AIO handles integration and tests after delivery. Keep the worktree branch unchanged.',
    ].join(' ')
  }

  async discard(terminalId: string): Promise<void> {
    const binding = this.terminals.get(terminalId)
    if (binding?.restoreId) await this.persist?.(binding.restoreId)
    this.clear(terminalId)
  }

  private clear(terminalId: string): void {
    this.pending.delete(terminalId)
    if (this.pending.size) return
    clearInterval(this.timer)
    this.timer = undefined
  }

  private async sweep(): Promise<void> {
    if (this.checking) return
    this.checking = true
    try {
      for (const terminalId of this.pending.keys()) await this.inspect(terminalId)
    } finally { this.checking = false }
  }

  private async inspect(terminalId: string): Promise<boolean> {
    const delivery = this.pending.get(terminalId)
    if (!delivery || this.stopping) return false
    try {
      const result = await runWorktreeGit(delivery.record.cwd, ['log', '-1', '--format=%H%n%(trailers:key=AIO-Session-Delivery,valueonly)'], {
        timeoutMs: 10_000, maxBytes: 64 * 1024,
      })
      if (result.code !== 0 || result.timedOut || result.outputExceeded || this.pending.get(terminalId) !== delivery) return false
      const [commit, ...trailers] = result.stdout.trim().split(/\r?\n/)
      if (!/^[a-f\d]{40,64}$/.test(commit) || !trailers.includes(delivery.token)) return false
      this.clear(terminalId)
      void this.deliver(delivery.record, commit).then(async () => {
        if (delivery.restoreId && !this.pending.has(terminalId)) await this.persist?.(delivery.restoreId, undefined, delivery.token)
      }).catch(this.onError)
      return true
    } catch (error) { this.onError(error); return false }
  }
}
