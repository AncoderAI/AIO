import { useEffect, useRef, useState } from 'react'
import { useI18n, type MessageKey } from '@/lib/i18n'
import type { FeishuState, HeadlessJob } from '@/types/api'

const statuses = new Map<string, MessageKey>([
  ['已关闭', 'feishu.off'],
  ['连接中', 'feishu.connecting'],
  ['已连接', 'feishu.connected'],
  ['重连中', 'feishu.retrying'],
  ['已停止', 'feishu.stopped'],
])

function jobLabel(job: HeadlessJob) {
  return [job.pluginId, job.cwd || job.projectId, job.id].filter(Boolean).join(' · ')
}

function poll<T>(read: () => Promise<T>, apply: (value: T) => void, markStale: (value: boolean) => void) {
  let closed = false
  let timer: number
  async function refresh() {
    // A slow bridge call should disable pairing without stacking more requests.
    timer = window.setTimeout(() => markStale(true), 5000)
    try {
      const value = await read()
      if (closed) return
      apply(value)
      markStale(false)
    } catch {
      if (!closed) markStale(true)
    } finally {
      window.clearTimeout(timer)
      if (!closed) timer = window.setTimeout(refresh, 2000)
    }
  }
  void refresh()
  return () => {
    closed = true
    window.clearTimeout(timer)
  }
}

export function FeishuSettings() {
  const { t } = useI18n()
  const api = window.prime?.feishu
  const [state, setState] = useState<FeishuState>()
  const [jobs, setJobs] = useState<HeadlessJob[]>([])
  const [selection, setSelection] = useState('')
  const [appId, setAppId] = useState('')
  const [secret, setSecret] = useState('')
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [statusStale, setStatusStale] = useState(false)
  const [jobsStale, setJobsStale] = useState(false)
  const [generation, setGeneration] = useState(0)
  const revision = useRef(0)

  useEffect(() => {
    if (!api) return
    const stop = poll(async () => window.prime.headless?.listRunningJobs?.() ?? [], running => {
      const active = running.filter(job => job.status === 'running')
      setJobs(active)
      setSelection(id => active.some(job => job.id === id) ? id : '')
    }, setJobsStale)
    return () => {
      revision.current++
      stop()
    }
  }, [api])

  useEffect(() => {
    if (!api || busy) return
    const current = revision.current
    return poll(() => api.status(), snapshot => {
      if (current === revision.current) setState(snapshot)
    }, stale => {
      if (current === revision.current) setStatusStale(stale)
    })
  }, [api, busy, generation])

  async function run(action: () => Promise<FeishuState>) {
    const current = ++revision.current
    setBusy(true)
    setFailed(false)
    setSecret('')
    try {
      const snapshot = await action()
      if (current !== revision.current) return
      setState(snapshot)
      setStatusStale(false)
      setSelection('')
      setAppId('')
    } catch {
      // Bridge errors can contain credentials. Never render their raw text.
      if (current === revision.current) setFailed(true)
    } finally {
      if (current === revision.current) {
        setBusy(false)
        // React may batch both busy updates when the bridge replies immediately.
        setGeneration(current)
      }
    }
  }

  if (!api) return null
  const stale = statusStale || jobsStale
  const pendingId = state?.pendingId
  const statusKey = statuses.get(state?.status ?? '')
  const target = jobs.find(job => job.id === state?.jobId)
  const expired = state?.expiresAt !== undefined && state.expiresAt <= Date.now()
  return (
    <>
      <header><h1>{t('settings.feishu')}</h1><p>{t('feishu.help')}</p></header>
      <section className="settings-group feishu-settings">
        <h2>{t('feishu.status')}</h2>
        <output>{statusKey ? t(statusKey) : state?.status || '…'}</output>
        {state?.notice && <div role="status">{state.notice}</div>}
        {statusStale && <div role="alert" className="settings-error">{t('feishu.refreshError')}</div>}
        {jobsStale && <div role="alert" className="settings-error">{t('feishu.jobsError')}</div>}
        {failed && <div role="alert" className="settings-error">{t('feishu.error')}</div>}
        {state?.appId || statusStale ? <>
          {state?.appId && <div>App ID · {state.appId}</div>}
          <button type="button" className="button button--danger" disabled={busy} onClick={() => void run(() => api.disable())}>{t(statusStale ? 'feishu.emergencyDisable' : 'feishu.disable')}</button>
        </> : <>
          <label className="field">App ID<input autoComplete="off" spellCheck={false} disabled={busy} value={appId} onChange={event => setAppId(event.target.value)} /></label>
          <label className="field">App Secret<input type="password" autoComplete="new-password" disabled={busy} value={secret} onChange={event => setSecret(event.target.value)} /></label>
          <button type="button" className="button button--primary" disabled={busy || !state || !appId.trim() || !secret.trim()} onClick={() => void run(() => api.configure(appId.trim(), secret.trim()))}>{t('feishu.connect')}</button>
        </>}
      </section>
      {state?.appId && <section className="settings-group feishu-settings">
        <h2>{t('feishu.task')}</h2>
        {state.jobId && <strong>{target ? jobLabel(target) : state.jobId}</strong>}
        {state.bound ? <div>{t('feishu.bound')} · {state.bound}</div> : <>
          {expired && <div>{t('feishu.expired')}</div>}
          {!expired && state.pending ? <>
            <div>{t('feishu.pending')}</div>
            <strong>{state.pending}</strong>
            <button type="button" className="button button--primary" disabled={busy || stale || !target || !pendingId} onClick={() => pendingId && void run(() => api.confirm(pendingId))}>{t('feishu.confirm')}</button>
          </> : <>
            <select aria-label={t('feishu.task')} value={selection} disabled={busy || stale || !jobs.length} onChange={event => setSelection(event.target.value)}>
              <option value="">{t(jobs.length ? 'feishu.choose' : 'feishu.empty')}</option>
              {jobs.map(job => <option key={job.id} value={job.id}>{jobLabel(job)}</option>)}
            </select>
            <button type="button" className="button" disabled={busy || stale || !selection} onClick={() => void run(() => api.pair(selection))}>{t('feishu.pair')}</button>
            {!expired && state.code && <>
              <div>{t('feishu.code')}</div>
              <code>{state.code}</code>
              {state.expiresAt && <small>{t('feishu.expires')} {new Date(state.expiresAt).toLocaleTimeString()}</small>}
            </>}
          </>}
        </>}
      </section>}
    </>
  )
}
