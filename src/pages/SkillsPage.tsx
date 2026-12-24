import { AlertTriangle, ChevronRight, File, FileText, Folder, FolderOpen, RefreshCw, Search, Upload, WandSparkles } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react'
import type { HarnessId, PluginWarning, SkillDocument, SkillRecord, SkillRunReport, SkillRunSnapshot, SkillRunStartOptions } from '@/types/api'
import { HARNESS_SHORT_NAMES } from '@/lib/harness'
import { EmptyState, Modal } from '@/components/ui'
import { MarkdownText } from '@/components/MarkdownText'
import { SkillRunPanel } from '@/components/SkillRunPanel'
import { useI18n, type MessageKey } from '@/lib/i18n'

type LocationFilter = 'all' | SkillRecord['location']
const LOCATION_ORDER: SkillRecord['location'][] = ['project', 'user', 'bundled', 'system']
const LOCATION_LABEL_KEYS: Record<SkillRecord['location'], MessageKey> = {
  project: 'page.skills.location.project',
  user: 'page.skills.location.personal',
  bundled: 'page.skills.location.bundled',
  system: 'page.skills.location.system',
}
const MAX_IMPORT_BYTES = 12 * 1024 * 1024
type ImportFile = { path: string; data: string }
type ImportResult = { installed: string[]; skipped: string[] }

function toBase64(bytes: Uint8Array): string {
  let result = ''
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    result += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
  }
  return btoa(result)
}

function safeImportPath(path: string): string {
  const normalized = path.replaceAll('\\', '/')
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized) || normalized.split('/').some((part) => !part || part === '.' || part === '..')) throw new Error('page.skills.import.invalidPath')
  return normalized
}

interface SkillsPageProps {
  harness: HarnessId
  skills: SkillRecord[]
  warnings: PluginWarning[]
  loading: boolean
  onRefresh(): Promise<void>
  onReveal(path: string): void
  onReadDocument(path: string): Promise<SkillDocument>
  onImportSkills?(input: { files: ImportFile[] }): Promise<ImportResult>
  onSetSkillEnabled?(path: string, enabled: boolean): Promise<void>
  skillRun?: SkillRunSnapshot
  onStartSkillRun?(options: SkillRunStartOptions): Promise<void>
  onStopSkillRun?(): Promise<void>
  onContinueSkillRun?(runId: string): Promise<void>
  onInstallSkillRun?(runId: string, name?: string): Promise<void>
  onReportSkillRun?(runId: string): Promise<SkillRunReport>
}

