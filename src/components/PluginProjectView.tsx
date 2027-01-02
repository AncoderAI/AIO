import { FileText, Layers, Package, ShieldCheck } from 'lucide-react'
import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { useI18n } from '@/lib/i18n'
import {
  isValidDistributionResult, normalizeDistributionCapabilities, type DistributionList, type DistributionMode,
  type DistributionOp, type DistributionPlan, type DistributionReceipt, type DistributionRequest,
  type DistributionResults, type PluginProjectInvalidation, type PrimeWorkApi, type ProjectGrantResults,
  type StaticPackageResults,
} from '@/types/api'
import type { ArtifactExportFormat } from '../../research/tauri-spike/contracts/plugins/platform-workflows'
import {
  parseProjectArtifactDraft, ProjectArtifactError, type ProjectArtifactResults,
} from '../../research/tauri-spike/contracts/plugins/project-artifacts'
import {
  type ArtifactScope, type ArtifactVersion, type GrantedScope, parseArtifactScope, parseStaticPackageRequest,
  type ProjectOperation, type ProjectReply, type ProjectScope,
} from '../../research/tauri-spike/contracts/plugins/static-packages'
import './PluginProjectView.css'

export type ProjectPluginApi = Pick<PrimeWorkApi['plugins'],
  'projectGrants' | 'staticPackages' | 'projectArtifacts' | 'distributionV1' | 'onProjectGrantsInvalidated' |
  'onStaticPackagesChanged' | 'onStaticPackagesInvalidated' | 'onProjectArtifactsChanged' |
  'onProjectArtifactsInvalidated' | 'onDistributionChanged' | 'onDistributionInvalidated'>

type Grant = ProjectGrantResults['request'] & { operations: ProjectOperation[]; artifactScope?: ArtifactScope }
type SessionProps = ProjectPluginApi & ProjectScope & { zh: boolean }
type PanelEvent = 'changed' | 'invalidated'
type ChangeHandler = { current: ((kind: PanelEvent) => void) | undefined }
type PanelProps = { changed: ChangeHandler; grant: Grant; scope: GrantedScope; zh: boolean; live: () => boolean }
type Results = ProjectArtifactResults

function failure(code: string, zh: boolean) {
  switch (code) {
    case 'denied': return zh ? '未获授权或确认已取消。' : 'Access denied or confirmation cancelled.'
    case 'invalid': return zh ? '输入无效，请检查字段和格式。' : 'Invalid input. Check the fields and format.'
    case 'too_large': return zh ? '数据超过大小限制。' : 'Data exceeds the size limit.'
    case 'stale': return zh ? '请求已失效，请重新预览或刷新。' : 'Request expired. Preview again or refresh.'
    case 'conflict': return zh ? '版本冲突，请刷新后核对。' : 'Version conflict. Refresh and review.'
    case 'integrity': return zh ? '完整性校验失败。' : 'Integrity check failed.'
    case 'incompatible': return zh ? '宿主与包接口不兼容。' : 'Incompatible host interfaces.'
    case 'read_only': return zh ? '当前存储只读。' : 'Storage is read-only.'
    case 'busy': return zh ? '宿主繁忙，请稍后操作。' : 'Host busy. Try again later.'
    case 'timeout': return zh ? '宿主请求超时（5 秒），请核对操作状态。' : 'Host request timed out (5 seconds). Check operation status.'
    default: return zh ? '当前桌面版本不支持此功能或服务不可用。' : 'Unavailable or unsupported by this desktop version.'
  }
}

// Discard every in-flight response on change. Panels keep the opId for manual status checks.
function useRequest(live: () => boolean) {
  const sequence = useRef(0)
  const pending = useRef<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState('')
  useLayoutEffect(() => () => { sequence.current++ }, [])
  const discardPending = useCallback(() => {
    sequence.current++
    pending.current = null
    setBusy(null)
    setError('')
  }, [])
  async function run<T>(kind: string, call: () => Promise<ProjectReply<T>>, accept: (value: T) => void) {
    if (pending.current || !live()) return
    const id = ++sequence.current
    const current = () => sequence.current === id && live()
    pending.current = kind
    setBusy(kind)
    setError('')
    try {
      const result = await call()
      if (!current()) return
      pending.current = null
      setBusy(null)
      if (result.ok) accept(result.value)
      else setError(result.code)
    } catch {
      if (!current()) return
      pending.current = null
      setBusy(null)
      setError('unavailable')
    }
  }
  return { busy, error, setError, run, discardPending }
}

function Feedback({ request, zh }: { request: ReturnType<typeof useRequest>; zh: boolean }) {
  if (request.error) return <p role="alert">{failure(request.error, zh)}</p>
  if (!request.busy) return null
  return <p role="status">{request.busy === 'commit' || request.busy === 'export'
    ? zh ? '等待原生确认或宿主回执…' : 'Waiting for native confirmation or host response…'
    : zh ? '正在请求宿主…' : 'Waiting for the host…'}</p>
}

function Snapshot({ value }: { value: unknown }) {
  return <pre>{JSON.stringify(value, null, 2)}</pre>
}

export function PluginProjectView(props: ProjectPluginApi & { projectId?: string; projectPath?: string }) {
  const zh = useI18n().locale === 'zh-CN'
  const { projectId, projectPath } = props
  return <section className="plugin-project" aria-label={zh ? '项目插件' : 'Project plugins'}>
    <h2><ShieldCheck size={15} aria-hidden="true"/>{zh ? '项目授权' : 'Project access'}</h2>
    {!projectId?.trim() || !projectPath?.trim()
      ? <p role="status">{zh ? '请先选择项目。' : 'Select a project first.'}</p>
      : !props.projectGrants
        ? <p role="status">{failure('unavailable', zh)}</p>
        : <ProjectSession key={JSON.stringify([projectId, projectPath, !!props.staticPackages, !!props.projectArtifacts, !!props.distributionV1])}
            {...props} v={1} projectId={projectId} projectPath={projectPath} zh={zh}/>}
  </section>
}

