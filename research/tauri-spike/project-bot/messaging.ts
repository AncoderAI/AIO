import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { writeProjectState } from './lifecycle'
import { metadata, runSkill, withRegistryLock } from './tools'

type Grant = { id: string; from: string; to: string; status: string; body: string }
type Message = { id: string; grantId: string; from: string; to: string; body: string; replyId: string | null; reply?: string }
const unavailable = () => new Error('message_unavailable')
const validId = (id: unknown): id is string => typeof id === 'string' && !!id && id.trim() === id
const validText = (text: unknown) => typeof text === 'string' && !!text.trim() && text.length <= 4096
const digest = (row: Message) => createHash('sha256').update(JSON.stringify([
  row.grantId, row.id, row.from, row.to, row.body, row.replyId, row.reply,
])).digest('hex')
type Consumption = { grantId: string; id: string; digest: string }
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
      if (!Array.isArray(values) || !values.every(g => g && validId(g.id))
        || new Set(values.map(g => g.id)).size !== values.length) throw unavailable()
      return values.filter(g => g.status === 'active' && validId(g.from) && validId(g.to)
        && g.from !== g.to && validText(g.body))
    }
    if (action === 'send' && (requestId !== undefined || reply !== undefined)) throw unavailable()
    const saved = await metadata(path)
    const rows: Message[] = saved === undefined ? [] : saved
    if (!Array.isArray(rows)) throw unavailable()
    const indexPath = join(root, 'project-bot', 'message-consumption.json')
    const history: Consumption[] | undefined = await metadata(indexPath)
    if (history !== undefined && (!Array.isArray(history)
      || history.some(h => !h || !validId(h.grantId) || !validId(h.id) || !validId(h.digest))
      || new Set(history.map(h => h.grantId)).size !== history.length)) throw unavailable()
    const consumed = new Map(history?.map(h => [h.grantId, h] as const))
    const owners = new Map(history?.map(h => [h.id, h.grantId] as const))
    const counts = new Map<string, number>()
    const grantCounts = new Map<string, number>()
    for (const m of rows) {
      if (m) grantCounts.set(m.grantId, (grantCounts.get(m.grantId) ?? 0) + 1)
      for (const id of [m?.id, m?.replyId]) {
        if (validId(id)) counts.set(id, (counts.get(id) ?? 0) + 1)
      }
    }
    const validate = (m: Message) => {
      const previous = consumed.get(m.grantId)
      if (!validId(m.grantId) || !validId(m.id) || counts.get(m.id) !== 1
        || grantCounts.get(m.grantId) !== 1
        || (previous && (previous.id !== m.id || previous.digest !== digest(m)))
        || (owners.has(m.id) && owners.get(m.id) !== m.grantId)
        || (m.replyId === null ? m.reply !== undefined
          : !validId(m.replyId) || counts.get(m.replyId) !== 1 || !validText(m.reply))) throw unavailable()
      return m
    }
    // Pin existing deliveries on upgrade, including grants currently revoked.
    if (history === undefined && rows.length) {
      for (const m of rows) {
        if (m && validId(m.grantId) && validId(m.id) && grantCounts.get(m.grantId) === 1) {
          consumed.set(m.grantId, { grantId: m.grantId, id: m.id, digest: digest(m) })
        }
      }
      if (consumed.size) await writeProjectState(indexPath, [...consumed.values()])
    }
    // Reserve before publishing. An interrupted write leaves a mismatch for reconciliation.
    const persist = async (m: Message) => {
      consumed.set(m.grantId, { grantId: m.grantId, id: m.id, digest: digest(m) })
      await writeProjectState(indexPath, [...consumed.values()])
      await authorize()
      if (!(await grants()).some(g => matches(g, m))) throw unavailable()
      signal.throwIfAborted()
      await writeProjectState(path, rows)
    }
    if (action === 'inbox' || action === 'send') await authorize()
    const active = await grants()
    signal.throwIfAborted()
    const matches = (g: Grant, m: Message) => g.id === m.grantId && g.from === m.from && g.to === m.to && g.body === m.body
    if (action === 'inbox') {
      return rows.filter(m => m?.to === projectId && active.some(g => matches(g, m)))
        .map(validate).map(({ id, from, body, replyId }) => ({ requestId: id, from, body, replyId }))
    }
    const send = action === 'send'
    const row = rows.find(m => m && (send ? m.grantId === grantId : m.id === requestId))
    if (row) validate(row)
    const grant = active.find(g => send ? g.id === grantId && g.from === projectId : row && matches(g, row))
    if (!grant || (row && !matches(grant, row))) throw unavailable()
    if (send && row) return { requestId: row.id, replayed: true }
    if (send && (consumed.has(grant.id) || rows.some(m => !m || (!validId(m.grantId)
      && (!validId(m.from) || m.from === projectId))))) throw unavailable()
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
      const message = { id, from: grant.from, to: grant.to, body: grant.body, grantId: grant.id, replyId: null }
      rows.push(message)
      await persist(message)
      return { requestId: id }
    }
    if (action !== 'reply' || !row || typeof reply !== 'string' || !reply.trim() || reply.length > 4096) throw unavailable()
    row.replyId = randomUUID()
    row.reply = reply
    await persist(row)
    return { requestId, replyId: row.replyId }
  }))
  writing = operation.then(() => undefined, () => undefined)
  return operation
}
