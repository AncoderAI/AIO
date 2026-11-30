import { FolderGit2, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { revealPath } from '@/lib/desktop-actions'
import { errorMessage } from '@/lib/errors'
import { useI18n } from '@/lib/i18n'
import type { AgentWorktreeRecord, GitStatus } from '@/types/api'
import { IconButton } from './ui'
import './AgentWorktreeList.css'

interface WorktreeChanges {
  id: string
  status: GitStatus
  diff: string
}

export function AgentWorktreeList({ cwd, projectId }: { cwd?: string; projectId?: string }) {
  const { locale } = useI18n()
  const canList = typeof window.prime?.projects?.listAgentWorktrees === 'function'
  const dialog = useRef<HTMLDialogElement>(null)
  const request = useRef(0)
  const [open, setOpen] = useState(false)
  const [entries, setEntries] = useState<AgentWorktreeRecord[]>([])
  const [changes, setChanges] = useState<WorktreeChanges>()
  const [error, setError] = useState<string>()
  const [loading, setLoading] = useState(false)
  const labels = locale === 'zh-CN'
    ? { title: '会话 Worktree', close: '关闭', empty: '此项目还没有会话 Worktree', folder: '打开目录', changes: '查看改动', clean: '工作目录没有未提交的改动', loading: '正在读取…', missing: '目录缺失' }
    : { title: 'Session worktrees', close: 'Close', empty: 'No session worktrees for this project', folder: 'Open folder', changes: 'View changes', clean: 'No uncommitted file changes', loading: 'Loading…', missing: 'Directory missing' }

  useEffect(() => {
    setEntries([])
    setChanges(undefined)
    setError(undefined)
    request.current += 1
    if (!canList || !open || !cwd || !projectId) return
    const list = window.prime.projects.listAgentWorktrees!
    let active = true
    let pending = false
    const refresh = async (refreshStatus = false) => {
      if (pending) return
      pending = true
      try {
        const records = await list(cwd, refreshStatus)
        if (active) setEntries(records)
      } catch (failure) {
        if (active) setError(errorMessage(failure))
      } finally {
        pending = false
        if (active) setLoading(false)
      }
    }
    setLoading(true)
    void refresh().then(() => active ? refresh(true) : undefined)
    const timer = window.setInterval(() => { void refresh() }, 3000)
    return () => {
      active = false
      window.clearInterval(timer)
      request.current += 1
    }
  }, [canList, cwd, open, projectId])

  if (!canList || !cwd || !projectId) return null

  const showChanges = async (entry: AgentWorktreeRecord) => {
    const id = ++request.current
    setError(undefined)
    try {
      const [status, diff] = await Promise.all([
        window.prime.git.status(entry.cwd),
        window.prime.projects.diffAgentWorktree?.(cwd, entry.id),
      ])
      if (id !== request.current) return
      if (status.error || (diff?.error && !diff.truncated)) throw new Error(status.error ?? diff?.error)
      setChanges({ id: entry.id, status, diff: diff?.text ?? '' })
    } catch (failure) {
      if (id === request.current) setError(errorMessage(failure))
    }
  }

  return <>
    <IconButton label={labels.title} data-testid="agent-worktree-list" onClick={() => { dialog.current?.showModal(); setOpen(true) }}><FolderGit2 size={16} /></IconButton>
    <dialog ref={dialog} className="agent-worktree-list" aria-label={labels.title} onClose={() => setOpen(false)}>
      <header><strong>{labels.title}</strong><IconButton label={labels.close} onClick={() => dialog.current?.close()}><X size={16} /></IconButton></header>
      {error ? <p role="alert">{error}</p> : null}
      {loading ? <p role="status">{labels.loading}</p> : !entries.length && !error ? <p>{labels.empty}</p> : null}
      <ul>{entries.map((entry) => <li key={entry.id}>
        <strong>{entry.branch}</strong><span>{[entry.agent, entry.kind, entry.role, entry.status].filter(Boolean).join(' / ')}</span>
        <small title={entry.baseCommit}>{entry.baseCommit.slice(0, 12)}{entry.targetBranch ? ` / ${entry.targetBranch}` : ''}{entry.dirty ? ` / ${entry.changeCount}` : ''}</small>
        {entry.error ? <p role="status">{entry.error}</p> : null}
        {entry.recovery ? <p role="status">{entry.recovery.error ?? entry.recovery.phase}</p> : null}
        {entry.automation ? <div className="agent-worktree-list__changes">
          <span>{entry.automation.phase}</span>
          <code>{entry.automation.integratedCommit ?? entry.automation.deliveryCommit}</code>
          {entry.automation.reason ? <p>{entry.automation.reason}</p> : null}
          {entry.automation.conflictedPaths?.map((path) => <code key={path}>{path}</code>)}
          {entry.automation.integrationPath ? <code>{entry.automation.integrationPath}</code> : null}
        </div> : null}
        <code title={entry.cwd}>{entry.cwd}</code>
        <div className="agent-worktree-list__actions">
          <button type="button" className="button button--compact" disabled={entry.status === 'missing'} onClick={() => void revealPath(window.prime.app, entry.cwd).then((message) => setError(message ?? undefined))}>{labels.folder}</button>
          <button type="button" className="button button--compact" disabled={entry.status === 'missing'} onClick={() => void showChanges(entry)}>{labels.changes}</button>
        </div>
        {changes?.id === entry.id ? <div className="agent-worktree-list__changes">
          {changes.status.files.length ? changes.status.files.map((file) => <code key={`${file.staged}:${file.path}`}>{file.path}</code>) : !changes.diff ? <p>{labels.clean}</p> : null}
          {changes.diff ? <pre>{changes.diff}</pre> : null}
        </div> : null}
      </li>)}</ul>
    </dialog>
  </>
}