export function SkillsPage({ harness, skills, warnings, loading, onRefresh, onReveal, onReadDocument, onImportSkills, onSetSkillEnabled, skillRun, onStartSkillRun = async () => undefined, onStopSkillRun = async () => undefined, onContinueSkillRun = async () => undefined, onInstallSkillRun = async () => undefined, onReportSkillRun = async () => ({ runId: '', objective: '', draftPath: '', candidate: 0, staticCheck: { passed: false, issues: [] }, samples: [], evidence: [], costUsd: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, unpricedRequests: 0 }) }: SkillsPageProps) {
  const { t } = useI18n()
  const [query, setQuery] = useState('')
  const [locationFilter, setLocationFilter] = useState<LocationFilter>('all')
  const [selected, setSelected] = useState<SkillRecord | null>(null)
  const [busy, setBusy] = useState(false)
  const [toggling, setToggling] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [result, setResult] = useState<ImportResult | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const zipInput = useRef<HTMLInputElement>(null)
  const folderInput = useRef<HTMLInputElement>(null)

  async function importSelection(event: ChangeEvent<HTMLInputElement>, mode: 'file' | 'zip' | 'folder') {
    const chosen = [...(event.target.files ?? [])]
    event.target.value = ''
    if (!chosen.length || !onImportSkills) return
    setBusy(true)
    setError('')
    setResult(null)
    try {
      if (chosen.reduce((sum, file) => sum + file.size, 0) > MAX_IMPORT_BYTES) throw new Error('page.skills.import.tooLarge')
      if (mode === 'file' && chosen.some((file) => !file.name.toLowerCase().endsWith('.md'))) throw new Error('page.skills.import.onlyMarkdown')
      if (mode === 'zip' && (chosen.length !== 1 || !chosen[0].name.toLowerCase().endsWith('.zip'))) throw new Error('page.skills.import.onlyZip')
      const entries = await Promise.all(chosen.map(async (file) => ({ path: safeImportPath(mode === 'folder' ? file.webkitRelativePath || file.name : file.name), bytes: new Uint8Array(await file.arrayBuffer()) })))
      const imported = await onImportSkills({ files: entries.map(({ path, bytes }) => ({ path, data: toBase64(bytes) })) })
      setResult(imported)
      await onRefresh()
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : ''
      setError(message.startsWith('page.skills.import.') ? t(message as MessageKey) : message || t('page.skills.import.failed'))
    } finally { setBusy(false) }
  }

  async function toggleSkill(skill: SkillRecord) {
    if (!skill.path || !onSetSkillEnabled) return
    setToggling(skill.id)
    setError('')
    try { await onSetSkillEnabled(skill.path, !skill.enabled); await onRefresh() }
    catch (cause) { setError(cause instanceof Error ? cause.message : t('page.skills.toggleFailed')) }
    finally { setToggling(null) }
  }

  const matching = useMemo(() => skills.filter((skill) => (skill.kind === 'skill' || skill.kind === 'prompt') && skill.id !== 'omp-work-browser'), [skills])

  const installed = matching.filter((item) => item.kind === 'skill' && (!item.source || item.source === 'AIO'))
  const duplicateNames = useMemo(() => {
    const counts = new Map<string, number>()
    for (const skill of matching) counts.set(skill.name, (counts.get(skill.name) ?? 0) + 1)
    return new Set([...counts.entries()].filter(([, count]) => count > 1).map(([name]) => name))
  }, [matching])

  const normalizedQuery = query.trim().toLowerCase()
  const visible = useMemo(() => matching.filter((skill) => (locationFilter === 'all' || skill.location === locationFilter)
    && (!normalizedQuery || `${skill.name} ${skill.description} ${skill.source ?? ''}`.toLowerCase().includes(normalizedQuery))), [matching, locationFilter, normalizedQuery])

  const groups = useMemo(() => LOCATION_ORDER
    .map((location) => ({ location, items: visible.filter((skill) => skill.location === location) }))
    .filter((group) => group.items.length > 0), [visible])

  return (
    <div className="page scroll-area">
      <div className="page-container">
        <header className="page-header">
          <div><span className="eyebrow">{t('page.skills.eyebrow', { name: 'AIO' })}</span><h1>{t('nav.skills')}</h1><p>{t('page.skills.subtitle', { name: HARNESS_SHORT_NAMES[harness] })}</p></div>
          <div className="page-header__actions"><SkillRunPanel snapshot={skillRun} onStart={onStartSkillRun} onStop={onStopSkillRun} onContinue={onContinueSkillRun} onInstall={onInstallSkillRun} onReport={onReportSkillRun}/><button type="button" className="button" disabled={loading || busy} onClick={() => void onRefresh()}><RefreshCw className={loading ? 'spin' : ''} size={13}/> {t('page.skills.refresh')}</button></div>
        </header>
        <section className="skill-import" aria-label={t('page.skills.import.title')}>
          <div><strong>{t('page.skills.import.title')}</strong><p>{t('page.skills.import.hint')}</p></div>
          <div className="skill-import__actions">
            <input ref={fileInput} type="file" accept=".md,text/markdown" multiple hidden onChange={(event) => void importSelection(event, 'file')}/>
            <input ref={zipInput} type="file" accept=".zip,application/zip" hidden onChange={(event) => void importSelection(event, 'zip')}/>
            <input ref={folderInput} type="file" {...{ webkitdirectory: '', directory: '' }} hidden onChange={(event) => void importSelection(event, 'folder')}/>
            <button type="button" className="button" disabled={busy || !onImportSkills} onClick={() => fileInput.current?.click()}><FileText size={13}/>{t('page.skills.import.files')}</button>
            <button type="button" className="button" disabled={busy || !onImportSkills} onClick={() => zipInput.current?.click()}><Upload size={13}/>{t('page.skills.import.zip')}</button>
            <button type="button" className="button" disabled={busy || !onImportSkills} onClick={() => folderInput.current?.click()}><Folder size={13}/>{t('page.skills.import.folder')}</button>
          </div>
        </section>
        {busy ? <p className="skill-import__status" role="status">{t('page.skills.import.busy')}</p> : null}
        {result ? <p className="skill-import__status" role="status">{t('page.skills.import.result', { installed: result.installed.length, skipped: result.skipped.length })}{result.skipped.length ? ` ${t('page.skills.import.skipped')}: ${result.skipped.join(', ')}` : ''}</p> : null}
        {error ? <p className="page-inline-error" role="alert"><AlertTriangle size={13}/>{error}</p> : null}
        <p className="skill-count">{t('page.skills.count', { count: installed.length, disabled: installed.filter((skill) => !skill.enabled).length })}</p>
        <div className="page-tools">
          <label className="page-search"><Search size={14}/><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t('page.skills.searchPlaceholder')}/></label>
          <select value={locationFilter} onChange={(event) => setLocationFilter(event.target.value as LocationFilter)} aria-label={t('page.skills.sourceAria')}>
            <option value="all">{t('page.skills.filter.all')}</option>
            <option value="project">{t(LOCATION_LABEL_KEYS.project)}</option>
            <option value="user">{t(LOCATION_LABEL_KEYS.user)}</option>
            <option value="bundled">{t(LOCATION_LABEL_KEYS.bundled)}</option>
            <option value="system">{t(LOCATION_LABEL_KEYS.system)}</option>
          </select>
        </div>
        {warnings.map((warning) => (
          <p key={`${warning.scope}:${warning.path}`} className="page-inline-error" role="alert">
            <AlertTriangle size={13} /> {warning.scope === 'project' ? t(LOCATION_LABEL_KEYS.project) : t(LOCATION_LABEL_KEYS.user)} {warning.message} ({warning.path})
          </p>
        ))}
        {groups.length ? groups.map((group) => (
          <section key={group.location} className="skill-group">
            <div className="skill-group__heading"><h2>{t(LOCATION_LABEL_KEYS[group.location])}</h2><span>{group.items.length}</span></div>
            <div className="skill-list">{group.items.map((skill) => (
              <div key={skill.id} className={`skill-row${skill.enabled ? '' : ' skill-row--disabled'}`}>
                <button type="button" className="skill-row__open" onClick={() => setSelected(skill)} aria-label={skill.name}>
                <span className="skill-row__icon">{skill.kind === 'prompt' ? <FileText size={16}/> : <WandSparkles size={16}/>}</span>
                <span className="skill-row__body">
                  <span className="skill-row__title"><strong title={skill.path}>{skill.name}</strong>{skill.source && skill.kind === 'skill' ? <small>{skill.source}</small> : null}{duplicateNames.has(skill.name) ? <span className="skill-row__duplicate" title={t('page.skills.duplicateTitle')}><AlertTriangle size={11}/> {t('page.skills.duplicateLabel')}</span> : null}</span>
                  <small>{skill.description}</small>
                </span>
                <ChevronRight size={15}/>
                </button>
                {!skill.enabled ? <span className="skill-row__state">{t(skill.source && skill.source !== 'AIO' ? 'page.skills.available' : 'page.skills.disabled')}</span> : null}
                {skill.kind === 'skill' && (skill.location === 'user' || skill.location === 'project') && skill.path && onSetSkillEnabled ? <button type="button" className="button skill-row__toggle" disabled={toggling === skill.id} onClick={() => void toggleSkill(skill)} aria-label={t(skill.enabled ? 'page.skills.disable' : 'page.skills.enable', { name: skill.name })}>{toggling === skill.id ? t('common.loading') : t(skill.enabled ? 'page.skills.disable' : 'page.skills.enable', { name: skill.name })}</button> : null}
              </div>
            ))}</div>
          </section>
        )) : <EmptyState icon={<WandSparkles size={23}/>} title={t('page.skills.emptyTitle')}>{normalizedQuery || locationFilter !== 'all' ? t('page.skills.emptyBody.filtered') : t('page.skills.emptyBody.default')}</EmptyState>}
      </div>
      {selected ? <SkillDetailModal skill={selected} onClose={() => setSelected(null)} onReveal={onReveal} onReadDocument={onReadDocument} onImprove={async () => onStartSkillRun({ objective: `Improve the ${selected.name} skill. Preserve what works and address any weaknesses found by the generated acceptance samples.`, sourceSkillPath: selected.path })} /> : null}
    </div>
  )
}

