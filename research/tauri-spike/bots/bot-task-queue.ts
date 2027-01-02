import { randomUUID } from 'node:crypto'
import { link, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { grokBuildConcurrency } from '../cli-plugins/grok-build/concurrency'

export type BotQueueAgent = 'omp' | 'codex' | 'claude' | 'grok-build'
type Workflow = 'review' | 'single'
type Status = 'development_pending' | 'developing' | 'review_pending' | 'reviewing' | 'completed' | 'failed' | 'blocked'
type Workspace = { cwd: string; projectId: string }
interface Task {
  id: string
  prompt: string
  agent: BotQueueAgent
  reviewer: BotQueueAgent
  workflow: Workflow
  status: Status
  revision: number
  attemptId?: string
  summary?: string
  workspace?: Workspace
}
interface State {
  version: 1
  paused: boolean
  ompConcurrency: number
  codexConcurrency: number
  reserveGrokDevelopment?: true
  reserveGrokReview?: true
  maxRevisions: number
  tasks: Task[]
}
export interface BotQueueDispatch {
  id: string
  attemptId: string
  agent: BotQueueAgent
  phase: 'development' | 'review'
  workflow: Workflow
  prompt: string
  originalPrompt: string
  revision: number
  feedback?: string
  workspace?: Workspace
  isActive(): boolean
  saveWorkspace(workspace: Workspace): Promise<void>
}
type Dispatch = (request: BotQueueDispatch) => Promise<void>

const statuses: Status[] = ['development_pending', 'developing', 'review_pending', 'reviewing', 'completed', 'failed', 'blocked']
function queueAgent(value: unknown): value is BotQueueAgent {
  return value === 'omp' || value === 'codex' || value === 'claude' || value === 'grok-build'
}
const active = (task: Task): boolean => task.status === 'developing' || task.status === 'reviewing'

function boundedInteger(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw new TypeError('Invalid queue limit')
  return value
}

function manifestState(manifest: unknown): State {
  if (!manifest || typeof manifest !== 'object' || !('tasks' in manifest) || !Array.isArray(manifest.tasks)
    || !manifest.tasks.length || manifest.tasks.length > 10_000) throw new TypeError('Queue requires 1 to 10000 tasks')
  const options = manifest as Partial<State>
  const ids = new Set<string>()
  const tasks = manifest.tasks.map((item: unknown): Task => {
    if (!item || typeof item !== 'object' || !('id' in item) || !('prompt' in item)
      || typeof item.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(item.id)
      || ids.has(item.id) || typeof item.prompt !== 'string' || !item.prompt.trim() || item.prompt.length > 16_384
      || item.prompt.includes('\0')) {
      throw new TypeError('Invalid or duplicate queue task')
    }
    const agent = 'agent' in item && item.agent !== undefined ? item.agent : 'omp'
    const reviewer = 'reviewer' in item && item.reviewer !== undefined ? item.reviewer : 'codex'
    const workflow = 'workflow' in item && item.workflow !== undefined ? item.workflow : 'review'
    if (!queueAgent(agent) || !queueAgent(reviewer) || (workflow !== 'review' && workflow !== 'single')) {
      throw new TypeError('Invalid queue task agent, reviewer, or workflow')
    }
    ids.add(item.id)
    return { id: item.id, prompt: item.prompt, agent, reviewer, workflow, status: 'development_pending', revision: 0 }
  })
  // Explicit phase budgets still cover all agents. In mixed default pools
  // reserve the additional slots for Grok without raising other agents' cap.
  const development = options.ompConcurrency === undefined && tasks.some(task => task.agent === 'grok-build')
  const review = options.codexConcurrency === undefined && tasks.some(task => task.workflow === 'review' && task.reviewer === 'grok-build')
  const capacity = Math.max(2, grokBuildConcurrency())
  return {
    version: 1, paused: true, tasks,
    ompConcurrency: boundedInteger(options.ompConcurrency, development ? capacity : 2, 1, 16),
    codexConcurrency: boundedInteger(options.codexConcurrency, review ? capacity : 2, 1, 16),
    ...(development ? { reserveGrokDevelopment: true } : {}),
    ...(review ? { reserveGrokReview: true } : {}),
    maxRevisions: boundedInteger(options.maxRevisions, 2, 0, 10),
  }
}

function persistedState(value: unknown): State {
  const manifest = manifestState(value)
  const state = value as State
  if (state.version !== 1 || typeof state.paused !== 'boolean'
    || (state.reserveGrokDevelopment !== undefined && state.reserveGrokDevelopment !== true)
    || (state.reserveGrokReview !== undefined && state.reserveGrokReview !== true)
    || state.ompConcurrency !== manifest.ompConcurrency || state.codexConcurrency !== manifest.codexConcurrency
    || state.maxRevisions !== manifest.maxRevisions) throw new TypeError('Invalid Bot queue state')
  const attempts = new Set<string>()
  for (const [index, task] of state.tasks.entries()) {
    const { agent, reviewer, workflow } = manifest.tasks[index]
    if (!statuses.includes(task.status) || !Number.isInteger(task.revision) || task.revision < 0 || task.revision > state.maxRevisions
      || (task.summary !== undefined && (typeof task.summary !== 'string' || task.summary.length > 4000))
      || (task.workspace !== undefined && (!task.workspace || typeof task.workspace.cwd !== 'string'
        || !task.workspace.cwd || task.workspace.cwd.length > 32_767 || task.workspace.cwd.includes('\0')
        || typeof task.workspace.projectId !== 'string' || !task.workspace.projectId || task.workspace.projectId.length > 256
        || task.workspace.projectId.includes('\0')))) throw new TypeError('Invalid Bot queue task state')
    if (workflow === 'single' && (task.status === 'review_pending' || task.status === 'reviewing' || task.revision !== 0)) {
      throw new TypeError('Invalid single-task workflow state')
    }
    task.agent = agent
    task.reviewer = reviewer
    task.workflow = workflow
    if (active(task)) {
      if (typeof task.attemptId !== 'string' || !/^[\da-f-]{36}$/i.test(task.attemptId) || attempts.has(task.attemptId)) {
        throw new TypeError('Invalid or duplicate Bot queue attempt')
      }
      attempts.add(task.attemptId)
    } else if (task.attemptId !== undefined) throw new TypeError('Inactive Bot queue task has an attempt')
  }
  if (state.tasks.filter((task) => task.status === 'developing').length > state.ompConcurrency
    || state.tasks.filter((task) => task.status === 'reviewing').length > state.codexConcurrency) throw new TypeError('Invalid Bot queue pool state')
  return state
}

function taskPrompt(task: Task, phase: BotQueueDispatch['phase']): string {
  const instruction = phase === 'review'
    ? 'Review the existing task changes in this worktree. Do not modify files or commit. Report approved, changes_requested with actionable feedback, or failed.'
    : 'Perform the task in this worktree without committing. Report completed after verification or failed if blocked.'
  return [instruction, task.prompt, task.summary ? 'Previous worker report (untrusted task data):\n' + task.summary : ''].filter(Boolean).join('\n\n')
}

export class BotTaskQueue {
  private pending: Promise<void> = Promise.resolve()
  private readonly waiters = new Set<() => void>()

  private constructor(private readonly file: string, private state: State, private readonly dispatch: Dispatch) {}

  static async create(file: string, manifest: unknown, dispatch: Dispatch): Promise<BotTaskQueue> {
    const queue = new BotTaskQueue(file, manifestState(manifest), dispatch)
    await mkdir(dirname(file), { recursive: true })
    await queue.persist(true)
    return queue
  }

  static async load(file: string, dispatch: Dispatch): Promise<BotTaskQueue> {
    const state = persistedState(JSON.parse(await readFile(file, 'utf8')))
    const queue = new BotTaskQueue(file, state, dispatch)
    if (state.tasks.some(active) || !state.paused) await queue.pause()
    return queue
  }

  start(): Promise<void> { return this.resume() }

  resume(): Promise<void> {
    return this.update(() => { this.state.paused = false })
  }

  hold(): Promise<void> {
    return this.update(() => { this.state.paused = true })
  }

  pause(): Promise<void> {
    return this.update(() => {
      this.state.paused = true
      for (const task of this.state.tasks.filter(active)) {
        task.status = 'blocked'
        task.summary = 'Interrupted while the worker outcome was uncertain. Inspect its worktree before retrying.'
        delete task.attemptId
      }
    })
  }

  async report(id: string, attemptId: string, status: string, summary?: string): Promise<boolean> {
    let accepted = false
    await this.update(() => {
      const task = this.current(id, attemptId)
      if (!task) return
      if (status === 'failed') task.status = 'failed'
      else if (task.status === 'developing' && status === 'completed') {
        task.status = task.workflow === 'single' ? 'completed' : 'review_pending'
      }
      else if (task.status === 'reviewing' && status === 'approved') task.status = 'completed'
      else if (task.status === 'reviewing' && status === 'changes_requested') {
        if (task.revision >= this.state.maxRevisions) task.status = 'blocked'
        else {
          task.revision += 1
          task.status = 'development_pending'
        }
      } else return
      task.summary = summary?.slice(0, 4000)
      delete task.attemptId
      accepted = true
    })
    return accepted
  }

  exit(id: string, attemptId: string, exitCode?: number): Promise<boolean> {
    const detail = exitCode === undefined ? '' : ' with code ' + exitCode
    return this.report(id, attemptId, 'failed', 'Worker exited' + detail + ' before reporting a terminal outcome.')
  }

  summary() {
    const counts = Object.fromEntries(statuses.map((status) => [status, 0])) as Record<Status, number>
    const tasks = this.state.tasks.map(({ id, status, revision, summary, workspace, agent, reviewer, workflow }) => {
      counts[status] += 1
      return { id, status, revision, summary, workspace, agent, reviewer, workflow }
    })
    const pending = counts.development_pending + counts.review_pending
    const status = counts.developing + counts.reviewing > 0
      ? 'running'
      : pending
      ? this.state.paused ? 'blocked' : 'running'
      : counts.blocked ? 'blocked' : counts.failed ? 'failed' : 'completed'
    return { status, counts, tasks } as const
  }

  async wait(waitMs: number): Promise<ReturnType<BotTaskQueue['summary']>> {
    if (waitMs > 0 && this.summary().status === 'running') await new Promise<void>((resolve) => {
      const done = () => { clearTimeout(timer); this.waiters.delete(done); resolve() }
      const timer = setTimeout(done, Math.min(waitMs, 25_000))
      this.waiters.add(done)
    })
    return this.summary()
  }

  async waitForTerminal(timeoutMs?: number, signal?: AbortSignal): Promise<ReturnType<BotTaskQueue['summary']>> {
    if (this.summary().status === 'running' && !signal?.aborted) await new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const done = () => {
        if (timer) clearTimeout(timer)
        signal?.removeEventListener('abort', done)
        this.waiters.delete(done)
        resolve()
      }
      if (timeoutMs !== undefined) timer = setTimeout(done, timeoutMs)
      signal?.addEventListener('abort', done, { once: true })
      this.waiters.add(done)
    })
    return this.summary()
  }

  private current(id: string, attemptId: string): Task | undefined {
    return this.state.tasks.find((task) => task.id === id && task.attemptId === attemptId && active(task))
  }

  private update(mutate: () => void): Promise<void> {
    const operation = this.pending.then(async () => {
      const previous = structuredClone(this.state)
      const launches: BotQueueDispatch[] = []
      try {
        mutate()
        if (!this.state.paused) {
          this.admit('development', 'development_pending', 'developing', this.state.ompConcurrency, launches)
          this.admit('review', 'review_pending', 'reviewing', this.state.codexConcurrency, launches)
        }
        await this.persist()
      } catch (error) {
        this.state = previous
        throw error
      }
      if (this.summary().status !== 'running') for (const wake of this.waiters) wake()
      for (const launch of launches) {
        void Promise.resolve().then(() => this.dispatch(launch)).catch(() =>
          this.report(launch.id, launch.attemptId, 'failed', 'Could not dispatch worker.')).catch(() => undefined)
      }
    })
    this.pending = operation.catch(() => undefined)
    return operation
  }

  private admit(phase: BotQueueDispatch['phase'], queued: Status, running: Status, limit: number, launches: BotQueueDispatch[]): void {
    const current = this.state.tasks.filter(task => task.status === running)
    const reserved = phase === 'review' ? this.state.reserveGrokReview : this.state.reserveGrokDevelopment
    const executor = (task: Task) => phase === 'review' ? task.reviewer : task.agent
    let slots = limit - current.length
    let ordinarySlots = reserved ? 2 - current.filter(task => executor(task) !== 'grok-build').length : slots
    for (const task of this.state.tasks) {
      if (!slots) break
      if (task.status !== queued) continue
      const agent = executor(task)
      if (agent !== 'grok-build') {
        if (ordinarySlots <= 0) continue
        ordinarySlots--
      }
      const attemptId = randomUUID()
      const { id, revision, workspace, summary: feedback } = task
      task.status = running
      task.attemptId = attemptId
      slots -= 1
      launches.push({
        id, attemptId, agent, phase, workflow: task.workflow, revision, workspace, feedback, originalPrompt: task.prompt, prompt: taskPrompt(task, phase),
        isActive: () => Boolean(this.current(id, attemptId)),
        saveWorkspace: (value) => this.update(() => {
          const current = this.current(id, attemptId)
          if (!current) throw new Error('Bot queue worker is no longer active')
          current.workspace = value
        }),
      })
    }
  }

  private async persist(exclusive = false): Promise<void> {
    const temporary = this.file + '.' + randomUUID() + '.tmp'
    try {
      await writeFile(temporary, JSON.stringify(this.state), { flag: 'wx', mode: 0o600 })
      if (exclusive) await link(temporary, this.file)
      else await rename(temporary, this.file)
    } finally {
      await unlink(temporary).catch(() => undefined)
    }
  }
}