function ProjectSession(props: SessionProps) {
  const { projectId, projectPath, zh, projectGrants, staticPackages, projectArtifacts, distributionV1,
    onProjectGrantsInvalidated, onStaticPackagesInvalidated, onProjectArtifactsInvalidated,
    onDistributionChanged, onDistributionInvalidated } = props
  const project: ProjectScope = { v: 1, projectId, projectPath }
  const [grant, setGrant] = useState<Grant>()
  const [generation, setGeneration] = useState(0)
  const epoch = useRef(0)
  const mounted = useRef(false)
  const staticChange = useRef<ChangeHandler['current']>(undefined)
  const artifactChange = useRef<ChangeHandler['current']>(undefined)
  const distributionChange = useRef<ChangeHandler['current']>(undefined)
  const live = () => mounted.current && epoch.current === generation && (!grant || grant.expiresAt > Date.now())
  const request = useRequest(live)
  const { discardPending } = request
  const invalidate = useCallback(() => {
    if (!mounted.current) return
    setGeneration(++epoch.current)
    setGrant(undefined)
    discardPending()
  }, [discardPending])

  const { onStaticPackagesChanged, onProjectArtifactsChanged } = props
  useLayoutEffect(() => {
    mounted.current = true
    const applies = (event?: PluginProjectInvalidation) => {
      const id = event?.projectId
      return mounted.current && (typeof id !== 'string' || !id.trim() || id === projectId)
    }
    const off = [
      onProjectGrantsInvalidated?.(event => { if (applies(event)) invalidate() }),
      onStaticPackagesInvalidated?.(() => { if (mounted.current) staticChange.current?.('invalidated') }),
      onProjectArtifactsInvalidated?.(event => { if (applies(event)) artifactChange.current?.('invalidated') }),
      onDistributionInvalidated?.(() => { if (mounted.current) distributionChange.current?.('invalidated') }),
      onStaticPackagesChanged?.(event => { if (applies(event)) staticChange.current?.('changed') }),
      onProjectArtifactsChanged?.(event => { if (applies(event)) artifactChange.current?.('changed') }),
      onDistributionChanged?.(event => { if (applies(event)) distributionChange.current?.('changed') }),
    ]
    return () => {
      mounted.current = false
      for (const unsubscribe of off) unsubscribe?.()
    }
  }, [invalidate, onProjectGrantsInvalidated, onStaticPackagesInvalidated, onProjectArtifactsInvalidated,
    onDistributionInvalidated, onStaticPackagesChanged, onProjectArtifactsChanged, onDistributionChanged, projectId])

  useLayoutEffect(() => {
    if (!grant) return
    const timer = window.setTimeout(() => invalidate(), Math.max(0, grant.expiresAt - Date.now()))
    return () => window.clearTimeout(timer)
  }, [grant, invalidate])

  function authorize(operations: ProjectOperation[], artifactScope?: ArtifactScope) {
    if (!projectGrants || grant) return
    void request.run('authorize', () => projectGrants({ ...project, action: 'request', operations,
      ...(artifactScope ? { artifactScope } : {}) }), value => {
      if (value.expiresAt <= Date.now()) return request.setError('denied')
      setGrant({ ...value, operations, artifactScope })
    })
  }

  const scope = grant && { ...project, grantId: grant.grantId }
  return <>
    <div className="plugin-project__card">
      {!grant && generation > 0 && <p role="status">{zh ? '授权已失效，请重新申请。' : 'Access ended. Request a new grant to continue.'}</p>}
      {grant && scope ? <>
        <p role="status">grantId <code>{grant.grantId}</code> · {zh ? '到期' : 'Expires'} {new Date(grant.expiresAt).toLocaleString()}</p>
        <p>{grant.operations.join(' · ')}</p>
        {grant.artifactScope && <Snapshot value={grant.artifactScope}/>}
        <div><button type="button" className="button" disabled={!!request.busy} onClick={() => {
          if (projectGrants) void request.run('revoke', () => projectGrants({ ...scope, action: 'revoke' }), () => invalidate())
        }}>{zh ? '撤销授权' : 'Revoke access'}</button></div>
      </> : <GrantForm key={generation} zh={zh} packages={!!staticPackages} artifacts={!!projectArtifacts}
        distribution={!!distributionV1} authorize={authorize} request={request}/>}
      {request.busy === 'authorize' ? <p role="status">{zh ? '等待原生授权确认…' : 'Waiting for native authorization…'}</p>
        : <Feedback request={request} zh={zh}/>}
    </div>
    <div className="plugin-project__grid">
      <section className="plugin-project__card">
        <h3><Package size={14} aria-hidden="true"/>{zh ? '静态包' : 'Static packages'}</h3>
        {!staticPackages ? <p role="status">{failure('unavailable', zh)}</p>
          : grant && scope && grant.operations.some(op => !op.startsWith('artifact.'))
            ? <StaticPanel key={grant.grantId} grant={grant} scope={scope} zh={zh} live={live}
                api={staticPackages} changed={staticChange}/>
            : <p>{zh ? '请先申请静态包授权。' : 'Request static package access first.'}</p>}
      </section>
      <section className="plugin-project__card">
        <h3><FileText size={14} aria-hidden="true"/>{zh ? '项目成果' : 'Project artifacts'}</h3>
        {!projectArtifacts ? <p role="status">{failure('unavailable', zh)}</p>
          : grant && scope && grant.artifactScope
            ? <ArtifactPanel key={grant.grantId} grant={grant} scope={scope} zh={zh} live={live}
                api={projectArtifacts} changed={artifactChange} access={grant.artifactScope}/>
            : <p>{zh ? '请先申请成果授权。' : 'Request artifact access first.'}</p>}
      </section>
      <section className="plugin-project__card">
        <h3><Layers size={14} aria-hidden="true"/>{zh ? '分发' : 'Distribution'}</h3>
        {!distributionV1 ? <p role="status">{failure('unavailable', zh)}</p>
          : grant && scope && grant.operations.some(op => !op.startsWith('artifact.'))
            ? <DistributionPanel key={grant.grantId} grant={grant} scope={scope} zh={zh} live={live}
                api={distributionV1} changed={distributionChange}/>
            : <p>{zh ? '请先申请分发授权。' : 'Request distribution access first.'}</p>}
      </section>
    </div>
  </>
}

