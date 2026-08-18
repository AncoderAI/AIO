import { AlertTriangle, ChevronRight, File, FileText, Folder, FolderOpen, RefreshCw, Search, WandSparkles } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import type { HarnessId, PluginWarning, SkillDocument, SkillRecord } from '@/types/api'
import { HARNESS_SHORT_NAMES } from '@/lib/harness'
import { EmptyState, Modal } from '@/components/ui'
import { MarkdownText } from '@/components/MarkdownText'

type LocationFilter = 'all' | SkillRecord['location']
const LOCATION_ORDER: SkillRecord['location'][] = ['project', 'user', 'bundled', 'system']
const LOCATION_LABEL: Record<SkillRecord['location'], string> = {
  project: 'Project', user: 'Personal', bundled: 'Bundled', system: 'System',
}

interface SkillsPageProps {
  harness: HarnessId
  skills: SkillRecord[]
  warnings: PluginWarning[]
  loading: boolean
  onRefresh(): Promise<void>
  onReveal(path: string): void
  onReadDocument(path: string): Promise<SkillDocument>
}

export function SkillsPage({ harness, skills, warnings, loading, onRefresh, onReveal, onReadDocument }: SkillsPageProps) {
  const [query, setQuery] = useState('')
  const [locationFilter, setLocationFilter] = useState<LocationFilter>('all')
  const [selected, setSelected] = useState<SkillRecord | null>(null)

  const matching = useMemo(() => skills.filter((skill) => (skill.kind === 'skill' || skill.kind === 'prompt') && skill.id !== 'omp-work-browser'), [skills])

  const duplicateNames = useMemo(() => {
    const counts = new Map<string, number>()
    for (const skill of matching) counts.set(skill.name, (counts.get(skill.name) ?? 0) + 1)
    return new Set([...counts.entries()].filter(([, count]) => count > 1).map(([name]) => name))
  }, [matching])

  const normalizedQuery = query.trim().toLowerCase()
  const visible = useMemo(() => matching.filter((skill) => (locationFilter === 'all' || skill.location === locationFilter)
    && (!normalizedQuery || `${skill.name} ${skill.description}`.toLowerCase().includes(normalizedQuery))), [matching, locationFilter, normalizedQuery])

  const groups = useMemo(() => LOCATION_ORDER
    .map((location) => ({ location, items: visible.filter((skill) => skill.location === location) }))
    .filter((group) => group.items.length > 0), [visible])

  return (
    <div className="page scroll-area">
      <div className="page-container">
        <header className="page-header">
          <div><span className="eyebrow">{HARNESS_SHORT_NAMES[harness]} skills</span><h1>Skills</h1><p>Skills and prompts {HARNESS_SHORT_NAMES[harness]} discovers on this machine, from your personal library and this project.</p></div>
          <button type="button" className="button" onClick={() => void onRefresh()}><RefreshCw className={loading ? 'spin' : ''} size={13}/> Refresh</button>
        </header>
        <div className="page-tools">
          <label className="page-search"><Search size={14}/><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search skills"/></label>
          <select value={locationFilter} onChange={(event) => setLocationFilter(event.target.value as LocationFilter)} aria-label="Skill source">
            <option value="all">All sources</option>
            <option value="project">Project</option>
            <option value="user">Personal</option>
            <option value="bundled">Bundled</option>
            <option value="system">System</option>
          </select>
        </div>
        {warnings.map((warning) => (
          <p key={`${warning.scope}:${warning.path}`} className="page-inline-error" role="alert">
            <AlertTriangle size={13} /> {warning.scope === 'project' ? 'Project' : 'Personal'} {warning.message} ({warning.path})
          </p>
        ))}
        {groups.length ? groups.map((group) => (
          <section key={group.location} className="skill-group">
            <div className="skill-group__heading"><h2>{LOCATION_LABEL[group.location]}</h2><span>{group.items.length}</span></div>
            <div className="skill-list">{group.items.map((skill) => (
              <button type="button" key={skill.id} className="skill-row" onClick={() => setSelected(skill)}>
                <span className="skill-row__icon">{skill.kind === 'prompt' ? <FileText size={16}/> : <WandSparkles size={16}/>}</span>
                <span className="skill-row__body">
                  <span className="skill-row__title"><strong>{skill.name}</strong>{duplicateNames.has(skill.name) ? <span className="skill-row__duplicate" title="Another discovered skill also uses this name. AncoderWork cannot tell you which one omp will use — check both."><AlertTriangle size={11}/> Duplicate name</span> : null}</span>
                  <small>{skill.description}</small>
                </span>
                <ChevronRight size={15}/>
              </button>
            ))}</div>
          </section>
        )) : <EmptyState icon={<WandSparkles size={23}/>} title="No skills found">{normalizedQuery || locationFilter !== 'all' ? 'Try another filter or search term.' : `Skills placed under ~/.omp/skills or a project's .omp/skills will appear here.`}</EmptyState>}
      </div>
      {selected ? <SkillDetailModal skill={selected} onClose={() => setSelected(null)} onReveal={onReveal} onReadDocument={onReadDocument} /> : null}
    </div>
  )
}

