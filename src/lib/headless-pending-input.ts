import type { HeadlessProvider } from '../types/api'

export type PendingInputStatus = 'pending' | 'uncertain'
export type PendingInputRole = 'bot' | 'ordinary'

export interface PendingInput {
  id: string
  text: string
  submittedAt?: number
  status: PendingInputStatus
  attachmentNames?: string[]
  images?: Array<{ id: string; name: string; size: number; type: 'image'; data: string; mimeType: string }>
  handoffInstruction?: boolean
}

export interface PendingBotHandoff {
  from: HeadlessProvider
  reason: 'manual' | 'quota-low' | 'quota-exhausted'
  history: { role: 'user' | 'assistant'; text: string }[]
}

export interface PendingInputQueueState {
  entries: PendingInput[]
  handoff?: PendingBotHandoff
  /** Display metadata for the project and branch the queue came from. */
  sourceCwd?: string
  sourceBranch?: string
  /** The directory the interrupted turn actually ran in (a session worktree). */
  runCwd?: string
  /** Resume token of the last admitted turn, so restored inputs keep context. */
  resume?: string
  /** A job that was still running when the queue was last saved. */
  jobId?: string
  /** The user (or a failed turn) had paused the queue. */
  paused?: boolean
}

export interface PendingInputCandidate extends PendingInputQueueState {
  key: string
  identity: string
}

interface StoredPendingInputs extends PendingInputQueueState {
  version: 1
  provider: string
}

/** Bound a single queue so repeated dispatch or recovery cannot grow it forever. */
const MAX_STORED_PENDING_INPUTS = 50

// Keep the Bot prefix unchanged so pending input written by earlier releases is
// still recoverable. Ordinary headless turns use a separate namespace.
const STORAGE_PREFIXES: Record<PendingInputRole, string> = {
  bot: 'aio.bot-pending-input.v1',
  ordinary: 'aio.headless-pending-input.v1',
}
const activeStorageKeys = new Map<string, number>()
const activityListeners = new Set<() => void>()
let activityVersion = 0

function publishActivityChange(): void {
  activityVersion += 1
  for (const listener of activityListeners) listener()
}

export function registerActivePendingInput(key: string): () => void {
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

export function subscribePendingInputActivity(listener: () => void): () => void {
  activityListeners.add(listener)
  return () => { activityListeners.delete(listener) }
}

export function getPendingInputActivityVersion(): number { return activityVersion }

export function buildPendingInputStorageKey(
  role: PendingInputRole,
  projectId: string,
  identity: string,
  provider: string,
): string {
  return `${STORAGE_PREFIXES[role]}:${encodeURIComponent(projectId)}:${encodeURIComponent(identity)}:${encodeURIComponent(provider)}`
}

export function findPendingInputCandidates(
  storage: Storage,
  role: PendingInputRole,
  projectId: string,
  provider: string,
  excludeIdentity?: string,
): PendingInputCandidate[] {
  const prefix = `${STORAGE_PREFIXES[role]}:${encodeURIComponent(projectId)}:`
  const suffix = `:${encodeURIComponent(provider)}`
  const candidates: PendingInputCandidate[] = []
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index)
    if (!key?.startsWith(prefix) || !key.endsWith(suffix)) continue
    if (activeStorageKeys.has(key)) continue
    const encodedIdentity = key.slice(prefix.length, -suffix.length)
    let identity: string
    try { identity = decodeURIComponent(encodedIdentity) } catch { continue }
    if (!identity || identity === excludeIdentity) continue
    const state = loadPendingInputState(storage, key, provider)
    if (state.entries.length && !state.handoff) candidates.push({ key, identity, ...state })
  }
  return candidates.sort((left, right) => {
    const latest = (candidate: PendingInputCandidate) => Math.max(...candidate.entries.map(({ submittedAt }) => submittedAt ?? 0))
    return latest(right) - latest(left)
  })
}

export function removePendingInput(
  storage: Storage,
  role: PendingInputRole,
  projectId: string,
  provider: string,
  id: string,
): void {
  const prefix = `${STORAGE_PREFIXES[role]}:${encodeURIComponent(projectId)}:`
  const suffix = `:${encodeURIComponent(provider)}`
  for (let index = storage.length - 1; index >= 0; index -= 1) {
    const key = storage.key(index)
    if (!key?.startsWith(prefix) || !key.endsWith(suffix)) continue
    try {
      const parsed = JSON.parse(storage.getItem(key) ?? 'null') as Partial<StoredPendingInputs> | null
      if (!parsed || !Array.isArray(parsed.entries)) continue
      const entries = parsed.entries.filter((entry) => entry?.id !== id)
      if (entries.length === parsed.entries.length) continue
      if (!entries.length) storage.removeItem(key)
      else storage.setItem(key, JSON.stringify({ ...parsed, entries }))
    } catch {}
  }
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined
}

