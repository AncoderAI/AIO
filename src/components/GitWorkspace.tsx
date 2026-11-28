import { Check, ChevronDown, File, GitBranch, GitCommitHorizontal, LoaderCircle, RefreshCw, Search } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { errorMessage } from '@/lib/errors'
import { GIT_GRAPH_LANE_WIDTH, layoutGitGraph } from '@/lib/git-graph-layout'
import { useI18n } from '@/lib/i18n'
import { boundLines } from '@/lib/render-bounds'
import { GIT_HISTORY_MAX_LIMIT, type GitCommitDetails, type GitFileChange, type GitHistory, type GitHistoryCommit, type GitStatus } from '@/types/api'
import { EmptyState, IconButton } from './ui'
import './GitWorkspace.css'

const INITIAL_LIMIT = 200
const LOAD_MORE_STEP = 200
const MAX_DIFF_CHARACTERS = 128 * 1024
const MAX_DIFF_LINES = 1_000
const GRAPH_COLORS = ['#42a5f5', '#ec5f67', '#c594c5', '#99c794', '#fac863', '#5fb3b3', '#f99157', '#6699cc']
const DATE_FORMATTER = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' })

function shortHash(hash: string): string {
  return hash.slice(0, 8)
}

function formatDate(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : DATE_FORMATTER.format(date)
}

