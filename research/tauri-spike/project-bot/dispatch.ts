import { recommend } from './routing'
import { runSkill } from './tools'

type Input = Record<string, unknown>
type Snapshot = {
  version: number
  targets: { linked: boolean; repositoryId: string; worktreeId: string; branch: string }[]
}
type Dependency = { task: string; status: string; dependsOn: string[] }
type Session = { id: string; status: string; sessionId?: string | null; agent: string; task: string; generation: number }

// Each operation is bound to the authenticated request. No caller-selected scope or generic executor.
export interface ProjectToolHost {
  authorize(): Promise<void>
  resolveExecutor(changes: Input): Promise<Parameters<typeof recommend>[3]>
  evidence(): Promise<Parameters<typeof recommend>[4]>
  approvals(): Promise<{ rows: Session[]; requests: { target: string }[] }>
  plan(build: (snapshot: Snapshot, graph: Dependency[]) => Promise<unknown>): Promise<unknown>
  repository(): Promise<unknown>
  automation(): Promise<unknown>
  refresh(): Promise<unknown>
}

const fields = {
  routing: ['task', 'required', 'prefer', 'agent', 'model'],
  approvals: [],
  repos: ['repositoryId', 'version'],
  automation: ['agentId', 'requestId', 'nativeId', 'parameters'],
  git: ['id', 'generation', 'branch'],
}

export function isRestrictedTool(tool: unknown): tool is keyof typeof fields {
  return typeof tool === 'string' && Object.hasOwn(fields, tool)
}

function planItem(value: unknown) {
  const item = value as Input
  if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.workItemId !== 'string' ||
    Object.keys(item).some(key => !['workItemId', 'repositoryId', 'worktreeId', 'branch', 'dependsOn'].includes(key)) ||
    (item.dependsOn !== undefined && !Array.isArray(item.dependsOn))) throw new TypeError('Invalid repository item')
  return { ...item, workItemId: item.workItemId, dependsOn: item.dependsOn ?? [] }
}

export async function dispatchProjectTool(data: Input, help: string, projectId: string, cwd: string,
  signal: AbortSignal, host: ProjectToolHost) {
  const { tool, action } = data
  if (!isRestrictedTool(tool)) throw new TypeError('Unavailable project tool action')
  const allowed = tool === 'repos' && action === 'plan' ? ['items'] : fields[tool]
  if (Object.keys(data).some(key => !['tool', 'action', ...allowed].includes(key))) throw new TypeError('Invalid project tool fields')
  if (action === 'help') return { instructions: help }
  signal.throwIfAborted()

  async function checked(result: unknown) {
    signal.throwIfAborted()
    await host.authorize()
    signal.throwIfAborted()
    return result
  }

  switch (tool) {
    case 'routing': {
      if (action !== 'recommend') break
      const selection = await host.resolveExecutor({
        ...(data.agent !== undefined ? { agent: data.agent } : {}),
        ...(data.model !== undefined ? { model: data.model } : {}),
      })
      signal.throwIfAborted()
      return checked(await recommend(cwd, signal, data, selection, await host.evidence()))
    }
    case 'approvals': {
      if (action !== 'list') break
      const { rows, requests } = await host.approvals()
      const sessions = rows.filter(row => row.status === 'running' && !requests.some(item => item.target === row.id))
        .map(({ id, sessionId, agent, task, generation }) => ({ id, sessionId, agent, task, generation }))
      return checked({ ...await runSkill('pending', { projectId, requests }, cwd, signal),
        coverage: 'Codex project tasks only. User decisions in project conversation. Check other original sessions.', sessions })
    }
    case 'repos': {
      if (action === 'list' || action === 'link' || action === 'unlink') return checked(await host.repository())
      if (action !== 'plan') throw new Error('Invalid repository or stale version')
      if (!Array.isArray(data.items) || data.items.length > 512) throw new TypeError('Invalid repository plan')
      const items = data.items.map(planItem)
      return host.plan(async (snapshot, graph) => {
        const linked = new Map<string, { worktreeId: string; branch: string }[]>()
        for (const { linked: active, repositoryId, worktreeId, branch } of snapshot.targets) {
          if (!active) continue
          const targets = linked.get(repositoryId) ?? []
          targets.push({ worktreeId, branch })
          linked.set(repositoryId, targets)
        }
        const nodes = new Map(graph.map(node => [node.task, node]))
        const plan = items.map(item => {
          const node = nodes.get(item.workItemId)
          const state = node?.status === 'running' ? 'active' : node?.status === 'review' ? 'unknown' : node?.status ?? 'pending'
          return { ...item, state, dependsOn: [...new Set([...(node?.dependsOn ?? []), ...item.dependsOn])] }
        })
        const rows = await runSkill('plan', {
          repositories: [...linked].map(([repositoryId, targets]) => ({ repositoryId, targets })), items: plan,
        }, cwd, signal)
        return checked({ version: snapshot.version, rows })
      })
    }
    case 'automation':
      if (typeof action !== 'string' || !['create', 'query', 'update', 'pause', 'resume', 'cancel'].includes(action)) {
        throw new Error('invalid_input')
      }
      return checked(await host.automation())
    case 'git':
      if (action === 'refresh') return checked(await host.refresh())
  }
  throw new TypeError('Unavailable project tool action')
}
