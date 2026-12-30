import { createHash, randomUUID } from 'node:crypto'
import { unlink } from 'node:fs/promises'
import { metadata, metadataPath, runSkill, withRegistryLock } from './tools'
import { writeProjectState } from './lifecycle'

type Node = { nodeId: string; kind: 'local' | 'remote'; endpoint: string; tools: string[]; allowedDataIds: string[] }
type Job = { id: string; slots: number; tools: string[]; dataIds: string[]; localOnly?: boolean }
type Registry = { projectId: string; cwd: string; workspaceId: string; nodes: Node[]; jobs: Job[] }
type Run = { projectId: string; nodeId: string; runId: string; binding: string; cancelRequested: boolean
  cancelAccepted?: boolean; retryAfter?: number; status?: string }
const terminal = ['succeeded', 'failed', 'cancelled']
type Transport = (node: Node, body: Record<string, unknown>, signal: AbortSignal) => Promise<Record<string, unknown>>
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

// Nodes own pre-provisioned jobs and atomically reserve their slots on start.
// Only opaque IDs leave the host. No paths, file bytes, prompts or environment.
const contact: Transport = async (node, body, signal) => {
  const url = new URL(node.endpoint)
  if (url.username || url.password || url.search || url.hash || url.protocol !== 'https:'
    || (node.kind === 'local' && !['127.0.0.1', '[::1]'].includes(url.hostname))) throw new Error('Invalid node')
  const response = await fetch(url, { method: 'POST', redirect: 'error', credentials: 'omit',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]) })
  if (!response.ok) throw new Error('Node unavailable')
  return await response.json() as Record<string, unknown>
}

export async function resources(root: string, projectId: string, cwd: string, data: Record<string, unknown>,
  signal: AbortSignal, authorize: () => Promise<void>, invoke = contact) {
  const registryPath = metadataPath(root, projectId, 'nodes')
  return withRegistryLock(registryPath, () => allocate(root, projectId, cwd, data, signal, authorize, invoke, registryPath))
}

