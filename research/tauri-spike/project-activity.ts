import { randomInt } from 'node:crypto'

const maxProjects = 128
const maxChanges = 256
const stateToken = /^[\w.:-]{1,64}$/

type Change = { cursor: number; kind: string; id: string; status: string; version?: string }

/** Independent, non-consuming project history. Only identifiers and state codes belong here. */
export class ProjectActivity {
  private readonly projects = new Map<string, Change[]>()
  private cursorFloor: number

  // Keep numeric CLI cursors within 15 digits while separating in-memory journals across restarts.
  constructor(private readonly origin = randomInt(1, 2 ** 47)) {
    this.cursorFloor = origin
  }

  record(ownerProjectId: string, kind: string, id: string, status: string, version?: string) {
    if (!ownerProjectId || ownerProjectId.length > 512 || !stateToken.test(kind) || !stateToken.test(status)) return
    if (!id || id.length > 512 || /[\r\n]/.test(id)) return

    const history = this.projects.get(ownerProjectId) ?? []
    // Search only retained state so a stream of unique IDs cannot grow a separate index.
    for (let i = history.length - 1; i >= 0; i--) {
      const previous = history[i]
      if (previous.kind !== kind || previous.id !== id) continue
      if (previous.status === status && previous.version === version) return
      break
    }

    this.projects.delete(ownerProjectId)
    if (this.projects.size >= maxProjects) {
      const oldest = this.projects.entries().next().value
      if (oldest) {
        // Leave a gap so even the last cursor before eviction triggers a reset.
        this.cursorFloor = Math.max(this.cursorFloor, (oldest[1].at(-1)?.cursor ?? 0) + 1)
        this.projects.delete(oldest[0])
      }
    }
    const cursor = (history.at(-1)?.cursor ?? this.cursorFloor) + 1
    history.push({ cursor, kind, id, status, ...(version ? { version } : {}) })
    if (history.length > maxChanges) history.shift()
    this.projects.set(ownerProjectId, history)
  }

  /** On reset, refresh the board. The returned history may cover only part of the gap. */
  changes(ownerProjectId: string, since = 0) {
    const history = this.projects.get(ownerProjectId) ?? []
    const cursor = history.at(-1)?.cursor ?? 0
    const base = cursor - history.length
    if (since === 0 && base === this.origin) since = base
    const reset = !Number.isSafeInteger(since) || since < base || since > cursor
    const changes = history.slice(reset ? 0 : since - base).map((change) => ({ ...change }))
    return { cursor, reset, changes }
  }
}
