import { readFileSync } from 'node:fs'

function check(condition) {
  if (!condition) throw new Error('invalid_input')
}

function validId(value) {
  return typeof value === 'string' && value.length > 0 &&
    value === value.trim() && !/[\x00-\x1f\x7f]/u.test(value)
}

// A single project snapshot. Only the host can admit a candidate.
export function plan({ repositories, items }) {
  check(Array.isArray(repositories) && Array.isArray(items))
  const linked = new Map()
  for (const { repositoryId, targets } of repositories) {
    check(validId(repositoryId) && !linked.has(repositoryId) && Array.isArray(targets))
    const trees = new Map()
    for (const { worktreeId, branch } of targets) {
      check(validId(worktreeId) && validId(branch) && !trees.has(worktreeId))
      trees.set(worktreeId, branch)
    }
    linked.set(repositoryId, trees)
  }

  const states = new Map()
  for (const item of items) {
    const { workItemId, state, dependsOn = [] } = item
    check([item.repositoryId, item.worktreeId, item.branch].every(validId))
    check(validId(workItemId) && !states.has(workItemId))
    check(['pending', 'active', 'accepted', 'failed', 'unknown'].includes(state))
    check(Array.isArray(dependsOn) && dependsOn.every(validId) && !dependsOn.includes(workItemId))
    states.set(workItemId, state)
  }

  return items.map((item) => {
    const { workItemId, repositoryId, worktreeId, branch, state, dependsOn = [] } = item
    const target = { workItemId, repositoryId, worktreeId, branch }
    const trees = linked.get(repositoryId)
    const result = { ...target, linked: Boolean(trees), state }
    if (state !== 'pending') return { ...result, decision: 'hold' }
    if (!trees) return { ...result, decision: 'unlinked' }
    if (trees.get(worktreeId) !== branch) return { ...result, decision: 'target_changed' }
    const blockers = [...new Set(dependsOn)]
      .filter((id) => states.get(id) !== 'accepted')
      .map((id) => ({ workItemId: id, state: states.get(id) ?? 'missing' }))
    if (blockers.length) return { ...result, decision: 'blocked', blockers }
    return { ...result, decision: 'candidate' }
  })
}

if (import.meta.main) {
  try {
    check(process.argv.length === 2)
    console.log(JSON.stringify(plan(JSON.parse(readFileSync(0, 'utf8')))))
  } catch {
    console.log(JSON.stringify({ error: 'invalid_input' }))
    process.exitCode = 1
  }
}
