import { readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'

function text(value) {
  return typeof value === 'string' && value.trim() !== '' && !value.includes('\0')
}

function generation(value) {
  return text(value) || (Number.isSafeInteger(value) && value > 0)
}

function summarize({ projectId, requests, selected }, now) {
  if (!text(projectId) || !Array.isArray(requests)) return { error: 'invalid_snapshot' }
  const seen = new Map()
  const generations = new Map()
  for (const row of requests) {
    if (!text(row?.projectId)) return { error: 'invalid_scope' }
    if (row.projectId !== projectId) continue
    const { kind, target, requestId, currentGeneration, status, action, resource, risk,
      revision, expiresAt, remote } = row
    if (!['bot', 'task'].includes(kind) || ![target, requestId].every(text)
      || !generation(row.generation) || !generation(currentGeneration) || !text(status)) {
      return { error: 'invalid_request' }
    }
    const executor = JSON.stringify([kind, target])
    if (generations.has(executor) && generations.get(executor) !== currentGeneration) {
      return { error: 'conflict' }
    }
    generations.set(executor, currentGeneration)
    if (row.generation !== currentGeneration) continue
    const key = JSON.stringify([kind, target, currentGeneration, requestId])
    let item = null
    if (status === 'pending') {
      if (![action, resource, revision].every(text) || !(risk === null || text(risk))
        || !(expiresAt === null || Number.isSafeInteger(expiresAt)) || typeof remote !== 'boolean') {
        return { error: 'invalid_request' }
      }
      if (expiresAt === null || expiresAt > now) {
        item = { projectId, kind, target, generation: currentGeneration, requestId, revision,
          action, resource, risk, expiresAt, route: remote ? 'native' : 'session' }
      }
    }
    // A terminal record must never be overwritten by a pending copy in the same snapshot.
    if (seen.has(key) && !isDeepStrictEqual(seen.get(key), item)) return { error: 'conflict' }
    seen.set(key, item)
  }
  const pending = [...seen.keys()].sort().map(key => seen.get(key)).filter(Boolean)
  if (selected === undefined) return { count: pending.length, pending }
  const match = pending.find(item => isDeepStrictEqual(item, selected))
  return match ? { match } : { error: 'stale_selection' }
}

try {
  const report = process.argv.length === 2
    ? summarize(JSON.parse(readFileSync(0, 'utf8')), Date.now())
    : { error: 'unexpected_arguments' }
  console.log(JSON.stringify(report))
  if (report.error) process.exitCode = 1
} catch {
  console.log(JSON.stringify({ error: 'invalid_input' }))
  process.exitCode = 1
}
