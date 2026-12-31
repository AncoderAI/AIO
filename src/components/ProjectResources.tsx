import { FileText } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useI18n } from '@/lib/i18n'
import type { PrimeWorkApi, ProjectResource } from '@/types/api'

interface ProjectResourcesProps {
  probe?: PrimeWorkApi['plugins']['probe']
  resources: NonNullable<PrimeWorkApi['plugins']['resources']>
  projectId: string
  projectPath: string
}

export function ProjectResources({ probe, resources, projectId, projectPath }: ProjectResourcesProps) {
  const { locale, t } = useI18n()
  const zh = locale === 'zh-CN'
  const [items, setItems] = useState<ProjectResource[]>([])
  const [busy, setBusy] = useState(true)
  const [failure, setFailure] = useState<'list' | 'bind' | 'unbind' | null>(null)
  const [check, setCheck] = useState<'running' | 'passed' | 'failed' | null>(null)
  const latest = useRef(0)
  async function checkHost() {
    if (!probe || busy || check === 'running') return
    const current = latest.current
    setCheck('running')
    try {
      const result = await probe({ projectId, projectPath })
      if (current === latest.current) setCheck(result?.ok === true ? 'passed' : 'failed')
    } catch {
      if (current === latest.current) setCheck('failed')
    }
  }
  const request = useCallback(async (item?: ProjectResource) => {
    const current = ++latest.current
    const action = !item ? 'list' : item.bound ? 'unbind' : 'bind'
    setCheck(null)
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
        <button type="button" className="button" disabled={busy || check === 'running'} onClick={() => void request()}>
          {failure ? (zh ? '重试' : 'Retry') : t('page.plugins.refresh')}
        </button>
      </div>
      <p className="connection-warning">{zh
        ? '绑定后可在当前项目查看正文。资源不会执行，也不会自动加入对话。'
        : 'Bind to view text in this project. Resources never run or get added to chats automatically.'}</p>
      {failure && <p className="page-inline-error" role="alert">{errors[failure]}</p>}
      {busy && <span role="status">{zh ? '正在更新资源…' : 'Updating resources…'}</span>}
      {!busy && !failure && !items.length && <p>{zh ? '暂无内置资源' : 'No built-in resources available'}</p>}
      {probe && items.some(item => item.bound) && (
        <div>
          <button type="button" className="button" disabled={busy || check === 'running'} onClick={() => void checkHost()}>
            {zh ? '自检插件进程' : 'Check plugin process'}
          </button>
          {check && <p role="status">{check === 'running'
            ? (zh ? '正在检查启动和回收…' : 'Checking startup and shutdown…')
            : check === 'passed' ? (zh ? '受限进程已启动并回收' : 'Restricted process started and stopped')
              : (zh ? '自检失败，请重试' : 'Process check failed. Try again.')}</p>}
        </div>
      )}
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
