import type { CodingActivityDelta, CodingDelta, CodingSession } from '../../src/types/coding'

type StreamEvent = { event: 'coding:delta'; payload: CodingDelta }
  | { event: 'coding:activity'; payload: CodingActivityDelta }
type CodingEvent = StreamEvent | { event: 'coding:changed'; payload: CodingSession }

// One FIFO across sessions. Keep individual revisions intact for the CLI panel.
// Bound both dispatch work and frame size well below the host's 32 MiB limit.
const MAX_EVENTS = 128
const MAX_BYTES = 256 * 1024

export function createCodingEventBridge(write: (frame: string) => void) {
  const turns = new Map<string, { text: boolean; activity: boolean }>()
  const pending: string[] = []
  let bytes = 0
  let timer: ReturnType<typeof setTimeout> | undefined

  function flush() {
    if (!pending.length) return
    clearTimeout(timer)
    timer = undefined
    const frame = pending.length === 1 ? pending[0] : `{"event":"coding:batch","payload":[${pending.join(',')}]}`
    pending.length = 0
    bytes = 0
    write(frame)
  }

  function publish(message: CodingEvent) {
    const { id, role, provider } = message.payload
    if (role === 'bot' || provider === 'grok-build') return
    const turn = turns.get(id)
    const frame = JSON.stringify(message)
    if (message.event === 'coding:changed') {
      flush()
      if (message.payload.status !== 'running') turns.delete(id)
      write(frame)
      return
    }
    const kind = message.event === 'coding:delta' ? 'text' : 'activity'
    if (!turn?.[kind] || turns.size < 2) {
      if (turn) turn[kind] = true
      flush()
      write(frame)
      return
    }
    const size = Buffer.byteLength(frame)
    if (bytes + size > MAX_BYTES) flush()
    if (size >= MAX_BYTES) return write(frame)
    pending.push(frame)
    bytes += size
    if (pending.length >= MAX_EVENTS) flush()
    else timer ??= setTimeout(flush, 16)
  }

  return {
    admit(session: CodingSession) {
      if (session.provider === 'codex' && session.role !== 'bot') {
        turns.set(session.id, { text: false, activity: false })
      }
    },
    publish,
    flush,
  }
}
