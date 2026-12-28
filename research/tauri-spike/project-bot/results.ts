import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import type { BotRecoveryResult, HeadlessJob } from '../../../src/types/api'
import { botConversationOwnerId, projectBotConversationId } from '../bot-conversation'
import type { NamedBotTaskService } from '../named-bot-tasks'
import type { ProjectActivity } from '../project-activity'
import { projectTaskOwner } from './agent-access'
import { validProvider, writeProjectState } from './lifecycle'

export function taskReceiptId(owner: string, task: string) {
  return createHash('sha256').update(owner).update('\0').update(task).digest('hex')
}

function coordinator(projectId: string, cwd: string) {
  return botConversationOwnerId(projectId, cwd, projectBotConversationId(projectId))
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
    && validProvider(row.agent) && row.generation === 1 && typeof row.canContinue === 'boolean'
    && ['idle', 'completed', 'failed', 'interrupted'].includes(row.status)
    && typeof row.updatedAt === 'string' && Number.isFinite(Date.parse(row.updatedAt))
    && (row.result === undefined || (typeof row.result === 'string' && row.result.length <= 4096))
    && (row.error === undefined || (typeof row.error === 'string' && row.error.length <= 400))
}

export class ProjectResults {
  private readonly running = new Map<string, Receipt>()
  private readonly finished = new Map<string, Receipt>()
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
      for (const item of state.receipts) this.finished.set(item.row.id.slice(4), item)
    }
  }

  flush() { return this.writes }

  bind(projectId: string, cwd: string, task: string, job: HeadlessJob) {
    if (this.running.has(job.id) || this.finished.has(job.id)) return
    this.capture(coordinator(projectId, cwd), task, job)
    // The initial job event may already have been consumed before admission returned.
    this.journal.record(projectId, 'bot', job.id, job.status, 'bound')
    this.notify()
  }

  changed(job: HeadlessJob) {
    const receipt = this.running.get(job.id)
    if (!receipt || job.status === 'running') return
    this.capture(receipt.owner, receipt.row.task, job)
    this.notify()
  }

  private capture(owner: string, task: string, job: HeadlessJob) {
    if (job.role !== 'bot' || !job.cwd || !job.projectId) return
    const running = job.status === 'running'
    const item: Receipt = {
      owner, grant: job.projectId, truncated: job.text.length > 4096 || Boolean(job.textStartOffset),
      row: {
        id: 'job:' + job.id, task, source: 'bot', cwd: job.cwd, agent: job.pluginId,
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
    const path = this.statePath
    if (path) {
      this.writes = this.writes.catch(() => undefined).then(() =>
        writeProjectState(path, { version: 1, receipts: [...this.finished.values()] }))
      void this.writes.catch(this.report)
    }
  }

  async receipts(projectId: string, cwd: string, owns: Owns) {
    if (this.restoreFailed) throw new Error('Project Bot receipt history could not be restored')
    const owner = coordinator(projectId, cwd)
    // Snapshot before the first asynchronous grant check. Reads never prune other projects.
    const items = [...this.finished.values(), ...this.running.values()].filter(item => item.owner === owner)
    const allowed = await Promise.all(items.map(item => owns(item.row.cwd, item.grant)))
    return items.filter((_, index) => allowed[index])
  }

  taskChanged(task: { ownerId: string; projectId?: string; task: string; status: string; generation: number; updatedAt: string }) {
    if (task.projectId && task.ownerId.startsWith('project:')) {
      this.journal.record(task.projectId, 'task', taskReceiptId(task.ownerId, task.task), task.status,
        task.generation + ':' + task.updatedAt)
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
    rows.push(...await named.listResults(taskOwner, true))
    const activeIds = rows.map(row => row.id)
    return {
      cursor, reset: refresh, activeIds,
      rows: refresh ? rows : rows.filter(row => ids.has(row.source === 'bot' ? row.id.slice(4) : taskReceiptId(taskOwner, row.task))),
    }
  }
}
