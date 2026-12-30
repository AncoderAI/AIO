import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import type { BotRecoveryResult, HeadlessJob } from '../../../src/types/api'
import { botConversationOwnerId, projectBotConversationId } from '../bot-conversation'
import type { NamedBotTaskService } from '../named-bot-tasks'
import type { ProjectActivity } from '../project-activity'
import { projectTaskOwner } from './agent-access'
import { isHeadlessProvider as validProvider } from '../../../src/types/api'
import { writeProjectState } from './state'
import { isProjectSessionId } from './commands'
import { projectBotOverview, projectReceiptGroups } from '../../../src/lib/project-bot'

declare const AIO_PROJECT_OVERVIEW_SKILL: string

function acceptanceKey(owner: string, row: BotRecoveryResult) {
  return taskReceiptId(owner, JSON.stringify([row.source, row.id, row.generation]))
}

export function overviewPage(rows: BotRecoveryResult[], offset: number, limit: number, expectedSnapshot?: string) {
  if (typeof AIO_PROJECT_OVERVIEW_SKILL !== 'string' || !AIO_PROJECT_OVERVIEW_SKILL.trim()) {
    throw new Error('Project overview Skill is unavailable')
  }
  const { items, counts } = projectBotOverview(rows)
  const snapshot = createHash('sha256').update(JSON.stringify(items.map(({ latest }) => latest))).digest('hex')
  if ((offset > 0 || expectedSnapshot !== undefined) && expectedSnapshot !== snapshot) {
    throw new TypeError('Missing or stale project-overview snapshot. Restart from the first page.')
  }
  return {
    instructions: AIO_PROJECT_OVERVIEW_SKILL, counts, total: counts.total, snapshot,
    rows: items.slice(offset, offset + limit).map(({ latest, status }) => ({
      ...latest, group: status, result: latest.result?.slice(-512), error: latest.error?.slice(0, 400),
    })),
    ...(offset + limit < items.length ? { nextOffset: offset + limit } : {}),
  }
}

export function taskReceiptId(owner: string, task: string) {
  return createHash('sha256').update(owner).update('\0').update(task).digest('hex')
}

function coordinator(projectId: string, cwd: string) {
  return botConversationOwnerId(projectId, cwd, projectBotConversationId(projectId))
}

export function projectIdForTaskOwner(ownerId: string,
  projects: readonly { id: string; primaryFolder: string; harness?: string }[]) {
  if (!ownerId.startsWith('project:')) return
  return projects.find(({ id, primaryFolder, harness }) => harness === 'omp' && primaryFolder &&
    projectTaskOwner(id, primaryFolder, coordinator(id, primaryFolder)) === ownerId)?.id
}

type Receipt = {
  owner: string
  grant: string
  row: BotRecoveryResult & { cwd: string; source: 'bot' }
  truncated: boolean
}

const maxFinished = 256
type Owns = (cwd: string, grant?: string) => Promise<boolean>

function validReceipt(item: Receipt) {
  const row = item?.row
  return typeof item?.owner === 'string' && /^[a-f0-9]{64}$/.test(item.owner)
    && typeof item.grant === 'string' && item.grant && typeof item.truncated === 'boolean'
    && row?.source === 'bot' && typeof row.id === 'string' && /^job:[\w.:-]+$/.test(row.id)
    && typeof row.cwd === 'string' && isAbsolute(row.cwd) && typeof row.task === 'string'
    && (row.sessionId === undefined || isProjectSessionId(row.sessionId))
    && (row.decisionReason === undefined || (typeof row.decisionReason === 'string' && row.decisionReason.length <= 512))
    && row.accepted === undefined
    && validProvider(row.agent) && row.generation === 1 && typeof row.canContinue === 'boolean'
    && ['idle', 'completed', 'failed', 'interrupted'].includes(row.status)
    && typeof row.updatedAt === 'string' && Number.isFinite(Date.parse(row.updatedAt))
    && (row.result === undefined || (typeof row.result === 'string' && row.result.length <= 4096))
    && (row.error === undefined || (typeof row.error === 'string' && row.error.length <= 400))
}

