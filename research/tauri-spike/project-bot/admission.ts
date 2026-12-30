import type { BotRecoveryResult } from '../../../src/types/api'
import { projectBotOverview } from '../../../src/lib/project-bot'
import { metadata, metadataPath, runSkill } from './tools'
import { writeProjectState } from './lifecycle'
import { checkProjectDependencies } from './context'

type Edge = { task: string; parents: string[] }
const valid = (name: unknown): name is string =>
  typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name)

// Only named tasks have stable names across retries. Never match a Bot by display name.
export function dependencySnapshot(edges: Edge[], rows: BotRecoveryResult[]) {
  const latest = new Map(projectBotOverview(rows.filter(row => row.source !== 'bot')).items
    .map(item => [item.task, item.latest]))
  const graph = new Map<string, string[]>()
  for (const { task, parents } of edges) {
    if (!valid(task) || graph.has(task) || !Array.isArray(parents) || parents.length > 16
      || !parents.every(valid) || new Set(parents).size !== parents.length) throw new Error('Invalid project dependencies')
    graph.set(task, parents)
  }
  const active = new Set<string>()
  const result = new Map<string, { id: string; task: string; dependsOn: string[]
    status: 'pending' | 'running' | 'review' | 'failed' | 'accepted' }>()
  function visit(task: string): boolean {
    if (active.has(task)) throw new Error('Project dependency cycle')
    if (result.has(task)) return result.get(task)?.status === 'accepted'
    active.add(task)
    const dependsOn = graph.get(task) ?? []
    const ready = dependsOn.map(visit).every(Boolean)
    const row = latest.get(task)
    const status = !row ? 'pending' : row.status === 'running' ? 'running'
      : row.unconfirmed || row.status === 'failed' || row.status === 'interrupted' ? 'failed'
        : row.accepted && ready ? 'accepted' : 'review'
    result.set(task, { id: task, task, dependsOn, status })
    active.delete(task)
    return status === 'accepted'
  }
  for (const task of [...graph.keys(), ...latest.keys()]) visit(task)
  return [...result.values()]
}

export async function dependencies(root: string, project: string, cwd: string, rows: BotRecoveryResult[],
  data?: Record<string, unknown>, authorize?: () => Promise<void>,
  plan?: { tasks: string[]; refs: unknown; dispatchId?: string }) {
  const path = metadataPath(root, project, 'dependencies')
  const saved = await metadata(path)
  if (saved !== undefined && (saved?.cwd !== cwd || !Array.isArray(saved.edges))) throw new Error('Invalid dependency scope')
  // Stage before launch so a crash cannot lose accepted edges. Only the matching
  // durable receipt activates each task. The next write folds in accepted edges.
  let edges: Edge[] = saved?.edges ?? []
  if (saved?.staged !== undefined) {
    const { dispatchId, tasks } = saved.staged
    if (!dispatchId || typeof dispatchId !== 'string' || !Array.isArray(tasks)) throw new Error('Invalid dependency dispatch')
    const accepted = new Set(rows.filter(row => row.source !== 'bot' && row.dispatchId === dispatchId).map(row => row.task))
    const active = (tasks as Edge[]).filter(edge => accepted.has(edge.task))
    edges = [...edges.filter(edge => !active.some(item => item.task === edge.task)), ...active]
  }
  if (plan && plan.refs !== undefined && authorize) {
    await checkProjectDependencies(plan.refs, async () => rows)
    const parents = rows.filter(row => row.source !== 'bot' && Array.isArray(plan.refs)
      && plan.refs.some(ref => ref.id === row.id && ref.generation === row.generation)).map(row => row.task)
    if (parents.length) {
      if (!plan.dispatchId) throw new Error('Missing dependency dispatch ID')
      const tasks: Edge[] = []
      for (const task of plan.tasks) {
        if (rows.some(row => row.source !== 'bot' && row.task === task)) throw new Error('Project task already started')
        const existing = edges.find(edge => edge.task === task)
        tasks.push({ task, parents: [...new Set([...(existing?.parents ?? []), ...parents])] })
      }
      const snapshot = dependencySnapshot([...edges.filter(edge => !plan.tasks.includes(edge.task)), ...tasks], rows)
      if (snapshot.length > 512) throw new Error('Project dependency graph too large')
      checkParents(snapshot, plan.tasks)
      await authorize()
      await writeProjectState(path, { cwd, edges, staged: { dispatchId: plan.dispatchId, tasks } })
      return snapshot
    }
  }
  if (plan?.tasks.length) {
    const ids = new Set(dependencySnapshot(edges, rows).map(node => node.task))
    for (const task of plan.tasks) ids.add(task)
    if (ids.size > 512) throw new Error('Project dependency graph too large')
  }
  // A rejected request ID may be reused with a different plan before any receipt exists.
  if (plan?.dispatchId && saved?.staged && authorize) {
    await authorize()
    await writeProjectState(path, { cwd, edges })
  }
  if (!data || data.action === 'list') return dependencySnapshot(edges, rows)
  const { task, parents } = data
  if (!authorize || data.action !== 'set' || !valid(task) || !Array.isArray(parents)
    || rows.some(row => row.source !== 'bot' && row.task === task)) throw new Error('Expected an unstarted project task')
  const next = [...edges.filter(edge => edge.task !== task), { task, parents }]
  const snapshot = dependencySnapshot(next, rows)
  if (snapshot.length > 512) throw new Error('Project dependency graph too large')
  await authorize()
  await writeProjectState(path, { cwd, edges: next })
  return snapshot
}

export function checkParents(graph: ReturnType<typeof dependencySnapshot>, tasks: string[]) {
  const nodes = new Map(graph.map(node => [node.id, node]))
  for (const task of tasks) {
    if (nodes.get(task)?.dependsOn.some(id => nodes.get(id)?.status !== 'accepted')) {
      throw new Error('Project dependency requires successful acceptance')
    }
  }
}

// Called inside ProjectBotControl.run, through publication of the running receipt.
// Running and uncertain generations are the reservations, including after restart.
export async function checkLimits(root: string, project: string, cwd: string, rows: BotRecoveryResult[],
  slots: number, signal: AbortSignal, named = true, inspect = false) {
  const policy = await metadata(metadataPath(root, project, 'limits'))
  if (policy === undefined) return { maxConcurrent: null, budget: null }
  if (policy?.cwd !== cwd || policy.projectId !== project) throw new Error('Invalid project limits scope')
  const { maxConcurrent, budget } = policy
  const holds = rows.filter(row => row.status === 'running' || row.unconfirmed)
    .map(row => ({ id: JSON.stringify([row.source, row.id, row.generation]), slots: 1 }))
  // No CLI offers a binding upper bound. Never infer one from historical usage.
  const result = await runSkill('limits', { maxConcurrent, budget, holds, request: { slots },
    reconciled: true, enforceable: named && budget === null }, cwd, signal)
  if (inspect) return { maxConcurrent, budget, ...result }
  if (result.decision !== 'host_check') throw new Error('Project limits: ' + (result.reason ?? 'unavailable'))
  return { maxConcurrent, budget, available: result.available }
}
