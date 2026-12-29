import { readFileSync } from 'node:fs'

const id = value => typeof value === 'string' && value.length > 0 && value.trim() === value
const denied = { error: 'message_unavailable' }

// Match host metadata only. Never forward caller fields or message bodies.
function match(input) {
  const { action, projectId, grant, requestId, request } = input
  if (!id(projectId) || !id(grant?.id) || !id(grant.from) || !id(grant.to)
    || grant.from === grant.to || grant.status !== 'active'
    || !['once', 'ongoing'].includes(grant.mode) || typeof grant.used !== 'boolean') return denied

  if (action === 'send') {
    if (input.origin !== 'user' || projectId !== grant.from || input.targetProjectId !== grant.to
      || 'request' in input || 'requestId' in input
      || (grant.mode === 'once' && (grant.used || 'requestId' in grant))) return denied
    return { action, grantId: grant.id, targetProjectId: grant.to }
  }

  if (!['reply', 'read'].includes(action) || 'targetProjectId' in input || 'origin' in input
    || !id(requestId) || request?.id !== requestId || request.grantId !== grant.id
    || request.from !== grant.from || request.to !== grant.to || request.kind !== 'request'
    || request.status !== 'delivered' || !grant.used
    || (grant.mode === 'once' && grant.requestId !== requestId)) return denied

  if (action === 'reply') {
    if (projectId !== request.to || request.replyId !== null) return denied
    return { action, grantId: grant.id, requestId, targetProjectId: request.from }
  }
  const { replyId } = request
  if (projectId !== request.from || (replyId !== null && (!id(replyId) || replyId === requestId))) return denied
  return { action, grantId: grant.id, requestId, replyId }
}

let result
try {
  result = match(JSON.parse(readFileSync(0, 'utf8')))
} catch {
  result = { error: 'invalid_input' }
}
console.log(JSON.stringify(result))
if (result.error) process.exitCode = 1
