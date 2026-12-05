import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute } from 'node:path'

import type { TerminalAgent } from '../../src/types/api'
import { isRecord } from '../../electron/main/validation'
import { assertNamedBotWorkspace, type NamedBotWorkspaceIdentity } from './named-bot-workspace'

export type NamedBotTaskAgent = Extract<TerminalAgent, 'omp' | 'claude' | 'codex'> | 'grok-build'
export type NamedBotTaskStatus = 'running' | 'idle' | 'failed'
export class NamedBotTaskConflict extends Error {}

export interface NamedBotTaskSummary {
  task: string
  agent: NamedBotTaskAgent
  cwd: string
  projectId?: string
  model?: string
  status: NamedBotTaskStatus
  generation: number
  createdAt: string
  updatedAt: string
  lastResult?: string
  error?: string
}

interface StoredNamedBotTask extends NamedBotTaskSummary {
  ownerId: string
  resume?: string
  workspace?: NamedBotWorkspaceIdentity
}

interface NamedBotTaskState { version: 1; tasks: StoredNamedBotTask[] }

export interface NamedBotTaskRun {
  agent: NamedBotTaskAgent
  cwd: string
  projectId?: string
  prompt: string
  model?: string
  resume?: string
  environment: Record<string, string>
  signal: AbortSignal
  onResume(resume: string): void
}

export interface NamedBotTaskResult { text: string; resume: string }
export type NamedBotTaskRunner = (turn: NamedBotTaskRun) => Promise<NamedBotTaskResult>
export type NamedBotWorkspaceResolver = (cwd: string, projectId?: string) => Promise<NamedBotWorkspaceIdentity>

export interface StartNamedBotTaskInput {
  task: string
  agent: NamedBotTaskAgent
  prompt: string
  model?: string
  environment: Record<string, string>
  trustedEnvironment?: Record<string, string>
  onSettled?(): void | Promise<void>
}

export interface ContinueNamedBotTaskOptions {
  environment?: Record<string, string>
  trustedEnvironment?: Record<string, string>
  onSettled?(): void | Promise<void>
}

const TASK_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const MAX_RESULT_BYTES = 1024 * 1024
const MAX_WAIT_MS = 24 * 60 * 60_000

function limitedResult(text: string): string {
  if (Buffer.byteLength(text) <= MAX_RESULT_BYTES) return text
  return Buffer.from(text).subarray(0, MAX_RESULT_BYTES).toString('utf8').replace(/\uFFFD$/, '')
}

function parseTask(value: unknown): StoredNamedBotTask | undefined {
  if (!isRecord(value)
    || typeof value.ownerId !== 'string' || !value.ownerId
    || typeof value.task !== 'string' || !TASK_PATTERN.test(value.task)
    || (value.agent !== 'omp' && value.agent !== 'claude' && value.agent !== 'codex' && value.agent !== 'grok-build')
    || typeof value.cwd !== 'string' || !isAbsolute(value.cwd)
    || (value.projectId !== undefined && typeof value.projectId !== 'string')
    || (value.model !== undefined && typeof value.model !== 'string')
    || (value.resume !== undefined && typeof value.resume !== 'string')
    || (value.status !== 'running' && value.status !== 'idle' && value.status !== 'failed')
    || typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt))
    || typeof value.updatedAt !== 'string' || !Number.isFinite(Date.parse(value.updatedAt))) return undefined
  const workspace = parseWorkspace(value.workspace)
  if (value.workspace !== undefined && !workspace) return undefined
  return {
    ownerId: value.ownerId, task: value.task, agent: value.agent, cwd: value.cwd,
    projectId: value.projectId, model: value.model, resume: value.resume,
    status: value.status === 'running' ? 'failed' : value.status,
    generation: typeof value.generation === 'number' && Number.isSafeInteger(value.generation) && value.generation >= 0 ? value.generation : 0,
    createdAt: value.createdAt, updatedAt: value.updatedAt,
    lastResult: typeof value.lastResult === 'string' ? value.lastResult : undefined,
    error: value.status === 'running' ? 'AIO stopped while this task was running' : typeof value.error === 'string' ? value.error : undefined,
    workspace,
  }
}

