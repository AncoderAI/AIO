import { GitBranch, X } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import './HeadlessWorkspaceOverview.css'

export interface HeadlessWorkspaceOverviewEntry {
  id: string
  title: string
  agent?: string
  branch?: string
  cwd?: string
  running?: boolean
  pendingStart?: 'starting' | 'queued'
  unsent?: boolean
  lastActivityAt?: number
  preview?: string
  onPrefetch?(): void
  onOpen(): void
  onClose?(): void
}

interface HeadlessWorkspaceOverviewProps {
  entries: HeadlessWorkspaceOverviewEntry[]
  locale: string
  children?: ReactNode
  visible: boolean
}

export function HeadlessWorkspaceOverview({ entries, locale, children, visible }: HeadlessWorkspaceOverviewProps) {
  const [lockedOrder, setLockedOrder] = useState<string[]>()
  const wasVisible = useRef(visible)
  const lastOpened = useRef<HTMLButtonElement | null>(null)
  const itemsRef = useRef<HTMLDivElement | null>(null)
  const prefetchTimer = useRef<number | undefined>(undefined)
  const previewTimer = useRef<number | undefined>(undefined)
  const [previewId, setPreviewId] = useState<string>()
  const pointerInsideItems = useRef(false)
  const focusInsideItems = useRef(false)
  const chinese = locale.startsWith('zh')
  const entriesById = new Map(entries.map((entry) => [entry.id, entry]))
  const orderedEntries = lockedOrder
    ? [
        ...lockedOrder.flatMap((id) => entriesById.get(id) ?? []),
        ...entries.filter((entry) => !lockedOrder.includes(entry.id)),
      ]
    : entries

  const lockOrder = () => setLockedOrder((current) => current ?? entries.map((entry) => entry.id))

  const releaseOrder = () => {
    if (!pointerInsideItems.current && !focusInsideItems.current) setLockedOrder(undefined)
  }

  const cancelPrefetch = () => {
    if (prefetchTimer.current === undefined) return
    window.clearTimeout(prefetchTimer.current)
    prefetchTimer.current = undefined
  }

  const clearPreviewTimer = () => {
    window.clearTimeout(previewTimer.current)
    previewTimer.current = undefined
  }

  const cancelPreview = () => {
    clearPreviewTimer()
    setPreviewId(undefined)
  }

  const schedulePreview = (id: string) => {
    cancelPreview()
    previewTimer.current = window.setTimeout(() => {
      previewTimer.current = undefined
      setPreviewId(id)
    }, 1_000)
  }

  const prefetch = (entry: HeadlessWorkspaceOverviewEntry, delay = 0) => {
    cancelPrefetch()
    if (!entry.onPrefetch) return
    if (!delay) {
      entry.onPrefetch()
      return
    }
    prefetchTimer.current = window.setTimeout(() => {
      prefetchTimer.current = undefined
      entry.onPrefetch?.()
    }, delay)
  }

  useEffect(() => {
    const becameVisible = visible && !wasVisible.current
    wasVisible.current = visible
    if (!becameVisible || !lastOpened.current?.isConnected) return
    const frame = window.requestAnimationFrame(() => lastOpened.current?.focus({ preventScroll: true }))
    return () => window.cancelAnimationFrame(frame)
  }, [visible])

  useEffect(() => {
    if (!visible) {
      cancelPrefetch()
      cancelPreview()
      pointerInsideItems.current = false
      focusInsideItems.current = false
      setLockedOrder(undefined)
    }
    return () => {
      cancelPrefetch()
      clearPreviewTimer()
    }
  }, [visible])

  useEffect(() => {
    if (!focusInsideItems.current || itemsRef.current?.contains(document.activeElement)) return
    focusInsideItems.current = false
    releaseOrder()
  }, [entries])

  return (
    <section className="headless-workspace-overview" hidden={!visible} aria-label={chinese ? '无头工作区会话' : 'Headless workspace sessions'}>
      {children && <div className="headless-workspace-overview__actions">{children}</div>}
      <div className="headless-workspace-overview__scroll">
        {entries.length ? (
          <div ref={itemsRef} className="headless-workspace-overview__items"
            onPointerEnter={(event) => {
              if (event.pointerType !== 'mouse' && event.pointerType !== 'pen') return
              pointerInsideItems.current = true
              lockOrder()
            }}
            onPointerLeave={(event) => {
              if (event.pointerType !== 'mouse' && event.pointerType !== 'pen') return
              pointerInsideItems.current = false
              releaseOrder()
            }}
            onFocusCapture={() => {
              focusInsideItems.current = true
              lockOrder()
            }}
            onBlurCapture={(event) => {
              if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return
              focusInsideItems.current = false
              releaseOrder()
            }}>
            {orderedEntries.map((entry) => {
              const agent = entry.agent?.trim()
              const location = entry.branch || entry.cwd
              const activity = entry.lastActivityAt ? activityLabel(entry.lastActivityAt, locale) : undefined
              const status = entry.pendingStart
                ? { label: entry.pendingStart === 'queued' ? (chinese ? '排队中' : 'Queued') : (chinese ? '启动中' : 'Starting'), title: undefined, kind: 'running' }
                : entry.running
                ? { label: chinese ? '运行中' : 'Running', title: undefined, kind: 'running' }
                : entry.unsent
                  ? { label: chinese ? '待发送' : 'Ready to send', title: undefined, kind: 'unsent' }
                  : activity
              return (
                <article className="headless-workspace-card" key={entry.id}
                  onPointerEnter={(event) => {
                    if (event.pointerType === 'mouse' || event.pointerType === 'pen') schedulePreview(entry.id)
                  }}
                  onPointerLeave={(event) => {
                    if (event.pointerType === 'mouse' || event.pointerType === 'pen') cancelPreview()
                  }}
                  onPointerCancel={cancelPreview}>
                  <button className="headless-workspace-card__open" type="button" aria-label={(chinese ? '打开会话：' : 'Open session: ') + entry.title}
                    onPointerEnter={(event) => { if (event.pointerType === 'mouse' || event.pointerType === 'pen') prefetch(entry, 150) }}
                    onPointerLeave={cancelPrefetch}
                    onPointerCancel={cancelPrefetch}
                    onFocus={(event) => { if (event.currentTarget.matches(':focus-visible')) prefetch(entry) }}
                    onClick={(event) => {
                      cancelPrefetch()
                      lastOpened.current = event.currentTarget
                      entry.onOpen()
                    }}>
                    <span className="headless-workspace-card__topline">
                      <span className="headless-workspace-card__agent">
                        <span className="headless-workspace-card__avatar" aria-hidden="true">{(agent || '?').slice(0, 1).toUpperCase()}</span>
                        {agent || (chinese ? '无头会话' : 'Headless session')}
                      </span>
                      {status ? <span className="headless-workspace-card__status" data-status={status.kind} title={status.title} aria-label={status.title}>{status.label}</span> : null}
                    </span>
                    <CardText title={entry.title} preview={entry.preview} active={previewId === entry.id} />
                    {location ? <span className="headless-workspace-card__location" title={entry.cwd || entry.branch}>
                      <GitBranch size={12} aria-hidden="true" />
                      {location}
                    </span> : null}
                  </button>
                  {entry.onClose ? <button className="headless-workspace-card__close" type="button" aria-label={(chinese ? '关闭会话：' : 'Close session: ') + entry.title} title={chinese ? '关闭会话' : 'Close session'} onClick={entry.onClose}>
                    <X size={14} />
                  </button> : null}
                </article>
              )
            })}
          </div>
        ) : <p className="headless-workspace-overview__empty">{chinese ? '当前项目还没有打开的无头会话。' : 'This project has no open headless sessions.'}</p>}
      </div>
    </section>
  )
}

