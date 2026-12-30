import { readFileSync } from 'node:fs'

const name = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value)
const label = value => typeof value === 'string' && value.trim() === value && value.length > 0
const validRun = row => name(row?.task) && Number.isSafeInteger(row.generation) && row.generation > 0

function reconcile({ source, tasks, effects, effectsComplete }) {
  if (!validRun(source) || !Array.isArray(tasks) || !Array.isArray(effects)) return { error: 'invalid_input' }
  const byName = new Map()
  const successor = new Map()
  for (const row of tasks) {
    if (!validRun(row) || !['running', 'idle', 'failed'].includes(row.status)
      || (row.unconfirmed !== undefined && typeof row.unconfirmed !== 'boolean')
      || (row.replaces !== undefined && !name(row.replaces))
      || (row.dispatchId !== undefined && !label(row.dispatchId))) return { error: 'invalid_input' }
    if (byName.has(row.task)) return { decision: 'ambiguous_history' }
    byName.set(row.task, row)
    if (row.replaces) {
      if (successor.has(row.replaces)) return { decision: 'ambiguous_history' }
      successor.set(row.replaces, row)
    }
  }
  const first = byName.get(source.task)
  if (!first || first.replaces || first.generation !== source.generation) return { decision: 'refresh' }
  const chain = []
  const seen = new Set()
  for (let row = first; row; row = successor.get(row.task)) {
    if (seen.has(row.task)) return { decision: 'ambiguous_history' }
    seen.add(row.task)
    const { task, generation, status, replaces, dispatchId, unconfirmed } = row
    chain.push({ task, generation, status, replaces, dispatchId, unconfirmed })
  }

  const doNotRepeat = new Set()
  const unresolved = new Set()
  const states = new Map()
  for (const effect of effects) {
    if (!name(effect?.id)) return { error: 'invalid_input' }
    const { id, state, receipt } = effect
    if (state === 'applied') doNotRepeat.add(id)
    if (!['applied', 'not-applied'].includes(state) || !label(receipt)
      || (states.has(id) && states.get(id) !== state)) unresolved.add(id)
    states.set(id, state)
  }
  const summary = { chain, doNotRepeat: [...doNotRepeat], unresolved: [...unresolved] }
  if (effectsComplete !== true || unresolved.size) return { ...summary, decision: 'reconcile_effects' }
  if (chain.some(row => row.status === 'running' || row.unconfirmed)) return { ...summary, decision: 'pending' }
  if (chain.length > 1) {
    return { ...summary, decision: chain.at(-1).status === 'failed' ? 'replacement_failed' : 'verify_replacement' }
  }
  return { ...summary, decision: first.status === 'idle' ? 'verify_result' : 'review' }
}

let result
try {
  result = reconcile(JSON.parse(readFileSync(0, 'utf8')))
} catch {
  result = { error: 'invalid_input' }
}
console.log(JSON.stringify(result))
if (result.error) process.exitCode = 1