function parseWorkspace(value: unknown): NamedBotWorkspaceIdentity | undefined {
  if (!isRecord(value) || value.version !== 1 || (value.kind !== 'directory' && value.kind !== 'git')
    || typeof value.realPath !== 'string' || !isAbsolute(value.realPath)
    || typeof value.device !== 'string' || typeof value.inode !== 'string'
    || typeof value.birthtimeMs !== 'number' || !Number.isFinite(value.birthtimeMs)) return undefined
  const git = value.git
  if (value.kind === 'git' && (!isRecord(git)
    || typeof git.root !== 'string' || !isAbsolute(git.root)
    || typeof git.gitDir !== 'string' || !isAbsolute(git.gitDir)
    || typeof git.commonDir !== 'string' || !isAbsolute(git.commonDir)
    || ((typeof git.branch !== 'string' || !git.branch) && (typeof git.detachedHead !== 'string' || !/^[0-9a-f]{40,64}$/i.test(git.detachedHead))))) return undefined
  const managed = value.managed
  if (managed !== undefined && (!isRecord(managed)
    || typeof managed.id !== 'string' || !managed.id
    || typeof managed.ownerProjectId !== 'string' || !managed.ownerProjectId
    || typeof managed.projectId !== 'string' || !managed.projectId
    || typeof managed.cwd !== 'string' || !isAbsolute(managed.cwd))) return undefined
  return {
    version: 1, kind: value.kind, realPath: value.realPath,
    device: value.device, inode: value.inode, birthtimeMs: value.birthtimeMs,
    ...(value.kind === 'git' ? { git: {
      root: (git as Record<string, unknown>).root as string,
      gitDir: (git as Record<string, unknown>).gitDir as string,
      commonDir: (git as Record<string, unknown>).commonDir as string,
      ...((git as Record<string, unknown>).branch ? { branch: (git as Record<string, unknown>).branch as string }
        : { detachedHead: (git as Record<string, unknown>).detachedHead as string }),
    } } : {}),
    ...(isRecord(managed) ? { managed: {
      id: managed.id as string, ownerProjectId: managed.ownerProjectId as string,
      projectId: managed.projectId as string, cwd: managed.cwd as string,
    } } : {}),
  }
}

function summary(task: StoredNamedBotTask): NamedBotTaskSummary {
  const { ownerId: _ownerId, resume: _resume, workspace: _workspace, ...visible } = task
  return { ...visible }
}

export class NamedBotTaskService {
  private state: NamedBotTaskState = { version: 1, tasks: [] }
  private loaded?: Promise<void>
  private writes = Promise.resolve()
  private readonly active = new Map<string, AbortController>()
  private readonly waiters = new Map<string, Set<() => void>>()
  private readonly admissions = new Map<Promise<void>, () => string | undefined>()
  private readonly turns = new Map<Promise<NamedBotTaskSummary>, string | undefined>()

  constructor(
    private readonly statePath: string,
    private readonly runners: Record<NamedBotTaskAgent, NamedBotTaskRunner>,
    private readonly resolveWorkspace?: NamedBotWorkspaceResolver,
  ) {}

  async list(ownerId: string): Promise<NamedBotTaskSummary[]> {
    await this.load()
    const tasks = this.state.tasks.filter((task) => task.ownerId === ownerId).map(summary)
    if (tasks.length) await this.writes
    return tasks
  }

  async get(ownerId: string, taskName: string): Promise<NamedBotTaskSummary | undefined> {
    await this.load()
    const task = this.find(ownerId, taskName)
    const result = task ? summary(task) : undefined
    if (result) await this.writes
    return result
  }

