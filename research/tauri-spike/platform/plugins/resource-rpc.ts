const RESOURCE_IDS = ['review-checklist', 'handoff-checklist', 'onboarding-guide', 'wiki-search', 'trace-summary'] as const
export type ResourceId = (typeof RESOURCE_IDS)[number]

function isResourceId(value: unknown): value is ResourceId {
  return typeof value === 'string' && (RESOURCE_IDS as readonly string[]).includes(value)
}

export type ResourceBinding = Readonly<{
  subject: string
  projectId: string
  generation: number
  id: ResourceId
}>

type Method = 'resource.read' | 'resource.subscribe' | 'resource.unsubscribe'
type Changed = ResourceBinding & { method: 'resource.changed', version: 1 }
type Reply =
  | { ok: true, text?: string }
  | { ok: false, error: 'denied' | 'busy' | 'timeout' | 'failed' }

const denied = Object.freeze({ ok: false, error: 'denied' } as const)

function validKey(value: string) {
  return typeof value === 'string' && value.length <= 256 && !!value.trim()
}

// Accept decoded records only. Compare own data properties without invoking getters.
function parse(input: unknown, binding: ResourceBinding): Method | undefined {
  if (!input || typeof input !== 'object') return
  const prototype = Object.getPrototypeOf(input)
  if (prototype !== Object.prototype && prototype !== null) return
  const field = (key: string) => Object.getOwnPropertyDescriptor(input, key)?.value
  const method = field('method')
  if (method !== 'resource.read' && method !== 'resource.subscribe' && method !== 'resource.unsubscribe') return
  const subscription = method !== 'resource.read'
  if (Reflect.ownKeys(input).length !== (subscription ? 7 : 6)
    || field('version') !== 1 || (subscription && field('eventVersion') !== 1)
    || field('subject') !== binding.subject || field('projectId') !== binding.projectId
    || field('generation') !== binding.generation || field('id') !== binding.id) return
  return method
}

// Share one router across projects. Only the host binds channels and supplies the built-in reader.
export function createResourceRpc(
  read: (binding: ResourceBinding, signal: AbortSignal) => Promise<string>,
  maxConcurrent = 4,
  timeoutMs = 5000,
) {
  if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 64
    || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
    throw new RangeError('Invalid resource RPC limits')
  }
  let running = 0

  function bind(
    scope: ResourceBinding,
    authorize?: (binding: ResourceBinding, method: Method) => boolean,
    notify?: (event: Changed) => void,
  ) {
    const { subject, projectId, generation, id } = scope
    if (!validKey(subject) || !validKey(projectId) || !Number.isSafeInteger(generation)
      || generation < 0 || !isResourceId(id)) {
      throw new TypeError('Invalid resource binding')
    }
    const binding = Object.freeze({ subject, projectId, generation, id })
    const pending = new Set<() => void>()
    let revoked = false
    let subscribed = false

    function revoke() {
      revoked = true
      subscribed = false
      notify = undefined
      for (const cancel of pending) cancel()
    }

    function allowed(method: Method) {
      if (revoked) return false
      try {
        if (authorize?.(binding, method) === true && !revoked) return true
      } catch {
        // Authorization failures invalidate this generation.
      }
      revoke()
      return false
    }

    function readText(): Promise<Reply> {
      if (running >= maxConcurrent) return Promise.resolve({ ok: false, error: 'busy' })
      running++
      return new Promise(resolve => {
        const controller = new AbortController()
        const deadline = performance.now() + timeoutMs
        const timer = setTimeout(expire, timeoutMs)
        pending.add(cancel)

        function finish(reply: Reply) {
          if (!pending.delete(cancel)) return
          clearTimeout(timer)
          resolve(reply)
          if (!reply.ok) controller.abort()
        }

        function cancel() {
          finish(denied)
        }

        function expire() {
          finish({ ok: false, error: 'timeout' })
        }

        // A timed-out read still holds capacity until the underlying work settles.
        function settle(text?: string) {
          running--
          if (!pending.has(cancel) || !allowed('resource.read')) return
          if (performance.now() >= deadline) return expire()
          if (typeof text !== 'string' || text.length > 65536) {
            finish({ ok: false, error: 'failed' })
          } else {
            finish({ ok: true, text })
          }
        }

        try {
          Promise.resolve(read(binding, controller.signal)).then(settle, () => settle())
        } catch {
          settle()
        }
      })
    }

    function dispatch(input: unknown): Promise<Reply> {
      let method: Method | undefined
      try {
        method = parse(input, binding)
      } catch {
        return Promise.resolve(denied)
      }
      if (!method || !allowed(method)) return Promise.resolve(denied)
      if (method === 'resource.read') return readText()
      if (method === 'resource.subscribe' && !notify) return Promise.resolve(denied)
      subscribed = method === 'resource.subscribe'
      return Promise.resolve({ ok: true })
    }

    function invalidate() {
      if (!subscribed || !allowed('resource.subscribe')) return
      notify?.({ ...binding, method: 'resource.changed', version: 1 })
    }

    return { dispatch, revoke, invalidate }
  }

  return { bind }
}
