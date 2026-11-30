import { useEffect, useState } from 'react'

const storageKey = 'aio.dual-workspace-layout.v1'
type WorkspaceLayout = 'split' | 'terminal-collapsed' | 'bot-collapsed'

function readLayout(): WorkspaceLayout {
  try {
    const stored = window.localStorage.getItem(storageKey)
    if (stored === 'terminal-collapsed' || stored === 'bot-collapsed') return stored
  } catch { /* Storage may be unavailable. */ }
  return 'split'
}

export function useDualWorkspaceLayout() {
  const [layout, setLayout] = useState(readLayout)
  useEffect(() => {
    try { window.localStorage.setItem(storageKey, layout) } catch { /* Storage may be unavailable. */ }
  }, [layout])
  return [layout, setLayout] as const
}