export class ProjectResults {
  private readonly running = new Map<string, Receipt>()
  private readonly finished = new Map<string, Receipt>()
  private accepted = new Set<string>()
  private statePath?: string
  private restoreFailed = false
  private writes = Promise.resolve()

  constructor(private readonly journal: ProjectActivity, private readonly notify: () => void,
    private readonly report: (error: unknown) => void = console.error) {}

  async restore(path: string) {
    try {
      await this.load(path)
      this.statePath = path
      this.restoreFailed = false
    } catch (error) {
      // Preserve the unreadable file. Other workbench features can still start.
      this.restoreFailed = true
      this.report(error)
    }
  }

  private async load(path: string) {
    const text = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (text !== undefined) {
      const state = JSON.parse(text)
      if (state?.version !== 1 || !Array.isArray(state.receipts) || state.receipts.length > maxFinished
        || !state.receipts.every(validReceipt)) throw new Error('Invalid Project Bot receipts')
      if (state.accepted !== undefined && (!Array.isArray(state.accepted)
        || !state.accepted.every((key: unknown) => typeof key === 'string' && /^[a-f0-9]{64}$/.test(key)))) {
        throw new Error('Invalid Project Bot acceptance records')
      }
      this.accepted = new Set(state.accepted)
      for (const item of state.receipts) this.finished.set(item.row.id.slice(4), item)
    }
  }

  flush() { return this.writes }

  bind(projectId: string, cwd: string, task: string, job: HeadlessJob, decisionReason?: string) {
    if (this.running.has(job.id) || this.finished.has(job.id)) return
    this.capture(coordinator(projectId, cwd), task, job, decisionReason)
    // The initial job event may already have been consumed before admission returned.
    this.journal.record(projectId, 'bot', job.id, job.status, 'bound')
    this.notify()
  }

  changed(job: HeadlessJob) {
    const receipt = this.running.get(job.id)
    if (!receipt || job.status === 'running') return
    this.capture(receipt.owner, receipt.row.task, job, receipt.row.decisionReason, receipt.row.sessionId)
    this.notify()
  }

  private capture(owner: string, task: string, job: HeadlessJob, decisionReason?: string, sessionId?: string) {
    if (job.role !== 'bot' || !job.cwd || !job.projectId) return
    const running = job.status === 'running'
    const item: Receipt = {
      owner, grant: job.projectId, truncated: job.text.length > 4096 || Boolean(job.textStartOffset),
      row: {
        id: 'job:' + job.id, task, source: 'bot', cwd: job.cwd, agent: job.pluginId,
        ...(decisionReason ? { decisionReason } : {}),
        ...(sessionId ? { sessionId } : isProjectSessionId(task) && !decisionReason ? { sessionId: task } : {}),
        status: job.status === 'cancelled' ? 'interrupted' : job.status,
        generation: 1, updatedAt: new Date(job.completedAt ?? job.startedAt ?? 0).toISOString(),
        result: running ? undefined : job.text.slice(-4096), error: job.error?.slice(0, 400),
        canContinue: Boolean(job.resume) && !running,
      },
    }
    if (running) {
      this.running.set(job.id, item)
      return
    }
    this.running.delete(job.id)
    this.finished.set(job.id, item)
    if (this.finished.size > maxFinished) this.finished.delete(this.finished.keys().next().value!)
    this.saveReceipts()
  }

  private saveReceipts() {
    const path = this.statePath
    if (path) {
      this.writes = this.writes.catch(() => undefined).then(() =>
        writeProjectState(path, { version: 1, receipts: [...this.finished.values()], accepted: [...this.accepted] }))
      void this.writes.catch(this.report)
    }
  }

  linkSession(projectId: string, jobId: string, sessionId: string) {
    const receipt = this.running.get(jobId) ?? this.finished.get(jobId)
    if (!receipt || !isProjectSessionId(sessionId)) return
    receipt.row.sessionId = sessionId
    this.journal.record(projectId, 'bot', jobId, receipt.row.status, 'linked')
    this.notify()
    if (this.finished.has(jobId)) this.saveReceipts()
  }

