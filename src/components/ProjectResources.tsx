import { FileText } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useI18n } from '@/lib/i18n'
import { buildOnboardingChecklist, onboardingStatusLabel, type OnboardingGuideInput } from '@/lib/onboarding-guide'
import { TraceSummaryPanel, WikiSearchPanel } from '@/components/ResourceFilePanels'
import type { CodingCliPluginStatus, HarnessId, PrimeModelCatalog, PrimeWorkApi, ProjectResource } from '@/types/api'

interface ProjectResourcesProps {
  cancelReview?: PrimeWorkApi['plugins']['cancelReview']
  onReviewingChange?: (running: boolean) => void
  review?: PrimeWorkApi['plugins']['review']
  probe?: PrimeWorkApi['plugins']['probe']
  resources: NonNullable<PrimeWorkApi['plugins']['resources']>
  projectId?: string
  projectPath?: string
  harness?: HarnessId | string
  cliPlugins?: readonly CodingCliPluginStatus[]
  providerCatalog?: PrimeModelCatalog | null
}

function OnboardingChecklist({ zh, ...input }: OnboardingGuideInput & { zh: boolean }) {
  const checklist = buildOnboardingChecklist({ zh, ...input })
  return (
    <section className="onboarding-guide" aria-label={checklist.title} data-complete={checklist.complete}>
      <h4>{checklist.title}</h4>
      <ul>
        {checklist.items.map(item => (
          <li key={item.id} data-status={item.status}>
            <div><strong>{item.title}</strong> <span>{onboardingStatusLabel(item.status, zh)}</span></div>
            <p>{item.detail}</p>
            {item.status !== 'ready' && <p>{item.advice}</p>}
          </li>
        ))}
      </ul>
      <p role="status"><strong>{zh ? '下一步：' : 'Next step:'}</strong> {checklist.nextStep}</p>
    </section>
  )
}

