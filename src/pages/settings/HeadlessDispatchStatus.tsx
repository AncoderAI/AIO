import { useEffect, useState } from 'react'
import type { HeadlessDispatchStatus as DispatchStatus } from '@/types/api'
import { useI18n } from '@/lib/i18n'

export function HeadlessDispatchStatus() {
  const { locale } = useI18n()
  const [status, setStatus] = useState<DispatchStatus>()
  useEffect(() => {
    const read = window.prime?.headless?.dispatchStatus
    if (!read) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const refresh = async () => {
      try {
        const snapshot = await read()
        if (!stopped) setStatus(snapshot)
      } catch {
        if (!stopped) setStatus(undefined)
      }
      if (!stopped) timer = setTimeout(() => { void refresh() }, 2000)
    }
    void refresh()
    return () => { stopped = true; clearTimeout(timer) }
  }, [])

  if (!status) return null
  const chinese = locale.startsWith('zh')
  const pressure = chinese
    ? { none: '资源正常', cpu: 'CPU 繁忙，暂停扩容', memory: '可用内存不足，暂停新增', 'cpu-memory': 'CPU 和内存紧张，暂停新增', unknown: '暂时无法读取资源状态' }
    : { none: 'Resources available', cpu: 'High CPU load, expansion paused', memory: 'Low available memory, starts paused', 'cpu-memory': 'CPU and memory pressure, starts paused', unknown: 'Resource readings unavailable' }
  const reason = status.pressure !== 'none' ? pressure[status.pressure]
    : status.reason === 'resource-limited' ? (chinese ? '受 CPU 或可用内存限制' : 'Limited by CPU or available memory')
      : status.reason === 'ramping' ? (chinese ? '正在分批增加额度' : 'Increasing capacity in steps')
        : status.automatic ? pressure.none : (chinese ? '使用固定上限' : 'Using fixed limit')
  return <div className="settings-row">
    <span><strong>{chinese ? '当前无头任务派发' : 'Headless task dispatch'}</strong>
      <small>{chinese
        ? `有效上限 ${status.effectiveLimit} · 运行 ${status.activeCount} · 排队 ${status.pendingCount} · ${reason}`
        : `Effective limit ${status.effectiveLimit} · ${status.activeCount} active · ${status.pendingCount} queued · ${reason}`}</small>
    </span>
  </div>
}
