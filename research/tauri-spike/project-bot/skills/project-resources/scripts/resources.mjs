import { readFileSync } from 'node:fs'

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const id = value => typeof value === 'string' && /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/.test(value)
const ids = values => Array.isArray(values) && values.every(id)
const invalid = { error: 'invalid_input' }

function plan(input) {
  const fields = ['action', 'projectId', 'workspaceId', 'nodeId', 'localOnly', 'tools', 'slots', 'dataIds', 'nodes']
  if (!Object.keys(input).every(key => fields.includes(key))) return invalid
  const { projectId, workspaceId, nodeId, localOnly = true, tools, slots, dataIds, nodes } = input
  if (!id(projectId) || !id(workspaceId) || (nodeId !== undefined && !id(nodeId))
    || typeof localOnly !== 'boolean' || !ids(tools) || !ids(dataIds)
    || !Number.isSafeInteger(slots) || slots < 1 || !Array.isArray(nodes)) return invalid

  const seen = new Set()
  const local = []
  const remote = []
  const excluded = []
  for (const node of nodes) {
    if (!record(node)) return invalid
    if (node.projectId !== projectId || node.workspaceId !== workspaceId) continue
    if (!id(node.nodeId) || seen.has(node.nodeId)) return invalid
    seen.add(node.nodeId)
    if (node.authorized !== true || (nodeId && node.nodeId !== nodeId)) continue

    let reason
    if (node.kind !== 'local' && node.kind !== 'remote') return invalid
    if (localOnly && node.kind === 'remote') reason = 'local_only'
    else if (node.online !== true) reason = 'offline'
    else if (!ids(node.tools) || !tools.every(tool => node.tools.includes(tool))) reason = 'missing_tool'
    else if (!Number.isSafeInteger(node.freeSlots) || node.freeSlots < slots) reason = 'capacity'
    else if (node.kind === 'remote' && (!ids(node.allowedDataIds)
      || !dataIds.every(item => node.allowedDataIds.includes(item)))) reason = 'data_scope'

    if (reason) excluded.push({ nodeId: node.nodeId, reason })
    else if (node.kind === 'local') local.push(node.nodeId)
    else remote.push(node.nodeId)
  }
  const eligible = [...local, ...remote]
  return { selected: eligible[0] ?? null, eligible, excluded }
}

function reconcile({ run, receipt, cancelRequested }) {
  const keys = ['projectId', 'nodeId', 'runId']
  if (record(run) && 'jobId' in run) keys.push('jobId')
  if (!record(run) || !keys.every(key => id(run[key])) || typeof cancelRequested !== 'boolean') return invalid
  if (receipt === null) return { next: 'recheck', terminal: false }
  if (!record(receipt) || !keys.every(key => receipt[key] === run[key])) return { error: 'receipt_mismatch' }
  const { status } = receipt
  if (status === 'running') return { next: cancelRequested ? 'request_cancel' : 'monitor', terminal: false }
  if (!['succeeded', 'failed', 'cancelled'].includes(status)) return invalid
  return { next: 'settle', terminal: true, status }
}

let result = invalid
try {
  const input = JSON.parse(readFileSync(0, 'utf8'))
  if (input?.action === 'plan') result = plan(input)
  if (input?.action === 'reconcile') result = reconcile(input)
} catch {
  // Never echo input or parse errors containing host data.
}
console.log(JSON.stringify(result))
if (result.error) process.exitCode = 1
