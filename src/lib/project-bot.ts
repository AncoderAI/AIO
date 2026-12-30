import type { BotRecoveryResult } from '../types/api'

export function projectBotConversationId(ownerProjectId: string): string {
  return `project-bot-${ownerProjectId}`
}

export function isProjectBot(
  session: { role?: 'bot'; botConversationId?: string },
  ownerProjectId: string,
): boolean {
  return session.role === 'bot' && session.botConversationId === projectBotConversationId(ownerProjectId)
}

export function mergeBotResult(rows: Map<string, BotRecoveryResult>, row: BotRecoveryResult) {
  const key = JSON.stringify([row.source ?? 'agent', row.id, row.generation])
  const previous = rows.get(key)
  if (previous && (previous.updatedAt > row.updatedAt ||
    (previous.status !== 'running' && row.status === 'running'))) return
  rows.set(key, row)
}

export function projectBotResultRows(rows: readonly BotRecoveryResult[]): BotRecoveryResult[] {
  const unique = new Map<string, BotRecoveryResult>()
  for (const row of rows) mergeBotResult(unique, row)
  return [...unique.values()].sort((left, right) => left.updatedAt.localeCompare(right.updatedAt)
    || left.task.localeCompare(right.task) || left.generation - right.generation)
}

export type ProjectBotOverviewStatus = 'resolved' | 'review' | 'running' | 'idle' | 'attention'

export interface ProjectBotOverviewItem {
  key: string
  task: string
  status: ProjectBotOverviewStatus
  rows: BotRecoveryResult[]
  latest: BotRecoveryResult
  sources: Array<'bot' | 'agent'>
  canContinue: boolean
  approvalId?: string
}

export interface ProjectBotOverview {
  items: ProjectBotOverviewItem[]
  counts: Record<ProjectBotOverviewStatus, number> & { total: number }
}

function normalizedTask(task: string): string {
  return task.trim().replace(/\s+/g, ' ')
}

function workItemKey(row: BotRecoveryResult): string {
  const task = normalizedTask(row.task)
  if (row.source === 'bot' && row.sessionId) return JSON.stringify(['bot', row.sessionId])
  if (task) return JSON.stringify([row.source ?? 'agent', task])
  return JSON.stringify([row.source ?? 'agent', row.id])
}

function overviewStatus(row: BotRecoveryResult): ProjectBotOverviewStatus {
  if (row.approvalId || row.unconfirmed || row.status === 'failed' || row.status === 'interrupted') return 'attention'
  if (row.status === 'running') return 'running'
  if (row.accepted) return 'resolved'
  if (row.status === 'idle') return 'idle'
  return 'review'
}

/** Select the current generation before presentation sorting or acceptance checks. */
export function projectReceiptGroups(rows: readonly BotRecoveryResult[]) {
  const unique = new Map<string, BotRecoveryResult>()
  for (const row of rows) mergeBotResult(unique, row)
  const groups = new Map<string, BotRecoveryResult[]>()
  for (const row of unique.values()) {
    const key = workItemKey(row)
    groups.set(key, [...(groups.get(key) ?? []), row])
  }
  return [...groups].map(([key, grouped]) => {
    const sorted = grouped.sort((left, right) => left.generation - right.generation
      || left.updatedAt.localeCompare(right.updatedAt) || left.id.localeCompare(right.id))
    const latest = sorted.at(-1)!
    return { key, rows: sorted, latest }
  })
}

/** Groups receipt generations into exact work items for both the UI and host CLI. */
export function projectBotOverview(rows: readonly BotRecoveryResult[]): ProjectBotOverview {
  const items = projectReceiptGroups(rows).map(({ key, rows: sorted, latest }): ProjectBotOverviewItem => {
    return {
      key,
      task: latest.task,
      status: overviewStatus(latest),
      rows: sorted,
      latest,
      sources: [...new Set(sorted.map(({ source }) => source ?? 'agent'))],
      canContinue: latest.canContinue,
      approvalId: latest.approvalId,
    }
  }).sort((left, right) => {
    const priority: Record<ProjectBotOverviewStatus, number> = { attention: 0, running: 1, idle: 2, review: 3, resolved: 4 }
    return priority[left.status] - priority[right.status]
      || right.latest.updatedAt.localeCompare(left.latest.updatedAt)
      || left.task.localeCompare(right.task)
  })
  const counts = { total: items.length, resolved: 0, review: 0, running: 0, idle: 0, attention: 0 }
  for (const item of items) counts[item.status]++
  return { items, counts }
}
