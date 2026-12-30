import { readFileSync } from 'node:fs'

const label = value => typeof value === 'string' && value.length > 0 && value === value.trim()
const labels = list => Array.isArray(list) && list.every(label)
const identity = ({ agent, model }) => ({ agent, model })

function validSelection(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).every(key => ['agent', 'model', 'reasoningEffort'].includes(key))
    && Object.values(value).every(label)
    && (!value.model || value.agent) && (!value.reasoningEffort || value.model)
}

function measured(item) {
  return label(item?.source) && Number.isFinite(item.value) && item.value >= 0
}

function compare(eligible, prefer) {
  if (!prefer || eligible.length < 2) return { comparison: 'none', best: [] }
  const observations = eligible.map(entry => entry[prefer])
  if (observations.includes(null)) return { comparison: 'unknown', best: [] }
  const first = observations[0]
  if (observations.some(item => item.unit !== first.unit || item.currency !== first.currency)) {
    return { comparison: 'incompatible', best: [] }
  }
  const optimum = prefer === 'quota' ? Math.max : Math.min
  const value = observations.reduce((best, item) => optimum(best, item.value), first.value)
  return { comparison: prefer, best: eligible.filter(entry => entry[prefer].value === value).map(identity) }
}

function route(input) {
  const { task, required, selection, candidates, prefer } = input
  if (Object.keys(input).some(key => !['task', 'required', 'selection', 'candidates', 'prefer'].includes(key))
    || !label(task) || !labels(required) || !validSelection(selection) || !Array.isArray(candidates)
    || ![undefined, 'price', 'quota', 'latency'].includes(prefer)) {
    return { error: 'invalid_input' }
  }

  const seen = new Set()
  const eligible = []
  const excluded = []
  for (const candidate of candidates) {
    const { agent, model, ready, admitted, capabilities, price, quota, latency } = candidate
    const key = JSON.stringify([agent, model])
    if (!label(agent) || !label(model) || seen.has(key)) return { error: 'invalid_input' }
    seen.add(key)
    if ((selection.agent && selection.agent !== agent) || (selection.model && selection.model !== model)) continue

    const currentQuota = measured(quota) && quota.current === true && label(quota.unit)
    let reason
    if (ready !== true) reason = 'unavailable'
    else if (admitted !== true) reason = 'not_admitted'
    else if (!labels(capabilities) || !required.every(item => capabilities.includes(item))) reason = 'capability_missing'
    else if (currentQuota && quota.value === 0) reason = 'quota_exhausted'
    if (reason) {
      excluded.push({ agent, model, reason })
      continue
    }

    eligible.push({
      agent, model, ready, admitted, capabilities,
      price: measured(price) && label(price.currency) && label(price.unit)
        ? { value: price.value, currency: price.currency, unit: price.unit, source: price.source } : null,
      quota: currentQuota ? { value: quota.value, unit: quota.unit, current: true, source: quota.source } : null,
      latency: measured(latency) && latency.task === task && Number.isSafeInteger(latency.samples) && latency.samples > 0
        ? { value: latency.value, task, samples: latency.samples, source: latency.source } : null,
    })
  }
  if (selection.agent && !eligible.length && !excluded.length) {
    excluded.push({ ...selection, reason: 'selection_not_found' })
  }
  return { selection, eligible, excluded, ...compare(eligible, prefer) }
}

let result
try {
  result = route(JSON.parse(readFileSync(0, 'utf8')))
} catch {
  result = { error: 'invalid_input' }
}
console.log(JSON.stringify(result))
if (result.error) process.exitCode = 1
