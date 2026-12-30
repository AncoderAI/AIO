import { readFileSync } from 'node:fs'

const actions = ['create', 'query', 'update', 'pause', 'resume', 'cancel']
const hasText = value => typeof value === 'string' && value.trim().length > 0
const required = ['projectId', 'agentId', 'requestId', 'fingerprint']
const keys = [...required, 'action', 'nativeId']

export function decide({ request, operations, record, freshQuery = false }) {
  const { action, nativeId } = request
  const validTarget = nativeId === undefined
    ? action === 'create' || action === 'query'
    : action !== 'create' && hasText(nativeId)
  if (!actions.includes(action) || !Array.isArray(operations) || !validTarget ||
      !required.every(key => hasText(request[key]))) {
    throw new Error('invalid_input')
  }

  // Read-only queries always need a fresh native result.
  if ((action === 'query' && !freshQuery) || record === null) {
    return operations.includes(action) ? { decision: 'invoke' } : { decision: 'unsupported', action }
  }
  const unknown = { decision: 'unknown', canQuery: operations.includes('query') }
  if (!record?.request) return unknown
  if (keys.some(key => record.request[key] !== request[key])) return { decision: 'conflict' }

  const receipt = record.receipt
  if (!receipt || (nativeId && receipt.nativeId !== nativeId)) return unknown
  if (receipt.outcome === 'rejected') return { decision: 'rejected' }
  if (receipt.outcome !== 'confirmed' || !hasText(receipt.nativeId) || !hasText(receipt.state)) return unknown
  const result = { decision: 'confirmed', nativeId: receipt.nativeId, state: receipt.state }
  if (hasText(receipt.nextRunAt)) result.nextRunAt = receipt.nextRunAt
  return result
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(decide(JSON.parse(readFileSync(0, 'utf8')))))
  } catch {
    console.log(JSON.stringify({ error: 'invalid_input' }))
    process.exitCode = 1
  }
}
