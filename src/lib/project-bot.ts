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
