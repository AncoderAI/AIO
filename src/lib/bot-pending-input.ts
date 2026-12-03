export type BotPendingInputStatus = 'pending' | 'uncertain'

export interface BotPendingInput {
  id: string
  text: string
  submittedAt?: number
  status: BotPendingInputStatus
  attachmentNames?: string[]
}

export interface BotPendingInputCandidate {
  key: string
  conversationId: string
  entries: BotPendingInput[]
  sourceCwd?: string
  sourceBranch?: string
}

interface StoredBotPendingInputs {
  version: 1
  provider: string
  entries: BotPendingInput[]
  sourceCwd?: string
  sourceBranch?: string
}

const STORAGE_PREFIX = 'aio.bot-pending-input.v1'
const activeStorageKeys = new Map<string, number>()
const activityListeners = new Set<() => void>()
let activityVersion = 0

function publishActivityChange(): void {
  activityVersion += 1
  for (const listener of activityListeners) listener()
}

export function registerActiveBotPendingInput(key: string): () => void {
  activeStorageKeys.set(key, (activeStorageKeys.get(key) ?? 0) + 1)
  publishActivityChange()
  return () => {
    const count = activeStorageKeys.get(key)
    if (!count) return
    if (count === 1) activeStorageKeys.delete(key)
    else activeStorageKeys.set(key, count - 1)
    publishActivityChange()
  }
}

export function subscribeBotPendingInputActivity(listener: () => void): () => void {
  activityListeners.add(listener)
  return () => { activityListeners.delete(listener) }
}

export function getBotPendingInputActivityVersion(): number { return activityVersion }

export function botPendingInputStorageKey(projectId: string, conversationId: string, provider: string): string {
  return `${STORAGE_PREFIX}:${encodeURIComponent(projectId)}:${encodeURIComponent(conversationId)}:${encodeURIComponent(provider)}`
}

export function findBotPendingInputCandidates(
  storage: Storage,
  projectId: string,
  provider: string,
  excludeConversationId?: string,
): BotPendingInputCandidate[] {
  const prefix = `${STORAGE_PREFIX}:${encodeURIComponent(projectId)}:`
  const suffix = `:${encodeURIComponent(provider)}`
  const candidates: BotPendingInputCandidate[] = []
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index)
    if (!key?.startsWith(prefix) || !key.endsWith(suffix)) continue
    if (activeStorageKeys.has(key)) continue
    const encodedConversationId = key.slice(prefix.length, -suffix.length)
    let conversationId: string
    try { conversationId = decodeURIComponent(encodedConversationId) } catch { continue }
    if (!conversationId || conversationId === excludeConversationId) continue
    const entries = loadBotPendingInputs(storage, key, provider)
    let metadata: Partial<StoredBotPendingInputs> = {}
    try { metadata = JSON.parse(storage.getItem(key) ?? '{}') as Partial<StoredBotPendingInputs> } catch {}
    if (entries.length) candidates.push({
      key,
      conversationId,
      entries,
      sourceCwd: typeof metadata.sourceCwd === 'string' ? metadata.sourceCwd : undefined,
      sourceBranch: typeof metadata.sourceBranch === 'string' ? metadata.sourceBranch : undefined,
    })
  }
  return candidates.sort((left, right) => {
    const latest = (candidate: BotPendingInputCandidate) => Math.max(...candidate.entries.map(({ submittedAt }) => submittedAt ?? 0))
    return latest(right) - latest(left)
  })
}

export function removeBotPendingInput(storage: Storage, projectId: string, provider: string, id: string): void {
  const prefix = `${STORAGE_PREFIX}:${encodeURIComponent(projectId)}:`
  const suffix = `:${encodeURIComponent(provider)}`
  for (let index = storage.length - 1; index >= 0; index -= 1) {
    const key = storage.key(index)
    if (!key?.startsWith(prefix) || !key.endsWith(suffix)) continue
    try {
      const parsed = JSON.parse(storage.getItem(key) ?? 'null') as Partial<StoredBotPendingInputs> | null
      if (!parsed || !Array.isArray(parsed.entries)) continue
      const entries = parsed.entries.filter((entry) => entry?.id !== id)
      if (entries.length === parsed.entries.length) continue
      if (!entries.length) storage.removeItem(key)
      else storage.setItem(key, JSON.stringify({ ...parsed, entries }))
    } catch {}
  }
}

export function loadBotPendingInputs(storage: Storage, key: string, provider: string): BotPendingInput[] {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(key) ?? 'null')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
    const value = parsed as Partial<StoredBotPendingInputs>
    if (value.version !== 1 || value.provider !== provider || !Array.isArray(value.entries)) return []
    return value.entries.flatMap((entry): BotPendingInput[] => {
      if (!entry || typeof entry !== 'object') return []
      const candidate = entry as Partial<BotPendingInput>
      if (typeof candidate.id !== 'string' || !candidate.id
        || typeof candidate.text !== 'string' || !candidate.text.trim()
        || (candidate.status !== 'pending' && candidate.status !== 'uncertain')) return []
      return [{
        id: candidate.id,
        text: candidate.text,
        status: candidate.status,
        submittedAt: typeof candidate.submittedAt === 'number' && Number.isFinite(candidate.submittedAt) ? candidate.submittedAt : undefined,
        attachmentNames: Array.isArray(candidate.attachmentNames)
          ? candidate.attachmentNames.filter((name): name is string => typeof name === 'string' && Boolean(name))
          : undefined,
      }]
    })
  } catch {
    return []
  }
}

export function saveBotPendingInputs(
  storage: Storage,
  key: string,
  provider: string,
  entries: BotPendingInput[],
  source?: { cwd?: string; branch?: string },
): boolean {
  try {
    if (!entries.length) {
      storage.removeItem(key)
      return true
    }
    storage.setItem(key, JSON.stringify({
      version: 1,
      provider,
      entries,
      sourceCwd: source?.cwd,
      sourceBranch: source?.branch,
    } satisfies StoredBotPendingInputs))
    return true
  } catch {
    return false
  }
}
