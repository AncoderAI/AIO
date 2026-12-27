import { useEffect, useState } from 'react'
import { useI18n } from '@/lib/i18n'
import type { ProjectRecord } from '@/types/api'
import { Modal } from './ui'
import './ProjectMemoryDialog.css'

type Page = { path: string; excerpt: string; updatedAt: number }
type Revision = { version: number; updatedAt: number; content: string | null }
type Results<T> = { items: T[]; hasMore: boolean }
type Filter = { action: 'list' | 'search' | 'deleted'; value: string; offset: number }
type Editor = {
  path: string
  content: string
  original: string | null
  version: number
}
type HistoryResults = Results<Revision> & { currentVersion: number }

function isConflict(reason: unknown) {
  return /conflict|冲突|页面已变更/i.test(String(reason))
}

function checkedVersion(version: number, minimum = 1) {
  if (!Number.isSafeInteger(version) || version < minimum) throw new Error('版本无效 / Invalid version')
  return version
}
type Settings = {
  enabled: boolean
  managerBudget: number
  botBudget: number
  strategy: 'relevant' | 'recent'
  turns: number
  totalTokens: number
  lastTokens: number
}

// Keep one project and only the first ten excerpts in renderer memory.
type Preview = { id: string; rows?: Results<Page>; pending?: Promise<Results<Page>>; loaded: number }
let preview: Preview | undefined

function cachedPage(id: string) {
  return preview?.id === id && Date.now() - preview.loaded < 30_000 ? preview.rows : undefined
}

function firstPage(id: string) {
  if (preview?.id !== id) preview = { id, loaded: 0 }
  const slot = preview
  if (!slot.pending) {
    slot.pending = request<Results<Page>>(id, { action: 'list', offset: 0 })
      .then(rows => {
        slot.loaded = Date.now()
        slot.rows = rows
        return rows
      }).finally(() => { slot.pending = undefined })
  }
  return slot.pending
}

export function prewarmMemory(id?: string) {
  if (id && !cachedPage(id)) void firstPage(id).catch(() => {})
}

function request<T>(id: string, data: Record<string, unknown>): Promise<T> {
  if (preview?.id === id && ['put', 'restore', 'sync', 'delete'].includes(String(data.action))) preview = undefined
  const projects = window.prime?.projects
  if (!projects?.memory) return Promise.reject(new Error('项目记忆接口不可用 / Project memory unavailable'))
  return projects.memory(id, data) as Promise<T>
}