async function allocate(root: string, projectId: string, cwd: string, data: Record<string, unknown>,
  signal: AbortSignal, authorize: () => Promise<void>, invoke: Transport, registryPath: string) {
  const { action, jobId, nodeId } = data
  await authorize()
  signal.throwIfAborted()
  const registry: Registry = await metadata(registryPath)
  if (!registry || registry.projectId !== projectId || registry.cwd !== cwd) throw new Error('No authorized nodes')
  if (!Array.isArray(registry.nodes) || !Array.isArray(registry.jobs)
    || new Set(registry.nodes.map(n => n.nodeId)).size !== registry.nodes.length
    || new Set(registry.jobs.map(j => j.id)).size !== registry.jobs.length
    || (data.localOnly !== undefined && typeof data.localOnly !== 'boolean')) throw new Error('Invalid registry or scope')
  const job = registry.jobs.find(item => item.id === jobId)
  if (!job || typeof job.id !== 'string' || !/^[\w-]{1,64}$/.test(job.id)) throw new Error('Unknown job')
  const path = metadataPath(root, projectId, 'run-' + hash(job.id))
  const run: Run | undefined = await metadata(path)
  const reservation = path + '.reservation'
  const reserved = await metadata(reservation)
  if ((reserved !== undefined && reserved !== run?.runId) || (run !== undefined && (!run
    || typeof run.runId !== 'string' || !/^[\w-]{1,128}$/.test(run.runId)
    || typeof run.cancelRequested !== 'boolean'
    || (run.cancelAccepted !== undefined && (!run.cancelRequested || run.cancelAccepted !== true))
    || (run.retryAfter !== undefined && (!run.cancelRequested || !Number.isSafeInteger(run.retryAfter)))
    || (run.status !== undefined && !terminal.includes(run.status))))) throw new Error('Invalid run record')
  const scope = { projectId, workspaceId: registry.workspaceId }
  const check = async () => {
    await authorize()
    const current = await metadata(registryPath)
    if (!current || hash(current) !== hash(registry)) throw new Error('Node authorization changed')
    signal.throwIfAborted()
  }
  const binding = (node: Node, runId: string) => hash([scope, job, node, runId])
  if (run === undefined && (action === 'plan' || action === 'start')) {
    const localOnly = job.localOnly !== false || data.localOnly !== false
    await check()
    const nodes = await Promise.all(registry.nodes.filter(n => (!localOnly || n.kind === 'local')
      && (!nodeId || nodeId === n.nodeId)).map(async n => {
      const info = await invoke(n, { action: 'capacity' }, signal).catch(() => null)
      return { ...scope, nodeId: n.nodeId, kind: n.kind, authorized: true, tools: n.tools,
        allowedDataIds: n.allowedDataIds, online: info?.nodeId === n.nodeId, freeSlots: info?.freeSlots }
    }))
    const plan = await runSkill('resources', { ...scope, action: 'plan', nodeId, localOnly,
      slots: job.slots, tools: job.tools, dataIds: job.dataIds, nodes }, cwd, signal)
    await check()
    if (action === 'plan' || !plan.selected) return plan
    const node = registry.nodes.find(n => n.nodeId === plan.selected)!
    const runId = randomUUID()
    const record: Run = { projectId, nodeId: node.nodeId, runId, binding: binding(node, runId), cancelRequested: false }
    await writeProjectState(path, record)
    try {
      await writeProjectState(reservation, runId)
      await check()
    } catch (error) {
      // Only this branch proves the transport was never entered. Crashes remain uncertain.
      await unlink(reservation).catch(err => { if (err.code !== 'ENOENT') throw err })
      await unlink(path)
      throw error
    }
    await invoke(node, { action: 'start', projectId, runId, jobId: job.id, slots: job.slots,
      dataIds: job.dataIds }, signal).catch(() => null)
    return { runId: record.runId, nodeId: node.nodeId, next: 'recheck' }
  }
  const node = registry.nodes.find(n => n.nodeId === run?.nodeId)
  if (node?.kind === 'remote' && data.localOnly === true) throw new Error('Local only')
  const legacy = reserved === undefined && node && run?.binding === hash([scope, job, node])
  if (!run || !node || (!legacy && run.binding !== binding(node, run.runId)) || run.projectId !== projectId
    || (nodeId !== undefined && nodeId !== run.nodeId) || !['start', 'cancel', 'query'].includes(String(action))) {
    throw new Error('No matching authorized run')
  }
  const identity = { nodeId: run.nodeId, runId: run.runId }
  const target = { ...identity, projectId, jobId: job.id }
  const pending = () => run.cancelRequested ? { cancelRequested: true, cancelAccepted: !!run.cancelAccepted } : {}
  if (run.status && !legacy) return { ...identity, status: run.status, terminal: true }
  if (action === 'start') return { ...identity, ...pending(), next: 'recheck' }
  await check()
  if (action === 'cancel' && !run.cancelRequested) {
    run.cancelRequested = true
    await writeProjectState(path, run)
    await check()
  }
  const request = async (action: 'query' | 'cancel') => {
    const receipt = await invoke(node, { ...target, action }, signal).catch(() => null)
    if (receipt === null) return null
    if (!Object.entries(target).every(([key, value]) => receipt[key] === value)) throw new Error('receipt_mismatch')
    return { ...target, status: receipt.status, accepted: receipt.accepted === true }
  }
  const receipt = await request('query')
  const retry = run.cancelRequested && !run.cancelAccepted && (run.retryAfter ?? 0) <= Date.now()
  const result = await runSkill('resources', { action: 'reconcile', run: target, cancelRequested: retry, receipt }, cwd, signal)
  await check()
  if (result.next === 'request_cancel') {
    run.retryAfter = Date.now() + 10_000
    await writeProjectState(path, run)
    await check()
    const ack = await request('cancel')
    if (ack && typeof ack.status === 'string' && terminal.includes(ack.status)) {
      Object.assign(result, { next: 'settle', terminal: true, status: ack.status })
    } else if (ack?.accepted) run.cancelAccepted = true
    else run.retryAfter = Date.now() + 10_000
    if (result.terminal) run.binding = binding(node, run.runId)
    await writeProjectState(path, { ...run, ...(result.terminal ? { status: result.status } : {}) })
    await check()
  } else if (result.terminal) {
    await writeProjectState(path, { ...run, binding: binding(node, run.runId), status: result.status })
  }
  return { ...identity, ...pending(), ...result }
}