function readHandoff(value: PendingBotHandoff | undefined, provider: string): PendingBotHandoff | undefined {
  if (!value || !['claude', 'codex', 'omp', 'pi', 'grok-build'].includes(value.from)
    || value.from === provider || !['manual', 'quota-low', 'quota-exhausted'].includes(value.reason)
    || !Array.isArray(value.history) || value.history.length > 3) return
  const history = value.history.map(({ role, text }) => ({ role, text }))
  if (history.some(({ role, text }) => (role !== 'user' && role !== 'assistant')
    || typeof text !== 'string' || text.length > 4000)) return
  return { from: value.from, reason: value.reason, history }
}

export function loadPendingInputState(storage: Storage, key: string, provider: string): PendingInputQueueState {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(key) ?? 'null')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { entries: [] }
    const value = parsed as Partial<StoredPendingInputs>
    if (value.version !== 1 || value.provider !== provider || !Array.isArray(value.entries)) return { entries: [] }
    const handoff = readHandoff(value.handoff, provider)
    if (value.handoff && !handoff) return { entries: [] }
    const entries = value.entries.flatMap((entry): PendingInput[] => {
      if (!entry || typeof entry !== 'object') return []
      const candidate = entry as Partial<PendingInput>
      if (typeof candidate.id !== 'string' || !candidate.id
        || typeof candidate.text !== 'string' || (!candidate.text.trim() && !(Array.isArray(candidate.attachmentNames)
          && candidate.attachmentNames.some((name) => text(name))))
        || (candidate.status !== 'pending' && candidate.status !== 'uncertain')) return []
      return [{
        id: candidate.id,
        text: candidate.text,
        status: candidate.status,
        ...(handoff && candidate.handoffInstruction === true ? { handoffInstruction: true } : {}),
        submittedAt: typeof candidate.submittedAt === 'number' && Number.isFinite(candidate.submittedAt) ? candidate.submittedAt : undefined,
        ...(Array.isArray(candidate.images) && candidate.images.length > 0 && candidate.images.length <= 8
          && candidate.images.length === candidate.attachmentNames?.length
          && candidate.images.every((image, index) => image?.type === 'image'
            && typeof image.id === 'string' && typeof image.name === 'string' && image.name === candidate.attachmentNames?.[index]
            && Number.isSafeInteger(image.size) && image.size > 0 && image.size <= 1_350_000
            && typeof image.mimeType === 'string' && /^image\/(png|jpeg|gif|webp)$/i.test(image.mimeType)
            && typeof image.data === 'string' && image.data.length === Math.ceil(image.size / 3) * 4
            && /^[A-Za-z0-9+/]+={0,2}$/.test(image.data))
          && candidate.images.reduce((total, image) => total + image.size, 0) <= 1_350_000
          ? { images: candidate.images } : {}),
        attachmentNames: Array.isArray(candidate.attachmentNames)
          ? candidate.attachmentNames.filter((name): name is string => typeof name === 'string' && Boolean(name))
          : undefined,
      }]
    })
    if (!entries.length && !handoff) return { entries }
    return {
      entries,
      handoff,
      sourceCwd: text(value.sourceCwd),
      sourceBranch: text(value.sourceBranch),
      runCwd: text(value.runCwd),
      resume: text(value.resume),
      jobId: text(value.jobId),
      paused: value.paused === true ? true : undefined,
    }
  } catch {
    return { entries: [] }
  }
}

export function loadPendingInputs(storage: Storage, key: string, provider: string): PendingInput[] {
  return loadPendingInputState(storage, key, provider).entries
}

export interface PendingInputSource {
  handoff?: PendingBotHandoff
  cwd?: string
  branch?: string
  runCwd?: string
  resume?: string
  jobId?: string
  paused?: boolean
}

export function savePendingInputs(
  storage: Storage,
  key: string,
  provider: string,
  entries: PendingInput[],
  source?: PendingInputSource,
): boolean {
  try {
    if (entries.length > MAX_STORED_PENDING_INPUTS) return false
    if (!entries.length && !source?.handoff) {
      storage.removeItem(key)
      return true
    }
    storage.setItem(key, JSON.stringify({
      version: 1,
      provider,
      entries,
      handoff: source?.handoff,
      sourceCwd: source?.cwd,
      sourceBranch: source?.branch,
      runCwd: source?.runCwd,
      resume: source?.resume,
      jobId: source?.jobId,
      paused: source?.paused || undefined,
    } satisfies StoredPendingInputs))
    return true
  } catch {
    return false
  }
}

export function removePendingInputQueue(storage: Storage, key: string): void {
  try { storage.removeItem(key) } catch {}
}
