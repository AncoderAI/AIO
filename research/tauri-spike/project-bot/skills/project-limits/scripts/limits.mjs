import { readFileSync } from 'node:fs'

const count = value => Number.isSafeInteger(value) && value >= 0
const invalid = { error: 'invalid_input' }
const blocked = reason => ({ decision: 'blocked', reason })

function inspect({ maxConcurrent, budget, spent, holds, request, reconciled, enforceable }) {
  if ((maxConcurrent !== null && !count(maxConcurrent)) || (budget !== null && !count(budget))
    || !Array.isArray(holds) || !count(request?.slots) || request.slots === 0) return invalid
  if (maxConcurrent === null && budget === null) return { decision: 'host_check' }
  if (enforceable !== true) return blocked('unsupported')
  if (reconciled !== true) return blocked('reconcile_required')
  if (budget !== null && !count(spent)) return blocked('unknown_spend')

  let slots = maxConcurrent
  let amount = budget === null ? null : Math.max(0, budget - spent)
  const seen = new Map()
  for (const hold of holds) {
    if (typeof hold?.id !== 'string' || !hold.id || hold.id.trim() !== hold.id || !count(hold.slots)) return invalid
    if (budget !== null && !count(hold.reserved)) return blocked('unknown_reservation')
    const previous = seen.get(hold.id)
    if (previous) {
      if (previous.slots !== hold.slots || (budget !== null && previous.reserved !== hold.reserved)) {
        return blocked('conflicting_reservation')
      }
      continue
    }
    seen.set(hold.id, hold)
    if (slots !== null) slots = Math.max(0, slots - hold.slots)
    if (amount !== null) amount = Math.max(0, amount - hold.reserved)
  }

  const available = { slots, amount }
  if (amount !== null) {
    if (amount === 0) return { ...blocked('budget_exhausted'), available }
    if (!count(request.upperBound)) return { ...blocked('unknown_upper_bound'), available }
    if (request.upperBound > amount) return { ...blocked('insufficient_budget'), available }
  }
  if (slots !== null && request.slots > slots) {
    return { ...blocked(request.slots > maxConcurrent ? 'request_exceeds_limit' : 'concurrency_full'), available }
  }
  return { decision: 'host_check', available }
}

let result
try {
  result = inspect(JSON.parse(readFileSync(0, 'utf8')))
} catch {
  result = invalid
}
console.log(JSON.stringify(result))
if (result.error) process.exitCode = 1
