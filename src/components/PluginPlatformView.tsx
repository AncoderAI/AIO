import { FileJson2, FileText, RefreshCw } from 'lucide-react'
import { type FormEvent, useCallback, useEffect, useState } from 'react'
import { useI18n } from '@/lib/i18n'
import type { PluginArtifactDetail, PluginArtifactExport, PluginArtifactListItem, PluginArtifactResult, PluginWorkflowRunStatus, PrimeWorkApi } from '@/types/api'
import './PluginPlatformView.css'

interface PluginPlatformViewProps {
  artifacts?: PrimeWorkApi['plugins']['artifacts']
  workflows?: PrimeWorkApi['plugins']['workflows']
  projectId?: string
  projectPath?: string
}

type LoadFailure = 'binding' | 'failed' | null

function isArtifactList(value: PluginArtifactResult): value is PluginArtifactListItem[] {
  return Array.isArray(value)
}

function isArtifactDetail(value: PluginArtifactResult): value is PluginArtifactDetail {
  return !Array.isArray(value) && 'contentJson' in value
}

function isArtifactExport(value: PluginArtifactResult): value is PluginArtifactExport {
  return !Array.isArray(value) && 'mediaType' in value
}

function failureOf(error: unknown): LoadFailure {
  const message = error instanceof Error ? error.message : String(error)
  return /not bound|bound to this project|rejected|session/i.test(message) ? 'binding' : 'failed'
}

function SignoffSummary({ item, zh }: { item: PluginArtifactListItem; zh: boolean }) {
  const { state, count, validCount } = item.signoff
  const text =
    state === 'unsigned'
      ? zh
        ? '尚未签名'
        : 'No signoff'
      : state === 'valid'
        ? zh
          ? `签名有效 ${validCount}/${count}`
          : `Signoff valid ${validCount}/${count}`
        : zh
          ? `签名无效 ${validCount}/${count}`
          : `Signoff invalid ${validCount}/${count}`
  return <span className={`platform-signoff platform-signoff--${state}`}>{text}</span>
}