function GrantForm({ zh, packages, artifacts, distribution, authorize, request }: {
  zh: boolean
  packages: boolean
  artifacts: boolean
  distribution: boolean
  authorize: (operations: ProjectOperation[], scope?: ArtifactScope) => void
  request: ReturnType<typeof useRequest>
}) {
  const [operations, setOperations] = useState<ProjectOperation[]>([])
  const [classes, setClasses] = useState('internal')
  const [objects, setObjects] = useState('*')
  const [existing, setExisting] = useState(false)
  const [format, setFormat] = useState<ArtifactExportFormat>('json')
  const append = operations.includes('artifact.append')
  const exporting = operations.includes('artifact.export')
  const targeted = exporting || (append && existing)
  const needsDiscovery = operations.some(op => ['openPanel', 'runCommand', 'readSkill'].includes(op))
  const required = (op: ProjectOperation) => (op === 'artifact.read' && targeted) || (op === 'discover' && needsDiscovery)
  const choices: [ProjectOperation, string][] = []
  const pluginPanels = packages || distribution
  if (pluginPanels) {
    const manage = packages && distribution ? (zh ? '管理静态包与分发' : 'Manage packages and distribution')
      : packages ? (zh ? '管理静态包' : 'Manage packages')
      : zh ? '管理分发' : 'Manage distribution'
    choices.push(['manage', manage], ['discover', zh ? '浏览贡献' : 'List contributions'],
      ['openPanel', zh ? '查看面板' : 'View panels'], ['runCommand', zh ? '查看手动指令' : 'Read manual instructions'],
      ['readSkill', zh ? '阅读技能' : 'Read skills'])
  }
  if (artifacts) choices.push(['artifact.read', zh ? '读取成果' : 'Read artifacts'],
    ['artifact.export', zh ? '单次导出' : 'Export once'], ['artifact.append', zh ? '追加成果' : 'Append artifacts'])

  function submit() {
    const selected = new Set(operations)
    if (targeted) selected.add('artifact.read')
    if (needsDiscovery) selected.add('discover')
    const ops = [...selected]
    if (!ops.some(op => op.startsWith('artifact.'))) return authorize(ops)
    try {
      const classifications = [...new Set(classes.split(/[,，]/).map(item => item.trim()).filter(Boolean))]
      const refs: unknown = objects.trim() === '*' ? '*' : JSON.parse(objects)
      const base = parseArtifactScope({ classifications, objects: refs }, ['artifact.read'])
      const target = base.objects === '*' ? undefined : base.objects[0]
      if (targeted && !target) return request.setError('invalid')
      authorize(ops, parseArtifactScope({
        ...base,
        ...(exporting ? { export: { ...target, format } } : {}),
        ...(append ? { append: existing ? { kind: 'existing', ...target } : { kind: 'new' } } : {}),
      }, ops))
    } catch {
      request.setError('invalid')
    }
  }

  return <fieldset disabled={!!request.busy}>
    <legend>{zh ? '选择要申请的操作，最终范围由宿主校验。' : 'Select operations. The host validates the scope.'}</legend>
    <div className="plugin-project__actions">
      {choices.map(([op, label]) => <label key={op}>
        <input type="checkbox" disabled={required(op)} checked={required(op) || operations.includes(op)} onChange={event =>
          setOperations(event.target.checked ? [...operations, op] : operations.filter(item => item !== op))}/>
        {label} <code>{op}</code>
      </label>)}
    </div>
    {operations.some(op => op.startsWith('artifact.')) && <>
      <label>{zh ? '分类（逗号分隔）' : 'Classifications (comma separated)'}
        <input type="text" value={classes} onChange={event => setClasses(event.target.value)}/>
      </label>
      {append && <label><input type="checkbox" checked={existing} onChange={event => setExisting(event.target.checked)}/>
        {zh ? '向已有成果追加版本（默认新建）' : 'Append to an existing artifact (default creates a new one)'}</label>}
      {exporting && <Format zh={zh} value={format} change={setFormat}/>}
      <label>{zh ? '对象范围（* 表示所选分类全部对象，或填写最多 16 个版本的 JSON 数组）'
        : 'Objects (* for all in these classes, or a JSON array of up to 16 versions)'}
        <textarea rows={2} spellCheck={false} value={objects} onChange={event => setObjects(event.target.value)}
          placeholder='[{"artifactId":"…","revision":"…","digest":"…"}]'/>
      </label>
      <p>{zh ? '可先读取列表，复制版本引用后撤销再申请。导出和已有成果追加均以数组第一项为目标，并附带读取权。'
        : 'List artifacts first, copy a version reference, then revoke and request again. Export and existing append both target the first array entry and include read access.'}</p>
    </>}
    <p>{zh ? '查看静态或分发贡献会同时申请浏览权。申请需要原生确认。' : 'Viewing static or distribution contributions includes discovery. Requests require native confirmation.'}</p>
    <div><button type="button" className="button button--primary" disabled={!operations.length} onClick={submit}>
      {zh ? '申请授权' : 'Request access'}
    </button></div>
  </fieldset>
}

