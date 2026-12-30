import { ChevronDown, ChevronRight, Folder, FolderOpen } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { errorMessage } from '@/lib/errors'
import { useI18n, type MessageKey } from '@/lib/i18n'
import type { AgentWorktreeTrashClearResult, AgentWorktreeTrashEntry, UnassignedIntegration, UnassignedIntegrationReleaseResult } from '@/types/api'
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

function releaseStatus(response: boolean | UnassignedIntegrationReleaseResult) {
  return typeof response === 'boolean' ? (response ? 'released' : 'refused') : response.status
}

interface BulkAction {
  kind: 'clear' | 'releaseAll'
  clearTrash: boolean
  folders: UnassignedIntegration[]
}

export function WorktreeTrash({ onClose, onBusyChange, onRestore, onTrashChange, projectNames }: WorktreeTrashProps) {
  const { t } = useI18n()
  const [entries, setEntries] = useState<AgentWorktreeTrashEntry[]>([])
  const [unassigned, setUnassigned] = useState<UnassignedIntegration[]>([])
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set())
  const [error, setError] = useState<string>()
  const [result, setResult] = useState<AgentWorktreeTrashClearResult>()
  const [releaseResult, setReleaseResult] = useState<{ released: number; retained: number; failed: number }>()
  const [historicalReasons, setHistoricalReasons] = useState<ReadonlyMap<string, MessageKey>>(new Map())
  const [loading, setLoading] = useState(true)
  const [scanning, setScanning] = useState(true)
  const [confirming, setConfirming] = useState<BulkAction>()
  const [pending, setPending] = useState<'restore' | 'clear' | 'releaseAll' | null>(null)
  const [progress, setProgress] = useState<string>()
  const [seconds, setSeconds] = useState(0)
  useEffect(() => {
    if (!pending || pending === 'restore') return
    const start = Date.now()
    const timer = window.setInterval(() => setSeconds(Math.floor((Date.now() - start) / 1000)), 1000)
    return () => window.clearInterval(timer)
  }, [pending])
  const [releasing, setReleasing] = useState<ReadonlySet<string>>(new Set())
  const operation = useRef(false)
  const releasingRef = useRef(new Set<string>())
  const unavailable = t('worktreeTrash.unavailable')
  const scanHistorical = async () => {
    const scan = window.prime?.projects.listUnassignedIntegrations
    if (!scan) throw new Error(unavailable)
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
        if (active) setLoading(false)
      }
    }
    void load()
    const scan = window.prime?.projects.listUnassignedIntegrations
    if (scan) {
      void Promise.resolve().then(() => scan()).then(
        rows => { if (active) setUnassigned(rows) },
        failure => { if (active) setError(errorMessage(failure)) },
      ).finally(() => { if (active) setScanning(false) })
    } else setScanning(false)
    return () => { active = false }
  }, [unavailable])

  const run = async (kind: 'restore' | 'clear' | 'releaseAll', action: () => Promise<void>) => {
    if (operation.current || releasingRef.current.size) return
    operation.current = true
    setSeconds(0)
    setProgress(undefined)
    setPending(kind)
    setError(undefined)
    setResult(undefined)
    setReleaseResult(undefined)
    try {
      await action()
    } catch (failure) {
      setError(errorMessage(failure))
    } finally {
      operation.current = false
      setPending(null)
    }
  }

  const releaseHistorical = async ({ folders, kind }: BulkAction) => {
    setProgress(t('worktreeTrash.scanning'))
    setHistoricalReasons(new Map())
    const rows = await scanHistorical()
    const releaseIntegration = window.prime?.projects.releaseUnassignedIntegration
    if (!rows.length) {
      setReleaseResult({ released: 0, retained: 0, failed: 0 })
      return
    }
    if (!releaseIntegration) throw new Error(unavailable)
    const confirmed = new Map(folders.map(entry => [historicalKey(entry), entry.head]))
    const reasons = new Map<string, MessageKey>()
    const removed = new Set<string>()
    let released = 0
    let failed = 0
    let unverified = false
    let firstFailure = ''
    for (const [index, entry] of rows.entries()) {
      setProgress(t('worktreeTrash.checking', { current: index + 1, total: rows.length, branch: entry.branch }))
      const key = historicalKey(entry)
      if (confirmed.get(key) !== entry.head) {
        reasons.set(key, 'worktreeTrash.changed')
        continue
      }
      try {
        const status = releaseStatus(await releaseIntegration(kind === 'clear' ? { ...entry, force: true } : entry))
        if (status === 'refused') {
          reasons.set(key, 'worktreeTrash.historicalUnsafe')
          continue
        }
        if (status !== 'released' && status !== 'released-unverified') throw new Error(unavailable)
        released += 1
        removed.add(key)
        if (status === 'released-unverified') unverified = true
      } catch (failure) {
        failed += 1
        firstFailure ||= errorMessage(failure)
        reasons.set(key, 'worktreeTrash.releaseFailed')
      }
    }
    setHistoricalReasons(reasons)
    setReleaseResult({ released, retained: reasons.size - failed, failed })
    setUnassigned(rows.filter(entry => !removed.has(historicalKey(entry))))
    const warning = unverified ? t('worktreeTrash.historicalUnverified') : ''
    if (warning || firstFailure) throw new Error([warning, firstFailure].filter(Boolean).join(' '))
  }

  const requestBulk = (kind: BulkAction['kind']) => {
    if (operation.current || releasingRef.current.size || confirming) return
    setConfirming({ kind, clearTrash: kind === 'clear' && entries.length > 0, folders: unassigned })
  }

  const confirmBulk = (action: BulkAction) => {
    setConfirming(undefined)
    return run(action.kind, async () => {
      const failures: string[] = []
      if (action.clearTrash) {
        try {
          const clearTrash = window.prime?.projects.clearAgentWorktreeTrash
          if (!clearTrash) throw new Error(unavailable)
          setProgress(t('worktreeTrash.clearing'))
          const unsubscribe = window.prime?.projects.onTrashProgress?.(item => setProgress(t('worktreeTrash.checking', item)))
          const summary = await clearTrash().finally(() => unsubscribe?.())
          setResult(summary)
          const removed = new Set(summary.removed)
          setEntries(current => current.filter(entry => !removed.has(entry.id)))
          onTrashChange?.()
          if (!removed.size && !summary.retained.length) {
            const list = window.prime?.projects.listTrashedAgentWorktrees
            if (list) setEntries(await list())
          }
        } catch (failure) {
          failures.push(errorMessage(failure))
        }
      }
      if (action.folders.length) {
        try { await releaseHistorical(action) } catch (failure) { failures.push(errorMessage(failure)) }
      }
      if (failures.length) setError(failures.join(' '))
    })
  }

  const restore = (entry: AgentWorktreeTrashEntry) => run('restore', async () => {
    await onRestore(entry)
    setEntries((current) => current.filter((row) => row.id !== entry.id))
  })

  const globalBusy = pending !== null || !!confirming

  const release = (entry: UnassignedIntegration) => {
    const key = historicalKey(entry)
    if (operation.current || globalBusy || releasingRef.current.has(key)) return
    releasingRef.current.add(key)
    setReleasing(new Set(releasingRef.current))
    setError(undefined)
    setResult(undefined)
    setReleaseResult(undefined)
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
        const status = releaseStatus(await releaseIntegration(entry))
        let scanFailure: unknown
        if (status === 'released-unverified') {
          try { await scanHistorical() } catch (failure) { scanFailure = failure }
        }
        if (status === 'released' || status === 'released-unverified') {
          setUnassigned((current) => current.filter((row) => historicalKey(row) !== key))
        } else if (status !== 'refused') {
          throw new Error(unavailable)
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
        setHistoricalReasons((current) => new Map(current).set(key, 'worktreeTrash.releaseFailed'))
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
  const cleanupFailures = result?.retained.filter(row => row.reason === 'cleanup-failed').length ?? 0
  const busy = globalBusy || releasing.size > 0
  useEffect(() => {
    onBusyChange?.(busy)
    return () => onBusyChange?.(false)
  }, [busy, onBusyChange])
  const close = () => { if (!confirming && !operation.current && !releasingRef.current.size) onClose() }

  return (
    <Modal fullPage title={t('worktreeTrash.title')} onClose={close} closeDisabled={busy}>
      <section id="workbench-worktree-trash" className="worktree-trash-page" aria-label={t('worktreeTrash.title')} inert={!!confirming}>
        <header className="worktree-trash__heading">
          <h1>{t('worktreeTrash.title')}</h1>
          <div className="worktree-trash__actions">
            {unassigned.length ? <button type="button" className="button button--compact" disabled={busy} onClick={() => requestBulk('releaseAll')}>
              {t(pending === 'releaseAll' ? 'worktreeTrash.releasingAll' : 'worktreeTrash.releaseAll')}
            </button> : null}
            <button type="button" className="button button--danger" disabled={busy || (!entries.length && !unassigned.length)} onClick={() => requestBulk('clear')}>
              {t(pending === 'clear' ? 'worktreeTrash.clearing' : 'worktreeTrash.clear')}
            </button>
          </div>
        </header>
        <div className="worktree-trash">
          {pending && progress ? <p role="status">{progress} {t('worktreeTrash.elapsed', { seconds })}</p> : null}
          {entries.length > 0 ? <p>{t('worktreeTrash.cleanupDescription')}</p> : null}
          {error ? <p role="alert">{error}</p> : null}
          {result ? <p role="status">
            {result.removed.length || result.retained.length
              ? t('worktreeTrash.result', { removed: result.removed.length, retained: result.retained.length - cleanupFailures })
              : t('worktreeTrash.noMatches')}
            {cleanupFailures ? t('worktreeTrash.failures', { count: cleanupFailures }) : null}
          </p> : null}
          {releaseResult ? <p role="status">
            {releaseResult.released || releaseResult.retained || releaseResult.failed
              ? t('worktreeTrash.historicalResult', releaseResult)
              : t('worktreeTrash.noHistoricalMatches')}
            {releaseResult.failed ? t('worktreeTrash.failures', { count: releaseResult.failed }) : null}
          </p> : null}
          {loading || scanning ? <p role="status">{t('common.loading')}</p> : !busy && !entries.length && !unassigned.length && !error ? <p>{t('worktreeTrash.empty')}</p> : null}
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
                      <button type="button" className="button button--compact" aria-label={t('worktreeTrash.restoreAria', { branch: entry.branch })} disabled={busy} onClick={() => void restore(entry)}>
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
      {confirming ? <Modal title={t(confirming.kind === 'clear' ? 'worktreeTrash.clear' : 'worktreeTrash.releaseAll')}
        onClose={() => setConfirming(undefined)}
        footer={<>
          <button type="button" className="button" onClick={() => setConfirming(undefined)}>{t('common.cancel')}</button>
          <button type="button" className="button button--danger" onClick={() => void confirmBulk(confirming)}>{t('common.confirm')}</button>
        </>}>
        {confirming.clearTrash ? <p>{t('worktreeTrash.confirmClear')}</p> : null}
        {confirming.folders.length ? <p>{t(confirming.kind === 'clear' ? 'worktreeTrash.confirmForceRelease' : 'worktreeTrash.confirmRelease', { count: confirming.folders.length })}</p> : null}
      </Modal> : null}
    </Modal>
  )
}
