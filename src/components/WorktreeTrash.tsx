import { ChevronDown, ChevronRight, Folder, FolderOpen } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { errorMessage } from '@/lib/errors'
import { useI18n, type MessageKey } from '@/lib/i18n'
import type { AgentWorktreeTrashClearResult, AgentWorktreeTrashEntry, UnassignedIntegration } from '@/types/api'
import { Modal } from './ui'
import './WorktreeTrash.css'

interface WorktreeTrashProps {
  onBusyChange?(busy: boolean): void
  onClose(): void
  onRestore(entry: AgentWorktreeTrashEntry): Promise<void>
  onTrashChange?(): void
  projectNames?: ReadonlyMap<string, string>
}

const retainedLabels = new Map<string, MessageKey>([
  ['busy', 'worktreeTrash.busy'],
  ['owner-unavailable', 'worktreeTrash.ownerUnavailable'],
  ['unsafe-or-unavailable', 'worktreeTrash.unsafe'],
  ['cleanup-failed', 'worktreeTrash.failed'],
])

const historicalKey = (entry: UnassignedIntegration) =>
  `${entry.ownerProjectId}\0${entry.cwd}\0${entry.branch}`

export function WorktreeTrash({ onClose, onBusyChange, onRestore, onTrashChange, projectNames }: WorktreeTrashProps) {
  const { t } = useI18n()
  const [entries, setEntries] = useState<AgentWorktreeTrashEntry[]>([])
  const [unassigned, setUnassigned] = useState<UnassignedIntegration[]>([])
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set())
  const [error, setError] = useState<string>()
  const [result, setResult] = useState<AgentWorktreeTrashClearResult>()
  const [releaseResult, setReleaseResult] = useState<{ released: number; retained: number }>()
  const [historicalReasons, setHistoricalReasons] = useState<ReadonlyMap<string, MessageKey>>(new Map())
  const [pending, setPending] = useState<'load' | 'restore' | 'clear' | 'releaseAll' | null>('load')
  const [releasing, setReleasing] = useState<ReadonlySet<string>>(new Set())
  const operation = useRef(false)
  const releasingRef = useRef(new Set<string>())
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

  const run = async (kind: 'restore' | 'clear' | 'releaseAll', action: () => Promise<void>) => {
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

  const releaseHistorical = async () => {
    setReleaseResult(undefined)
    setHistoricalReasons(new Map())
    const rows = await scanHistorical()
    if (!rows.length) return
    const releaseIntegration = window.prime?.projects.releaseUnassignedIntegration
    if (!releaseIntegration) throw new Error(unavailable)
    const reasons = new Map<string, MessageKey>()
    const remaining = new Set(rows.map(historicalKey))
    let released = 0
    let unverified = false
    for (const entry of rows) {
      try {
        const response = await releaseIntegration(entry)
        const status = typeof response === 'boolean' ? (response ? 'released' : 'refused') : response.status
        if (status === 'refused') {
          reasons.set(historicalKey(entry), 'worktreeTrash.historicalUnsafe')
          continue
        }
        released += 1
        remaining.delete(historicalKey(entry))
        if (status === 'released-unverified') unverified = true
      } catch {
        reasons.set(historicalKey(entry), 'worktreeTrash.failed')
      }
    }
    setHistoricalReasons(reasons)
    setReleaseResult({ released, retained: reasons.size })
    setUnassigned((current) => current.filter((entry) => remaining.has(historicalKey(entry))))
    if (unverified) throw new Error(t('worktreeTrash.historicalUnverified'))
  }

  const clear = () => {
    if (releasingRef.current.size) return
    return run('clear', async () => {
      setResult(undefined)
      setReleaseResult(undefined)
      setHistoricalReasons(new Map())
      const clearTrash = window.prime?.projects.clearAgentWorktreeTrash
      if (!clearTrash) throw new Error(unavailable)
      const summary = await clearTrash()
      setResult(summary)
      const removed = new Set(summary.removed)
      setEntries((current) => current.filter((entry) => !removed.has(entry.id)))
      onTrashChange?.()
      await releaseHistorical()
    })
  }

  const releaseAll = () => {
    if (releasingRef.current.size) return
    return run('releaseAll', releaseHistorical)
  }

  const restore = (entry: AgentWorktreeTrashEntry) => run('restore', async () => {
    await onRestore(entry)
    setEntries((current) => current.filter((row) => row.id !== entry.id))
  })

  const globalBusy = pending === 'restore' || pending === 'clear' || pending === 'releaseAll'

  const release = (entry: UnassignedIntegration) => {
    const key = historicalKey(entry)
    if (operation.current || globalBusy || releasingRef.current.has(key)) return
    releasingRef.current.add(key)
    setReleasing(new Set(releasingRef.current))
    setError(undefined)
    setHistoricalReasons((current) => {
      if (!current.has(key)) return current
      const next = new Map(current)
      next.delete(key)
      return next
    })
    void (async () => {
      try {
        const releaseIntegration = window.prime?.projects.releaseUnassignedIntegration
        if (!releaseIntegration) throw new Error(unavailable)
        const response = await releaseIntegration(entry)
        const status = typeof response === 'boolean' ? (response ? 'released' : 'refused') : response.status
        let scanFailure: unknown
        if (status === 'released-unverified') {
          try { await scanHistorical() } catch (failure) { scanFailure = failure }
        }
        if (status !== 'refused') {
          setUnassigned((current) => current.filter((row) => historicalKey(row) !== key))
        }
        if (status === 'released-unverified') {
          const warning = t('worktreeTrash.historicalUnverified')
          setError(scanFailure ? `${warning} ${errorMessage(scanFailure)}` : warning)
        }
        if (status === 'refused') {
          setHistoricalReasons((current) => new Map(current).set(key, 'worktreeTrash.historicalUnsafe'))
          setError(t('worktreeTrash.historicalUnsafe'))
        }
      } catch (failure) {
        setHistoricalReasons((current) => new Map(current).set(key, 'worktreeTrash.failed'))
        setError(errorMessage(failure))
      } finally {
        releasingRef.current.delete(key)
        setReleasing(new Set(releasingRef.current))
      }
    })()
  }

  const groups = new Map<string, AgentWorktreeTrashEntry[]>()
  for (const entry of entries) {
    const group = groups.get(entry.ownerProjectId)
    if (group) group.push(entry)
    else groups.set(entry.ownerProjectId, [entry])
  }
  const retained = new Map(result?.retained.map(({ id, reason }) => [id, reason]))
  const busy = globalBusy || releasing.size > 0
  useEffect(() => {
    onBusyChange?.(busy)
    return () => onBusyChange?.(false)
  }, [busy, onBusyChange])
  const close = () => { if (!operation.current && !releasingRef.current.size) onClose() }

  return (
    <Modal fullPage title={t('worktreeTrash.title')} onClose={close} closeDisabled={busy}>
      <section id="workbench-worktree-trash" className="worktree-trash-page" aria-label={t('worktreeTrash.title')}>
        <header className="worktree-trash__heading">
          <h1>{t('worktreeTrash.title')}</h1>
          <div className="worktree-trash__actions">
            {unassigned.length ? <button type="button" className="button button--compact" disabled={pending !== null || releasing.size > 0} onClick={() => void releaseAll()}>
              {t(pending === 'releaseAll' ? 'worktreeTrash.releasingAll' : 'worktreeTrash.releaseAll')}
            </button> : null}
            <button type="button" className="button button--danger" disabled={pending !== null || releasing.size > 0 || (!entries.length && !unassigned.length)} onClick={() => void clear()}>
              {t(pending === 'clear' ? 'worktreeTrash.clearing' : 'worktreeTrash.clear')}
            </button>
          </div>
        </header>
        <div className="worktree-trash">
          {entries.length > 0 ? <p>{t('worktreeTrash.autoRelease')}</p> : null}
          {error ? <p role="alert">{error}</p> : null}
          {result ? <p role="status">{t('worktreeTrash.result', { removed: result.removed.length, retained: result.retained.length })}</p> : null}
          {releaseResult ? <p role="status">{t('worktreeTrash.historicalResult', releaseResult)}</p> : null}
          {pending === 'load' ? <p role="status">{t('common.loading')}</p> : !entries.length && !unassigned.length && !error ? <p>{t('worktreeTrash.empty')}</p> : null}
          {[...groups].map(([id, group]) => {
            const name = projectNames?.get(id) ?? group[0].tab.sourceCwd ?? id
            const isCollapsed = collapsed.has(id)
            return (
              <section className="worktree-trash__group" key={id} aria-label={name}>
                <button className="worktree-trash__project" type="button" aria-expanded={!isCollapsed} title={name} onClick={() => setCollapsed((current) => {
                  const next = new Set(current)
                  if (next.has(id)) next.delete(id)
                  else next.add(id)
                  return next
                })}>
                  {isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                  {isCollapsed ? <Folder size={15} /> : <FolderOpen size={15} />}
                  <span>{name}</span>
                </button>
                {isCollapsed ? null : <ul className="worktree-trash__entries">
                  {group.map((entry) => {
                    const reason = retained.get(entry.id)
                    return <li key={entry.id}>
                      <div className="worktree-trash__entry">
                        <strong>{entry.branch}</strong>
                        <code title={entry.cwd}>{entry.cwd}</code>
                        <span>{t(entry.released ? 'worktreeTrash.released' : 'worktreeTrash.onDisk')}</span>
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
              {unassigned.map((entry) => <li key={historicalKey(entry)}>
                <div className="worktree-trash__entry">
                  <strong>{entry.branch}</strong>
                  <code title={entry.cwd}>{entry.cwd}</code>
                  {historicalReasons.get(historicalKey(entry)) ? <span>{t(historicalReasons.get(historicalKey(entry)) ?? 'worktreeTrash.failed')}</span> : null}
                </div>
                <button type="button" className="button button--compact" aria-label={t('worktreeTrash.releaseAria', { branch: entry.branch })}
                  disabled={globalBusy || releasing.has(historicalKey(entry))} onClick={() => void release(entry)}>
                  {t('worktreeTrash.release')}
                </button>
              </li>)}
            </ul>
          </section> : null}
        </div>
      </section>
    </Modal>
  )
}
