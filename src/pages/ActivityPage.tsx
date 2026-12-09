import { CircleAlert, Cpu, LoaderCircle } from 'lucide-react'
import { useEffect, useState } from 'react'
import { EmptyState } from '@/components/ui'
import { useI18n, type MessageKey } from '@/lib/i18n'
import type { CodingCliProcess, TerminalAgent } from '@/types/api'

const PROCESS_REFRESH_MS = 3_000
const AGENT_LABEL_KEYS: Record<TerminalAgent, MessageKey> = {
  omp: 'page.activity.agent.omp',
  claude: 'page.activity.agent.claude',
  codex: 'page.activity.agent.codex',
  pi: 'dualWorkspace.agent.pi',
}

export function ActivityPage() {
  const { t } = useI18n()
  const [processes, setProcesses] = useState<CodingCliProcess[]>([])
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let cancelled = false
    let timer: number | undefined
    let running = false
    const refresh = async () => {
      if (running || document.hidden) return
      running = true
      try {
        const next = await window.prime.app.listCodingCliProcesses()
        if (cancelled) return
        setProcesses(next)
        setFailed(false)
      } catch {
        if (!cancelled) {
          setProcesses([])
          setFailed(true)
        }
      } finally {
        running = false
        if (!cancelled) {
          setLoading(false)
          if (!document.hidden) timer = window.setTimeout(refresh, PROCESS_REFRESH_MS)
        }
      }
    }
    const onVisibilityChange = () => {
      if (timer !== undefined) window.clearTimeout(timer)
      timer = undefined
      if (!document.hidden) void refresh()
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    void refresh()
    return () => {
      cancelled = true
      if (timer !== undefined) window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [])

  return <div className="page scroll-area"><div className="page-container page-container--narrow">
    <header className="page-header"><div><h1>{t('page.activity.title')}</h1><p>{t('page.activity.subtitle')}</p></div></header>
    {failed ? <div className="activity-error" role="alert"><CircleAlert size={16}/><span>{t('page.activity.error')}</span></div>
      : loading ? <div className="activity-loading" role="status"><LoaderCircle className="spin" size={16}/><span>{t('page.activity.loading')}</span></div>
      : processes.length ? <div className="activity-list" aria-label={t('page.activity.listAria')}>{processes.map((process) => (
        <div className="activity-row" key={`${process.agent}:${process.pid}`}>
          <span className="activity-icon activity-icon--running"><Cpu size={15}/></span>
          <span className="activity-main">
            <strong>{t(AGENT_LABEL_KEYS[process.agent])}</strong>
            <span className={process.taskSummary ? 'activity-task' : 'activity-task activity-task--unknown'}>
              {process.taskSummary
                ? t('page.activity.task', { summary: process.taskSummary })
                : t('page.activity.taskUnknown')}
            </span>
            <small>{t('page.activity.pid', { pid: process.pid })}</small>
          </span>
          <span className="activity-status activity-status--running">{t('page.activity.status.running')}</span>
        </div>
      ))}</div>
        : <EmptyState icon={<Cpu size={24}/>} title={t('page.activity.emptyTitle')}>{t('page.activity.emptyBody')}</EmptyState>}
  </div></div>
}