export function PluginPlatformView({ artifacts: artifactsApi, workflows: workflowsApi, projectId, projectPath }: PluginPlatformViewProps) {
  const { locale } = useI18n()
  const zh = locale === 'zh-CN'
  const hasProject = Boolean(projectId?.trim() && projectPath?.trim())
  const [items, setItems] = useState<PluginArtifactListItem[]>([])
  const [artifactBusy, setArtifactBusy] = useState(false)
  const [artifactFailure, setArtifactFailure] = useState<LoadFailure>(null)
  const [selected, setSelected] = useState<{ artifactId: string; revision: string } | null>(null)
  const [detail, setDetail] = useState<PluginArtifactDetail | null>(null)
  const [exported, setExported] = useState<PluginArtifactExport | null>(null)
  const [exporting, setExporting] = useState(false)
  const [runIdInput, setRunIdInput] = useState('')
  const [runs, setRuns] = useState<PluginWorkflowRunStatus[]>([])
  const [workflowBusy, setWorkflowBusy] = useState(false)
  const [workflowFailure, setWorkflowFailure] = useState<LoadFailure>(null)

  const loadArtifacts = useCallback(
    async (signal: { cancelled: boolean }) => {
      if (!artifactsApi || !projectId?.trim() || !projectPath?.trim()) {
        setItems([])
        setArtifactFailure(null)
        setArtifactBusy(false)
        return
      }
      setArtifactBusy(true)
      try {
        const result = await artifactsApi({ projectId, projectPath, action: 'list' })
        if (signal.cancelled) return
        setItems(isArtifactList(result) ? result : [])
        setArtifactFailure(null)
      } catch (error) {
        if (signal.cancelled) return
        setItems([])
        setArtifactFailure(failureOf(error))
      } finally {
        if (!signal.cancelled) setArtifactBusy(false)
      }
    },
    [artifactsApi, projectId, projectPath],
  )

  useEffect(() => {
    const signal = { cancelled: false }
    setSelected(null)
    setDetail(null)
    setExported(null)
    setRuns([])
    setRunIdInput('')
    setWorkflowFailure(null)
    void loadArtifacts(signal)
    return () => {
      signal.cancelled = true
    }
  }, [loadArtifacts])

  async function selectArtifact(item: PluginArtifactListItem) {
    if (!artifactsApi || !projectId || !projectPath) return
    setSelected({ artifactId: item.artifactId, revision: item.revision })
    setExported(null)
    try {
      const result = await artifactsApi({ projectId, projectPath, action: 'get', artifactId: item.artifactId, revision: item.revision })
      setDetail(isArtifactDetail(result) ? result : null)
    } catch (error) {
      setDetail(null)
      setArtifactFailure(failureOf(error))
    }
  }

  async function exportArtifact(format: 'json' | 'text') {
    if (!artifactsApi || !projectId || !projectPath || !selected || exporting) return
    setExporting(true)
    try {
      const result = await artifactsApi({
        projectId,
        projectPath,
        action: 'export',
        artifactId: selected.artifactId,
        revision: selected.revision,
        format,
      })
      if (isArtifactExport(result)) setExported(result)
    } catch (error) {
      setExported(null)
      setArtifactFailure(failureOf(error))
    } finally {
      setExporting(false)
    }
  }

  async function loadWorkflow(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const runId = runIdInput.trim()
    if (!workflowsApi || !projectId || !projectPath || !runId || workflowBusy) return
    setWorkflowBusy(true)
    try {
      const result = await workflowsApi({ projectId, projectPath, action: 'status', runId })
      setRuns((current) => [result, ...current.filter((run) => run.runId !== result.runId)])
      setWorkflowFailure(null)
    } catch (error) {
      setWorkflowFailure(failureOf(error))
    } finally {
      setWorkflowBusy(false)
    }
  }

  if (!artifactsApi && !workflowsApi) return null

  const bindingHint = zh ? '需先绑定执行目标' : 'Bind an execution target first'
  const unavailableProject = zh ? '请先选择或添加项目' : 'Choose or add a project first'

  return (
    <section className="plugin-platform" aria-label={zh ? '平台只读视图' : 'Platform read-only view'}>
      <div className="directory-heading">
        <h2>{zh ? '平台成果与流程（只读）' : 'Platform artifacts and workflows (read-only)'}</h2>
        <span>{zh ? '只读' : 'Read-only'}</span>
      </div>
      {!hasProject && (
        <p className="connection-warning" role="status">
          {unavailableProject}
        </p>
      )}
      <div className="plugin-platform__grid">
        <div className="plugin-platform__panel">
          <div className="plugin-platform__panel-head">
            <h3>{zh ? '版本化成果' : 'Versioned artifacts'}</h3>
            <button
              type="button"
              className="button"
              disabled={!hasProject || !artifactsApi || artifactBusy}
              onClick={() => {
                void loadArtifacts({ cancelled: false })
              }}
            >
              <RefreshCw className={artifactBusy ? 'spin' : ''} size={12} /> {zh ? '刷新' : 'Refresh'}
            </button>
          </div>
          {artifactFailure === 'binding' && (
            <p className="connection-warning" role="status">
              {bindingHint}
            </p>
          )}
          {artifactFailure === 'failed' && (
            <p className="page-inline-error" role="alert">
              {zh ? '无法加载成果' : 'Could not load artifacts'}
            </p>
          )}
          {hasProject && !artifactBusy && !artifactFailure && !items.length && (
            <p className="plugin-platform__empty" role="status">
              {zh ? '暂无成果' : 'No artifacts yet'}
            </p>
          )}
          {items.length > 0 && (
            <ul className="plugin-platform__list">
              {items.map((item) => (
                <li key={`${item.artifactId}:${item.revision}`}>
                  <button type="button" className={selected?.artifactId === item.artifactId && selected.revision === item.revision ? 'is-selected' : ''} onClick={() => void selectArtifact(item)}>
                    <strong>{item.artifactId}</strong>
                    <span>
                      {zh ? '版本' : 'Revision'} {item.revision}
                    </span>
                    <code>{item.digest.slice(0, 12)}</code>
                    <SignoffSummary item={item} zh={zh} />
                  </button>
                </li>
              ))}
            </ul>
          )}
          {detail && (
            <div className="plugin-platform__detail">
              <h4>
                {detail.artifactId} · {detail.revision}
              </h4>
              <p className="plugin-platform__meta">
                {zh ? '摘要' : 'Digest'} <code>{detail.digest}</code>
              </p>
              <p className="plugin-platform__meta">
                {zh ? '创建时间' : 'Created'} {detail.createdAt}
              </p>
              <p>
                <SignoffSummary item={detail} zh={zh} />
              </p>
              <pre>{detail.contentJson}</pre>
              <div className="plugin-platform__actions">
                <button type="button" className="button" disabled={exporting} onClick={() => void exportArtifact('json')}>
                  <FileJson2 size={12} /> {zh ? '导出 JSON' : 'Export JSON'}
                </button>
                <button type="button" className="button" disabled={exporting || !detail.exportFormats.includes('text')} onClick={() => void exportArtifact('text')}>
                  <FileText size={12} /> {zh ? '导出文本' : 'Export text'}
                </button>
              </div>
              {exported && <pre aria-label={zh ? '导出预览' : 'Export preview'}>{exported.content}</pre>}
            </div>
          )}
        </div>
        <div className="plugin-platform__panel">
          <div className="plugin-platform__panel-head">
            <h3>{zh ? '流程运行状态' : 'Workflow run status'}</h3>
          </div>
          {workflowFailure === 'binding' && (
            <p className="connection-warning" role="status">
              {bindingHint}
            </p>
          )}
          {workflowFailure === 'failed' && (
            <p className="page-inline-error" role="alert">
              {zh ? '无法加载流程状态' : 'Could not load workflow status'}
            </p>
          )}
          {workflowsApi && (
            <form
              className="plugin-platform__form"
              onSubmit={(event) => {
                void loadWorkflow(event)
              }}
            >
              <input aria-label={zh ? '流程运行 ID' : 'Workflow run ID'} value={runIdInput} onChange={(event) => setRunIdInput(event.target.value)} disabled={!hasProject || workflowBusy} />
              <button type="submit" className="button" disabled={!hasProject || workflowBusy || !runIdInput.trim()}>
                {zh ? '查看流程' : 'View workflow'}
              </button>
            </form>
          )}
          {hasProject && !workflowBusy && !workflowFailure && !runs.length && (
            <p className="plugin-platform__empty" role="status">
              {zh ? '暂无流程运行' : 'No workflow runs loaded'}
            </p>
          )}
          {runs.length > 0 && (
            <ul className="plugin-platform__runs">
              {runs.map((run) => (
                <li key={run.runId}>
                  <div className="plugin-platform__run-head">
                    <strong>{run.name}</strong>
                    <span>{run.runId}</span>
                    <span className={`platform-state platform-state--${run.state}`}>{run.state}</span>
                  </div>
                  <table>
                    <thead>
                      <tr>
                        <th>{zh ? '节点' : 'Node'}</th>
                        <th>{zh ? '状态' : 'State'}</th>
                        <th>{zh ? '插件版本' : 'Plugin version'}</th>
                        <th>{zh ? '代理' : 'Agent'}</th>
                        <th>{zh ? '模型' : 'Model'}</th>
                        <th>Attempt</th>
                      </tr>
                    </thead>
                    <tbody>
                      {run.nodes.map((node) => (
                        <tr key={node.nodeId}>
                          <td>{node.nodeId}</td>
                          <td>{node.state}</td>
                          <td>
                            <code>{node.pluginVersion}</code>
                          </td>
                          <td>{node.agent}</td>
                          <td>{node.model}</td>
                          <td>{node.attempt}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </section>
  )
}
