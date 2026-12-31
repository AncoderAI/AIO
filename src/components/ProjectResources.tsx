import { FileText } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useI18n } from '@/lib/i18n'
import type { PrimeWorkApi, ProjectResource } from '@/types/api'

interface ProjectResourcesProps {
  resources: NonNullable<PrimeWorkApi['plugins']['resources']>
  projectId: string
  projectPath: string
}

export function ProjectResources({ resources, projectId, projectPath }: ProjectResourcesProps) {
  const { locale, t } = useI18n()
  const zh = locale === 'zh-CN'
  const [items, setItems] = useState<ProjectResource[]>([])
  const [busy, setBusy] = useState(true)
  const [failure, setFailure] = useState<'list' | 'bind' | 'unbind' | null>(null)
  const latest = useRef(0)
  const request = useCallback(async (item?: ProjectResource) => {
    const current = ++latest.current
    const action = !item ? 'list' : item.bound ? 'unbind' : 'bind'
    setBusy(true)
    setFailure(null)
    try {
      const result = await resources({ projectId, projectPath, action, ...(item && { id: item.id }) })
      if (current === latest.current) setItems(result)
    } catch {
      if (current !== latest.current) return
      setItems([])
      setFailure(action)
    } finally {
      if (current === latest.current) setBusy(false)
    }
  }, [resources, projectId, projectPath])

  useEffect(() => {
    void request()
    return () => { latest.current++ }
  }, [request])

  const errors = zh
    ? { list: '资源加载失败', bind: '资源绑定失败', unbind: '资源解绑失败' }
    : { list: 'Could not load resources', bind: 'Could not bind resource', unbind: 'Could not unbind resource' }
  return (
    <section aria-busy={busy}>
      <div className="directory-heading">
        <h2>{zh ? '内置只读资源' : 'Built-in read-only resources'}</h2>
        <button type="button" className="button" disabled={busy} onClick={() => void request()}>
          {failure ? (zh ? '重试' : 'Retry') : t('page.plugins.refresh')}
        </button>
      </div>
      <p className="connection-warning">{zh
        ? '绑定后可在当前项目查看正文。资源不会执行，也不会自动加入对话。'
        : 'Bind to view text in this project. Resources never run or get added to chats automatically.'}</p>
      {failure && <p className="page-inline-error" role="alert">{errors[failure]}</p>}
      {busy && <span role="status">{zh ? '正在更新资源…' : 'Updating resources…'}</span>}
      {!busy && !failure && !items.length && <p>{zh ? '暂无内置资源' : 'No built-in resources available'}</p>}
      <div className="directory-list">
        {items.map(item => {
          const label = item.bound ? (zh ? '解绑' : 'Unbind') : (zh ? '绑定到项目' : 'Bind to project')
          return (
            <article key={item.id}>
              <span className="directory-icon"><FileText size={16}/></span>
              <div>
                <div><h3>{item.title}</h3><span>{item.version}</span></div>
                {item.bound && item.text && (
                  <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '16rem', overflow: 'auto' }}>{item.text}</pre>
                )}
              </div>
              <button type="button" className="button" aria-label={`${label} · ${item.title}`}
                disabled={busy} onClick={() => void request(item)}>{label}</button>
            </article>
          )
        })}
      </div>
    </section>
  )
}