function SkillDetailModal({ skill, onClose, onReveal, onReadDocument }: { skill: SkillRecord; onClose(): void; onReveal(path: string): void; onReadDocument(path: string): Promise<SkillDocument> }) {
  const [document, setDocument] = useState<SkillDocument | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError('')
    setDocument(null)
    if (!skill.path) { setLoading(false); setError('This skill has no readable file on disk.'); return }
    onReadDocument(skill.path)
      .then((doc) => { if (!cancelled) setDocument(doc) })
      .catch((thrown) => { if (!cancelled) setError(thrown instanceof Error ? thrown.message : 'Could not read this skill.') })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [skill.path, onReadDocument])

  const nestedWarnings = document?.files.filter((file) => file.hasNestedSkill) ?? []

  return (
    <Modal title={skill.name} onClose={onClose} footer={skill.path ? <button type="button" className="button" onClick={() => onReveal(skill.path!)}><FolderOpen size={13}/> Reveal in file manager</button> : undefined}>
      {loading ? <p className="settings-empty">Loading…</p>
        : error ? <p className="page-inline-error" role="alert"><AlertTriangle size={13}/> {error}</p>
        : document ? (
          <div className="skill-detail">
            <dl className="skill-detail__meta">
              <div><dt>Description</dt><dd>{document.frontmatter.description || skill.description || '—'}</dd></div>
              {document.frontmatter.globs ? <div><dt>Globs</dt><dd className="mono">{document.frontmatter.globs}</dd></div> : null}
              {document.frontmatter.alwaysApply ? <div><dt>Always apply</dt><dd>{document.frontmatter.alwaysApply}</dd></div> : null}
              {document.frontmatter.disableModelInvocation ? <div><dt>Disable model invocation</dt><dd>{document.frontmatter.disableModelInvocation}</dd></div> : null}
            </dl>
            {nestedWarnings.length ? (
              <p className="page-inline-error" role="alert">
                <AlertTriangle size={13}/> {nestedWarnings.map((file) => file.name).join(', ')} {nestedWarnings.length === 1 ? 'contains' : 'contain'} a nested SKILL.md that omp will never discover (only <code>skills/{skill.name}/SKILL.md</code> is scanned, not deeper subfolders).
              </p>
            ) : null}
            {document.body.trim() ? <div className="skill-detail__body"><MarkdownText text={document.body} /></div> : null}
            {document.truncated ? <p className="skill-detail__truncated">This document was truncated for display.</p> : null}
            {document.files.length ? (
              <div className="skill-detail__files">
                <h3>Files</h3>
                <ul>{document.files.map((file) => (
                  <li key={file.name}>
                    {file.isDirectory ? <Folder size={13}/> : <File size={13}/>} {file.name}
                    {file.hasNestedSkill ? <AlertTriangle size={11} className="skill-detail__nested-warning" aria-label="Contains a SKILL.md that omp will ignore"/> : null}
                  </li>
                ))}</ul>
              </div>
            ) : null}
          </div>
        ) : null}
    </Modal>
  )
}