function Format({ zh, value, change }: { zh: boolean; value: ArtifactExportFormat; change: (format: ArtifactExportFormat) => void }) {
  return <label>{zh ? '导出格式' : 'Export format'}
    <select value={value} onChange={event => change(event.target.value === 'text' ? 'text' : 'json')}>
      <option value="json">json</option><option value="text">text</option>
    </select>
  </label>
}

const contributionActions = { panel: 'openPanel', command: 'runCommand', skill: 'readSkill' } as const
type StaticResults = StaticPackageResults

function StaticPanel({ grant, scope, zh, live, api, changed }: PanelProps & {
  api: NonNullable<ProjectPluginApi['staticPackages']>
}) {
  const request = useRequest(live)
  const { discardPending } = request
  const [raw, setRaw] = useState('')
  const [unbind, setUnbind] = useState('')
  const [select, setSelect] = useState('')
  const [plan, setPlan] = useState<StaticResults['preview']>()
  const [page, setPage] = useState<StaticResults['list']>()
  const [output, setOutput] = useState<StaticResults['openPanel' | 'runCommand' | 'readSkill']>()
  const [opId, setOpId] = useState('')
  const [status, setStatus] = useState<StaticResults['status']>()
  const discover = grant.operations.includes('discover')
  const reset = useCallback(() => {
    discardPending()
    setPlan(undefined)
    setPage(undefined)
    setOutput(undefined)
  }, [discardPending])
  useLayoutEffect(() => {
    changed.current = kind => {
      reset()
      if (kind === 'invalidated') {
        setRaw('')
        setUnbind('')
        setSelect('')
        setStatus(undefined)
      }
    }
    return () => { changed.current = undefined }
  }, [changed, reset])

  function list(cursor?: string) {
    if (!discover) return
    setOutput(undefined)
    if (!cursor) setPage(undefined)
    void request.run('list', () => api({ ...scope, action: 'list', ...(cursor ? { cursor } : {}) }), result => {
      setPage(cursor && page?.epoch === result.epoch ? { ...result, items: [...page.items, ...result.items] } : result)
    })
  }

  const empty = !raw.trim() && !unbind.trim() && !select.trim()
  function preview() {
    setPlan(undefined)
    if (empty) return list()
    try {
      const input = parseStaticPackageRequest({
        ...scope, action: 'preview', sourceId: 'aio',
        ...(raw.trim() ? { rawJson: raw } : {}),
        ...(unbind.trim() ? { unbind: unbind.trim().split(/[\s,]+/) } : {}),
        ...(select.trim() ? { select: JSON.parse(select) } : {}),
      })
      if (input.action === 'preview') void request.run('preview', () => api(input), setPlan)
    } catch {
      request.setError('invalid')
    }
  }

  function apply() {
    if (!plan || !live() || request.busy) return
    const id = crypto.randomUUID()
    setOpId(id)
    setStatus(undefined)
    setPlan(undefined)
    void request.run('commit', () => api({ ...scope, action: 'apply', planId: plan.planId, expectedEpoch: plan.epoch, opId: id }), result => {
      reset()
      setStatus({ state: 'committed', epoch: result.epoch })
    })
  }

  return <>
    <Feedback request={request} zh={zh}/>
    <fieldset disabled={!!request.busy}>
      {grant.operations.includes('manage') && <>
        <label>{zh ? '严格包 JSON（全部留空刷新列表）' : 'Strict package JSON (leave all fields blank to refresh)'}
          <textarea rows={4} value={raw} spellCheck={false} onChange={event => { setRaw(event.target.value); setPlan(undefined) }}/>
        </label>
        <label>{zh ? '解绑键（可选，逗号分隔）' : 'Unbind keys (optional, comma separated)'}
          <input type="text" value={unbind} onChange={event => { setUnbind(event.target.value); setPlan(undefined) }}/>
        </label>
        <label>{zh ? '依赖选择（可选，消费者到提供者的 JSON 映射）' : 'Selections (optional consumer-to-provider JSON map)'}
          <input type="text" value={select} onChange={event => { setSelect(event.target.value); setPlan(undefined) }}/>
        </label>
        <div><button type="button" className="button" disabled={empty && !discover} onClick={preview}>
          {zh ? '预览变更' : 'Preview changes'}
        </button></div>
        {plan && <>
          <Snapshot value={plan}/>
          <div><button type="button" className="button" onClick={apply}>{zh ? '确认应用' : 'Confirm apply'}</button></div>
        </>}
        {opId && <>
          <p role="status">opId <code>{opId}</code> · {status?.state ?? (zh ? '待核对' : 'Pending verification')}
            {status?.state === 'committed' && ' · epoch ' + status.epoch}</p>
          <div><button type="button" className="button" onClick={() =>
            void request.run('status', () => api({ ...scope, action: 'status', opId }), setStatus)}>
            {zh ? '查询应用状态' : 'Check apply status'}
          </button></div>
        </>}
      </>}
      {discover && <div className="plugin-project__actions">
        <button type="button" className="button" onClick={() => list()}>{zh ? '刷新静态包' : 'Refresh packages'}</button>
        {page?.next && <button type="button" className="button" onClick={() => list(page.next)}>{zh ? '加载更多' : 'Load more'}</button>}
      </div>}
      {page && <p role="status">epoch {page.epoch} · {page.items.length} {zh ? '项贡献' : 'contributions'}</p>}
      {page?.items.map(item => {
        const action = contributionActions[item.kind]
        return <article key={item.handle}>
          <strong>{item.key} · {item.kind} · {item.version}</strong>
          <p>{item.sourceId} / {item.publisher} / {item.id}</p>
          <code>handle {item.handle}<br/>digest {item.digest}</code>
          <Snapshot value={{ degraded: item.degraded }}/>
          {grant.operations.includes(action) && <button type="button" className="button" onClick={() => {
            setOutput(undefined)
            void request.run(action, () => api({ ...scope, action, handle: item.handle }), setOutput)
          }}>{action === 'runCommand' ? zh ? '查看手动指令' : 'View manual instructions'
            : action === 'openPanel' ? zh ? '查看面板' : 'Open panel' : zh ? '阅读技能' : 'Read skill'}</button>}
        </article>
      })}
      {output && <div role="status">
        <strong>{output.key}</strong>
        {output.kind === 'command' && <p>{zh ? '宿主返回的手动指令文本，未执行' : 'Manual instructions from host, no execution'} · auditId {output.auditId}</p>}
        <pre>{output.text}</pre>
      </div>}
    </fieldset>
  </>
}