  async accept(projectId: string, cwd: string, data: Record<string, unknown>,
    named: Pick<NamedBotTaskService, 'listResults'>, owns: Owns) {
    const path = this.statePath
    if (!path) throw new Error('Project acceptance storage is unavailable')
    if (Object.keys(data).some(key => key !== 'id' && key !== 'generation')) throw new TypeError('Unexpected acceptance field')
    const { rows } = await this.read(projectId, cwd, 0, named, owns)
    const row = projectReceiptGroups(rows).find(({ latest }) =>
      latest.id === data.id && latest.generation === data.generation)?.latest
    if (!row || row.unconfirmed || (row.status !== 'completed' && row.status !== 'idle')) {
      throw new TypeError('Expected a current, confirmed project result')
    }
    const owner = coordinator(projectId, cwd)
    const key = acceptanceKey(owner, row)
    this.writes = this.writes.catch(() => undefined).then(async () => {
      const accepted = new Set(this.accepted).add(key)
      await writeProjectState(path, { version: 1, receipts: [...this.finished.values()], accepted: [...accepted] })
      this.accepted = accepted
    })
    await this.writes
    const bot = row.source === 'bot'
    this.journal.record(projectId, bot ? 'bot' : 'task',
      bot ? row.id.slice(4) : taskReceiptId(projectTaskOwner(projectId, cwd, owner), row.task), 'accepted', String(row.generation))
    this.notify()
    return { id: row.id, generation: row.generation, accepted: true }
  }

  async usageSessions(projectId: string, cwd: string, named: Pick<NamedBotTaskService, 'usageSessions'>) {
    return named.usageSessions(projectTaskOwner(projectId, cwd, coordinator(projectId, cwd)))
  }

  async receipts(projectId: string, cwd: string, owns: Owns) {
    if (this.restoreFailed) throw new Error('Project Bot receipt history could not be restored')
    const owner = coordinator(projectId, cwd)
    // Snapshot before the first asynchronous grant check. Reads never prune other projects.
    const items = [...this.finished.values(), ...this.running.values()].filter(item => item.owner === owner)
    const allowed = await Promise.all(items.map(item => owns(item.row.cwd, item.grant)))
    return items.filter((_, index) => allowed[index])
  }

  taskChanged(task: { ownerId: string; projectId?: string; closed?: boolean; task: string; status: string; generation: number; updatedAt: string },
    coordinatorId: string | undefined) {
    if (coordinatorId && task.ownerId.startsWith('project:')) {
      this.journal.record(coordinatorId, 'task', taskReceiptId(task.ownerId, task.task), task.status,
        task.generation + ':' + task.updatedAt + (task.closed ? ':closed' : ''))
    }
    this.notify()
  }

  async read(projectId: string, cwd: string, since: number,
    named: Pick<NamedBotTaskService, 'listResults'>, owns: Owns) {
    const owner = coordinator(projectId, cwd)
    const taskOwner = projectTaskOwner(projectId, cwd, owner)
    const { cursor, reset, changes } = this.journal.changes(projectId, since)
    const refresh = !since || reset
    const ids = new Set(changes.map(change => change.id))
    const rows: BotRecoveryResult[] = (await this.receipts(projectId, cwd, owns)).map(item => item.row)
    const tasks = await named.listResults(taskOwner, true)
    const replaced = new Set<string>()
    for (const row of tasks) {
      if (!row.replaces) continue
      replaced.add(row.replaces)
      // The predecessor's actions change even though its outcome is unchanged.
      if (ids.has(taskReceiptId(taskOwner, row.task))) ids.add(taskReceiptId(taskOwner, row.replaces))
    }
    for (const row of tasks) {
      rows.push(row.canContinue && replaced.has(row.task) ? { ...row, canContinue: false } : row)
    }
    for (const [index, row] of rows.entries()) {
      if (this.accepted.has(acceptanceKey(owner, row))) rows[index] = { ...row, accepted: true }
    }
    const activeIds = rows.map(row => row.id)
    return {
      cursor, reset: refresh, activeIds,
      rows: refresh ? rows : rows.filter(row => ids.has(row.source === 'bot' ? row.id.slice(4) : taskReceiptId(taskOwner, row.task))),
    }
  }
}