function MemorySettings({ id, label, page = false }: { page?: boolean; id: string; label(zh: string, en: string): string }) {
  const [retry, setRetry] = useState(0)
  const [expanded, setExpanded] = useState(false)
  const loadSettings = page || expanded
  const [settings, setSettings] = useState<Settings>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)

  useEffect(() => {
    if (!loadSettings) return
    setError('')
    let active = true
    request<Settings>(id, { action: 'settings' })
      .then((result) => {
        if (active) setSettings(result)
      })
      .catch((reason) => {
        if (active) setError(String(reason))
      })
    return () => {
      active = false
    }
  }, [loadSettings, id, retry])

  async function configure(values: Pick<Settings, 'enabled' | 'managerBudget' | 'botBudget' | 'strategy'>) {
    setSaving(true)
    setError('')
    setSaved(false)
    try {
      const result = await request<Settings>(id, {
        action: 'configure',
        ...values,
      })
      setSettings(result)
      setSaved(true)
    } catch (reason) {
      setError(String(reason))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="project-memory__settings">
      {page && (
        <div className="memory-page__toggle">
          <div>
            <strong>{label('启用项目记忆', 'Enable project memory')}</strong>
            <p>{label('自动提取并召回项目约定。关闭后仍可查看和编辑已有记忆。', 'Automatically capture and recall project decisions. Existing notes remain available when off.')}</p>
          </div>
          {settings ? (
            <button type="button" role="switch" aria-label={label('启用项目记忆', 'Enable project memory')}
              aria-checked={settings.enabled} disabled={saving}
              onClick={() => void configure({ enabled: !settings.enabled, managerBudget: settings.managerBudget,
                botBudget: settings.botBudget, strategy: settings.strategy })}>
              <span />
            </button>
          ) : error ? <button type="button" className="button" onClick={() => setRetry(n => n + 1)}>{label('重试', 'Retry')}</button>
            : <span role="status">{label('读取中…', 'Loading…')}</span>}
        </div>
      )}
      <button
        className="button"
        type="button"
        aria-expanded={expanded}
        disabled={saving || (page && !settings)}
        onClick={() => {
          if (!page) setSettings(undefined)
          setError('')
          setSaved(false)
          setExpanded(!expanded)
        }}
      >
        {label('记忆设置与用量', 'Memory settings and usage')}
        <span aria-hidden="true">{expanded ? '▴' : '▾'}</span>
      </button>
      {error && (
        <div role="alert">
          {label('操作失败，请重试。', 'Operation failed. Please retry. ')}
          {error}
        </div>
      )}
      {expanded && !settings && !error && <span role="status">{label('读取中…', 'Loading…')}</span>}
      {expanded && settings && (
        <form
          onChange={() => setSaved(false)}
          onSubmit={(event) => {
            event.preventDefault()
            const data = new FormData(event.currentTarget)
            void configure({
              enabled: page ? settings.enabled : data.has('enabled'),
              managerBudget: Number(data.get('managerBudget')),
              botBudget: Number(data.get('botBudget')),
              strategy: data.get('strategy') as Settings['strategy'],
            })
          }}
        >
          <fieldset disabled={saving}>
            {!page && <>
            <label className="project-memory__bar">
              <input type="checkbox" name="enabled" defaultChecked={settings.enabled} />
              {label('自动召回与提取', 'Automatic recall and extraction')}
            </label>
            <p>{label('关闭后仍可手动管理记忆。', 'You can still manage memory manually when this is off.')}</p>
            </>}
            <div className="project-memory__budgets">
              {(['managerBudget', 'botBudget'] as const).map((name) => (
                <label key={name} className="field">
                  <span>
                    {name === 'managerBudget'
                      ? label('管理器预算', 'Manager budget')
                      : label('机器人预算', 'Bot budget')}
                  </span>
                  <input type="number" name={name} required min={0} max={2000} step={1} defaultValue={settings[name]} />
                </label>
              ))}
              <label className="field">
                <span>{label('召回策略', 'Recall strategy')}</span>
                <select name="strategy" defaultValue={settings.strategy}>
                  <option value="relevant">{label('相关优先', 'Most relevant')}</option>
                  <option value="recent">{label('最近更新优先', 'Recently updated')}</option>
                </select>
              </label>
            </div>
            <p>
              {label(
                '每轮预算为 0–2000 的整数。用量仅统计新增注入的记忆，按 UTF-8 字节数保守估算 token 上界。',
                'Budgets are whole numbers from 0 to 2000 per turn. Usage counts only newly injected memory. UTF-8 bytes give a conservative upper bound on tokens.',
              )}
            </p>
            <div className="project-memory__bar">
              <strong>
                {label('轮次', 'Turns')} {settings.turns} · {label('累计', 'Total')} {settings.totalTokens} tokens ·{' '}
                {label('上轮', 'Last turn')} {settings.lastTokens} tokens
              </strong>
              {saved && <span role="status">{label('已保存', 'Saved')}</span>}
              <button type="submit" className="button button--primary">
                {saving ? label('保存中…', 'Saving…') : label('保存设置', 'Save settings')}
              </button>
            </div>
          </fieldset>
        </form>
      )}
    </div>
  )
}

