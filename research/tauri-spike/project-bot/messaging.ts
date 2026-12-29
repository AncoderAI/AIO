import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { writeProjectState } from './lifecycle'
import { metadata, runSkill, withRegistryLock } from './tools'

type Grant = { id: string; from: string; to: string; status: string; body: string }
type Message = { id: string; grantId: string; from: string; to: string; body: string; replyId: string | null; reply?: string }
const unavailable = () => new Error('message_unavailable')
let writing = Promise.resolve()

// Only a host-approved, exact user message can open a thread. No forwarded Bot content.
export function projectMessage(root: string, projectId: string, cwd: string, data: Record<string, unknown>,
  signal: AbortSignal, authorize: () => Promise<void>) {
  const path = join(root, 'project-bot', 'messages.json')
  const operation = writing.then(() => withRegistryLock(path, async () => {
    await authorize()
    signal.throwIfAborted()
    const { action, grantId, requestId, reply } = data
    const grants = async (): Promise<Grant[]> => {
      const values: Grant[] = await metadata(join(root, 'project-bot', 'message-grants.json')) ?? []
      if (!Array.isArray(values) || new Set(values.map(g => g.id)).size !== values.length) throw unavailable()
      return values.filter(g => g.status === 'active' && g.from !== g.to && typeof g.body === 'string'
        && g.body.trim() && g.body.length <= 4096)
    }
    const active = await grants()
    const rows: Message[] = await metadata(path) ?? []
    const matches = (g: Grant, m: Message) => g.id === m.grantId && g.from === m.from && g.to === m.to && g.body === m.body
    if (action === 'inbox') {
      return rows.filter(m => m.to === projectId && active.some(g => matches(g, m)))
        .map(({ id, from, body, replyId }) => ({ requestId: id, from, body, replyId }))
    }
    const send = action === 'send'
    const row = rows.find(m => send ? m.grantId === grantId : m.id === requestId)
    const grant = active.find(g => send ? g.id === grantId && g.from === projectId : row && matches(g, row))
    if (!grant || (row && !matches(grant, row))) throw unavailable()
    if (send && row) return { requestId: row.id, replayed: true }
    const binding = { id: grant.id, from: grant.from, to: grant.to, status: grant.status,
      mode: 'once', used: !!row, ...(row ? { requestId: row.id } : {}) }
    const request = row && { id: row.id, grantId: row.grantId, from: row.from, to: row.to,
      kind: 'request', status: 'delivered', replyId: row.replyId }
    await runSkill('messaging', { action, projectId, grant: binding,
      ...(send ? { origin: 'user', targetProjectId: grant.to } : { requestId, request }) }, cwd, signal)
    await authorize()
    if (!(await grants()).some(g => g.id === grant.id && g.from === grant.from && g.to === grant.to && g.body === grant.body)) {
      throw unavailable()
    }
    signal.throwIfAborted()
    if (action === 'read' && row) return { requestId, replyId: row.replyId, reply: row.reply }
    if (send) {
      const id = randomUUID()
      rows.push({ id, from: grant.from, to: grant.to, body: grant.body, grantId: grant.id, replyId: null })
      await writeProjectState(path, rows)
      return { requestId: id }
    }
    if (action !== 'reply' || !row || typeof reply !== 'string' || !reply.trim() || reply.length > 4096) throw unavailable()
    row.replyId = randomUUID()
    row.reply = reply
    await writeProjectState(path, rows)
    return { requestId, replyId: row.replyId }
  }))
  writing = operation.then(() => undefined, () => undefined)
  return operation
}