function CardText({ title, preview, active }: { title: string; preview?: string; active: boolean }) {
  const content = active && preview?.trim() ? preview.trim() : title
  const scrolling = active && Boolean(preview?.trim())
  const textRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    const element = textRef.current
    if (!element) return
    element.scrollTop = 0
    if (!scrolling || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return
    let timer: number | undefined
    let cancelled = false
    const step = () => {
      if (cancelled) return
      const end = Math.max(0, element.scrollHeight - element.clientHeight)
      if (!end) return
      if (element.scrollTop >= end) {
        timer = window.setTimeout(() => {
          element.scrollTop = 0
          timer = window.setTimeout(step, 600)
        }, 1_000)
        return
      }
      element.scrollTop = Math.min(end, element.scrollTop + 1)
      timer = window.setTimeout(step, 40)
    }
    step()
    return () => {
      cancelled = true
      window.clearTimeout(timer)
      element.scrollTop = 0
    }
  }, [content, scrolling])

  return <strong ref={textRef} className={scrolling ? 'headless-workspace-card__title is-preview' : 'headless-workspace-card__title'}>{content}</strong>
}

function activityLabel(timestamp: number, locale: string) {
  const date = new Date(timestamp)
  if (!Number.isFinite(date.getTime())) return undefined
  const seconds = Math.round((timestamp - Date.now()) / 1_000)
  const absolute = Math.abs(seconds)
  const relative = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' })
  const label = absolute < 60 ? relative.format(seconds, 'second')
    : absolute < 3_600 ? relative.format(Math.round(seconds / 60), 'minute')
      : absolute < 86_400 ? relative.format(Math.round(seconds / 3_600), 'hour')
        : absolute < 604_800 ? relative.format(Math.round(seconds / 86_400), 'day')
          : date.toLocaleDateString(locale, { month: 'short', day: 'numeric' })
  const prefix = locale.startsWith('zh') ? '最近活动' : 'Last active'
  return { label, title: `${prefix}${locale.startsWith('zh') ? '：' : ': '}${date.toLocaleString(locale)}`, kind: 'activity' }
}