const distributionId = /^[a-z][a-z0-9.-]{0,63}$/
const distributionDigest = /^[0-9a-f]{64}$/
const distributionToken = /^[a-zA-Z0-9_-]{1,128}$/
type DistributionOutput = DistributionResults['openPanel' | 'runCommand' | 'readSkill']

function DistributionPanel({ grant, scope, zh, live, api, changed }: PanelProps & {
  api: NonNullable<ProjectPluginApi['distributionV1']>
}) {
  const request = useRequest(live)
  const { discardPending } = request
  const [sourceId, setSourceId] = useState('')
  const [releaseDigest, setReleaseDigest] = useState('')
  const [select, setSelect] = useState('')
  const [unbind, setUnbind] = useState('')
  const [uninstall, setUninstall] = useState('')
  const [plan, setPlan] = useState<DistributionPlan>()
  const [planMode, setPlanMode] = useState<DistributionMode>()
  const [confirmed, setConfirmed] = useState('')
  const [page, setPage] = useState<DistributionList>()
  const [output, setOutput] = useState<DistributionOutput>()
  const [opId, setOpId] = useState('')
  const [status, setStatus] = useState<DistributionOp>()
  const [receipt, setReceipt] = useState<DistributionReceipt>()
  const attempt = useRef<{ key: string; opId: string } | undefined>(undefined)
  const discover = grant.operations.includes('discover')
  const capabilities = normalizeDistributionCapabilities(api.capabilities)
  const repairMode = capabilities.repair && capabilities.mode === 'repair'
  const canPreviewUnbind = capabilities.mode === 'apply'
  const commitAction: 'apply' | 'promote' | 'rollback' =
    planMode === 'promote' || planMode === 'rollback' ? planMode : 'apply'
  const clearPlan = useCallback(() => {
    attempt.current = undefined
    setPlan(undefined)
    setPlanMode(undefined)
    setConfirmed('')
  }, [])
  const reset = useCallback(() => {
    discardPending()
    clearPlan()
    setPage(undefined)
    setOutput(undefined)
    setReceipt(undefined)
  }, [clearPlan, discardPending])
  useLayoutEffect(() => {
    changed.current = kind => {
      reset()
      if (kind === 'invalidated') {
        setSourceId('')
        setReleaseDigest('')
        setSelect('')
        setUnbind('')
        setUninstall('')
        setStatus(undefined)
      }
    }
    return () => { changed.current = undefined }
  }, [changed, reset])

  function send<R extends DistributionRequest>(
    input: R, kind: string, accept: (value: DistributionResults[R['action']]) => void,
  ) {
    void request.run(kind, () => api(input), value => {
      if (!isValidDistributionResult(input, value)) return request.setError('unavailable')
      accept(value)
    })
  }

  function preview() {
    if (!live() || request.busy || repairMode) return
    clearPlan()
    const id = sourceId.trim()
    const digest = releaseDigest.trim()
    if (!distributionId.test(id) || !distributionDigest.test(digest)) return request.setError('invalid')
    let choices: Record<string, string> | undefined
    if (select.trim()) {
      try {
        const parsed: unknown = JSON.parse(select)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
          || !Object.values(parsed).every(value => typeof value === 'string')) return request.setError('invalid')
        choices = parsed as Record<string, string>
      } catch {
        return request.setError('invalid')
      }
    }
    send({ ...scope, action: 'preview', sourceId: id, releaseDigest: digest,
      ...(choices ? { select: choices } : {}) }, 'preview', value => {
      setPlan(value)
      setPlanMode(capabilities.mode)
    })
  }

  function previewUnbind() {
    if (!live() || request.busy || !canPreviewUnbind) return
    clearPlan()
    const id = sourceId.trim()
    const keys = uninstall.trim().split(/[\s,]+/).filter(Boolean)
    if (!distributionId.test(id) || !keys.length || keys.length > 256
      || !keys.every(key => distributionDigest.test(key))
      || new Set(keys).size !== keys.length) return request.setError('invalid')
    send({ ...scope, action: 'preview', sourceId: id, unbind: keys }, 'preview', value => {
      setPlan(value)
      setPlanMode('apply')
    })
  }

  function repair() {
    if (!live() || request.busy || !repairMode) return
    clearPlan()
    const id = sourceId.trim()
    const keys = unbind.trim().split(/[\s,]+/).filter(Boolean)
    if (!distributionId.test(id) || !keys.length || keys.length > 256
      || !keys.every(key => distributionDigest.test(key))
      || new Set(keys).size !== keys.length) return request.setError('invalid')
    send({ ...scope, action: 'repair', sourceId: id, unbind: keys }, 'repair', value => {
      setPlan(value)
      setPlanMode('repair')
    })
  }

  function planAllowsConfirm() {
    if (!plan || !planMode) return false
    return planMode === 'repair' ? repairMode : planMode === capabilities.mode
  }

  function confirm() {
    if (!plan || !live() || request.busy || !planAllowsConfirm()) return
    const planId = plan.planId
    setConfirmed('')
    send({ ...scope, action: 'confirm', planId }, 'confirm', value => {
      if (value.planId !== planId) return request.setError('denied')
      setPlan(value)
      setConfirmed(planId)
    })
  }

  function commit(action: 'apply' | 'promote' | 'rollback') {
    if (!plan || !planMode || confirmed !== plan.planId || !live() || request.busy) return
    if (action !== commitAction || !planAllowsConfirm()) return
    const key = JSON.stringify([plan.planId, action, plan.epoch])
    if (attempt.current?.key !== key) attempt.current = { key, opId: crypto.randomUUID() }
    const id = attempt.current.opId
    setOpId(id)
    setStatus(undefined)
    setReceipt(undefined)
    send({ ...scope, action, planId: plan.planId, opId: id, expectedEpoch: plan.epoch }, action, value => {
      reset()
      setReceipt(value)
    })
  }

  function check(action: 'status' | 'reconcile') {
    if (!opId || !live() || request.busy) return
    setStatus(undefined)
    send({ ...scope, action, opId }, action, value => setStatus(value))
  }

  function list(cursor?: string) {
    if (!discover || !live() || request.busy) return
    if (cursor && !distributionToken.test(cursor)) return request.setError('invalid')
    setOutput(undefined)
    if (!cursor) setPage(undefined)
    send({ ...scope, action: 'list', ...(cursor ? { cursor } : {}) }, 'list', result => {
      setPage(cursor && page?.epoch === result.epoch ? { ...result, items: [...page.items, ...result.items] } : result)
    })
  }

  function readContribution(handle: string, action: 'openPanel' | 'runCommand' | 'readSkill') {
    if (!live() || request.busy || !distributionToken.test(handle)) return
    setOutput(undefined)
    send({ ...scope, action, handle }, action, setOutput)
  }

  const contributionLabels = {
    openPanel: zh ? '打开分发面板' : 'Open distribution panel',
    runCommand: zh ? '查看分发指令' : 'View distribution instructions',
    readSkill: zh ? '阅读分发技能' : 'Read distribution skill',
  }
  return <>
    <Feedback request={request} zh={zh}/>
    <fieldset disabled={!!request.busy}>
      {grant.operations.includes('manage') && <>
        <label>{zh ? '分发来源 ID' : 'Distribution source'}
          <input type="text" value={sourceId} onChange={event => { setSourceId(event.target.value); clearPlan() }}/>
        </label>
        {repairMode ? <>
          <label>{zh ? '修复解绑摘要（可选，逗号分隔）' : 'Repair unbind digests (optional, comma separated)'}
            <input type="text" value={unbind} onChange={event => { setUnbind(event.target.value); clearPlan() }}/>
          </label>
          <div className="plugin-project__actions">
            <button type="button" className="button" onClick={repair}>{zh ? '修复隔离' : 'Repair distribution'}</button>
          </div>
        </> : <>
          <label>{zh ? '发布摘要（64 位十六进制）' : 'Release digest (64 hex)'}
            <input type="text" value={releaseDigest} onChange={event => { setReleaseDigest(event.target.value); clearPlan() }}/>
          </label>
          <label>{zh ? '依赖选择（可选 JSON 映射）' : 'Selections (optional JSON map)'}
            <input type="text" value={select} onChange={event => { setSelect(event.target.value); clearPlan() }}/>
          </label>
          {canPreviewUnbind && <label>{zh ? '解绑摘要（可选，逗号分隔）' : 'Unbind digests (optional, comma separated)'}
            <input type="text" value={uninstall} onChange={event => { setUninstall(event.target.value); clearPlan() }}/>
          </label>}
          <div className="plugin-project__actions">
            <button type="button" className="button" onClick={preview}>{zh ? '预览分发' : 'Preview distribution'}</button>
            {canPreviewUnbind && <button type="button" className="button" onClick={previewUnbind}>{zh ? '预览解绑' : 'Preview unbind'}</button>}
          </div>
        </>}
        {plan && <>
          <p>{zh ? '影响差异' : 'Impact'} · {zh ? '绑定' : 'bound'} {plan.diff.bound.length} · {zh ? '移除' : 'removed'} {plan.diff.removed.length} · {zh ? '保留' : 'retained'} {plan.diff.retained.length}</p>
          <Snapshot value={plan}/>
          <div className="plugin-project__actions">
            <button type="button" className="button" onClick={confirm}>{zh ? '确认计划' : 'Confirm plan'}</button>
            {confirmed === plan.planId && planMode &&
              <button type="button" className="button" onClick={() => commit(commitAction)}>
                {commitAction === 'promote' ? zh ? '晋级' : 'Promote'
                  : commitAction === 'rollback' ? zh ? '回退' : 'Rollback'
                    : zh ? '应用分发' : 'Apply distribution'}
              </button>}
          </div>
        </>}
        {opId && <>
          <p role="status">opId <code>{opId}</code> · {receipt ? zh ? '已提交' : 'Committed' : status ? status.state : zh ? '待核对' : 'Pending verification'}</p>
          {receipt && <Snapshot value={receipt}/>}
          {status && <Snapshot value={status}/>}
          <div className="plugin-project__actions">
            <button type="button" className="button" onClick={() => check('status')}>{zh ? '查询分发状态' : 'Check distribution status'}</button>
            <button type="button" className="button" onClick={() => check('reconcile')}>{zh ? '对账' : 'Reconcile'}</button>
          </div>
        </>}
      </>}
      {discover && <div className="plugin-project__actions">
        <button type="button" className="button" onClick={() => list()}>{zh ? '刷新分发' : 'Refresh distribution'}</button>
        {page?.next && <button type="button" className="button" onClick={() => list(page.next)}>{zh ? '加载更多分发' : 'Load more distribution'}</button>}
      </div>}
      {page && <p role="status">epoch {page.epoch} · {page.items.length} {zh ? '项分发贡献' : 'distribution contributions'}</p>}
      {page?.items.map(item => {
        const action = contributionActions[item.kind]
        return <article key={item.handle}>
          <strong>{item.key} · {item.kind} · {item.version}</strong>
          <p>{item.sourceId} / {item.publisher} / {item.id}</p>
          <code>handle {item.handle}<br/>digest {item.digest}</code>
          <Snapshot value={{ degraded: item.degraded }}/>
          {grant.operations.includes(action) && <button type="button" className="button"
            onClick={() => readContribution(item.handle, action)}>{contributionLabels[action]}</button>}
        </article>
      })}
      {output && <div role="status">
        <strong>{output.key}</strong>
        {output.kind === 'command' && <p>{zh ? '宿主返回的手动指令文本，未执行' : 'Manual instructions from host, no execution'} · auditId {output.auditId}</p>}
        <pre>{output.text}</pre>
      </div>}
    </fieldset>
  </>
}