export function ProjectMemoryDialog({ project, onClose }: { project: ProjectRecord; onClose?(): void }) {
  const { locale } = useI18n()
  const label = (zh: string, en: string) => (locale.startsWith('zh') ? zh : en)
  const [input, setInput] = useState('')
  const [filter, setFilter] = useState<Filter>({
    action: 'list',
    value: '',
    offset: 0,
  })
  const [history, setHistory] = useState<{
    path: string
    offset: number
  } | null>(null)
  const [pages, setPages] = useState<Results<Page> | undefined>(() => onClose ? undefined : cachedPage(project.id))
  const [revisions, setRevisions] = useState<HistoryResults>()
  const [selectedVersion, setSelectedVersion] = useState<number>()
  const [revisionText, setRevisionText] = useState<string>()
  useEffect(() => {
    setRevisionText(undefined)
    if (!history || !selectedVersion || onClose) return
    let active = true
    request<{ content: string }>(project.id, { action: 'revision', path: history.path, version: selectedVersion })
      .then(row => { if (active) setRevisionText(row.content) })
      .catch(reason => { if (active) setError(String(reason)) })
    return () => { active = false }
  }, [history, selectedVersion, project.id, onClose])
  const [completed, setCompleted] = useState('')
  const [editor, setEditor] = useState<Editor | null>(null)
  const [directory, setDirectory] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [confirmation, setConfirmation] = useState<{
    message: string
    preview?: string
    accept(): void
  } | null>(null)
  const value = input.trim()
  const offset = history?.offset ?? filter.offset
  const results = history ? revisions : pages
  const dirty =
    editor && (editor.original === null ? editor.path || editor.content : editor.original !== editor.content)

  useEffect(() => {
    if (editor) return
    let active = true
    const { action, value, offset } = filter
    const initial = !onClose && !history && action === 'list' && !value && !offset
    const cached = initial ? cachedPage(project.id) : undefined
    setBusy(!cached)
    setError('')
    setRevisions(undefined)
    setSelectedVersion(undefined)
    setPages(cached)
    const load = history
      ? request<HistoryResults>(project.id, {
          action: onClose ? 'history' : 'versions',
          ...history,
        }).then((data) => {
          checkedVersion(data.currentVersion, 0)
          if (active) setRevisions(data)
        })
      : (initial ? firstPage(project.id) : request<Results<Page>>(project.id, {
          action,
          offset,
          ...(action === 'search' ? { query: value } : value ? { path: value } : {}),
        })).then((data) => {
          if (active) setPages(data)
        })
    load
      .then(() => {
        if (active) setCompleted('')
      })
      .catch((reason) => {
        if (active) setError(String(reason))
      })
      .finally(() => {
        if (active && !cached) setBusy(false)
      })
    return () => {
      active = false
    }
  }, [project.id, filter, history, editor])

  async function run(task: () => Promise<void>) {
    setBusy(true)
    setCompleted('')
    setError('')
    try {
      await task()
    } catch (reason) {
      setError(String(reason))
    } finally {
      setBusy(false)
    }
  }

  function leave(accept: () => void) {
    if (dirty)
      setConfirmation({
        message: label('放弃未保存的修改？', 'Discard unsaved changes?'),
        accept,
      })
    else accept()
  }

  function browse(action: Filter['action'], text: string) {
    setCompleted('')
    setInput(text)
    setFilter({ action, value: text, offset: 0 })
    setHistory(null)
    setEditor(null)
  }

  function paginate(offset: number) {
    if (history) setHistory({ ...history, offset })
    else setFilter({ ...filter, offset })
  }

  async function readPage(path: string) {
    const page = await request<{ content: string; version: number }>(project.id, { action: 'read', path })
    return {
      path,
      content: page.content,
      original: page.content,
      version: checkedVersion(page.version),
    }
  }

  function save(draft: Editor, expectedVersion = draft.version) {
    void run(async () => {
      const path = draft.path.trim()
      try {
        await request(project.id, {
          action: 'put',
          path,
          content: draft.content,
          expectedVersion,
        })
      } catch (reason) {
        if (expectedVersion !== 0 || !isConflict(reason)) throw reason
        const current = await readPage(path)
        setConfirmation({
          message: `${label('同名页面已存在，确认覆盖以下版本？', 'Page already exists. Overwrite this version?')} ${path} · v${current.version}`,
          preview: current.content,
          accept: () => save(draft, current.version),
        })
        return
      }
      setDirectory('')
      if (draft.original === null) browse('list', '')
      else setEditor(null)
      setCompleted(label('已保存', 'Saved'))
    })
  }

  function showHistory(path: string) {
    setCompleted('')
    setEditor(null)
    setHistory({ path, offset: 0 })
  }

  const content = (
      <div className="project-memory">
        {confirmation && (
          <div className="project-memory__bar" role="alertdialog" aria-label={confirmation.message}>
            <strong>{confirmation.message}</strong>
            {confirmation.preview !== undefined && <pre>{confirmation.preview}</pre>}
            <button type="button" className="button" onClick={() => setConfirmation(null)}>
              {label('取消', 'Cancel')}
            </button>
            <button
              type="button"
              className="button button--danger"
              onClick={() => {
                setConfirmation(null)
                confirmation.accept()
              }}
            >
              {label('确认', 'Confirm')}
            </button>
          </div>
        )}
        {error && (
          <div role="alert">
            {completed
              ? completed + label('，但目录刷新失败。请刷新目录。', '. Directory refresh failed. Refresh the listing. ')
              : isConflict(error)
                ? history
                  ? label('版本冲突，请刷新历史后再恢复。', 'Version conflict. Refresh history before restoring. ')
                  : label(
                      '版本冲突，草稿已保留。请复制草稿后重新打开页面核对。',
                      'Version conflict. Draft retained. Copy it before reopening the page to compare. ',
                    )
                : label('操作失败，请重试。', 'Operation failed. Please retry. ')}
            {error}
          </div>
        )}
        {busy && <span role="status">{label('处理中…', 'Working…')}</span>}
        <fieldset disabled={busy || !!confirmation}>
          {editor ? (
            <>
              <label className="field">
                <span>{label('页面路径', 'Page path')}</span>
                <input
                  value={editor.path}
                  readOnly={editor.original !== null}
                  placeholder="conventions/build"
                  maxLength={512}
                  onChange={(e) => setEditor({ ...editor, path: e.target.value })}
                />
              </label>
              <label className="field">
                <span>{label('正文', 'Content')} · Markdown</span>
                <textarea
                  rows={14}
                  maxLength={65536}
                  value={editor.content}
                  onChange={(e) => setEditor({ ...editor, content: e.target.value })}
                />
              </label>
              <div className="project-memory__bar">
                <button type="button" className="button" onClick={() => leave(() => setEditor(null))}>
                  {label('返回目录', 'Back')}
                </button>
                {editor.original !== null && (
                  <>
                    <button type="button" className="button" onClick={() => leave(() => showHistory(editor.path))}>
                      {label('历史版本', 'History')}
                    </button>
                    <button
                      type="button"
                      className="button button--danger"
                      onClick={() =>
                        setConfirmation({
                          message: `${label('删除此页及未保存的修改？', 'Delete this page and discard unsaved changes?')} ${editor.path}`,
                          accept: () =>
                            void run(async () => {
                              await request(project.id, {
                                action: 'delete',
                                path: editor.path,
                                expectedVersion: editor.version,
                              })
                              setCompleted(label('已删除', 'Deleted'))
                              setDirectory('')
                              setInput(editor.path)
                              setFilter({ ...filter, offset: 0 })
                              setEditor(null)
                            }),
                        })
                      }
                    >
                      {label('删除', 'Delete')}
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="button button--primary"
                  disabled={!editor.path.trim() || !editor.content.trim() || !dirty}
                  onClick={() =>
                    editor.original === null
                      ? setConfirmation({
                          message: `${label('在此路径新建页面？', 'Create a page here?')} ${editor.path.trim()}`,
                          accept: () => save(editor),
                        })
                      : save(editor)
                  }
                >
                  {label('保存', 'Save')}
                </button>
              </div>
            </>
          ) : (
            <>
              {history ? (
                <>
                  <div className="project-memory__bar">
                    <button type="button" className="button" onClick={() => setHistory(null)}>
                      {label('返回目录', 'Back')}
                    </button>
                    <strong>
                      {label('历史版本', 'History')} · {history.path}
                    </strong>
                  </div>
                  {revisions?.items.map((item) => (
                    <details key={item.version} {...(!onClose && {
                      open: selectedVersion === item.version,
                      onToggle: (event: React.SyntheticEvent<HTMLDetailsElement>) => {
                        const open = event.currentTarget.open
                        setSelectedVersion(previous => open ? item.version : previous === item.version ? undefined : previous)
                      },
                    })}>
                      <summary>
                        v{item.version} · {new Date(item.updatedAt).toLocaleString(locale)}{' '}
                        {item.content === null && label('已删除', 'Deleted')}
                      </summary>
                      {item.content !== null && (
                        <>
                          {onClose ? <pre>{item.content}</pre> : selectedVersion === item.version && (
                            <pre>{revisionText ?? (error ? '' : label('读取中…', 'Loading…'))}</pre>
                          )}
                          <button
                            type="button"
                            className="button"
                            onClick={() =>
                              setConfirmation({
                                message: `${label('恢复页面到此版本？', 'Restore page to this version?')} ${history.path} · v${item.version}`,
                                accept: () =>
                                  void run(async () => {
                                    await request(project.id, {
                                      action: 'restore',
                                      path: history.path,
                                      version: item.version,
                                      expectedVersion: revisions.currentVersion,
                                    })
                                    setDirectory('')
                                    browse('list', history.path)
                                    setCompleted(label('已恢复', 'Restored'))
                                  }),
                              })
                            }
                          >
                            {label('恢复此版本', 'Restore version')}
                          </button>
                        </>
                      )}
                    </details>
                  ))}
                </>
              ) : (
                <>
                  {onClose && <MemorySettings key={project.id} id={project.id} label={label} />}
                  <form
                    className="project-memory__bar"
                    onSubmit={(e) => {
                      e.preventDefault()
                      if (value) browse('search', value)
                    }}
                  >
                    <input
                      aria-label={label('关键词或路径', 'Keyword or path')}
                      maxLength={512}
                      placeholder={label(
                        '关键词或路径，如 conventions/build',
                        'Keyword or path, e.g. conventions/build',
                      )}
                      value={input}
                      onChange={(e) => setInput(e.target.value)}
                    />
                    <button type="submit" className="button" disabled={!value}>
                      {label('搜索', 'Search')}
                    </button>
                    <button type="button" className="button" onClick={() => browse('list', value)}>
                      {label('浏览目录', 'Browse path')}
                    </button>
                    <button type="button" className="button" disabled={!value} onClick={() => showHistory(value)}>
                      {label('按路径找回', 'Recover by path')}
                    </button>
                  </form>
                  <div className="project-memory__bar">
                    <button type="button" className="button" onClick={() => browse('list', '')}>
                      {label('全部页面', 'All pages')}
                    </button>
                    {!onClose && (
                      <button type="button" className="button" aria-pressed={filter.action === 'deleted'}
                        onClick={() => browse('deleted', '')}>{label('已删除', 'Deleted')}</button>
                    )}
                    <strong>
                      {filter.action === 'search' ? label('搜索结果', 'Results') :
                        filter.action === 'deleted' ? label('已删除页面', 'Deleted pages') : '/'} {filter.value}
                    </strong>
                    <button
                      type="button"
                      className="button"
                      onClick={() => {
                        setError('')
                        setCompleted('')
                        setEditor({
                          path: '',
                          content: '',
                          original: null,
                          version: 0,
                        })
                      }}
                    >
                      {label('新建页面', 'New page')}
                    </button>
                    <button
                      type="button"
                      className="button"
                      onClick={() =>
                        void run(async () => {
                          setDirectory('')
                          const result = await request<{ directory: string }>(project.id, { action: 'sync' })
                          setDirectory(result.directory)
                          paginate(0)
                        })
                      }
                    >
                      {label('同步', 'Sync')}
                    </button>
                  </div>
                  {directory && (
                    <div role="status">
                      {label('已同步到', 'Synced to')} <code>{directory}</code>
                    </div>
                  )}
                  {pages?.items.map((page) => (
                    <button
                      type="button"
                      key={page.path}
                      className="project-memory__page"
                      onClick={() => filter.action === 'deleted' ? showHistory(page.path) :
                        void run(async () => { setEditor(await readPage(page.path)) })}
                    >
                      <strong>{page.path}</strong>
                      <time>{new Date(page.updatedAt).toLocaleString(locale)}</time>
                      <span>{filter.action === 'deleted' ? label('查看历史版本', 'View history') : page.excerpt}</span>
                    </button>
                  ))}
                </>
              )}
              {results?.items.length === 0 && (
                <p>
                  {history
                    ? label('此路径暂无历史版本', 'No history for this path')
                    : label('暂无匹配页面', 'No matching pages')}
                </p>
              )}
              <div className="project-memory__bar">
                <button type="button" className="button" disabled={!offset} onClick={() => paginate(offset - 10)}>
                  {label('上一页', 'Previous')}
                </button>
                <span>{offset / 10 + 1}</span>
                <button
                  type="button"
                  className="button"
                  disabled={!results?.hasMore}
                  onClick={() => paginate(offset + 10)}
                >
                  {label('下一页', 'Next')}
                </button>
                {error && (
                  <button type="button" className="button" onClick={() => paginate(offset)}>
                    {label('刷新', 'Refresh')}
                  </button>
                )}
              </div>
            </>
          )}
        </fieldset>
      </div>
  )
  if (!onClose) return (
    <section className="memory-page">
      <h1>{label('项目记忆', 'Project memory')} · {project.name}</h1>
      <MemorySettings key={project.id} id={project.id} label={label} page />
      {content}
    </section>
  )
  return (
    <Modal
      title={`${label('项目记忆', 'Project memory')} · ${project.name}`}
      closeDisabled={busy}
      onClose={() => (confirmation ? setConfirmation(null) : leave(onClose))}
    >
      {content}
    </Modal>
  )
}
