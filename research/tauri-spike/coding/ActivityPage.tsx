import { Folder, RefreshCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useI18n } from '../../../src/lib/i18n'
import { ActivityPage as RunningProcessesPage } from '../../../src/pages/ActivityPage'
import type { ProjectCodingCliActivity } from './activity-types'
import './activity.css'

const copy = {
  'zh-CN': {
    history: 'AIO 启动记录', processes: '运行中的进程', path: '工作路径', count: '启动次数', bytes: '工作区大小',
    refresh: '刷新', loading: '正在读取启动记录…', measuring: '正在重新统计工作区大小…', error: '无法读取启动记录。', sizeError: '部分工作区大小未能更新。',
    empty: '该项目暂无从 AIO 启动 CLI 的记录。', noProjects: '添加项目后，可在这里查看 CLI 启动记录。', unknown: '未知',
  },
  en: {
    history: 'Launches from AIO', processes: 'Running processes', path: 'Working directory', count: 'Launches', bytes: 'Workspace size',
    refresh: 'Refresh', loading: 'Reading launch history…', measuring: 'Recalculating workspace sizes…', error: 'Could not read launch history.', sizeError: 'Could not update some workspace sizes.',
    empty: 'No CLI launches from AIO recorded for this project.', noProjects: 'Add a project to see its CLI launch history.', unknown: 'Unknown',
  },
}

function requestHistory<T>(channel: 'app:list-coding-cli-history' | 'app:refresh-coding-cli-history', args: string[] = []) {
  const { core } = (window as typeof window & {
    __TAURI__: { core: { invoke<T>(command: string, input: {channel: string; args: unknown[]}): Promise<T> } }
  }).__TAURI__
  return core.invoke<T>('desktop_request', { channel, args })
}

function formatBytes(bytes: number) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let unit = 0
  let value = bytes
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++ }
  return `${Number(value.toFixed(1))} ${units[unit]}`
}

function ProjectHistory() {
  const { locale } = useI18n()
  const labels = copy[locale]
  const [projects, setProjects] = useState<ProjectCodingCliActivity[] | null>(null)
  const [pending, setPending] = useState(true)
  const [error, setError] = useState<'error' | 'sizeError' | null>(null)
  const [revision, setRevision] = useState(0)

  useEffect(() => {
    let cancelled = false
    async function load() {
      try {
        const summary = await requestHistory<ProjectCodingCliActivity[]>('app:list-coding-cli-history')
        if (cancelled) return
        setProjects(summary)
        const paths = new Set(summary.flatMap((project) => project.entries.map((entry) => entry.cwd))).values()
        async function measureDirectories() {
          for (const cwd of paths) {
            if (cancelled) break
            try {
              const bytes = await requestHistory<number | null>('app:refresh-coding-cli-history', [cwd])
              if (!cancelled) setProjects((current) => current?.map((project) => ({
                ...project, entries: project.entries.map((entry) => entry.cwd === cwd ? { ...entry, bytes } : entry),
              })) ?? null)
            } catch {
              if (!cancelled) setError('sizeError')
            }
          }
        }
        await Promise.all([measureDirectories(), measureDirectories()])
      } catch {
        if (!cancelled) setError('error')
      } finally {
        if (!cancelled) setPending(false)
      }
    }
    void load()
    return () => { cancelled = true }
  }, [revision])

  return <section className="tauri-cli-history">
    <header className="page-header"><h1>{labels.history}</h1>
      <button type="button" className="button" disabled={pending} onClick={() => {
        setPending(true)
        setError(null)
        setRevision((previous) => previous + 1)
      }}><RefreshCw size={13}/>{labels.refresh}</button>
    </header>
    {error && <p role="alert" className="activity-error">{labels[error]}</p>}
    {projects === null && pending && <p role="status">{labels.loading}</p>}
    {pending && projects?.some((project) => project.entries.length > 0) && <p role="status">{labels.measuring}</p>}
    {projects?.length === 0 && <p>{labels.noProjects}</p>}
    {projects?.map((project) => <article key={project.projectId}>
      <h2><Folder size={15}/>{project.projectName}</h2>
      <div className="tauri-cli-history__path">{project.projectPath}</div>
      {project.entries.length ? <table aria-label={project.projectName}>
        <thead><tr><th scope="col">CLI</th><th scope="col">{labels.path}</th><th scope="col">{labels.count}</th><th scope="col">{labels.bytes}</th></tr></thead>
        <tbody>{project.entries.map((entry) => <tr key={`${entry.agent}:${entry.cwd}`}>
          <td>{{ omp: 'OMP', claude: 'Claude Code', codex: 'Codex' }[entry.agent]}</td>
          <td>{entry.cwd}</td><td>{entry.launchCount ?? '—'}</td>
          <td>{entry.bytes === null ? labels.unknown : formatBytes(entry.bytes)}</td>
        </tr>)}</tbody>
      </table> : <p>{labels.empty}</p>}
    </article>)}
  </section>
}

export function ActivityPage() {
  const { locale, t } = useI18n()
  const [history, setHistory] = useState(true)
  return <div className="tauri-activity">
    <nav className="tauri-activity__nav" aria-label={t('nav.activity')}>
      <button type="button" aria-pressed={history} onClick={() => setHistory(true)}>{copy[locale].history}</button>
      <button type="button" aria-pressed={!history} onClick={() => setHistory(false)}>{copy[locale].processes}</button>
    </nav>
    {history ? <div className="page scroll-area"><div className="page-container page-container--narrow"><ProjectHistory/></div></div> : <RunningProcessesPage/>}
  </div>
}
