import { useCallback, useEffect, useRef, useState } from 'react'
import type { RemoteMode, RemoteStatus } from '../types/remote'
import './RemotePanel.css'

interface RemotePanelProps {
  cwd: string
  request: (action: string, payload: unknown) => Promise<unknown>
}

export function RemotePanel(props: RemotePanelProps) {
  return <ProjectRemotePanel key={props.cwd} {...props} />
}

function ProjectRemotePanel({ cwd, request }: RemotePanelProps) {
  const [status, setStatus] = useState<RemoteStatus>()
  const [mode, setMode] = useState<RemoteMode>('loopback')
  const [port, setPort] = useState('0')
  const [host, setHost] = useState('')
  const [certPath, setCertPath] = useState('')
  const [keyPath, setKeyPath] = useState('')
  const [canSend, setCanSend] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [statusError, setStatusError] = useState('')
  const current = useRef(request)
  const version = useRef(0)
  const pending = useRef(false)
  useEffect(() => { current.current = request }, [request])

  const run = useCallback(async (action: string, fields = {}) => {
    if (pending.current) return
    const id = ++version.current
    if (action !== 'status') {
      pending.current = true
      setBusy(true)
      setError('')
    }
    try {
      const next = await current.current(action, { cwd, ...fields }) as RemoteStatus
      if (version.current === id) {
        setStatusError('')
        setStatus(next)
        if (action === 'pair' || action === 'stop') setCanSend(false)
      }
    } catch (reason) {
      if (version.current === id) {
        const showError = action === 'status' ? setStatusError : setError
        showError(reason instanceof Error ? reason.message : String(reason))
      }
    } finally {
      if (version.current === id) {
        pending.current = false
        setBusy(false)
      }
    }
  }, [cwd])

  useEffect(() => {
    let stopped = false
    let timer: number | undefined
    const poll = async () => {
      await run('status')
      if (!stopped) timer = window.setTimeout(poll, 3000)
    }
    void poll()
    return () => {
      stopped = true
      version.current++
      window.clearTimeout(timer)
    }
  }, [run])

  const grant = status?.pairing
  const shared = status?.cwd === cwd
  const sshPort = status?.running && status.mode === 'ssh' ? new URL(status.url).port || '80' : ''
  return (
    <section className="remote-panel" aria-label="远程工作台">
      <header><strong>远程工作台</strong>
        <span>{!status ? (statusError ? '查询失败' : '正在查询') : status.running ? '共享中' : '已关闭'}</span>
      </header>
      {error && <p role="alert">{error}</p>}
      {statusError && <p role="alert">{statusError}</p>}
      {status && !status.running && (
        <form onSubmit={(event) => {
          event.preventDefault()
          void run('start', { mode, port: Number(port), ...(mode === 'lan' ? { host, certPath, keyPath } : {}) })
        }}>
          <p>{cwd || '请先选择项目'}</p>
          <label>连接方式
            <select value={mode} onChange={(event) => setMode(event.target.value as RemoteMode)}>
              <option value="loopback">本机浏览器</option>
              <option value="ssh">SSH 本地端口转发</option>
              <option value="lan">局域网 HTTPS</option>
            </select>
          </label>
          <label>端口（0 自动分配）
            <input type="number" min="0" max="65535" required value={port} onChange={(event) => setPort(event.target.value)} />
          </label>
          {mode === 'lan' ? <>
            <p>仅使用客户端信任且包含此 IP 的证书。不要忽略浏览器证书警告。</p>
            <label>本机私网 IPv4<input required value={host} onChange={(event) => setHost(event.target.value)} /></label>
            <label>PEM 证书链路径<input required value={certPath} onChange={(event) => setCertPath(event.target.value)} /></label>
            <label>PEM 私钥路径<input required value={keyPath} onChange={(event) => setKeyPath(event.target.value)} /></label>
          </> : <p>仅监听 127.0.0.1，停止共享会撤销所有设备。</p>}
          <button type="submit" disabled={!cwd || busy}>开始共享</button>
        </form>
      )}
      {status?.running && <>
        <p>{status.cwd}</p>
        <button type="button" disabled={busy} onClick={() => void run('stop')}>停止共享并撤销全部设备</button>
        {!shared ? <p>请切换到共享项目管理配对。</p> : <>
          {sshPort && <>
            <p>在客户端替换 user@host，核验主机指纹并保持隧道运行，然后打开下方地址。</p>
            <code>ssh -N -o ExitOnForwardFailure=yes -o StrictHostKeyChecking=yes -L 127.0.0.1:{sshPort}:127.0.0.1:{sshPort} user@host</code>
          </>}
          <code>{status.url}</code>
          <p>设备授权 8 小时，刷新浏览器需重新配对。发送消息可能触发 Bot 执行项目操作。</p>
          <label className="remote-permission">
            <input type="checkbox" checked={canSend} onChange={(event) => setCanSend(event.target.checked)} />
            允许下一台设备发送消息
          </label>
          <button type="button" disabled={busy} onClick={() => void run('pair', { canSend })}>
            {grant ? '替换配对码' : '生成配对码'}
          </button>
          {grant && <>
            <code>{grant.code}</code>
            <p>{grant.canSend ? '可发送' : '只读'} · 单次有效至 {new Date(grant.expiresAt).toLocaleTimeString()}</p>
            <button type="button" disabled={busy} onClick={() => void run('cancelPair')}>作废配对码</button>
          </>}
          <h4>已授权设备 · {status.devices.length}</h4>
          {status.devices.map((device) => (
            <div className="remote-device" key={device.id}>
              <span><bdi>{device.name}</bdi> · {device.canSend ? '可发送' : '只读'} · {new Date(device.expiresAt).toLocaleString()} 到期</span>
              <button type="button" disabled={busy} onClick={() => void run('revoke', { id: device.id })}>撤销</button>
            </div>
          ))}
        </>}
      </>}
    </section>
  )
}
