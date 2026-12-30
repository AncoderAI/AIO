export const PROJECT_BOT_COMMANDS = [
  'project-changes', 'project-overview', 'project-context',
  'project-status', 'project-board', 'project-sessions', 'project-worktrees', 'project-terminals', 'project-read',
] as const

export type ProjectBotCommand = typeof PROJECT_BOT_COMMANDS[number]

export function isProjectBotCommand(value: unknown): value is ProjectBotCommand {
  return PROJECT_BOT_COMMANDS.some((command) => command === value)
}

export function isProjectSessionId(id: unknown): id is string {
  return typeof id === 'string' && /^(coding|omp):[A-Za-z0-9_.:@-]{1,129}$/.test(id)
}

export function projectBotQuery(command: ProjectBotCommand, params: URLSearchParams) {
  const id = params.get('id') ?? undefined
  const before = params.get('before') ?? undefined
  const offset = params.get('offset') ?? undefined
  const limit = params.get('limit') ?? undefined
  const snapshot = params.get('snapshot')
  const allowed = command === 'project-status' || command === 'project-context' ? []
    : command === 'project-changes' ? ['since', 'limit']
    : command === 'project-overview' ? ['offset', 'limit', 'snapshot']
    : command === 'project-read' ? ['id', 'before', 'limit'] : ['offset', 'limit']
  if ([...params.keys()].some((key) => !allowed.includes(key) || params.getAll(key).length !== 1)) {
    throw new TypeError('Invalid Project Bot query options')
  }
  if (command === 'project-read' && (!id || !/^[A-Za-z0-9_.:@-]{1,136}$/.test(id))) {
    throw new TypeError('project-read requires a valid --id')
  }
  if (before !== undefined && (!id || !/^(coding|omp):/.test(id) || !/^\d{1,16}(?::[1-9]\d{0,15})?$/.test(before))) {
    throw new TypeError('Invalid --before cursor')
  }
  if (offset !== undefined && (!/^\d{1,10}$/.test(offset) || Number(offset) > 1_000_000_000)) throw new TypeError('Invalid --offset')
  if (limit !== undefined && (!/^\d{1,2}$/.test(limit) || Number(limit) < 1 || Number(limit) > 50)) {
    throw new TypeError('--limit must be between 1 and 50')
  }
  const since = params.get('since')
  if (snapshot !== null && !/^[a-f0-9]{64}$/.test(snapshot)) throw new TypeError('Invalid --snapshot')
  if (command === 'project-overview' && Number(offset) > 0 && snapshot === null) {
    throw new TypeError('project-overview requires --snapshot for subsequent pages')
  }
  if (since !== null && !/^\d{1,15}$/.test(since)) throw new TypeError('Invalid --since cursor')
  return {
    id, before, ...(since === null ? {} : { since: Number(since) }),
    ...(snapshot === null ? {} : { snapshot }),
    offset: Number(offset ?? 0), limit: Number(limit ?? (command === 'project-read' ? 8 : 12)),
  }
}
