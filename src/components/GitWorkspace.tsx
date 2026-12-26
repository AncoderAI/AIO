import { ArrowLeftRight, Check, ChevronDown, File, GitBranch, GitCommitHorizontal, LoaderCircle, RefreshCw, Search, X } from 'lucide-react'
import { Fragment, useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent } from 'react'
import { errorMessage } from '@/lib/errors'
import { GIT_GRAPH_LANE_WIDTH, layoutGitGraph } from '@/lib/git-graph-layout'
import { useI18n } from '@/lib/i18n'
import { boundLines } from '@/lib/render-bounds'
import { GIT_HISTORY_MAX_LIMIT, type GitCommitDetails, type GitCommitFile, type GitFileChange, type GitHistory, type GitHistoryCommit, type GitStatus } from '@/types/api'
import { EmptyState, IconButton } from './ui'
import './GitWorkspace.css'

const INITIAL_LIMIT = 200
const LOAD_MORE_STEP = 200
const MAX_DIFF_CHARACTERS = 128 * 1024
const MAX_DIFF_LINES = 1_000
const GRAPH_COLORS = ['#42a5f5', '#ec5f67', '#c594c5', '#99c794', '#fac863', '#5fb3b3', '#f99157', '#6699cc']
const DATE_FORMATTER = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' })

interface CommitComparison { baseHash: string; targetHash: string; files: GitCommitFile[] }

function shortHash(hash: string): string { return hash.slice(0, 8) }

function formatDate(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : DATE_FORMATTER.format(date)
}