function SkillDetailModal({ skill, onClose, onReveal, onReadDocument, onImprove }: { skill: SkillRecord; onClose(): void; onReveal(path: string): void; onReadDocument(path: string): Promise<SkillDocument>; onImprove(): Promise<void> }) {
  const { t } = useI18n()
  const [document, setDocument] = useState<SkillDocument | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError('')
    setDocument(null)
    if (!skill.path) { setLoading(false); setError(t('page.skills.detail.noFile')); return }
    onReadDocument(skill.path)
      .then((doc) => { if (!cancelled) setDocument(doc) })
      .catch((thrown) => { if (!cancelled) setError(thrown instanceof Error ? thrown.message : t('page.skills.detail.readError')) })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [skill.path, onReadDocument, t])

  const nestedWarnings = document?.files.filter((file) => file.hasNestedSkill) ?? []

  return (
    <Modal title={skill.name} onClose={onClose} footer={<>{skill.path ? <button type="button" className="button" onClick={() => onReveal(skill.path!)}><FolderOpen size={13}/> {t('page.skills.detail.reveal')}</button> : null}<button type="button" className="button button--primary" onClick={() => { void onImprove().then(onClose).catch((thrown) => setError(thrown instanceof Error ? thrown.message : t('page.skills.detail.readError'))) }}>{t('skillRun.improve')}</button></>}>
      {loading ? <p className="settings-empty">{t('common.loading')}</p>
        : error ? <p className="page-inline-error" role="alert"><AlertTriangle size={13}/> {error}</p>
        : document ? (
          <div className="skill-detail">
            <dl className="skill-detail__meta">
              <div><dt>{t('page.skills.detail.description')}</dt><dd>{document.frontmatter.description || skill.description || '—'}</dd></div>
              {document.frontmatter.globs ? <div><dt>{t('page.skills.detail.globs')}</dt><dd className="mono">{document.frontmatter.globs}</dd></div> : null}
              {document.frontmatter.alwaysApply ? <div><dt>{t('page.skills.detail.alwaysApply')}</dt><dd>{document.frontmatter.alwaysApply}</dd></div> : null}
              {document.frontmatter.disableModelInvocation ? <div><dt>{t('page.skills.detail.disableModelInvocation')}</dt><dd>{document.frontmatter.disableModelInvocation}</dd></div> : null}
            </dl>
            {nestedWarnings.length ? (
              <p className="page-inline-error" role="alert">
                <AlertTriangle size={13}/> {t('page.skills.detail.nestedWarningPrefix', { names: nestedWarnings.map((file) => file.name).join(', '), count: nestedWarnings.length })} <code>skills/{skill.name}/SKILL.md</code> {t('page.skills.detail.nestedWarningSuffix')}
              </p>
            ) : null}
            {document.body.trim() ? <div className="skill-detail__body"><MarkdownText text={document.body} /></div> : null}
            {document.truncated ? <p className="skill-detail__truncated">{t('page.skills.detail.truncated')}</p> : null}
            {document.files.length ? (
              <div className="skill-detail__files">
                <h3>{t('page.skills.detail.files')}</h3>
                <ul>{document.files.map((file) => (
                  <li key={file.name}>
                    {file.isDirectory ? <Folder size={13}/> : <File size={13}/>} {file.name}
                    {file.hasNestedSkill ? <AlertTriangle size={11} className="skill-detail__nested-warning" aria-label={t('page.skills.detail.nestedFileAria')}/> : null}
                  </li>
                ))}</ul>
              </div>
            ) : null}
          </div>
        ) : null}
    </Modal>
  )
}
