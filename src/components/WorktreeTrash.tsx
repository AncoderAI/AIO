import { ChevronDown, ChevronRight, Folder, FolderOpen, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { errorMessage } from '@/lib/errors'
import { useI18n, type MessageKey } from '@/lib/i18n'
import type { AgentWorktreeTrashClearResult, AgentWorktreeTrashEntry, UnassignedIntegration } from '@/types/api'
import { IconButton } from './ui'
import './WorktreeTrash.css'

interface WorktreeTrashProps {
  onClose(): void
  onRestore(entry: AgentWorktreeTrashEntry): Promise<void>
  projectNames?: ReadonlyMap<string, string>
}

const retainedLabels = new Map<string, MessageKey>([
  ['busy', 'worktreeTrash.busy'],
  ['owner-unavailable', 'worktreeTrash.ownerUnavailable'],
  ['unsafe-or-unavailable', 'worktreeTrash.unsafe'],
  ['cleanup-failed', 'worktreeTrash.failed'],
])

export function WorktreeTrash({ onClose, onRestore, projectNames }: WorktreeTrashProps) {
  const { t } = useI18n()
  const [entries, setEntries] = useState<AgentWorktreeTrashEntry[]>([])
  const [unassigned, setUnassigned] = useState<UnassignedIntegration[]>([])
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set())
  const [error, setError] = useState<string>()
  const [result, setResult] = useState<AgentWorktreeTrashClearResult>()
  const [pending, setPending] = useState<'load' | 'restore' | 'clear' | 'release' | null>('load')
  const operation = useRef(false)
  const unavailable = t('worktreeTrash.unavailable')
  const scanHistorical = async () => {
    const scan = window.prime?.projects.listUnassignedIntegrations
    if (!scan) return []
    const rows = await scan()
    setUnassigned(rows)
    return rows
  }

  useEffect(() => {
    let active = true
    const load = async () => {
      try {
        const list = window.prime?.projects.listTrashedAgentWorktrees
        if (!list) throw new Error(unavailable)
        const rows = await list()
        if (!active) return
        setEntries(rows)
      } catch (failure) {
        if (active) setError(errorMessage(failure))
      } finally {
        if (active) setPending(null)
      }
    }
    void load()
    const scan = window.prime?.projects.listUnassignedIntegrations
    if (scan) {
      void Promise.resolve().then(() => scan()).then(
        rows => { if (active) setUnassigned(rows) },
        failure => { if (active) setError(errorMessage(failure)) },
      )
    }
    return () => { active = false }
  }, [unavailable])

  const run = async (kind: 'restore' | 'clear' | 'release', action: () => Promise<void>) => {
    if (operation.current) return
    operation.current = true
    setPending(kind)
    setError(undefined)
    try {
      await action()
    } catch (failure) {
      setError(errorMessage(failure))
    } finally {
      operation.current = false
      setPending(null)
    }
  }

  const clear = () => run('clear', async () => {
    setResult(undefined)
    const clearTrash = window.prime?.projects.clearAgentWorktreeTrash
    if (!clearTrash) throw new Error(unavailable)
    const summary = await clearTrash()
    setResult(summary)
    const removed = new Set(summary.removed)
    setEntries((current) => current.filter((entry) => !removed.has(entry.id)))
  })

  const restore = (entry: AgentWorktreeTrashEntry) => run('restore', async () => {
    await onRestore(entry)
    setEntries((current) => current.filter((row) => row.id !== entry.id))
  })

  const release = (entry: UnassignedIntegration) => run('release', async () => {
    const releaseIntegration = window.prime?.projects.releaseUnassignedIntegration
    if (!releaseIntegration) throw new Error(unavailable)
    const response = await releaseIntegration(entry)
    const status = typeof response === 'boolean' ? (response ? 'released' : 'refused') : response.status
    let scanFailure: unknown
    try { await scanHistorical() } catch (failure) { scanFailure = failure }
    if (status !== 'refused') {
      setUnassigned((current) => current.filter((row) => row.cwd !== entry.cwd || row.branch !== entry.branch))
    }
    if (status === 'released-unverified') {
      const warning = t('worktreeTrash.historicalUnverified')
      throw new Error(scanFailure ? `${warning} ${errorMessage(scanFailure)}` : warning)
    }
    if (scanFailure) throw scanFailure
    if (status === 'refused') throw new Error(t('worktreeTrash.historicalUnsafe'))
  })

  const groups = new Map<string, AgentWorktreeTrashEntry[]>()
  for (const entry of entries) {
    const group = groups.get(entry.ownerProjectId)
    if (group) group.push(entry)
    else groups.set(entry.ownerProjectId, [entry])
  }
  const retained = new Map(result?.retained.map(({ id, reason }) => [id, reason]))
  const close = () => { if (!operation.current) onClose() }

  return (
    <section id="workbench-worktree-trash" className="sidebar worktree-trash-panel" aria-label={t('worktreeTrash.title')} onKeyDown={(event) => {
      if (event.key === 'Escape') { event.stopPropagation(); close() }
    }}>
      <header className="sidebar__titlebar worktree-trash-panel__heading">
        <h2>{t('worktreeTrash.title')}</h2>
        <IconButton label={t('common.close')} disabled={pending !== null} onClick={close}><X size={16} /></IconButton>
      </header>
      <div className="worktree-trash">
        {error ? <p role="alert">{error}</p> : null}
        {result ? <p role="status">{t('worktreeTrash.result', { removed: result.removed.length, retained: result.retained.length })}</p> : null}
        {pending === 'load' ? <p role="status">{t('common.loading')}</p> : !entries.length && !unassigned.length && !error ? <p>{t('worktreeTrash.empty')}</p> : null}
        {[...groups].map(([id, group]) => {
          const name = projectNames?.get(id) ?? group[0].tab.sourceCwd ?? id
          const isCollapsed = collapsed.has(id)
          return (
            <section className="project-group" key={id} aria-label={name}>
              <div className="project-row">
                <button className="project-row__main worktree-trash__project" type="button" aria-expanded={!isCollapsed} title={name} onClick={() => setCollapsed((current) => {
                  const next = new Set(current)
                  if (next.has(id)) next.delete(id)
                  else next.add(id)
                  return next
                })}>
                  {isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                  {isCollapsed ? <Folder size={15} /> : <FolderOpen size={15} />}
                  <span>{name}</span>
                </button>
              </div>
              {isCollapsed ? null : <ul className="worktree-trash__entries">
                {group.map((entry) => {
                  const reason = retained.get(entry.id)
                  return <li key={entry.id}>
                    <div className="worktree-trash__entry">
                      <strong>{entry.branch}</strong>
                      <code title={entry.cwd}>{entry.cwd}</code>
                      {reason ? <span>{t(retainedLabels.get(reason) ?? 'worktreeTrash.failed')}</span> : null}
                    </div>
                    <button type="button" className="button button--compact" aria-label={t('worktreeTrash.restoreAria', { branch: entry.branch })} disabled={pending !== null} onClick={() => void restore(entry)}>
                      {t('worktreeTrash.restore')}
                    </button>
                  </li>
                })}
              </ul>}
            </section>
          )
        })}
        {unassigned.length ? <section className="worktree-trash__historical" aria-label={t('worktreeTrash.historicalTitle')}>
          <h3>{t('worktreeTrash.historicalTitle')}</h3>
          <p>{t('worktreeTrash.historicalDescription')}</p>
          <ul className="worktree-trash__entries">
            {unassigned.map((entry) => <li key={`${entry.ownerProjectId}\0${entry.cwd}\0${entry.branch}`}>
              <div className="worktree-trash__entry">
                <strong>{entry.branch}</strong>
                <code title={entry.cwd}>{entry.cwd}</code>
              </div>
              <button type="button" className="button button--compact" aria-label={t('worktreeTrash.releaseAria', { branch: entry.branch })}
                disabled={pending !== null} onClick={() => void release(entry)}>
                {t('worktreeTrash.release')}
              </button>
            </li>)}
          </ul>
        </section> : null}
      </div>
      <footer className="worktree-trash-panel__footer">
        <button type="button" className="button button--danger" disabled={pending !== null || !entries.length} onClick={() => void clear()}>
          {t(pending === 'clear' ? 'worktreeTrash.clearing' : 'worktreeTrash.clear')}
        </button>
      </footer>
    </section>
  )
}