function refLabel(ref: string): string {
  return ref.replace(/^refs\/(?:heads|remotes|tags)\//, '').replace(/^tag:\s*/, '')
}

function refKind(ref: string): 'local' | 'remote' | 'tag' {
  if (/^tag:|^refs\/tags\//.test(ref)) return 'tag'
  return ref.startsWith('refs/remotes/') ? 'remote' : 'local'
}

function fileKey(file: GitCommitFile): string {
  return `${file.status}:${file.previousPath ?? ''}:${file.path}`
}

function CommitGraph({ commit, row, width, selected, head, onSelect }: { commit: GitHistoryCommit; row: ReturnType<typeof layoutGitGraph>[number]; width: number; selected: boolean; head: boolean; onSelect(event: MouseEvent<HTMLButtonElement>): void }) {
  const rowClass = ['git-history-row', selected ? 'is-selected' : '', head ? 'is-head' : ''].filter(Boolean).join(' ')
  return <button type="button" className={rowClass} style={{ '--git-graph-width': `${width}px` } as CSSProperties} data-testid="git-history-row" data-hash={commit.hash} aria-expanded={selected} onClick={onSelect}>
    <svg className="git-history-row__graph" width={width} height="34" viewBox={`0 0 ${width} 34`} aria-hidden="true">
      {row.incoming.map((lane) => <path key={`incoming:${lane}`} d={`M${9 + lane * GIT_GRAPH_LANE_WIDTH} 0 V17`} stroke={GRAPH_COLORS[lane % GRAPH_COLORS.length]} fill="none" strokeWidth="2" />)}
      {row.edges.map((edge, index) => {
        const x1 = 9 + edge.from * GIT_GRAPH_LANE_WIDTH
        const x2 = 9 + edge.to * GIT_GRAPH_LANE_WIDTH
        return <path key={`${edge.from}:${edge.to}:${index}`} d={`M${x1} 17 C${x1} 24 ${x2} 26 ${x2} 34`} stroke={GRAPH_COLORS[edge.color % GRAPH_COLORS.length]} fill="none" strokeWidth="2" />
      })}
      <circle cx={9 + row.lane * GIT_GRAPH_LANE_WIDTH} cy="17" r="4.2" fill="var(--canvas)" stroke={GRAPH_COLORS[row.lane % GRAPH_COLORS.length]} strokeWidth="2.5" />
    </svg>
    <span className="git-history-row__description">
      <span className="git-history-row__refs">{head ? <span className="is-head">HEAD</span> : null}{commit.refs.slice(0, 4).map((ref) => <span className={`is-${refKind(ref)}`} key={ref}>{refLabel(ref)}</span>)}</span>
      <span className="git-history-row__subject">{commit.subject}</span>
    </span>
    <span className="git-history-row__date">{formatDate(commit.date)}</span>
    <span className="git-history-row__author">{commit.author}</span>
    <code>{shortHash(commit.hash)}</code>
  </button>
}

function CommitDetails({ details, loading, graphWidth, continuationLanes, comparison, selectedFile, diff, diffLoading, onSelectFile, onCloseComparison, onSwapComparison }: {
  details?: GitCommitDetails
  loading: boolean
  graphWidth: number
  continuationLanes: number[]
  comparison?: CommitComparison
  selectedFile?: GitCommitFile
  diff: string
  diffLoading: boolean
  onSelectFile(file: GitCommitFile): void
  onCloseComparison(): void
  onSwapComparison(): void
}) {
  const { t } = useI18n()
  const files = comparison?.files ?? details?.files ?? []
  const fileGroups = useMemo(() => {
    const groups = new Map<string, GitCommitFile[]>()
    for (const file of files) {
      const normalized = file.path.replace(/\\/g, '/')
      const separator = normalized.lastIndexOf('/')
      const folder = separator < 0 ? '.' : normalized.slice(0, separator)
      const group = groups.get(folder)
      if (group) group.push(file)
      else groups.set(folder, [file])
    }
    return [...groups.entries()]
  }, [files])
  const renderedDiff = useMemo(() => boundLines(diff, MAX_DIFF_CHARACTERS, MAX_DIFF_LINES), [diff])
  return <aside className="git-workspace__details" style={{ '--git-graph-width': `${graphWidth}px` } as CSSProperties} data-testid="git-commit-details">
    <div className="git-workspace__detail-graph" aria-hidden="true">{continuationLanes.map((lane) => <span key={lane} style={{ left: 9 + lane * GIT_GRAPH_LANE_WIDTH, background: GRAPH_COLORS[lane % GRAPH_COLORS.length] }} />)}</div>
    {loading ? <LoaderCircle className="spin" size={14} /> : details ? <>
      <header>
        <div>{comparison ? <ArrowLeftRight size={14} /> : <GitCommitHorizontal size={14} />}<strong>{comparison ? t('gitWorkspace.comparison') : details.subject}</strong></div>
        {comparison ? <span className="git-workspace__comparison-actions"><code>{shortHash(comparison.baseHash)} → {shortHash(comparison.targetHash)}</code><IconButton size="small" label={t('gitWorkspace.swapComparison')} onClick={onSwapComparison}><ArrowLeftRight size={12} /></IconButton><IconButton size="small" label={t('gitWorkspace.closeComparison')} onClick={onCloseComparison}><X size={12} /></IconButton></span> : <code>{shortHash(details.hash)}</code>}
      </header>
      <div className="git-workspace__detail-content">
        <div className="git-workspace__detail-meta">{comparison ? <p className="git-workspace__comparison-hint">{t('gitWorkspace.comparisonHint')}</p> : <><dl>
          <div><dt>{t('gitWorkspace.commit')}</dt><dd><code>{details.hash}</code></dd></div>
          <div><dt>{t('gitWorkspace.author')}</dt><dd>{details.author}</dd></div>
          <div><dt>{t('gitWorkspace.date')}</dt><dd>{formatDate(details.date)}</dd></div>
        </dl>{details.body ? <pre>{details.body}</pre> : null}<p className="git-workspace__comparison-hint">{t('gitWorkspace.compareHint')}</p></>}</div>
        {files.length ? <section className="git-workspace__detail-files">
          <strong>{t('gitWorkspace.changes')} ({files.length})</strong>
          <ul>{fileGroups.map(([folder, folderFiles]) => <Fragment key={folder}>
            {folder !== '.' ? <li className="git-workspace__file-folder"><strong>{folder}</strong></li> : null}
            {folderFiles.map((file) => <li key={fileKey(file)}>
              <button type="button" className={selectedFile && fileKey(selectedFile) === fileKey(file) ? 'is-selected' : ''} onClick={() => onSelectFile(file)}>
                <span data-status={file.status}>{file.status}</span>
                <code>{file.previousPath ? `${file.previousPath} → ${file.path}` : file.path.slice(folder === '.' ? 0 : folder.length + 1)}</code>
              </button>
            </li>)}
          </Fragment>)}</ul>
        </section> : null}
      </div>
      {selectedFile ? <section className="git-workspace__commit-diff" data-testid="git-commit-diff"><strong>{selectedFile.path}</strong>{diffLoading ? <LoaderCircle className="spin" size={13} /> : <pre>{renderedDiff.lines.join('\n')}{renderedDiff.truncated ? `\n${t('gitWorkspace.diffTruncated')}` : ''}</pre>}</section> : null}
    </> : null}
  </aside>
}

export function GitWorkspace({ projectRoot, projectName, status, statusPending = false, active = true, onRefreshStatus, onPredictionReady }: { projectRoot?: string; projectName?: string; status: GitStatus; statusPending?: boolean; active?: boolean; onRefreshStatus(): Promise<void> | void; onPredictionReady?(success: boolean): void }) {
  useEffect(() => {
    if (active && !statusPending) onPredictionReady?.(status.isRepo && !status.error)
  }, [active, statusPending, status, onPredictionReady])
  const { t } = useI18n()
  const [history, setHistory] = useState<GitHistory>()
  const [selectedHash, setSelectedHash] = useState<string>()
  const [details, setDetails] = useState<GitCommitDetails>()
  const [comparison, setComparison] = useState<CommitComparison>()
  const [selectedCommitFile, setSelectedCommitFile] = useState<GitCommitFile>()
  const [commitDiff, setCommitDiff] = useState('')
  const [commitDiffLoading, setCommitDiffLoading] = useState(false)
  const [branch, setBranch] = useState('')
  const [includeRemotes, setIncludeRemotes] = useState(true)
  const [limit, setLimit] = useState(INITIAL_LIMIT)
  const [refreshRevision, setRefreshRevision] = useState(0)
  const [query, setQuery] = useState('')
  const [loading, setLoading] = useState(false)
  const [detailLoading, setDetailLoading] = useState(false)
  const [failure, setFailure] = useState('')
  const [selectedChange, setSelectedChange] = useState<Pick<GitFileChange, 'path' | 'staged'>>()
  const [workingDiff, setWorkingDiff] = useState('')
  const [diffLoading, setDiffLoading] = useState(false)
  const historyAvailable = typeof window.prime?.git?.history === 'function'
  const detailsAvailable = typeof window.prime?.git?.commitDetails === 'function'
  const comparisonRequest = useRef(0)
  const loadedRoot = useRef<string>(undefined)
  const canReadHistory = status.isRepo || statusPending

  useEffect(() => {
    comparisonRequest.current += 1
    setSelectedHash(undefined)
    setDetails(undefined)
    setComparison(undefined)
    setSelectedCommitFile(undefined)
    setLimit(INITIAL_LIMIT)
    setBranch('')
  }, [projectRoot])

  useEffect(() => {
    if (!projectRoot || !canReadHistory || !historyAvailable) {
      loadedRoot.current = undefined
      setHistory(undefined)
      setLoading(false)
      return
    }
    if (!active) {
      setLoading(false)
      return
    }
    let alive = true
    setLoading(true)
    setFailure('')
    const publishHistory = (next: GitHistory) => {
      if (!alive) return
      loadedRoot.current = projectRoot
      setHistory(next)
      setSelectedHash((current) => next.commits.some(({ hash }) => hash === current) ? current : undefined)
    }
    const requestHistory = (remote: boolean) => window.prime.git.history!(projectRoot, { limit, branch: branch || undefined, includeRemotes: remote })
    const loadHistory = async () => {
      if (includeRemotes && !branch && loadedRoot.current !== projectRoot) {
        // Show the local history while Git walks remote branches in large repositories.
        await requestHistory(false).then(publishHistory, () => undefined)
      }
      if (alive) publishHistory(await requestHistory(includeRemotes))
    }
    void loadHistory().catch((error) => { if (alive) setFailure(errorMessage(error)) }).finally(() => { if (alive) setLoading(false) })
    return () => { alive = false }
  }, [projectRoot, canReadHistory, active, historyAvailable, limit, branch, includeRemotes, refreshRevision])

  useEffect(() => {
    if (!projectRoot || !selectedHash || !detailsAvailable) {
      setDetails(undefined)
      setDetailLoading(false)
      return
    }
    let active = true
    setDetailLoading(true)
    void window.prime.git.commitDetails!(projectRoot, selectedHash).then((next) => { if (active) setDetails(next) }).catch((error) => { if (active) setFailure(errorMessage(error)) }).finally(() => { if (active) setDetailLoading(false) })
    return () => { active = false }
  }, [projectRoot, selectedHash, detailsAvailable])

  useEffect(() => {
    if (!projectRoot || !selectedCommitFile || !selectedHash || !window.prime?.git?.commitDiff) {
      setCommitDiff('')
      setCommitDiffLoading(false)
      return
    }
    let active = true
    setCommitDiff('')
    setCommitDiffLoading(true)
    void window.prime.git.commitDiff(projectRoot, selectedHash, selectedCommitFile, comparison?.baseHash).then(({ text, error }) => {
      if (active) setCommitDiff(text || error || '')
    }).catch((error) => { if (active) setCommitDiff(errorMessage(error)) }).finally(() => { if (active) setCommitDiffLoading(false) })
    return () => { active = false }
  }, [projectRoot, selectedHash, selectedCommitFile, comparison])

  useEffect(() => {
    if (!projectRoot || !selectedChange || !window.prime?.git?.diff) {
      setWorkingDiff('')
      setDiffLoading(false)
      return
    }
    if (!status.files.some(({ path, staged }) => path === selectedChange.path && staged === selectedChange.staged)) {
      setSelectedChange(undefined)
      return
    }
    let active = true
    setDiffLoading(true)
    void window.prime.git.diff(projectRoot, selectedChange.path, selectedChange.staged).then(({ text, error }) => {
      if (active) setWorkingDiff(text || error || '')
    }).catch((error) => { if (active) setWorkingDiff(errorMessage(error)) }).finally(() => { if (active) setDiffLoading(false) })
    return () => { active = false }
  }, [projectRoot, selectedChange, status.files])

  const commits = history?.commits ?? []
  const filtered = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase()
    const values = needle ? commits.filter((commit) => [commit.subject, commit.author, commit.hash, ...commit.refs].some((value) => value.toLocaleLowerCase().includes(needle))) : commits
    const rows = layoutGitGraph(values)
    return values.map((commit, index) => ({ commit, row: rows[index] }))
  }, [commits, query])
  const graphWidth = Math.max(34, (Math.max(1, ...filtered.map(({ row }) => row.laneCount)) + 1) * GIT_GRAPH_LANE_WIDTH)
  const renderedDiff = useMemo(() => boundLines(workingDiff, MAX_DIFF_CHARACTERS, MAX_DIFF_LINES), [workingDiff])

  const selectCommit = (commit: GitHistoryCommit, event: MouseEvent<HTMLButtonElement>) => {
    if ((event.ctrlKey || event.metaKey) && selectedHash && selectedHash !== commit.hash && projectRoot && window.prime?.git?.compareCommits) {
      const baseHash = selectedHash
      const request = ++comparisonRequest.current
      setFailure('')
      setComparison(undefined)
      setSelectedHash(commit.hash)
      setSelectedCommitFile(undefined)
      void window.prime.git.compareCommits(projectRoot, baseHash, commit.hash).then((files) => {
        if (comparisonRequest.current !== request) return
        setSelectedCommitFile(undefined)
        setComparison({ baseHash, targetHash: commit.hash, files })
      }).catch((error) => { if (comparisonRequest.current === request) setFailure(errorMessage(error)) })
      return
    }
    comparisonRequest.current += 1
    setComparison(undefined)
    setSelectedCommitFile(undefined)
    setSelectedHash((current) => current === commit.hash ? undefined : commit.hash)
  }

  const swapComparison = () => {
    if (!comparison || !projectRoot || !window.prime?.git?.compareCommits) return
    const baseHash = comparison.targetHash
    const targetHash = comparison.baseHash
    const request = ++comparisonRequest.current
    setFailure('')
    setComparison(undefined)
    setSelectedHash(targetHash)
    setSelectedCommitFile(undefined)
    void window.prime.git.compareCommits(projectRoot, baseHash, targetHash).then((files) => {
      if (comparisonRequest.current !== request) return
      setSelectedCommitFile(undefined)
      setComparison({ baseHash, targetHash, files })
    }).catch((error) => { if (comparisonRequest.current === request) setFailure(errorMessage(error)) })
  }

  const closeComparison = () => {
    comparisonRequest.current += 1
    setComparison(undefined)
    setSelectedCommitFile(undefined)
  }

  if (!projectRoot || !canReadHistory) return <EmptyState icon={<GitBranch size={24} />} title={t('gitWorkspace.noRepo')}>{t('gitWorkspace.noRepoBody')}</EmptyState>
  return <section className="git-workspace" data-testid="git-workspace">
    <aside className="git-workspace__changes">
      <header><div><GitBranch size={15} /><strong>{projectName ?? t('gitWorkspace.repository')}</strong></div><IconButton size="small" label={t('gitWorkspace.refresh')} onClick={() => void onRefreshStatus()}><RefreshCw size={13} /></IconButton></header>
      <div className="git-workspace__repo"><span>{status.branch ?? t('gitWorkspace.detached')}</span>{status.ahead || status.behind ? <small>{t('gitWorkspace.syncState', { ahead: status.ahead ?? 0, behind: status.behind ?? 0 })}</small> : null}</div>
      <div className="git-workspace__change-heading"><ChevronDown size={13} /><strong>{t('gitWorkspace.changes')}</strong><span>{status.files.length}</span></div>
      <div className="git-workspace__change-list scroll-area">
        {status.files.map((file) => <button type="button" className={selectedChange?.path === file.path && selectedChange.staged === file.staged ? 'git-workspace__change is-selected' : 'git-workspace__change'} data-status={file.status} key={`${file.staged}:${file.path}`} title={file.path} onClick={() => setSelectedChange({ path: file.path, staged: file.staged })}><File size={13} /><span>{file.path}</span><small>{file.staged ? t('gitWorkspace.staged') : file.status}</small></button>)}
        {!status.files.length ? <p><Check size={14} />{t('gitWorkspace.clean')}</p> : null}
      </div>
      {selectedChange ? <div className="git-workspace__working-diff"><strong>{selectedChange.path}</strong>{diffLoading ? <LoaderCircle className="spin" size={13} /> : <pre>{renderedDiff.lines.join('\n')}{renderedDiff.truncated ? `\n${t('gitWorkspace.diffTruncated')}` : ''}</pre>}</div> : null}
    </aside>
    <div className="git-workspace__main">
      <div>
      <div className="git-workspace__toolbar">
        <label><span>{t('gitWorkspace.branches')}</span><select value={branch} onChange={(event) => { setLimit(INITIAL_LIMIT); setBranch(event.target.value) }}><option value="">{t('gitWorkspace.allBranches')}</option>{history?.branches.filter(({ remote }) => includeRemotes || !remote).map((item) => <option value={item.ref} key={item.ref}>{item.name}</option>)}</select></label>
        <label className="git-workspace__checkbox"><input type="checkbox" checked={includeRemotes} onChange={(event) => { const checked = event.target.checked; if (!checked && history?.branches.some((item) => item.ref === branch && item.remote)) setBranch(''); setIncludeRemotes(checked) }} />{t('gitWorkspace.remoteBranches')}</label>
        <label className="git-workspace__search"><Search size={14} /><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t('gitWorkspace.search')} /></label>
        <IconButton label={t('gitWorkspace.refresh')} onClick={() => { setRefreshRevision((value) => value + 1); void onRefreshStatus() }}><RefreshCw size={14} /></IconButton>
      </div>
      {failure ? <p className="git-workspace__error" role="alert">{failure}</p> : null}
      {history?.refsIncomplete ? <p className="git-workspace__notice" role="status">{t('gitWorkspace.refsIncomplete')}</p> : null}
      </div>
      <div className="git-workspace__columns" style={{ '--git-graph-width': `${graphWidth}px` } as CSSProperties}><span>{t('gitWorkspace.graph')}</span><span>{t('gitWorkspace.description')}</span><span>{t('gitWorkspace.date')}</span><span>{t('gitWorkspace.author')}</span><span>{t('gitWorkspace.commit')}</span></div>
      <div className="git-workspace__history scroll-area" aria-busy={loading}>
        {status.files.length ? <div className="git-history-row git-history-row--pending" style={{ '--git-graph-width': `${graphWidth}px` } as CSSProperties}><svg className="git-history-row__graph" width={graphWidth} height="34" aria-hidden="true"><circle cx="9" cy="17" r="4" fill="var(--canvas)" stroke="var(--text-tertiary)" strokeWidth="2.5" /></svg><strong>{t('gitWorkspace.uncommitted', { count: status.files.length })}</strong></div> : null}
        {loading && !history ? <p className="git-workspace__loading"><LoaderCircle className="spin" size={15} />{t('gitWorkspace.loading')}</p> : null}
        {filtered.map(({ commit, row }) => <div className="git-history-entry" key={commit.hash}>
          <CommitGraph commit={commit} row={row} width={graphWidth} selected={commit.hash === selectedHash} head={commit.hash === history?.head} onSelect={(event) => selectCommit(commit, event)} />
          {commit.hash === selectedHash ? <CommitDetails details={details?.hash === commit.hash ? details : undefined} loading={detailLoading} graphWidth={graphWidth} continuationLanes={[...new Set(row.edges.map(({ to }) => to))]} comparison={comparison?.targetHash === commit.hash ? comparison : undefined} selectedFile={selectedCommitFile} diff={commitDiff} diffLoading={commitDiffLoading} onSelectFile={setSelectedCommitFile} onCloseComparison={closeComparison} onSwapComparison={swapComparison} /> : null}
        </div>)}
        {!loading && history && !filtered.length ? <p className="git-workspace__loading">{t(query ? 'gitWorkspace.noMatches' : 'gitWorkspace.noCommits')}</p> : null}
        {history?.truncated && limit < GIT_HISTORY_MAX_LIMIT ? <button type="button" className="git-workspace__more" disabled={loading} onClick={() => setLimit((value) => Math.min(GIT_HISTORY_MAX_LIMIT, value + LOAD_MORE_STEP))}>{loading ? t('gitWorkspace.loading') : t('gitWorkspace.showMore')}</button> : null}
      </div>
    </div>
  </section>
}