export function ProjectResources({ review, cancelReview, onReviewingChange, probe, resources, projectId, projectPath, harness, cliPlugins, providerCatalog }: ProjectResourcesProps) {
  const { locale, t } = useI18n()
  const zh = locale === 'zh-CN'
  const hasProject = Boolean(projectId?.trim() && projectPath?.trim())
  const [items, setItems] = useState<ProjectResource[]>([])
  const [busy, setBusy] = useState(hasProject)
  const [failure, setFailure] = useState<'list' | 'bind' | 'unbind' | null>(null)
  const [hiddenPanels, setHiddenPanels] = useState<ReadonlySet<string>>(() => new Set())
  const [check, setCheck] = useState<'running' | 'passed' | 'failed' | null>(null)
  const [report, setReport] = useState<Awaited<ReturnType<NonNullable<ProjectResourcesProps['review']>>> | 'running' | 'failed' | null>(null)
  const latest = useRef(0)
  const activeReview = useRef<(() => void) | null>(null)
  const reviewing = report === 'running'

  useEffect(() => {
    if (!reviewing) return
    onReviewingChange?.(true)
    return () => onReviewingChange?.(false)
  }, [reviewing, onReviewingChange])

  async function reviewChanges() {
    if (!review || !projectId || !projectPath || busy || activeReview.current) return
    const current = latest.current
    setReport('running')
    try {
      const input = { projectId, projectPath, requestId: crypto.randomUUID() }
      activeReview.current = () => { void cancelReview?.(input).catch(() => undefined) }
      const result = await review(input)
      if (current === latest.current) setReport(result)
    } catch {
      if (current === latest.current) setReport('failed')
    } finally {
      if (current === latest.current) activeReview.current = null
    }
  }
  async function checkHost() {
    if (!probe || !projectId || !projectPath || busy || check === 'running') return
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
    if (!projectId?.trim() || !projectPath?.trim()) return
    const current = ++latest.current
    const action = !item ? 'list' : item.bound ? 'unbind' : 'bind'
    if (item?.bound && (item.id === 'wiki-search' || item.id === 'trace-summary')) {
      setHiddenPanels(previous => new Set(previous).add(item.id))
    }
    activeReview.current?.()
    activeReview.current = null
    setReport(null)
    setCheck(null)
    setBusy(true)
    setFailure(null)
    try {
      const result = await resources({ projectId, projectPath, action, ...(item && { id: item.id }) })
      if (current === latest.current) {
        setItems(result)
        setHiddenPanels(new Set())
      }
    } catch {
      if (current !== latest.current) return
      setItems([])
      setHiddenPanels(new Set())
      setFailure(action)
    } finally {
      if (current === latest.current) setBusy(false)
    }
  }, [resources, projectId, projectPath])

  useEffect(() => {
    if (!hasProject) {
      latest.current++
      activeReview.current?.()
      activeReview.current = null
      setItems([])
      setHiddenPanels(new Set())
      setReport(null)
      setCheck(null)
      setBusy(false)
      setFailure(null)
      return
    }
    void request()
    return () => {
      latest.current++
      activeReview.current?.()
      activeReview.current = null
    }
  }, [hasProject, request])

  const errors = zh
    ? { list: '资源加载失败', bind: '资源绑定失败', unbind: '资源解绑失败' }
    : { list: 'Could not load resources', bind: 'Could not bind resource', unbind: 'Could not unbind resource' }
  return (
    <section aria-busy={busy}>
      <div className="directory-heading">
        <h2>{zh ? '内置只读资源' : 'Built-in read-only resources'}</h2>
        <button type="button" className="button" disabled={!hasProject || busy || reviewing || check === 'running'} onClick={() => void request()}>
          {failure ? (zh ? '重试' : 'Retry') : t('page.plugins.refresh')}
        </button>
      </div>
      <p className="connection-warning">{zh
        ? '绑定后可在当前项目查看正文。资源不会执行，也不会自动加入对话。'
        : 'Bind to view text in this project. Resources never run or get added to chats automatically.'}</p>
      {!hasProject && <p className="connection-warning" role="status">{zh
        ? '请先在侧边栏选择或添加项目，再回到插件页绑定“新手引导”等内置资源。'
        : 'Choose or add a project in the sidebar, then return to Plugins to bind built-in resources such as the onboarding guide.'}</p>}
      {hasProject && failure && <p className="page-inline-error" role="alert">{errors[failure]}</p>}
      {hasProject && busy && <span role="status">{zh ? '正在更新资源…' : 'Updating resources…'}</span>}
      {hasProject && !busy && !failure && !items.length && <p>{zh ? '暂无内置资源' : 'No built-in resources available'}</p>}
      {hasProject && probe && items.some(item => item.bound) && (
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
      {review && items.some(item => item.id === 'review-checklist' && item.bound) && (
        <div>
          <button type="button" className="button" disabled={busy || reviewing} onClick={() => void reviewChanges()}>
            {zh ? '审查 Git 变更' : 'Review Git changes'}
          </button>
          <p>{zh ? '根据文件名和增删行数标记审查重点，不检查文件内容。已暂存和未暂存变更分开统计。0/0 表示没有行数变化或行数不可用（如二进制文件）。' : 'Flags names and line counts only. Staged and unstaged changes count separately. 0/0 means no line changes or unavailable counts (e.g. binary files).'}</p>
          {report === 'running' && <p role="status">{zh ? '正在分析变更…' : 'Reviewing changes…'}</p>}
          {report === 'failed' && <p role="alert">{zh ? '审查失败，请检查 Git 状态和插件进程后重试。' : 'Review failed. Check Git status and the plugin process, then retry.'}</p>}
          {report && typeof report === 'object' && (
            <div role="status">
              <p>{zh ? '已分析变更条目' : 'Change entries reviewed'} · {report.files.length}</p>
              {report.truncated && <p>{zh ? '只分析了部分变更，结果不完整。' : 'Only part of the changes could be reviewed.'}</p>}
              <ul style={{ maxHeight: '18rem', overflow: 'auto', overflowWrap: 'anywhere' }}>
                {report.files.map((file, i) => (
                  <li key={i}>
                    <code>{file.path}</code> {file.additions || file.deletions ? `+${file.additions} −${file.deletions}` : '0/0'}
                    {(zh ? ['敏感文件名', '依赖变更', '大改动 ≥500 行', '测试文件'] : ['Sensitive name', 'Dependency', 'Large change ≥500 lines', 'Test file'])
                      .map((label, bit) => (file.flags & (1 << bit)) ? <strong key={label}> · {label}</strong> : null)}
                  </li>
                ))}
              </ul>
            </div>
          )}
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
                {item.bound && item.id === 'onboarding-guide' && (
                  <OnboardingChecklist zh={zh} harness={harness} cliPlugins={cliPlugins}
                    providerCatalog={providerCatalog}
                    projectId={projectId} projectPath={projectPath}/>
                )}
                {item.bound && !hiddenPanels.has(item.id) && item.id === 'wiki-search' && (
                  <WikiSearchPanel key={`${projectId ?? ''}:${projectPath ?? ''}:${item.id}`} zh={zh}/>
                )}
                {item.bound && !hiddenPanels.has(item.id) && item.id === 'trace-summary' && (
                  <TraceSummaryPanel key={`${projectId ?? ''}:${projectPath ?? ''}:${item.id}`} zh={zh}/>
                )}
              </div>
              <button type="button" className="button" aria-label={`${label} · ${item.title}`}
                disabled={busy || (reviewing && !item.bound)} onClick={() => void request(item)}>{label}</button>
            </article>
          )
        })}
      </div>
    </section>
  )
}