function sameVersion(a: ArtifactVersion, b: ArtifactVersion) {
  return a.artifactId === b.artifactId && a.revision === b.revision && a.digest === b.digest
}

function contains(access: ArtifactScope, ref: ArtifactVersion) {
  return access.objects === '*' || access.objects.some(item => sameVersion(item, ref))
}

function ArtifactPanel({ grant, scope, zh, live, api, changed, access }: PanelProps & {
  api: NonNullable<ProjectPluginApi['projectArtifacts']>
  access: ArtifactScope
}) {
  const request = useRequest(live)
  const { discardPending } = request
  const [page, setPage] = useState<Results['list']>()
  const [detail, setDetail] = useState<Results['get']>()
  const [verification, setVerification] = useState<Results['verify']>()
  const [format, setFormat] = useState<ArtifactExportFormat>(access.export?.format ?? 'json')
  const [exported, setExported] = useState<Results['export']>()
  const [used, setUsed] = useState(false)
  const [plan, setPlan] = useState<Results['previewAppend']>()
  const [opId, setOpId] = useState('')
  const [receipt, setReceipt] = useState<Results['append']>()
  const destination = access.append
  const [draft, setDraft] = useState(() => JSON.stringify({
    artifactId: destination?.kind === 'existing' ? destination.artifactId : 'new',
    revision: 'v1', classification: access.classifications[0], source: 'manual',
    tool: 'AIO', environment: 'desktop', exportFormats: ['json', 'text'], content: '', inputs: [],
  }, null, 2))
  const read = grant.operations.includes('artifact.read')
  const canAppend = grant.operations.includes('artifact.append') && destination &&
    (destination.kind === 'new' || (read && contains(access, destination)))

  const clearDetail = useCallback(() => {
    setDetail(undefined)
    setVerification(undefined)
    setExported(undefined)
  }, [])
  const reset = useCallback(() => {
    discardPending()
    clearDetail()
    setPage(undefined)
    setPlan(undefined)
  }, [clearDetail, discardPending])
  useLayoutEffect(() => {
    changed.current = kind => {
      reset()
      if (kind === 'invalidated') setReceipt(undefined)
    }
    return () => { changed.current = undefined }
  }, [changed, reset])

  function list(cursor?: string) {
    if (!read || !live()) return
    if (!cursor) {
      clearDetail()
      setPage(undefined)
    }
    void request.run('list', () => api({ ...scope, action: 'list', ...(cursor ? { cursor } : {}) }), result => {
      const items = result.items.filter(item => contains(access, item))
      setPage({ ...result, items: cursor && page ? [...page.items, ...items] : items })
    })
  }

  function get(item: ArtifactVersion) {
    if (!read || !contains(access, item)) return
    clearDetail()
    const { artifactId, revision } = item
    void request.run('get', () => api({ ...scope, action: 'get', artifactId, revision }), value => {
      if (value.projectId !== scope.projectId || !sameVersion(item, value) || !access.classifications.includes(value.classification)) {
        return request.setError('denied')
      }
      setDetail(value)
    })
  }

  function verify() {
    if (!read || !detail || !contains(access, detail)) return
    const { artifactId, revision } = detail
    setVerification(undefined)
    setExported(undefined)
    void request.run('verify', () => api({ ...scope, action: 'verify', artifactId, revision }), value => {
      if (value.projectId !== scope.projectId || value.artifactId !== artifactId || value.revision !== revision) {
        return request.setError('denied')
      }
      setVerification(value)
    })
  }

  const allowed = read && detail && contains(access, detail) && grant.operations.includes('artifact.export') &&
    access.export && sameVersion(access.export, detail) && access.export.format === format && detail.exportFormats.includes(format)
  const verified = verification?.valid && verification.storedDigest === detail?.digest && verification.computedDigest === detail?.digest

  function exportContent() {
    if (!detail || !allowed || !verified || used || !live()) return
    const { artifactId, revision, digest } = detail
    setUsed(true)
    void request.run('export', () => api({ ...scope, action: 'export', artifactId, revision, expectedDigest: digest, format }), value => {
      if (value.projectId !== scope.projectId || !sameVersion(detail, value) || value.format !== format) {
        return request.setError('denied')
      }
      setExported(value)
    })
  }

  function preview() {
    setPlan(undefined)
    if (!canAppend || !destination) return
    try {
      const value = parseProjectArtifactDraft(JSON.parse(draft))
      if (!access.classifications.includes(value.classification) ||
        (destination.kind === 'existing' && destination.artifactId !== value.artifactId) ||
        value.inputs?.some(ref => !read || (ref.projectId !== undefined && ref.projectId !== scope.projectId) || !contains(access, ref))) {
        return request.setError('denied')
      }
      void request.run('preview', () => api({ ...scope, action: 'previewAppend', draft: value }), setPlan)
    } catch (error) {
      request.setError(error instanceof ProjectArtifactError ? error.code : 'invalid')
    }
  }

  function committed(value: Results['append']) {
    setReceipt(value)
    if (read) list()
  }

  function append() {
    if (!canAppend || !plan || request.busy || !live()) return
    const id = crypto.randomUUID()
    setOpId(id)
    setReceipt(undefined)
    setPlan(undefined)
    void request.run('commit', () => api({ ...scope, action: 'append', planId: plan.planId, opId: id }), committed)
  }

  return <>
    <Feedback request={request} zh={zh}/>
    <fieldset disabled={!!request.busy}>
      {read && <>
        <div className="plugin-project__actions">
          <button type="button" className="button" onClick={() => list()}>{zh ? '刷新成果' : 'Refresh artifacts'}</button>
          {page?.cursor && <button type="button" className="button" onClick={() => list(page.cursor)}>{zh ? '加载更多' : 'Load more'}</button>}
        </div>
        {page && <p role="status">{page.items.length} {zh ? '条授权范围内的回执' : 'receipts in scope'}</p>}
        {page?.items.map(({ artifactId, revision, digest, createdAt }) => {
          const ref = { artifactId, revision, digest }
          return <article key={JSON.stringify([artifactId, revision])}>
            <strong>{artifactId} · {revision}</strong>
            <p>{createdAt}</p>
            <Snapshot value={[ref]}/>
            <button type="button" className="button" onClick={() => get(ref)}
              aria-pressed={!!detail && sameVersion(ref, detail)}>{zh ? '读取详情' : 'Read details'}</button>
          </article>
        })}
        {detail && <article>
          <strong>{detail.artifactId} · {detail.revision} · {detail.classification}</strong>
          <p>{detail.source} · {detail.tool} · {detail.environment}</p>
          <code>SHA-256 {detail.digest}</code>
          <pre>{detail.contentJson}</pre>
          <button type="button" className="button" onClick={verify}>{zh ? '验证完整性' : 'Verify integrity'}</button>
          {verification && <div role="status">
            <p>{verified ? zh ? '验证通过' : 'Verified' : failure('integrity', zh)}</p>
            <Snapshot value={verification}/>
          </div>}
          <div className="plugin-project__actions">
            <Format zh={zh} value={format} change={next => { setFormat(next); setExported(undefined) }}/>
            <button type="button" className="button" disabled={!allowed || !verified || used} onClick={exportContent}>
              {zh ? '确认只读导出' : 'Confirm read-only export'}
            </button>
          </div>
          <p>{!allowed || used
            ? zh ? '每次导出需为该版本、摘要及格式单独授权，请核对可用格式后重新申请。' : 'Each export needs fresh access for this version, digest and format.'
            : zh ? '请先验证。导出只展示文本，不写入文件。' : 'Verify first. Export displays text without writing a file.'}
            {' '}{detail.exportFormats.join(' / ')}</p>
          {exported && <div role="status"><strong>{exported.mediaType}</strong><pre>{exported.content}</pre></div>}
        </article>}
      </>}
      {canAppend && <>
        <label>{zh ? '追加草稿 · ProjectArtifactDraft JSON' : 'Append draft · ProjectArtifactDraft JSON'}
          <textarea rows={14} value={draft} spellCheck={false} onChange={event => { setDraft(event.target.value); setPlan(undefined) }}/>
        </label>
        <p>{destination?.kind === 'new'
          ? zh ? '新建时 artifactId 由宿主分配，草稿保留占位键。' : 'Keep a placeholder artifactId. The host assigns the new ID.'
          : zh ? '沿用授权的 artifactId，填写新 revision。' : 'Keep the authorized artifactId and enter a new revision.'}
          {' '}{zh ? '分类须在授权内。exportFormats 须包含 json。inputs 填可读版本引用数组（artifactId、revision、digest）。'
            : 'Use an authorized classification. Include json in exportFormats. List readable references in inputs (artifactId, revision, digest).'}</p>
        <div><button type="button" className="button" onClick={preview}>{zh ? '预览追加' : 'Preview append'}</button></div>
        {plan && <>
          <Snapshot value={plan}/>
          <div><button type="button" className="button" onClick={append}>{zh ? '确认追加' : 'Confirm append'}</button></div>
        </>}
        {opId && <>
          <p role="status">opId <code>{opId}</code> · {receipt ? zh ? '已提交' : 'Committed' : zh ? '待核对' : 'Pending verification'}</p>
          {receipt && <Snapshot value={receipt}/>}
          <div><button type="button" className="button" onClick={() =>
            void request.run('status', () => api({ ...scope, action: 'appendStatus', opId }), committed)}>
            {zh ? '查询追加状态' : 'Check append status'}
          </button></div>
        </>}
      </>}
    </fieldset>
  </>
}