  async wait(ownerId: string, taskName: string, generation: number, waitMs: number, signal?: AbortSignal): Promise<NamedBotTaskSummary | undefined> {
    await this.load()
    if (!Number.isSafeInteger(generation) || generation < 1) throw new TypeError('Named Bot task generation is invalid')
    if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > MAX_WAIT_MS) throw new TypeError('Named Bot task wait is invalid')
    const task = this.find(ownerId, taskName)
    if (!task) return undefined
    if (task.generation !== generation) throw new NamedBotTaskConflict('Named Bot task changed while waiting for this turn')
    if (task.status !== 'running') return summary(task)
    const key = this.key(ownerId, taskName)
    await new Promise<void>((resolve) => {
      const waiters = this.waiters.get(key) ?? new Set<() => void>()
      this.waiters.set(key, waiters)
      let timer: ReturnType<typeof setTimeout> | undefined
      const done = () => {
        if (timer) clearTimeout(timer)
        signal?.removeEventListener('abort', done)
        waiters.delete(done)
        if (!waiters.size) this.waiters.delete(key)
        resolve()
      }
      waiters.add(done)
      if (waitMs > 0) timer = setTimeout(done, waitMs)
      signal?.addEventListener('abort', done, { once: true })
      if (signal?.aborted || task.status !== 'running' || task.generation !== generation) done()
    })
    signal?.throwIfAborted()
    if (task.generation !== generation) throw new NamedBotTaskConflict('Named Bot task changed while waiting for this turn')
    return summary(task)
  }

  start(ownerId: string, cwd: string, projectId: string | undefined, input: StartNamedBotTaskInput): Promise<NamedBotTaskSummary> {
    const operation = this.startInternal(ownerId, cwd, projectId, input)
    return this.trackAdmission(operation.catch(async (error) => {
      await input.onSettled?.()
      throw error
    }), () => projectId)
  }

  private async startInternal(ownerId: string, cwd: string, projectId: string | undefined, input: StartNamedBotTaskInput): Promise<NamedBotTaskSummary> {
    await this.load()
    this.validateOwner(ownerId, cwd)
    if (!TASK_PATTERN.test(input.task)) throw new TypeError('Task name must contain only letters, digits, underscores, or hyphens')
    if (!input.prompt.trim()) throw new TypeError('Task prompt must not be empty')
    if (this.find(ownerId, input.task)) throw new NamedBotTaskConflict('A named Bot task with this name already exists')
    const workspace = await this.resolveWorkspace?.(cwd, projectId)
    if (this.find(ownerId, input.task)) throw new NamedBotTaskConflict('A named Bot task with this name already exists')
    const now = new Date().toISOString()
    const task: StoredNamedBotTask = {
      ownerId, task: input.task, agent: input.agent, cwd, projectId, model: input.model,
      status: 'running', generation: 1, createdAt: now, updatedAt: now, workspace,
    }
    this.state.tasks.push(task)
    try { await this.persist() }
    catch (error) {
      this.state.tasks.splice(this.state.tasks.indexOf(task), 1)
      throw error
    }
    this.launch(task, input.prompt, input.environment, input.trustedEnvironment, input.onSettled)
    return summary(task)
  }

  continue(ownerId: string, taskName: string, prompt: string, options: ContinueNamedBotTaskOptions = {}): Promise<NamedBotTaskSummary> {
    const operation = this.continueInternal(ownerId, taskName, prompt, options)
    return this.trackAdmission(operation.catch(async (error) => {
      await options.onSettled?.()
      throw error
    }), () => this.find(ownerId, taskName)?.projectId)
  }

  private async continueInternal(ownerId: string, taskName: string, prompt: string, options: ContinueNamedBotTaskOptions): Promise<NamedBotTaskSummary> {
    await this.load()
    if (!prompt.trim()) throw new TypeError('Task prompt must not be empty')
    const task = this.find(ownerId, taskName)
    if (!task) throw new Error('Named Bot task was not found')
    this.assertAvailable(task, ownerId, taskName)
    if (!task.resume) throw new Error('This named Bot task has no saved continuation point')
    if (this.resolveWorkspace) {
      const currentWorkspace = await this.resolveWorkspace(task.cwd, task.projectId)
      if (task.workspace) await assertNamedBotWorkspace(task.workspace, currentWorkspace)
      task.workspace = currentWorkspace
    }
    this.assertAvailable(task, ownerId, taskName)
    const previousStatus = task.status
    const previousError = task.error
    const previousGeneration = task.generation
    const previousResult = task.lastResult
    task.status = 'running'
    task.generation += 1
    task.updatedAt = new Date().toISOString()
    delete task.error
    delete task.lastResult
    try { await this.persist() }
    catch (error) {
      task.status = previousStatus
      task.error = previousError
      task.generation = previousGeneration
      task.lastResult = previousResult
      throw error
    }
    this.launch(task, prompt, options.environment ?? {}, options.trustedEnvironment, options.onSettled)
    return summary(task)
  }

  async close(): Promise<void> {
    while (this.admissions.size || this.turns.size) {
      await Promise.allSettled(this.admissions.keys())
      for (const controller of this.active.values()) controller.abort()
      await Promise.allSettled([...this.turns.keys()])
    }
  }

  async waitForProject(projectId: string): Promise<void> {
    await this.load()
    while (true) {
      const admissions = [...this.admissions].filter(([, project]) => project() === projectId).map(([admission]) => admission)
      const turns = [...this.turns].filter(([, ownerProjectId]) => ownerProjectId === projectId).map(([turn]) => turn)
      if (!turns.length && !admissions.length) return
      await Promise.allSettled([...admissions, ...turns])
    }
  }

  private launch(task: StoredNamedBotTask, prompt: string, environment: Record<string, string>, trustedEnvironment?: Record<string, string>, onSettled?: () => void | Promise<void>): void {
    const turn = this.run(task, prompt, environment, trustedEnvironment, onSettled)
    this.turns.set(turn, task.projectId)
    void turn.finally(() => this.turns.delete(turn)).catch(() => undefined)
  }

  private trackAdmission<T>(operation: Promise<T>, project: () => string | undefined): Promise<T> {
    const admission = operation.then(() => undefined, () => undefined)
    this.admissions.set(admission, project)
    void admission.finally(() => this.admissions.delete(admission))
    return operation
  }

  private async run(task: StoredNamedBotTask, prompt: string, environment: Record<string, string>, trustedEnvironment?: Record<string, string>, onSettled?: () => void | Promise<void>): Promise<NamedBotTaskSummary> {
    const key = this.key(task.ownerId, task.task)
    const controller = new AbortController()
    this.active.set(key, controller)
    const checkpoint = (resume: string): void => {
      if (!resume || task.resume === resume) return
      if (task.resume) throw new Error('The Agent returned a different continuation point for this named Bot task')
      task.resume = resume
      task.updatedAt = new Date().toISOString()
      void this.persist().catch(() => undefined)
    }
    try {
      const isolatedEnvironment = Object.fromEntries(Object.entries(environment).filter(([name]) => !name.startsWith('AIO_BOT_')))
      if (trustedEnvironment) Object.assign(isolatedEnvironment, trustedEnvironment)
      const execution = this.runners[task.agent]({
        agent: task.agent, cwd: task.cwd, projectId: task.projectId, prompt, model: task.model,
        resume: task.resume, environment: isolatedEnvironment, signal: controller.signal, onResume: checkpoint,
      })
      const result = await execution
      controller.signal.throwIfAborted()
      if (task.resume && result.resume !== task.resume) throw new Error('The Agent returned a different continuation point for this named Bot task')
      task.resume = result.resume
      task.lastResult = limitedResult(result.text)
      task.status = 'idle'
      delete task.error
    } catch (error) {
      task.status = 'failed'
      task.error = (error instanceof Error ? error.message : String(error)).slice(0, 500)
    } finally {
      this.active.delete(key)
      task.updatedAt = new Date().toISOString()
      try { await this.persist() }
      finally {
        for (const wake of [...(this.waiters.get(key) ?? [])]) wake()
        await onSettled?.()
      }
    }
    return summary(task)
  }

  private find(ownerId: string, task: string): StoredNamedBotTask | undefined {
    return this.state.tasks.find((candidate) => candidate.ownerId === ownerId && candidate.task === task)
  }

  private assertAvailable(task: StoredNamedBotTask, ownerId: string, taskName: string): void {
    if (task.status === 'running' || this.active.has(this.key(ownerId, taskName))) {
      throw new NamedBotTaskConflict('A turn is already running for this named Bot task')
    }
  }

  private key(ownerId: string, task: string): string { return `${ownerId}\0${task}` }

  private validateOwner(ownerId: string, cwd: string): void {
    if (!ownerId) throw new TypeError('Bot conversation id must not be empty')
    if (!isAbsolute(cwd)) throw new TypeError('Project directory must be absolute')
  }

  private async load(): Promise<void> {
    this.loaded ??= readFile(this.statePath, 'utf8').then((text) => {
      const parsed: unknown = JSON.parse(text)
      if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.tasks)) throw new Error('Named Bot task state is invalid')
      const tasks = parsed.tasks.map(parseTask)
      if (tasks.some((task) => !task)) throw new Error('Named Bot task state contains an invalid record')
      this.state = { version: 1, tasks: tasks as StoredNamedBotTask[] }
    }, (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    await this.loaded
  }

  private async persist(): Promise<void> {
    const text = `${JSON.stringify(this.state, null, 2)}\n`
    this.writes = this.writes.catch(() => undefined).then(async () => {
      await mkdir(dirname(this.statePath), { recursive: true })
      const temporary = `${this.statePath}.${randomUUID()}.tmp`
      await writeFile(temporary, text, { encoding: 'utf8', mode: 0o600 })
      await rename(temporary, this.statePath)
    })
    await this.writes
  }
}
