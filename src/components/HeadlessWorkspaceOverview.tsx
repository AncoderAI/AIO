import { GitBranch, Grid2X2, List, X } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import './HeadlessWorkspaceOverview.css'

export interface HeadlessWorkspaceOverviewEntry {
  id: string
  title: string
  agent?: string
  branch?: string
  cwd?: string
  running?: boolean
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
  const [layout, setLayout] = useState<'grid' | 'list'>('grid')
  const wasVisible = useRef(visible)
  const lastOpened = useRef<HTMLButtonElement | null>(null)
  const chinese = locale.startsWith('zh')
  const running = entries.filter((entry) => entry.running).length

  useEffect(() => {
    const becameVisible = visible && !wasVisible.current
    wasVisible.current = visible
    if (!becameVisible || !lastOpened.current?.isConnected) return
    const frame = window.requestAnimationFrame(() => lastOpened.current?.focus({ preventScroll: true }))
    return () => window.cancelAnimationFrame(frame)
  }, [visible])

  return (
    <section className="headless-workspace-overview" hidden={!visible} aria-label={chinese ? '无头工作区会话' : 'Headless workspace sessions'}>
      <header className="headless-workspace-overview__header">
        <div>
          <strong>{chinese ? '无头工作区' : 'Headless workspace'}</strong>
          <span>{chinese
            ? `${entries.length} 个会话${running ? ` · ${running} 个运行中` : ''}`
            : `${entries.length} ${entries.length === 1 ? 'session' : 'sessions'}${running ? ` · ${running} running` : ''}`}</span>
        </div>
        <div className="headless-workspace-overview__actions">
          <div className="headless-workspace-overview__layout" role="group" aria-label={chinese ? '会话布局' : 'Session layout'}>
            <button type="button" aria-label={chinese ? '平铺' : 'Grid'} aria-pressed={layout === 'grid'} title={chinese ? '平铺' : 'Grid'} onClick={() => setLayout('grid')}>
              <Grid2X2 size={14} />
            </button>
            <button type="button" aria-label={chinese ? '列表' : 'List'} aria-pressed={layout === 'list'} title={chinese ? '列表' : 'List'} onClick={() => setLayout('list')}>
              <List size={15} />
            </button>
          </div>
          {children}
        </div>
      </header>
      <div className="headless-workspace-overview__scroll">
        {entries.length ? (
          <div className="headless-workspace-overview__items" data-layout={layout}>
            {entries.map((entry) => {
              const agent = entry.agent?.trim()
              const location = entry.branch || entry.cwd
              return (
                <article className="headless-workspace-card" key={entry.id}>
                  <button className="headless-workspace-card__open" type="button" aria-label={(chinese ? '打开会话：' : 'Open session: ') + entry.title} onClick={(event) => {
                    lastOpened.current = event.currentTarget
                    entry.onOpen()
                  }}>
                    <span className="headless-workspace-card__topline">
                      <span className="headless-workspace-card__agent">
                        <span className="headless-workspace-card__avatar" aria-hidden="true">{(agent || '?').slice(0, 1).toUpperCase()}</span>
                        {agent || (chinese ? '无头会话' : 'Headless session')}
                      </span>
                      <span className="headless-workspace-card__status" data-running={entry.running || undefined}>
                        {entry.running ? (chinese ? '运行中' : 'Running') : (chinese ? '已打开' : 'Open')}
                      </span>
                    </span>
                    <strong className="headless-workspace-card__title">{entry.title}</strong>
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
