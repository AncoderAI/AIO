import type { PrimeWorkApi, SubscriptionUsage } from '@/types/api'

const FRESH_FOR_MS = 30_000

interface SubscriptionSnapshot {
  usage: SubscriptionUsage[]
  fetchedAt: number
}

interface SubscriptionCache {
  snapshot?: SubscriptionSnapshot
  pending?: Promise<SubscriptionSnapshot>
}

const caches = new WeakMap<NonNullable<PrimeWorkApi['subscriptions']>, SubscriptionCache>()

function getCache(api: NonNullable<PrimeWorkApi['subscriptions']>): SubscriptionCache {
  let cache = caches.get(api)
  if (!cache) {
    cache = {}
    caches.set(api, cache)
  }
  return cache
}

export function peekSubscriptionUsage(): SubscriptionSnapshot | undefined {
  const api = window.prime?.subscriptions
  return api ? caches.get(api)?.snapshot : undefined
}

export async function loadSubscriptionUsage(force = false): Promise<SubscriptionSnapshot> {
  const api = window.prime?.subscriptions
  if (!api) throw new Error('Subscriptions are unavailable')

  const cache = getCache(api)
  if (cache.pending) return cache.pending
  if (!force && cache.snapshot && Date.now() - cache.snapshot.fetchedAt < FRESH_FOR_MS) return cache.snapshot

  const pending = Promise.resolve().then(async () => {
    const usage = await api.list()
    const snapshot = { usage, fetchedAt: Date.now() }
    cache.snapshot = snapshot
    return snapshot
  })
  cache.pending = pending
  try {
    return await pending
  } finally {
    cache.pending = undefined
  }
}

/** Populate the renderer cache before the subscription panel is opened. */
export async function prewarmSubscriptionUsage(): Promise<void> {
  await loadSubscriptionUsage().catch(() => undefined)
}
