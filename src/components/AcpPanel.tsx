import { useCallback, useEffect, useRef, useState } from 'react'
import type { AcpSession, AcpSnapshot } from '../types/acp'
import './AcpPanel.css'

interface Props {
  cwd: string
  request: (action: string, payload: unknown) => Promise<unknown>
}

const labels = {
  starting: '连接中',
  ready: '就绪',
  running: '生成中',
  cancelling: '取消中',
  cancelled: '已取消',
  failed: '失败',
  closed: '已关闭',
}

export function AcpPanel(props: Props) {
  return <Workspace key={props.cwd} {...props} />
}

function Workspace({ cwd, request }: Props) {
  const [snapshot, setSnapshot] = useState<AcpSnapshot>({
    agents: [],
    sessions: [],
  })
  const [selection, setSelection] = useState('')
  const [agentId, setAgentId] = useState('')
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [probe, setProbe] = useState('')
  const transport = useRef(request)
  const revision = useRef(0)
  const output = useRef<HTMLPreElement>(null)
  const agent = snapshot.agents.find((item) => item.id === agentId) ?? snapshot.agents[0]
  const session = snapshot.sessions.find((item) => item.id === selection) ?? snapshot.sessions[0]
  const active = snapshot.sessions.some((item) => ['starting', 'running', 'cancelling'].includes(item.status))

  useEffect(() => {
    transport.current = request
  }, [request])
  const refresh = useCallback(async () => {
    const current = ++revision.current
    try {
      const data = (await transport.current('list', { cwd })) as AcpSnapshot
      if (current === revision.current) setSnapshot(data)
    } catch (failure) {
      if (current === revision.current) setError(String(failure))
    }
  }, [cwd])

  useEffect(() => {
    if (!cwd) return
    void refresh()
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      await refresh()
      if (!stopped) timer = setTimeout(poll, 300)
    }
    if (active) timer = setTimeout(poll, 300)
    return () => {
      stopped = true
      clearTimeout(timer)
      revision.current++
    }
  }, [active, cwd, refresh])

  useEffect(() => {
    if (output.current && session?.output) output.current.scrollTop = output.current.scrollHeight
  }, [session?.output])

  async function run(action: string, payload: object, success?: () => void) {
    setBusy(true)
    setError('')
    setProbe('')
    try {
      const result = await transport.current(action, { cwd, ...payload })
      if (action === 'new' || action === 'load') setSelection((result as AcpSession).id)
      if (action === 'probe')
        setProbe((result as { loadSession: boolean }).loadSession ? '连接成功，支持恢复' : '连接成功，不支持恢复')
      success?.()
      await refresh()
    } catch (failure) {
      setError(String(failure))
    } finally {
      setBusy(false)
    }
  }

  if (!cwd) return <p>请先选择工作目录</p>
  return (
    <section className="acp-panel" aria-label="ACP">
      <div className="acp-row">
        <strong>ACP</strong>
        <select
          aria-label="本地 Agent"
          value={agent?.id ?? ''}
          onChange={(event) => {
            setAgentId(event.target.value)
            setProbe('')
          }}
        >
          {!agent && <option value="">请先注册本地 Agent</option>}
          {snapshot.agents.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name} · {item.id}
              {item.enabled ? '' : '（已禁用）'}
            </option>
          ))}
        </select>
        <button type="button" disabled={busy || !agent?.enabled} onClick={() => run('probe', { agentId: agent.id })}>
          探测
        </button>
        <button type="button" disabled={busy || !agent?.enabled} onClick={() => run('new', { agentId: agent.id })}>
          新建会话
        </button>
        <button type="button" disabled={busy || !agent?.enabled} onClick={() => run('disable', { agentId: agent.id })}>
          禁用并关闭会话
        </button>
        <button type="button" onClick={() => void refresh()}>
          刷新
        </button>
      </div>
      {probe && <span role="status">{probe}</span>}
      <details>
        <summary>注册本地 Agent</summary>
        <form
          onSubmit={(event) => {
            event.preventDefault()
            const form = event.currentTarget
            const data = new FormData(form)
            const id = String(data.get('id')).trim()
            const lines = (name: string) => String(data.get(name)).split(/\r?\n/).filter(Boolean)
            void run(
              'register',
              {
                trusted: data.has('trusted'),
                agent: {
                  id,
                  name: String(data.get('name')).trim(),
                  executable: String(data.get('executable')).trim(),
                  args: lines('args'),
                  envAllowlist: lines('env'),
                },
              },
              () => {
                form.reset()
                setAgentId(id)
              },
            )
          }}
        >
          <input name="id" required placeholder="稳定 ID" aria-label="稳定 ID" />
          <input name="name" required placeholder="显示名称" aria-label="显示名称" />
          <input name="executable" required placeholder="可执行文件绝对路径" aria-label="可执行文件绝对路径" />
          <textarea name="args" placeholder="每行一个参数" aria-label="参数" />
          <textarea name="env" placeholder="允许继承的环境变量名，每行一个" aria-label="环境变量白名单" />
          <label>
            <input type="checkbox" name="trusted" required /> 我信任此程序及参数。程序拥有当前用户权限，同 ID
            注册会关闭原会话并清除恢复记录。
          </label>
          <button type="submit" disabled={busy}>
            注册并启用
          </button>
        </form>
      </details>
      {error && <span role="alert">{error}</span>}
      {session && (
        <>
          <div className="acp-row">
            <select
              aria-label="会话"
              value={session.id}
              onChange={(event) => {
                setSelection(event.target.value)
                setMessage('')
              }}
            >
              {snapshot.sessions.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.agentId} · {item.nativeId ?? item.id} · {labels[item.status]}{' '}
                  {item.permissions.length ? '待审批' : ''}
                </option>
              ))}
            </select>
            {session.status === 'closed' ? (
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  run('load', {
                    agentId: session.agentId,
                    nativeId: session.nativeId,
                  })
                }
              >
                恢复会话
              </button>
            ) : (
              <button type="button" disabled={busy} onClick={() => run('close', { sessionId: session.id })}>
                关闭会话
              </button>
            )}
          </div>
          {session.reason && <span>{session.reason}</span>}
          {session.output && <pre ref={output}>{session.output}</pre>}
          {session.activities.length > 0 && (
            <details>
              <summary>工具活动 · {session.activities.length}</summary>
              <pre>{session.activities.join('\n')}</pre>
            </details>
          )}
          {session.permissions.map((item) => (
            <div key={item.requestId} className="acp-approval">
              <strong>{item.title}</strong>
              <pre>{item.details}</pre>
              <div className="acp-row">
                {[false, true].map((allow) => (
                  <button
                    type="button"
                    key={String(allow)}
                    disabled={busy}
                    onClick={() =>
                      run('permission', {
                        sessionId: session.id,
                        requestId: item.requestId,
                        allow,
                      })
                    }
                  >
                    {allow ? '允许一次' : '拒绝'}
                  </button>
                ))}
              </div>
            </div>
          ))}
          {session.status !== 'closed' && (
            <div className="acp-row">
              <textarea
                aria-label="提示"
                placeholder="发送给当前会话"
                value={message}
                disabled={busy || session.status !== 'ready'}
                onChange={(event) => setMessage(event.target.value)}
              />
              <button
                type="button"
                disabled={busy || !message.trim() || session.status !== 'ready'}
                onClick={() => run('prompt', { sessionId: session.id, text: message }, () => setMessage(''))}
              >
                发送
              </button>
              <button
                type="button"
                disabled={busy || !['starting', 'running'].includes(session.status)}
                onClick={() => run('cancel', { sessionId: session.id })}
              >
                取消
              </button>
            </div>
          )}
        </>
      )}
    </section>
  )
}
