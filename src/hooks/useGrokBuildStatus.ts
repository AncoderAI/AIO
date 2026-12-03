import { useEffect, useState } from 'react'
import type { GrokBuildStatus } from '@/types/api'

const STATUS_EVENT = 'aio:grok-build-status'

export function publishGrokBuildStatus(status: GrokBuildStatus): void {
  window.dispatchEvent(new CustomEvent<GrokBuildStatus>(STATUS_EVENT, { detail: status }))
}

export function useGrokBuildStatus(): GrokBuildStatus | undefined {
  const [status, setStatus] = useState<GrokBuildStatus>()
  const waiting = status?.status === 'waiting'

  useEffect(() => {
    const provider = window.prime?.grokBuild
    if (!provider) return
    let revision = 0
    let loading = false
    const receive = (event: Event) => {
      revision += 1
      setStatus((event as CustomEvent<GrokBuildStatus>).detail)
    }
    const refresh = () => {
      if (loading) return
      loading = true
      const requested = ++revision
      void provider.status().then((next) => {
        if (requested === revision) setStatus(next)
      }).catch(() => {
        if (requested === revision) setStatus({ status: 'failed' })
      }).finally(() => {
        loading = false
      })
    }
    window.addEventListener(STATUS_EVENT, receive)
    window.addEventListener('focus', refresh)
    refresh()
    const poll = waiting ? window.setInterval(refresh, 1_000) : undefined
    return () => {
      revision += 1
      window.removeEventListener(STATUS_EVENT, receive)
      window.removeEventListener('focus', refresh)
      if (poll !== undefined) window.clearInterval(poll)
    }
  }, [waiting])

  return status
}
