import { createHash } from 'node:crypto'
import { resolve } from 'node:path'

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
