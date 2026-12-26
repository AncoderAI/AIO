import type { CodingActivity, CodingActivityDelta, CodingDelta, CodingSession } from '../../src/types/coding'

type StreamEvent = { event: 'coding:delta'; payload: CodingDelta }
  | { event: 'coding:activity'; payload: CodingActivityDelta }
type CodingEvent = StreamEvent | { event: 'coding:changed'; payload: CodingSession }

// serde_json rejects lone surrogate escapes. Repair only the outgoing copy so
// the next provider update can still complete a pair in the live buffer.
export function unicodeSnapshot<T>(value: T): T {
  if (typeof value === 'string') return value.replace(/[\ud800-\udfff]/gu, '\ufffd') as T
  if (Array.isArray(value)) return value.map(unicodeSnapshot) as T
  if (!value || typeof value !== 'object') return value
  const copy = { ...value }
  for (const key in copy) copy[key] = unicodeSnapshot(copy[key])
  return copy
}

// One FIFO across sessions. Keep individual revisions intact for the CLI panel.
// Bound both dispatch work and frame size well below the host's 32 MiB limit.
const MAX_EVENTS = 128
const MAX_BYTES = 256 * 1024

export function createCodingEventBridge(write: (frame: string) => void) {
  const turns = new Map<string, { text: boolean; activity: boolean }>()
  const tails = new Map<string, Map<string, { high: string; offset?: number }>>()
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

  // Append-only consumers cannot replace a placeholder. Hold the last high
  // surrogate until the next contiguous chunk, even across timer flushes.
  function prepare(message: CodingEvent): CodingEvent {
    const { id } = message.payload
    if (message.event === 'coding:changed') {
      tails.delete(id)
      if (message.payload.status !== 'running') return message
    }
    const streams = tails.get(id) ?? new Map<string, { high: string; offset?: number }>()
    function split(key: string, value: string, offset?: number) {
      const previous = streams.get(key)
      streams.delete(key)
      if (previous && previous.offset === offset) {
        value = previous.high + value
        if (offset !== undefined) offset--
      }
      if (/[\ud800-\udbff]$/.test(value)) {
        streams.set(key, { high: value.slice(-1), offset: offset === undefined ? undefined : offset + value.length })
        value = value.slice(0, -1)
      }
      return { value, offset }
    }
    function activity(index: number, item: CodingActivity) {
      const key = index + ':' + item.id
      streams.delete(key)
      if (item.kind === 'reasoning') return { ...item, text: split(key, item.text).value }
      if (item.kind === 'command') return { ...item, output: split(key, item.output).value }
      return item
    }
    if (message.event === 'coding:delta') {
      const delta = message.payload
      const { value, offset } = split(String(delta.messageIndex), delta.chunk, delta.offset)
      message = { ...message, payload: { ...delta, chunk: value, offset: offset ?? delta.offset } }
    } else if (message.event === 'coding:activity') {
      const { messageIndex, updates } = message.payload
      message = { ...message, payload: { ...message.payload, updates: updates.map((update) =>
        update.type === 'upsert'
          ? { ...update, activity: activity(messageIndex, update.activity) }
          : { ...update, delta: split(messageIndex + ':' + update.id, update.delta).value }) } }
    } else {
      const messages = message.payload.messages.map((item, index) => ({
        ...item,
        text: split(String(index), item.text, 0).value,
        activities: item.activities?.map((entry) => activity(index, entry)),
      }))
      message = { ...message, payload: { ...message.payload, messages } }
    }
    if (streams.size) tails.set(id, streams)
    else tails.delete(id)
    return message
  }

  function publish(message: CodingEvent) {
    const { id, role, provider } = message.payload
    if (role === 'bot' || provider === 'grok-build') return
    const turn = turns.get(id)
    // Avoid allocating stream state and cloning payloads on ordinary text deltas.
    const plainText = message.event === 'coding:delta' && !tails.has(id)
      && !/[\ud800-\udfff]/u.test(id) && !/[\ud800-\udfff]/u.test(message.payload.cwd)
      && !/[\ud800-\udfff]/u.test(message.payload.chunk)
    const outgoing = plainText ? message : unicodeSnapshot(prepare(message))
    if (outgoing.event === 'coding:delta' && !outgoing.payload.chunk) return
    const frame = JSON.stringify(outgoing)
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
      tails.delete(session.id)
      if (session.provider === 'codex' && session.role !== 'bot') {
        turns.set(session.id, { text: false, activity: false })
      }
    },
    publish,
    flush,
  }
}
