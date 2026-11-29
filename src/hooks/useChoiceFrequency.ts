import { useCallback, useEffect, useState } from 'react'

type Counts = Record<string, number>

function readCounts(key: string | undefined): Counts {
  if (!key) return {}
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(key) ?? '{}')
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
    return Object.fromEntries(Object.entries(value).filter(([, count]) => Number.isSafeInteger(count) && count > 0))
  } catch { return {} }
}

export function useChoiceFrequency(menu?: string) {
  const storageKey = menu ? `aio.menu-frequency.${menu}.v1` : undefined
  const [counts, setCounts] = useState(() => readCounts(storageKey))
  const countSelection = useCallback((value: string) => {
    if (!storageKey) return
    setCounts((current) => ({ ...current, [value]: Math.min(Number.MAX_SAFE_INTEGER, (current[value] ?? 0) + 1) }))
  }, [storageKey])
  const rankOptions = useCallback(<Option extends { value: string }>(options: readonly Option[]): Option[] => (
    [...options].sort((a, b) => (counts[b.value] ?? 0) - (counts[a.value] ?? 0))
  ), [counts])
  useEffect(() => {
    if (!storageKey) return
    try { window.localStorage.setItem(storageKey, JSON.stringify(counts)) } catch { /* Storage may be unavailable. */ }
  }, [counts, storageKey])
  return { countSelection, rankOptions }
}
