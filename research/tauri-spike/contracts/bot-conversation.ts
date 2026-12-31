import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { requireId } from '../../../electron/main/validation'

export const PROJECT_BOT_PREFIX = 'project-bot-'

export function projectBotConversationId(projectId: string): string {
  return PROJECT_BOT_PREFIX + projectId
}

export function parseBotConversationId(value: unknown): string | undefined {
  if (value === undefined) return undefined
  const id = requireId(value, 'Bot conversation id')
  if (id.startsWith(PROJECT_BOT_PREFIX) && id !== value) throw new TypeError('Invalid Project Bot identity')
  return id
}

/** Scopes a renderer-visible conversation identifier to one authorized workspace. */
export function botConversationOwnerId(projectId: string, cwd: string, conversationId: string): string {
  return createHash('sha256')
    .update(projectId)
    .update('\0')
    .update(resolve(cwd))
    .update('\0')
    .update(conversationId)
    .digest('hex')
}
