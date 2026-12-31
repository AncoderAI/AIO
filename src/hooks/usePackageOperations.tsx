import { useEffect, useRef, useState } from 'react'
import { errorMessage } from '@/lib/errors'
import { useI18n } from '@/lib/i18n'
import type { CapabilityMutationInput, PluginOperationRequest, PluginReceipt, PrimeWorkApi } from '@/types/api'

type Operation = PrimeWorkApi['plugins']['operation']
const active = (row: PluginReceipt) => ['queued', 'running', 'cancelRequested'].includes(row.status)

export function usePackageOperations(operation: Operation, projectPath: string | undefined, refresh: () => Promise<void>) {
  const { locale, t } = useI18n()
  const zh = locale === 'zh-CN'
  const [rows, setRows] = useState<PluginReceipt[]>([])
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  const retry = useRef(new Map<string, string>())
  const current = useRef(projectPath)
  current.current = projectPath
  const previous = useRef<PluginReceipt[]>([])
  const reload = () => setRevision((n) => n + 1)

  useEffect(() => {
    previous.current = []
    setRows([])
    setError('')
  }, [projectPath])

  useEffect(() => {
    if (!operation) return
    let disposed = false
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        const next = await operation({ type: 'list', projectPath })
        if (disposed) return
        const settled = previous.current.some((old) => active(old) &&
          !next.some((row) => row.operationId === old.operationId && active(row)))
        previous.current = next
        setRows(next)
        setError('')
        if (next.some(active)) timer = setTimeout(poll, 1500)
        if (settled) void refresh().catch(() => {})
      } catch (cause) {
        if (!disposed) setError(errorMessage(cause))
      }
    }
    void poll()
    return () => { disposed = true; clearTimeout(timer) }
  }, [operation, projectPath, revision])

  const start = async (input: string | CapabilityMutationInput) => {
    if (!operation) throw new Error('Package operations unavailable')
    const key = JSON.stringify([projectPath, input])
    const requestKey = retry.current.get(key) ?? crypto.randomUUID()
    retry.current.set(key, requestKey)
    const request: PluginOperationRequest = typeof input === 'string'
      ? { type: 'start', projectPath, requestKey, action: 'install', source: input }
      : { type: 'start', projectPath, requestKey, action: input.action, source: input.source ?? '', scope: input.scope, name: input.name }
    try {
      const [row] = await operation(request)
      retry.current.delete(key)
      if (current.current === projectPath) {
        previous.current = [...previous.current, row]
        reload()
      }
      return { ok: true, output: row.operationId }
    } catch (cause) {
      reload()
      return { ok: false, output: errorMessage(cause) }
    }
  }

  const cancel = async (operationId: string) => {
    try {
      await operation?.({ type: 'cancel', operationId, projectPath })
      reload()
    } catch (cause) {
      if (current.current === projectPath) setError(errorMessage(cause))
    }
  }
  const [confirming, setConfirming] = useState<string>()
  const reconcile = async (operationId: string) => {
    setConfirming(undefined)
    try {
      await operation?.({ type: 'reconcile', operationId, projectPath, confirmedStopped: true })
      reload()
      await refresh()
    } catch (cause) {
      if (current.current === projectPath) setError(errorMessage(cause))
    }
  }
  const states = zh ? {
    reviewed: '已人工核对，原操作结果未知',
    queued: '排队中', running: '执行中', cancelRequested: '已请求取消，等待实际结果',
    cancelled: '已取消', succeeded: '成功', failed: '失败', unknown: '待对账，请核对 OMP 安装清单，暂不可重试',
  } : {
    reviewed: 'Manually reviewed, original outcome unknown',
    queued: 'Queued', running: 'Running', cancelRequested: 'Cancellation requested, awaiting result',
    cancelled: 'Cancelled', succeeded: 'Succeeded', failed: 'Failed', unknown: 'Check the OMP inventory. Retry blocked pending reconciliation.',
  }
  const panel = operation && <>
    {error && <p role="alert">{error} <button type="button" className="button" onClick={reload}>{t('page.plugins.refresh')}</button></p>}
    {rows.map((row) => <p key={row.operationId}>
      {row.action} {row.target} · {states[row.status]} {row.reason} · <code>{row.operationId}</code>
      {row.status === 'unknown' && (confirming === row.operationId
        ? <span>
          <button type="button" className="button" onClick={() => void reconcile(row.operationId)}>
            {zh ? '已确认进程停止并核对清单，解除阻塞' : 'I verified the process stopped and checked the inventory. Unblock.'}
          </button>
          <button type="button" className="button" onClick={() => setConfirming(undefined)}>{t('common.cancel')}</button>
        </span>
        : <button type="button" className="button" onClick={() => setConfirming(row.operationId)}>
          {zh ? '人工核对' : 'Review manually'}
        </button>)}
      {(row.status === 'queued' || row.status === 'running') &&
        <button type="button" className="button" onClick={() => void cancel(row.operationId)}>{t('common.cancel')}</button>}
    </p>)}
  </>
  return { start, panel, reload }
}
