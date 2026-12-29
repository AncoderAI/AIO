import { createHash, randomUUID } from 'node:crypto'
import { metadata, metadataPath, runSkill, withRegistryLock } from './tools'
import { writeProjectState } from './lifecycle'

type Node = { nodeId: string; kind: 'local' | 'remote'; endpoint: string; tools: string[]; allowedDataIds: string[] }
type Job = { id: string; slots: number; tools: string[]; dataIds: string[]; localOnly?: boolean }
type Registry = { projectId: string; cwd: string; workspaceId: string; nodes: Node[]; jobs: Job[] }
type Run = { projectId: string; nodeId: string; runId: string; binding: string; cancelRequested: boolean; status?: string }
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
  const scope = { projectId, workspaceId: registry.workspaceId }
  const check = async () => {
    await authorize()
    if (hash(await metadata(registryPath)) !== hash(registry)) throw new Error('Node authorization changed')
    signal.throwIfAborted()
  }
  const binding = (node: Node) => hash([scope, job, node])
  if (!run && (action === 'plan' || action === 'start')) {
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
    if (action === 'plan' || !plan.selected) return plan
    const node = registry.nodes.find(n => n.nodeId === plan.selected)!
    await check()
    const record: Run = { projectId, nodeId: node.nodeId, runId: randomUUID(), binding: binding(node), cancelRequested: false }
    await writeProjectState(path, record)
    await check()
    await invoke(node, { action: 'start', runId: record.runId, jobId: job.id, slots: job.slots,
      dataIds: job.dataIds }, signal).catch(() => null)
    return { runId: record.runId, nodeId: node.nodeId, next: 'recheck' }
  }
  const node = registry.nodes.find(n => n.nodeId === run?.nodeId)
  if (node?.kind === 'remote' && data.localOnly === true) throw new Error('Local only')
  if (!run || !node || run.binding !== binding(node) || run.projectId !== projectId
    || (nodeId !== undefined && nodeId !== run.nodeId) || !['start', 'cancel', 'query'].includes(String(action))) {
    throw new Error('No matching authorized run')
  }
  const identity = { nodeId: run.nodeId, runId: run.runId }
  if (run.status) return { ...identity, status: run.status, terminal: true }
  if (action === 'start') return { ...identity, next: 'recheck' }
  await check()
  if (action === 'cancel') {
    run.cancelRequested = true
    await writeProjectState(path, run)
  }
  const receipt = await invoke(node, { action: 'query', runId: run.runId }, signal).catch(() => null)
  const result = await runSkill('resources', { action: 'reconcile', run, cancelRequested: run.cancelRequested,
    receipt: receipt && { projectId: receipt.projectId ?? projectId, nodeId: receipt.nodeId,
      runId: receipt.runId, status: receipt.status } }, cwd, signal)
  await check()
  if (result.next === 'request_cancel') await invoke(node, { action: 'cancel', runId: run.runId }, signal).catch(() => null)
  if (result.terminal) await writeProjectState(path, { ...run, status: result.status })
  return { ...identity, ...result }
}