function refLabel(ref: string): string {
  return ref.replace(/^refs\/(?:heads|remotes)\//, '').replace(/^tag:\s*/, '')
}

function CommitGraph({ commit, row, width, selected, onSelect }: { commit: GitHistoryCommit; row: ReturnType<typeof layoutGitGraph>[number]; width: number; selected: boolean; onSelect(): void }) {
  return <button type="button" className={selected ? 'git-history-row is-selected' : 'git-history-row'} data-testid="git-history-row" data-hash={commit.hash} onClick={onSelect}>
    <svg className="git-history-row__graph" width={width} height="38" viewBox={`0 0 ${width} 38`} aria-hidden="true">
      {row.incoming.map((lane) => <path key={`incoming:${lane}`} d={`M${9 + lane * GIT_GRAPH_LANE_WIDTH} 0 V19`} stroke={GRAPH_COLORS[lane % GRAPH_COLORS.length]} fill="none" strokeWidth="2" />)}
      {row.edges.map((edge, index) => {
        const x1 = 9 + edge.from * GIT_GRAPH_LANE_WIDTH
        const x2 = 9 + edge.to * GIT_GRAPH_LANE_WIDTH
        return <path key={`${edge.from}:${edge.to}:${index}`} d={`M${x1} 19 C${x1} 27 ${x2} 29 ${x2} 38`} stroke={GRAPH_COLORS[edge.color % GRAPH_COLORS.length]} fill="none" strokeWidth="2" />
      })}
      <circle cx={9 + row.lane * GIT_GRAPH_LANE_WIDTH} cy="19" r="4.2" fill="var(--canvas)" stroke={GRAPH_COLORS[row.lane % GRAPH_COLORS.length]} strokeWidth="2.5" />
    </svg>
    <span className="git-history-row__subject">{commit.subject}</span>
    <span className="git-history-row__refs">{commit.refs.slice(0, 3).map((ref) => <span key={ref}>{refLabel(ref)}</span>)}</span>
    <span className="git-history-row__date">{formatDate(commit.date)}</span>
    <span className="git-history-row__author">{commit.author}</span>
    <code>{shortHash(commit.hash)}</code>
  </button>
}

export function GitWorkspace({ projectRoot, projectName, status, onRefreshStatus }: { projectRoot?: string; projectName?: string; status: GitStatus; onRefreshStatus(): Promise<void> | void }) {
  const { t } = useI18n()
  const [history, setHistory] = useState<GitHistory>()
  const [selectedHash, setSelectedHash] = useState<string>()
  const [details, setDetails] = useState<GitCommitDetails>()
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

  useEffect(() => {
    setSelectedHash(undefined)
    setDetails(undefined)
    setLimit(INITIAL_LIMIT)
    setBranch('')
  }, [projectRoot])

  useEffect(() => {
    if (!projectRoot || !status.isRepo || !historyAvailable) {
      setHistory(undefined)
      setLoading(false)
      return
    }
    let active = true
    setLoading(true)
    setFailure('')
    void window.prime.git.history!(projectRoot, { limit, branch: branch || undefined, includeRemotes }).then((next) => {
      if (!active) return
      setHistory(next)
      setSelectedHash((current) => next.commits.some(({ hash }) => hash === current) ? current : next.commits[0]?.hash)
    }).catch((error) => { if (active) setFailure(errorMessage(error)) }).finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [projectRoot, status.isRepo, historyAvailable, limit, branch, includeRemotes, refreshRevision])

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

  if (!projectRoot || !status.isRepo) return <EmptyState icon={<GitBranch size={24} />} title={t('gitWorkspace.noRepo')}>{t('gitWorkspace.noRepoBody')}</EmptyState>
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
      <div className="git-workspace__toolbar">
        <label><span>{t('gitWorkspace.branches')}</span><select value={branch} onChange={(event) => { setLimit(INITIAL_LIMIT); setBranch(event.target.value) }}><option value="">{t('gitWorkspace.allBranches')}</option>{history?.branches.filter(({ remote }) => includeRemotes || !remote).map((item) => <option value={item.ref} key={item.ref}>{item.name}</option>)}</select></label>
        <label className="git-workspace__checkbox"><input type="checkbox" checked={includeRemotes} onChange={(event) => { const checked = event.target.checked; if (!checked && history?.branches.some((item) => item.ref === branch && item.remote)) setBranch(''); setIncludeRemotes(checked) }} />{t('gitWorkspace.remoteBranches')}</label>
        <label className="git-workspace__search"><Search size={14} /><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t('gitWorkspace.search')} /></label>
        <IconButton label={t('gitWorkspace.refresh')} onClick={() => { setRefreshRevision((value) => value + 1); void onRefreshStatus() }}><RefreshCw size={14} /></IconButton>
      </div>
      {failure ? <p className="git-workspace__error" role="alert">{failure}</p> : null}
      <div className="git-workspace__columns"><span>{t('gitWorkspace.graph')}</span><span>{t('gitWorkspace.description')}</span><span>{t('gitWorkspace.date')}</span><span>{t('gitWorkspace.author')}</span><span>{t('gitWorkspace.commit')}</span></div>
      <div className="git-workspace__history scroll-area">
        {status.files.length ? <div className="git-history-row git-history-row--pending"><svg className="git-history-row__graph" width="34" height="34" aria-hidden="true"><circle cx="9" cy="17" r="4" fill="var(--canvas)" stroke="var(--text-tertiary)" strokeWidth="2.5" /></svg><strong>{t('gitWorkspace.uncommitted', { count: status.files.length })}</strong></div> : null}
        {loading && !history ? <p className="git-workspace__loading"><LoaderCircle className="spin" size={15} />{t('gitWorkspace.loading')}</p> : null}
        {filtered.map(({ commit, row }) => <CommitGraph key={commit.hash} commit={commit} row={row} width={graphWidth} selected={commit.hash === selectedHash} onSelect={() => setSelectedHash(commit.hash)} />)}
        {!loading && !filtered.length ? <p className="git-workspace__loading">{t(query ? 'gitWorkspace.noMatches' : 'gitWorkspace.noCommits')}</p> : null}
        {history?.truncated && limit < GIT_HISTORY_MAX_LIMIT ? <button type="button" className="git-workspace__more" disabled={loading} onClick={() => setLimit((value) => Math.min(GIT_HISTORY_MAX_LIMIT, value + LOAD_MORE_STEP))}>{loading ? t('gitWorkspace.loading') : t('gitWorkspace.showMore')}</button> : null}
      </div>
      {selectedHash ? <aside className="git-workspace__details" data-testid="git-commit-details">
        {detailLoading ? <LoaderCircle className="spin" size={14} /> : details ? <><header><div><GitCommitHorizontal size={14} /><strong>{details.subject}</strong></div><code>{shortHash(details.hash)}</code></header><p>{details.author} · {formatDate(details.date)}</p>{details.body ? <pre>{details.body}</pre> : null}<ul>{details.files.map((file) => <li key={`${file.status}:${file.path}`}><span>{file.status}</span><code>{file.previousPath ? `${file.previousPath} → ${file.path}` : file.path}</code></li>)}</ul></> : null}
      </aside> : null}
    </div>
  </section>
}
