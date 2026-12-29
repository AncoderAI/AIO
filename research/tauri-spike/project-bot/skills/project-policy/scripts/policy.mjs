import { readFileSync } from 'node:fs'

const roles = ['coordinator', 'executor']
const fields = ['agent', 'model', 'reasoningEffort']

function record(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).every(key => keys.includes(key))
}

function preferences(value, clearing = false) {
  return record(value, fields) && Object.values(value).every(item =>
    (clearing && item === null) || (typeof item === 'string' && item.trim() === item && item.length > 0))
}

function check({ agent, model, reasoningEffort }, agents, catalog) {
  if (!agent) return null
  if (!Array.isArray(agents)) return 'agents_unknown'
  const matches = agents.filter(entry => entry?.id === agent)
  if (matches.length !== 1 || matches[0].ready !== true) return 'agent_unavailable'
  if (!model) return null
  if (catalog?.agent !== agent || !Array.isArray(catalog.models)) return 'models_unknown'
  const models = catalog.models.filter(entry => entry?.id === model)
  if (models.length !== 1) return 'model_unavailable'
  if (!reasoningEffort) return null
  const levels = models[0].supportedReasoningEfforts
  if (!Array.isArray(levels)) return 'efforts_unknown'
  return levels.some(level => level?.reasoningEffort === reasoningEffort) ? null : 'effort_unsupported'
}

function apply(input) {
  if (!record(input, ['action', 'role', 'policy', 'changes', 'agents', 'catalog'])) return { error: 'invalid_input' }
  const { action, role, policy, changes = {}, agents, catalog } = input
  const update = action === 'update'
  if ((!update && action !== 'resolve') || !roles.includes(role)
    || !record(policy, roles) || !Object.values(policy).every(value => preferences(value))
    || !preferences(changes, update) || (update && !Object.keys(changes).length)) {
    return { error: 'invalid_input' }
  }

  const selection = { ...policy[role] }
  if (!update) {
    if (changes.agent && changes.agent !== selection.agent) {
      delete selection.model
      delete selection.reasoningEffort
    }
    if (changes.model && changes.model !== selection.model) delete selection.reasoningEffort
  }
  for (const [key, value] of Object.entries(changes)) {
    if (value === null) delete selection[key]
    else selection[key] = value
  }
  if (!selection.agent && (selection.model || selection.reasoningEffort)) return { error: 'agent_required' }
  if (!selection.model && selection.reasoningEffort) return { error: 'model_required' }
  if (!update || Object.values(changes).some(value => value !== null)) {
    const error = check(selection, agents, catalog)
    if (error) return { error }
  }
  if (!update) return { selection }
  const next = { ...policy }
  if (Object.keys(selection).length) next[role] = selection
  else delete next[role]
  return { policy: next }
}

let result
try {
  result = apply(JSON.parse(readFileSync(0, 'utf8')))
} catch {
  result = { error: 'invalid_input' }
}
console.log(JSON.stringify(result))
if (result.error) process.exitCode = 1
