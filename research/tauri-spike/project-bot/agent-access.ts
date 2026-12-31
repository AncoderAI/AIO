import { botConversationOwnerId } from '../contracts/bot-conversation'
import { isContinuationId } from '../contracts/continuation-id'

export function projectTaskOwner(projectId: string, cwd: string, coordinator: string) {
  return 'project:' + botConversationOwnerId(projectId, cwd, coordinator)
}

// Map only these method/path pairs to the shared named-task handlers.
export function projectAgentPath(url: URL, method?: string) {
  if (!url.pathname.startsWith('/v1/project-')) return
  const path = '/v1/' + url.pathname.slice('/v1/project-'.length)
  const task = /^\/v1\/tasks\/([A-Za-z0-9][A-Za-z0-9_-]{0,63})(\/input)?$/.exec(path)
  const read = method === 'GET' && (path === '/v1/agents' || /^\/v1\/agents\/[a-z-]+\/models$/.test(path)
    || path === '/v1/tasks' || (task && !task[2]))
  const write = method === 'POST' && (path === '/v1/task-plans' || task?.[2])
  if (!read && !write) return
  for (const key of url.searchParams.keys()) {
    if (!read || !task || !['generation', 'waitMs'].includes(key) || url.searchParams.getAll(key).length !== 1) {
      throw new TypeError('Invalid Project Bot task query')
    }
  }
  return path
}

function requireFields(input: unknown, fields: string[]) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !fields.includes(key))) {
    throw new TypeError('Invalid Project Bot task fields')
  }
}

export function validateProjectTaskBody(input: Record<string, unknown>, operation: 'plan' | 'input') {
  if (operation === 'input') return requireFields(input, ['prompt', 'requestId', 'dependsOn', 'repository'])
  requireFields(input, ['tasks', 'requestId', 'dependsOn', 'repository'])
  if (input.requestId !== undefined && !isContinuationId(input.requestId)) {
    throw new TypeError('Invalid dispatch request ID')
  }
  if (Array.isArray(input.tasks)) {
    for (const task of input.tasks) requireFields(task, ['task', 'agent', 'model', 'prompt', 'reason', 'replaces'])
  }
}
