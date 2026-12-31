import type { BotDispatchAgent, BotDispatchModel, HeadlessProvider } from '../../../src/types/api'
import type { NamedBotTaskService } from '../bots/named-bot-tasks'
import { isProjectSessionId } from './commands'

type Scope = { projectId: string; cwd: string; ownerId: string }
type Change = { action: 'stop' | 'close' | 'restore' | 'reorder'; reason: string; position?: number }
export type ProjectBotManagement =
  | { action: 'list' }
  | { action: 'create'; name: string; agent: HeadlessProvider; model: string; prompt: string; reason: string; workspace?: 'worktree'; attachments?: string[] }
  | (Change & { id: string; generation: string })

export type ProjectTaskManagement = Pick<NamedBotTaskService, 'stop' | 'closeTask' | 'restoreTask' | 'reorder'>

interface Services {
  namedTasks?: Partial<ProjectTaskManagement>
  manageProjectBot?(scope: Scope, input: ProjectBotManagement, signal: AbortSignal): Promise<unknown>
  catalog?: {
    listAgents(): Promise<BotDispatchAgent[]>
    listModels(agent: HeadlessProvider, cwd: string, projectId?: string): Promise<BotDispatchModel[]>
  }
}

const attachmentId = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export function projectAttachmentIds(value: unknown): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some(id => typeof id !== 'string' || !attachmentId.test(id))
    || new Set(value.map(id => id.toLowerCase())).size !== value.length) {
    throw new TypeError('Expected attachments to be an array of unique UUIDs')
  }
  return value
}

function fields(data: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(data).some(key => !allowed.includes(key))) throw new TypeError('Unexpected management field')
}

function required(value: unknown, limit: number) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || value.length > limit) {
    throw new TypeError('Invalid management text')
  }
  return value
}

export async function manageProjectExecutor(
  services: Services | undefined, scope: Scope, bot: boolean, data: Record<string, unknown>, signal: AbortSignal,
) {
  const { action, generation, id, task, position } = data
  const manage = services?.manageProjectBot
  if (bot && manage && action === 'list') {
    fields(data, ['action'])
    return manage(scope, { action }, signal)
  }
  const reason = required(data.reason, 512)
  if (bot && manage && action === 'create') {
    fields(data, ['action', 'name', 'agent', 'model', 'prompt', 'reason', 'dependsOn', 'workspace', 'attachments'])
    const attachments = projectAttachmentIds(data.attachments)
    if (data.workspace !== undefined && data.workspace !== 'worktree') throw new TypeError('Invalid Bot workspace')
    const name = required(data.name, 128).trim()
    const prompt = required(data.prompt, 64 * 1024)
    const model = required(data.model, 256)
    const catalog = services?.catalog
    const agent = (await catalog?.listAgents())?.find(row => row.ready && row.id === data.agent)
    if (!catalog || !agent) throw new TypeError('Requested Bot agent is unavailable')
    const models = await catalog.listModels(agent.id, scope.cwd, scope.projectId)
    if (!models.some(row => row.id === model)) throw new TypeError('Requested Bot model is unavailable')
    signal.throwIfAborted()
    return manage(scope, { action, name, agent: agent.id, model, prompt, reason,
      ...(attachments === undefined ? {} : { attachments }),
      ...(data.workspace === 'worktree' ? { workspace: 'worktree' as const } : {}) }, signal)
  }
  if (action !== 'stop' && action !== 'close' && action !== 'restore' && action !== 'reorder') {
    throw new TypeError('Invalid management action')
  }
  fields(data, ['action', bot ? 'id' : 'task', 'generation', 'reason', ...(action === 'reorder' ? ['position'] : [])])
  const change: Change = { action, reason }
  if (action === 'reorder') {
    if (typeof position !== 'number' || !Number.isSafeInteger(position) || position < 1) throw new TypeError('Invalid position')
    change.position = position
  }
  if (bot) {
    if (!manage || !isProjectSessionId(id)) throw new TypeError('Expected a project Bot session')
    return manage(scope, { ...change, id, generation: required(generation, 256) }, signal)
  }
  if (typeof task !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(task)
    || typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1) {
    throw new TypeError('Expected a named project task and generation')
  }
  const tasks = services?.namedTasks
  const { ownerId } = scope
  if (action === 'stop' && tasks?.stop) return tasks.stop(ownerId, task, generation, undefined, reason)
  if (action === 'close' && tasks?.closeTask) return tasks.closeTask(ownerId, task, generation, undefined, reason)
  if (action === 'restore' && tasks?.restoreTask) return tasks.restoreTask(ownerId, task, generation, reason)
  if (action === 'reorder' && tasks?.reorder) return tasks.reorder(ownerId, task, generation, change.position!, reason)
  throw new TypeError('Project task management is unavailable')
}
