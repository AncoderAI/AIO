import type {
  CodingActivity,
  CodingActivityStatus,
  CodingActivityUpdate,
  CodingToolActivity,
} from '../types/coding'

export const MAX_CODING_ACTIVITIES = 200
export const MAX_CODING_ACTIVITY_CHARS = 32 * 1024

export function fileToolDetails(name: string, args: unknown): Pick<CodingToolActivity, 'filePaths' | 'pattern'> {
  if (!args || typeof args !== 'object') return {}
  const input = args as Record<string, unknown>
  const search = /^(grep|glob)$/i.test(name)
  const path = /^notebookEdit$/i.test(name) ? input.notebook_path
    : /^(read|edit|write|grep|glob)$/i.test(name) ? input.file_path ?? input.path
      : undefined
  return {
    ...(typeof path === 'string' && path.trim() ? { filePaths: [path.slice(0, 4096)] } : {}),
    ...(search && typeof input.pattern === 'string' && input.pattern.trim() ? { pattern: input.pattern.slice(0, 4096) } : {}),
  }
}

function appendBounded(current: string, delta: string): string {
  if (!delta || current.length >= MAX_CODING_ACTIVITY_CHARS) return current
  return (current + delta).slice(0, MAX_CODING_ACTIVITY_CHARS)
}

function appendActivity(activities: CodingActivity[], activity: CodingActivity): CodingActivity[] {
  const next = [...activities, activity]
  return next.length > MAX_CODING_ACTIVITIES ? next.slice(next.length - MAX_CODING_ACTIVITIES) : next
}

export function applyCodingActivityUpdate(
  activities: CodingActivity[],
  update: CodingActivityUpdate,
): CodingActivity[] {
  const id = update.type === 'upsert' ? update.activity.id : update.id
  const index = activities.findIndex((activity) => activity.id === id)

  if (update.type === 'upsert') {
    const activity = update.activity.kind === 'reasoning'
      ? { ...update.activity, text: update.activity.text.length > MAX_CODING_ACTIVITY_CHARS ? update.activity.text.slice(0, MAX_CODING_ACTIVITY_CHARS) : update.activity.text }
      : update.activity.kind === 'command'
        ? { ...update.activity, output: update.activity.output.slice(0, MAX_CODING_ACTIVITY_CHARS) }
        : { ...update.activity, filePaths: update.activity.filePaths?.slice(0, MAX_CODING_ACTIVITIES) }
    if (index < 0) return appendActivity(activities, activity)
    const next = [...activities]
    next[index] = activity
    return next
  }

  const delta = update.delta
  if (!delta) return activities
  if (index < 0) {
    const activity: CodingActivity = update.type === 'reasoning-delta'
      ? { id, kind: 'reasoning', text: delta.length > MAX_CODING_ACTIVITY_CHARS ? delta.slice(0, MAX_CODING_ACTIVITY_CHARS) : delta, status: 'running' }
      : { id, kind: 'command', command: '', output: delta.length > MAX_CODING_ACTIVITY_CHARS ? delta.slice(0, MAX_CODING_ACTIVITY_CHARS) : delta, status: 'running' }
    return appendActivity(activities, activity)
  }

  const current = activities[index]
  if (update.type === 'reasoning-delta') {
    if (current.kind !== 'reasoning') return activities
    const text = appendBounded(current.text, delta)
    if (text === current.text) return activities
    const next = [...activities]
    next[index] = { ...current, text }
    return next
  }

  if (current.kind !== 'command') return activities
  const output = appendBounded(current.output, delta)
  if (output === current.output) return activities
  const next = [...activities]
  next[index] = { ...current, output }
  return next
}

export function applyCodingActivityUpdates(
  activities: CodingActivity[],
  updates: readonly CodingActivityUpdate[],
): CodingActivity[] {
  let next = activities
  for (const update of updates) next = applyCodingActivityUpdate(next, update)
  return next
}

export function finalizeCodingActivities(
  activities: CodingActivity[],
  status: CodingActivityStatus,
): CodingActivity[] {
  let changed = false
  const next = activities.map((activity) => {
    if (activity.status !== 'running') return activity
    changed = true
    return { ...activity, status }
  })
  return changed ? next : activities
}

const ACTIVITY_STATUSES: readonly CodingActivityStatus[] = ['running', 'completed', 'failed', 'interrupted']

function isStatus(value: unknown): value is CodingActivityStatus {
  return typeof value === 'string' && (ACTIVITY_STATUSES as readonly string[]).includes(value)
}

export function isCodingActivity(value: unknown): value is CodingActivity {
  if (!value || typeof value !== 'object') return false
  const activity = value as Record<string, unknown>
  if (typeof activity.id !== 'string' || !activity.id || !isStatus(activity.status)) return false
  if (activity.textOffset !== undefined && (typeof activity.textOffset !== 'number' || !Number.isSafeInteger(activity.textOffset) || activity.textOffset < 0)) return false
  if (activity.kind === 'reasoning') return typeof activity.text === 'string'
  if (activity.kind === 'tool') return typeof activity.name === 'string'
    && (activity.pattern === undefined || typeof activity.pattern === 'string')
    && (activity.filePaths === undefined || (Array.isArray(activity.filePaths) && activity.filePaths.every((path) => typeof path === 'string')))
  if (activity.kind === 'command') {
    return typeof activity.command === 'string' && typeof activity.output === 'string'
      && (activity.exitCode === undefined || Number.isSafeInteger(activity.exitCode))
  }
  return false
}
