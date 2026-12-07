import { useEffect, useMemo, useRef, useState } from 'react'

const FRESH_MS = 5 * 60_000
const CACHE_MAX_AGE_MS = 24 * 60 * 60_000

interface Catalog<Model> {
  scope: string
  models: Model[]
  fetchedAt: number
  loading?: boolean
  error?: boolean
}

function readCache<Model>(key: string, scope: string | undefined): Catalog<Model> | undefined {
  if (!scope) return
  try {
    const cached = JSON.parse(window.localStorage.getItem(key) ?? 'null') as Catalog<Model> | null
    if (cached?.scope === scope && Number.isFinite(cached.fetchedAt)
      && Array.isArray(cached.models) && Date.now() - cached.fetchedAt < CACHE_MAX_AGE_MS) return cached
  } catch {}
}

export function useModelCatalog<Model>(
  storageKey: string,
  scope: string | undefined,
  list: (scope: string) => Promise<Model[]>,
) {
  const [catalogs, setCatalogs] = useState<Record<string, Catalog<Model>>>({})
  const pending = useRef(new Map<string, symbol>())
  const cached = useMemo(() => readCache<Model>(storageKey, scope), [storageKey, scope])
  const catalog = scope === undefined ? undefined : (Object.hasOwn(catalogs, scope) ? catalogs[scope] : cached)
  useEffect(() => {
    if (scope === '') return
    pending.current.delete('')
    setCatalogs((previous) => {
      if (!Object.hasOwn(previous, '')) return previous
      const next = { ...previous }
      delete next['']
      return next
    })
  }, [scope])
  const refreshIfStale = () => {
    if (scope === undefined || pending.current.has(scope) || (catalog && Date.now() - catalog.fetchedAt < FRESH_MS)) return
    const request = Symbol()
    pending.current.set(scope, request)
    const current = catalog ?? { scope, models: [], fetchedAt: 0 }
    setCatalogs((previous) => ({ ...previous, [scope]: { ...current, loading: true, error: false } }))
    void Promise.resolve().then(() => list(scope)).then((models) => {
      if (pending.current.get(scope) !== request) return
      const snapshot = { scope, models, fetchedAt: Date.now() }
      setCatalogs((previous) => ({ ...previous, [scope]: snapshot }))
      if (scope) {
        try { window.localStorage.setItem(storageKey, JSON.stringify(snapshot)) } catch {}
      }
    }).catch(() => {
      if (pending.current.get(scope) === request) setCatalogs((previous) => ({ ...previous, [scope]: { ...current, error: true } }))
    }).finally(() => { if (pending.current.get(scope) === request) pending.current.delete(scope) })
  }
  return { models: catalog?.models ?? [], loading: catalog?.loading, error: catalog?.error, refreshIfStale }
}
