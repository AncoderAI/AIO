import { ComposerNotice } from './ComposerNotice'
import { interleaveSteeredInputs } from '../lib/steered-inputs'
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Plus } from 'lucide-react'
import { useI18n } from '@/lib/i18n'
import { CLAUDE_TURN_TIMEOUT_MESSAGE, errorMessage } from '@/lib/errors'
import type { CodingActivityDelta, CodingAvailability, CodingDelta, CodingMessage, CodingProvider, CodingSession } from '@/types/coding'
import type { CodingCliPluginStatus, SkillRecord, TerminalAgent } from '@/types/api'
import { applyCodingActivityUpdates } from '@/lib/coding-activities'
import { AssistantReply } from './CodingActivityList'
import { IconButton, MenuSelect } from './ui'
import { SelectedSkillChips, SlashSkillPicker, useSlashSkillPicker, withSelectedSkills } from './SlashSkillPicker'

export type CodingChoice = Exclude<TerminalAgent, 'pi'>

interface TauriDesktop {
  core: { invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> }
  event: { listen<T>(event: string, callback: (event: { payload: T }) => void): Promise<() => void> }
}
interface DesktopEvent { event: string; payload: unknown }
interface PendingTurn {
  provider: CodingProvider
  cwd: string
  prompt: string
  sessionId?: string
}
type CodingHistoryPage = CodingSession & { olderCursor?: string }
interface LoadedCodingHistory {
  messages: CodingMessage[]
  olderCursor?: string
  revision: number
  loading?: boolean
}
interface CodingCliPanelProps {
  enabled?: boolean
  cwd?: string
  selected: CodingChoice
  cliPlugins?: readonly CodingCliPluginStatus[]
  skills?: SkillRecord[]
  onEnableSkill?(path: string): Promise<string | undefined>
  onSelect(choice: CodingChoice): void
  onManageCliPlugins?(): void
  onRefreshCliPlugins?(): void | Promise<void>
  onPrepareTerminal?(): void
  onLaunch?(choice: CodingChoice, fresh?: boolean): void
  onSendToTerminal?(prompt: string): Promise<void>
  terminalTarget?: string
  botPicker?: ReactNode
  renderOmp(picker: ReactNode, visible: boolean): ReactNode
  onError(error: unknown): void
}

const labels = {
  en: { aria: 'Coding agent', omp: 'OMP', claude: 'Claude Code', codex: 'Codex', unavailable: 'CLI is not installed', noProject: 'Add or open a project before starting this agent.', newSession: 'New conversation', placeholder: 'Ask the selected coding agent…', send: 'Send', stop: 'Stop', running: 'Running', failed: 'Failed', cancelled: 'Cancelled', idle: 'Ready', refresh: 'Refresh' },
  'zh-CN': { aria: '编程智能体', omp: 'OMP', claude: 'Claude Code', codex: 'Codex', unavailable: '未安装该 CLI', noProject: '请先添加或打开一个项目，再启动此智能体。', newSession: '新对话', placeholder: '向所选编程智能体提问…', send: '发送', stop: '停止', running: '运行中', failed: '失败', cancelled: '已取消', idle: '就绪', refresh: '刷新' },
} as const

function tauriDesktop(): TauriDesktop | null {
  return (window as typeof window & { __TAURI__?: TauriDesktop }).__TAURI__ ?? null
}
async function request<T>(channel: string, args: unknown[]): Promise<T> {
  const tauri = tauriDesktop()
  if (!tauri) throw new Error('Coding CLI selection is available in the AIO Tauri client.')
  return tauri.core.invoke<T>('desktop_request', { channel, args })
}
function isCodingSession(value: unknown): value is CodingSession {
  if (!value || typeof value !== 'object') return false
  const session = value as Partial<CodingSession>
  return typeof session.id === 'string' && (session.provider === 'claude' || session.provider === 'codex')
    && typeof session.cwd === 'string' && Array.isArray(session.messages)
}

function isCodingDelta(value: unknown): value is CodingDelta {
  if (!value || typeof value !== 'object') return false
  const delta = value as Partial<CodingDelta>
  return typeof delta.id === 'string' && (delta.provider === 'claude' || delta.provider === 'codex')
    && typeof delta.cwd === 'string' && Number.isSafeInteger(delta.revision)
    && Number.isSafeInteger(delta.messageIndex) && Number.isSafeInteger(delta.offset)
    && typeof delta.chunk === 'string' && delta.chunk.length > 0
}

function isCodingActivityDelta(value: unknown): value is CodingActivityDelta {
  if (!value || typeof value !== 'object') return false
  const delta = value as Partial<CodingActivityDelta>
  return typeof delta.id === 'string' && (delta.provider === 'claude' || delta.provider === 'codex')
    && typeof delta.cwd === 'string' && Number.isSafeInteger(delta.revision)
    && Number.isSafeInteger(delta.messageIndex) && Array.isArray(delta.updates)
}

export function applyCodingDelta(current: CodingSession[], delta: CodingDelta): { sessions: CodingSession[]; needsRefresh: boolean } {
  const index = current.findIndex((session) => session.id === delta.id)
  if (index < 0) return { sessions: current, needsRefresh: true }
  const session = current[index]
  if (session.provider !== delta.provider || !sameProject(session.cwd, delta.cwd)
    || delta.messageIndex < 0 || delta.messageIndex >= session.messages.length || delta.offset < 0) {
    return { sessions: current, needsRefresh: false }
  }
  const message = session.messages[delta.messageIndex]
  if (message.role !== 'assistant') return { sessions: current, needsRefresh: false }
  if (delta.revision <= session.revision) {
    return { sessions: current, needsRefresh: false }
  }
  if (delta.offset > message.text.length) return { sessions: current, needsRefresh: true }
  if (delta.offset < message.text.length) {
    if (message.text.slice(delta.offset, delta.offset + delta.chunk.length) !== delta.chunk) {
      return { sessions: current, needsRefresh: true }
    }
    const sessions = [...current]
    sessions[index] = { ...session, revision: delta.revision }
    return { sessions, needsRefresh: false }
  }
  const messages = [...session.messages]
  messages[delta.messageIndex] = { ...message, text: message.text + delta.chunk }
  const sessions = [...current]
  sessions[index] = { ...session, revision: delta.revision, messages, progress: undefined }
  return { sessions, needsRefresh: false }
}

function replaceSession(current: CodingSession[], session: CodingSession): CodingSession[] {
  const index = current.findIndex((candidate) => candidate.id === session.id)
  if (index < 0) return [...current, session]
  if (current[index].revision > session.revision) return current
  const next = [...current]
  next[index] = session
  return next
}

function sameProject(left: string, right: string): boolean {
  const normalize = (value: string) => {
    const path = value.replaceAll('\\', '/').replace(/\/$/, '')
    return /^[A-Za-z]:\//.test(path) ? path.toLowerCase() : path
  }
  return normalize(left) === normalize(right)
}

function matchesPendingTurn(session: CodingSession, pending: PendingTurn): boolean {
  if (session.provider !== pending.provider || !sameProject(session.cwd, pending.cwd)) return false
  if (pending.sessionId) return session.id === pending.sessionId
  return session.messages.some((message) => message.role === 'user' && message.text === pending.prompt)
}

export function CodingCliPanel({ enabled = true, cwd, selected, cliPlugins, skills, onEnableSkill, onSelect, onManageCliPlugins, onRefreshCliPlugins, onPrepareTerminal, onLaunch, onSendToTerminal, terminalTarget, botPicker, renderOmp, onError }: CodingCliPanelProps) {
  const { locale, t } = useI18n()
  const copy = labels[locale]
  const pluginCopy = locale === 'zh-CN'
    ? { choose: '选择编程智能体', manage: '管理编程智能体', empty: '请安装或启用编程智能体。' }
    : { choose: 'Select coding agent', manage: 'Manage coding agents', empty: 'Install or enable a coding agent to begin.' }
  const [availability, setAvailability] = useState<CodingAvailability>({ codex: { available: false }, claude: { available: false } })
  const [availabilityReady, setAvailabilityReady] = useState(false)
  const [sessions, setSessions] = useState<CodingSession[]>([])
  const [loadedHistory, setLoadedHistory] = useState<Record<string, LoadedCodingHistory>>({})
  const [activeId, setActiveId] = useState<string | null>(null)
  const [prompt, setPrompt] = useState('')
  const [selectedSkills, setSelectedSkills] = useState<SkillRecord[]>([])
  const promptRef = useRef<HTMLTextAreaElement>(null)
  const skillPicker = useSlashSkillPicker({ value: prompt, skills: onSendToTerminal ? skills : [], onEnableSkill, inputRef: promptRef, onInsert: (value, skill) => {
    setPrompt(value)
    setSelectedSkills((current) => current.some((item) => item.path === skill.path) ? current : [...current, skill])
  } })
  const [loading, setLoading] = useState(false)
  const [terminalSending, setTerminalSending] = useState(false)
  const [requestError, setRequestError] = useState('')
  const [pendingTurn, setPendingTurn] = useState<PendingTurn>()
  const activeIdRef = useRef(activeId)
  activeIdRef.current = activeId
  const submitting = useRef(false)
  const terminalSubmitting = useRef(false)
  const pendingTurnRef = useRef<PendingTurn | undefined>(undefined)
  const sessionReadRef = useRef(0)
  const sessionPaths = useRef(new Map<string, Set<string>>())
  const messagesRef = useRef<HTMLDivElement>(null)
  const followMessages = useRef(true)
  const registeredPlugins = useMemo(() => cliPlugins?.filter((plugin) => plugin.ready) ?? [], [cliPlugins])
  const registeredPlugin = cliPlugins?.find((plugin) => plugin.id === selected && plugin.ready)
  const registryMode = cliPlugins !== undefined
  const provider = enabled && (!registryMode || registeredPlugin) && selected !== 'omp' ? selected : undefined
  const scope = JSON.stringify([provider, cwd])
  useEffect(() => { setSelectedSkills([]) }, [scope, terminalTarget])
  const currentScope = useRef(scope)
  currentScope.current = scope
  const active = activeId ? sessions.find((session) => session.id === activeId && session.provider === provider
    && Boolean(cwd && sameProject(session.cwd, cwd))) : undefined
  const rpcRunning = !onSendToTerminal && active?.status === 'running'
  const sending = onSendToTerminal ? terminalSending : loading
  const sendingText = locale === 'zh-CN' ? '发送中…' : 'Sending…'
  const pluginName = (choice: CodingChoice): string => cliPlugins?.find((plugin) => plugin.id === choice)?.name ?? copy[choice]
  const providerName = provider ? pluginName(provider) : ''
  const workingText = provider ? locale === 'zh-CN' ? providerName + ' 正在回复…' : providerName + ' is responding…' : ''
  const progressLabels = locale === 'zh-CN'
    ? { connecting: '正在连接 ' + providerName + '…', waiting: providerName + ' 已接收，等待回复…', reconnecting: providerName + ' 正在重新连接…' }
    : { connecting: 'Connecting to ' + providerName + '…', waiting: providerName + ' accepted the turn. Waiting for a reply…', reconnecting: providerName + ' is reconnecting…' }

  const rememberPath = useCallback((id: string, path: string) => {
    const paths = sessionPaths.current.get(id) ?? new Set<string>()
    paths.add(path)
    sessionPaths.current.set(id, paths)
  }, [])

  const refreshAvailability = useCallback(async () => {
    const desktop = tauriDesktop()
    if (!enabled || !desktop) return
    try {
      if (!registryMode) {
        const status = await request<CodingAvailability>('coding:status', [])
        setAvailability(status)
        setAvailabilityReady(true)
      }
    } catch (error) { onError(error) }
  }, [enabled, onError, registryMode])

  const readSession = useCallback(async (id: string) => {
    if (!provider || !cwd) return
    const requestId = ++sessionReadRef.current
    try {
      const session = await request<CodingHistoryPage>('coding:read', [cwd, id])
      if (currentScope.current !== scope || sessionReadRef.current !== requestId || session.id !== id) return
      rememberPath(session.id, cwd)
      setLoadedHistory((current) => {
        const existing = current[id]
        if (existing?.revision === session.revision && existing.olderCursor === session.olderCursor) return current
        if (!session.olderCursor) {
          if (!existing) return current
          const next = { ...current }
          delete next[id]
          return next
        }
        return { ...current, [id]: { messages: [], olderCursor: session.olderCursor, revision: session.revision } }
      })
      setSessions((current) => replaceSession(current, session))
    } catch (error) {
      if (currentScope.current === scope && sessionReadRef.current === requestId) onError(error)
    }
  }, [cwd, onError, provider, rememberPath, scope])

  const loadOlderHistory = useCallback(async () => {
    if (!active || !cwd) return
    const history = loadedHistory[active.id]
    if (!history?.olderCursor || history.loading) return
    const requestId = sessionReadRef.current
    const cursor = history.olderCursor
    setLoadedHistory((current) => current[active.id]?.olderCursor === cursor
      ? { ...current, [active.id]: { ...current[active.id], loading: true } }
      : current)
    try {
      const page = await request<CodingHistoryPage>('coding:read', [cwd, active.id, cursor])
      if (currentScope.current !== scope || sessionReadRef.current !== requestId || page.id !== active.id) return
      setLoadedHistory((current) => {
        const latest = current[active.id]
        if (!latest || latest.olderCursor !== cursor || latest.revision !== active.revision) return current
        return { ...current, [active.id]: {
          messages: [...page.messages, ...latest.messages],
          olderCursor: page.olderCursor,
          revision: latest.revision,
        } }
      })
    } catch (error) {
      if (currentScope.current === scope && sessionReadRef.current === requestId) {
        setLoadedHistory((current) => current[active.id]
          ? { ...current, [active.id]: { ...current[active.id], loading: false } }
          : current)
        onError(error)
      }
    }
  }, [active, cwd, loadedHistory, onError, scope])

  useEffect(() => { void refreshAvailability() }, [refreshAvailability])
  useEffect(() => {
    if (registryMode || !enabled || !availabilityReady || selected === 'omp' || availability[selected].available) return
    onError(new Error(copy[selected] + ': ' + copy.unavailable))
    onSelect('omp')
  }, [availability, availabilityReady, copy, enabled, onError, onSelect, registryMode, selected])
  useEffect(() => {
    const tauri = tauriDesktop()
    if (!enabled || !tauri) return
    let disposed = false
    let unlisten: (() => void) | undefined
    const receive = (payload: DesktopEvent) => {
      if (disposed) return
      if (payload.event === 'coding:delta' && isCodingDelta(payload.payload)) {
        let catchUp = false
        setSessions((current) => {
          const delta = payload.payload as CodingDelta
          const result = applyCodingDelta(current, delta)
          catchUp = result.needsRefresh
          return result.sessions
        })
        setLoadedHistory((current) => {
          const delta = payload.payload as CodingDelta
          if (!current[delta.id] || current[delta.id].revision === delta.revision) return current
          const next = { ...current }
          delete next[delta.id]
          return next
        })
        if (catchUp && activeIdRef.current === (payload.payload as CodingDelta).id) {
          queueMicrotask(() => { if (!disposed) void readSession((payload.payload as CodingDelta).id) })
        }
        return
      }
      if (payload.event === 'coding:activity' && isCodingActivityDelta(payload.payload)) {
        const delta = payload.payload
        setSessions((current) => {
          const index = current.findIndex((session) => session.id === delta.id)
          if (index < 0) return current
          const session = current[index]
          if (session.provider !== delta.provider || !sameProject(session.cwd, delta.cwd)
            || delta.revision <= session.revision
            || delta.messageIndex < 0 || delta.messageIndex >= session.messages.length) return current
          const message = session.messages[delta.messageIndex]
          if (message.role !== 'assistant') return current
          const activities = applyCodingActivityUpdates(message.activities ?? [], delta.updates)
          if (activities === message.activities) return current
          const messages = [...session.messages]
          messages[delta.messageIndex] = { ...message, activities }
          const sessions = [...current]
          sessions[index] = { ...session, revision: delta.revision, messages }
          return sessions
        })
        return
      }
      if (payload.event !== 'coding:changed' || !isCodingSession(payload.payload)) return
      const session: CodingHistoryPage = payload.payload
      setLoadedHistory((current) => {
        if (session.olderCursor && session.status !== 'running'
          && (!current[session.id] || current[session.id].revision < session.revision)) {
          return { ...current, [session.id]: { messages: [], olderCursor: session.olderCursor, revision: session.revision } }
        }
        if (!current[session.id] || current[session.id].revision === session.revision) return current
        const next = { ...current }
        delete next[session.id]
        return next
      })
      const pending = pendingTurnRef.current
      if (pending && matchesPendingTurn(session, pending)) {
        rememberPath(session.id, pending.cwd)
        if (currentScope.current === JSON.stringify([pending.provider, pending.cwd])) {
          setActiveId(session.id)
          setPendingTurn(undefined)
        }
        pendingTurnRef.current = undefined
      }
      setSessions((current) => replaceSession(current, session))
    }
    void tauri.event.listen<DesktopEvent>('coding-event', ({ payload }) => {
      if (payload.event === 'coding:batch' && Array.isArray(payload.payload)) {
        for (const event of payload.payload) receive(event)
      } else receive(payload)
    }).then((dispose) => { if (disposed) dispose(); else unlisten = dispose }).catch(onError)
    return () => { disposed = true; unlisten?.() }
  }, [enabled, onError, readSession, rememberPath])
  useEffect(() => {
    sessionReadRef.current += 1
    setActiveId(null)
    setRequestError('')
    setPendingTurn(undefined)
    pendingTurnRef.current = undefined
    setLoadedHistory({})
  }, [scope])
  useEffect(() => {
    followMessages.current = true
    sessionReadRef.current += 1
    setLoadedHistory((current) => {
      if (!Object.values(current).some(({ loading }) => loading)) return current
      return Object.fromEntries(Object.entries(current).map(([id, history]) => [id, { ...history, loading: false }]))
    })
  }, [activeId])
  useEffect(() => {
    const messages = messagesRef.current
    if (messages && followMessages.current) messages.scrollTop = messages.scrollHeight
  }, [active?.id, active?.revision])

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!cwd || !provider || !(onSendToTerminal ? prompt.trim() || selectedSkills.length : prompt.trim())) return
    if (onSendToTerminal) {
      if (terminalSubmitting.current) return
      terminalSubmitting.current = true
      setTerminalSending(true)
      setRequestError('')
      try {
        await onSendToTerminal(withSelectedSkills(prompt, selectedSkills, locale))
        if (currentScope.current === scope && promptRef.current?.value === prompt) {
          setPrompt((current) => current === prompt ? '' : current)
          setSelectedSkills((current) => current === selectedSkills ? [] : current)
        }
      } catch (error) {
        if (currentScope.current === scope) setRequestError(errorMessage(error))
        else onError(error)
      } finally {
        terminalSubmitting.current = false
        setTerminalSending(false)
      }
      return
    }
    if (submitting.current || rpcRunning) return
    submitting.current = true
    const submitted: PendingTurn = { cwd, provider, sessionId: active?.id, prompt: prompt.trim() }
    if (active) setLoadedHistory((current) => {
      if (!current[active.id]) return current
      const next = { ...current }
      delete next[active.id]
      return next
    })
    pendingTurnRef.current = submitted
    setPendingTurn(submitted)
    setLoading(true)
    setRequestError('')
    try {
      const session = await request<CodingSession>('coding:send', [{ cwd, provider, sessionId: active?.id, prompt: prompt.trim() }])
      rememberPath(session.id, cwd)
      if (currentScope.current === scope) {
        followMessages.current = true
        setPrompt((current) => current === prompt ? '' : current)
        setActiveId(session.id)
        setPendingTurn(undefined)
      }
      pendingTurnRef.current = undefined
      setSessions((current) => replaceSession(current, session))
    } catch (error) {
      pendingTurnRef.current = undefined
      if (currentScope.current === scope) {
        setPendingTurn(undefined)
        setRequestError(errorMessage(error))
      }
      else onError(error)
    } finally {
      submitting.current = false
      setLoading(false)
    }
  }
  const cancel = async () => {
    if (!active || active.status !== 'running') return
    try { await request<boolean>('coding:cancel', [active.id]) } catch (error) { setRequestError(errorMessage(error)) }
  }

  const pickerOptions = registryMode
    ? cliPlugins.filter((plugin) => plugin.id !== 'pi' && plugin.installed && plugin.enabled && plugin.compatible)
      .map((plugin) => ({ value: plugin.id, label: plugin.name, disabled: !plugin.ready, hint: plugin.ready ? undefined : copy.unavailable }))
    : (['omp', 'claude', 'codex'] as const).map((choice) => {
      const unavailable = choice !== 'omp' && !availability[choice].available
      return { value: choice, label: copy[choice], disabled: unavailable, hint: unavailable ? copy.unavailable : undefined }
    })
  const picker = enabled && registryMode && pickerOptions.length === 0
    ? <button type="button" className="button button--compact" data-testid="manage-coding-plugins" onClick={onManageCliPlugins}>{pluginCopy.manage}</button>
    : enabled ? <div data-testid="coding-runtime-select" className="coding-runtime-picker">
    <MenuSelect
      compact
      label={copy.aria}
      value={selected}
      valueLabel={registeredPlugin?.name ?? (registryMode ? pluginCopy.choose : copy[selected])}
      groups={[{
        key: 'runtime',
        options: pickerOptions,
      }]}
      onOpen={() => {
        onPrepareTerminal?.()
        void refreshAvailability()
        void Promise.resolve(onRefreshCliPlugins?.()).catch(onError)
      }}
      onChange={(value) => {
        const choice = value as CodingChoice
        onSelect(choice)
        onLaunch?.(choice)
      }}
    />
  </div> : null

  if (registryMode && registeredPlugins.length === 0) {
    return <div className="coding-cli-panel__empty"><p>{pluginCopy.empty}</p>{picker}</div>
  }
  if (registryMode && !registeredPlugin) return <div className="coding-cli-panel__empty">{picker}</div>

  const timedOut = active?.error === CLAUDE_TURN_TIMEOUT_MESSAGE
  const history = active ? loadedHistory[active.id] : undefined
  const displayedMessages = active ? interleaveSteeredInputs([...(history?.messages ?? []), ...active.messages]) : []

  return <>
    {renderOmp(provider ? null : picker, !provider)}
    {provider ? <section className="coding-cli-panel" aria-label={providerName}>
      <div className="coding-cli-panel__body">
        {(active && !timedOut) || pendingTurn ? <header className="coding-cli-panel__header">
          {active && !timedOut ? <span role="status" className={'coding-cli-panel__status is-' + active.status}>{active.status === 'running' ? active.progress ? progressLabels[active.progress] : workingText : copy[active.status]}</span>
            : pendingTurn ? <span role="status" className="coding-cli-panel__status is-running">{sendingText}</span> : null}
        </header> : null}
        <div className="coding-cli-panel__messages" ref={messagesRef} aria-live="polite" onScroll={(event) => {
          const messages = event.currentTarget
          followMessages.current = messages.scrollHeight - messages.clientHeight - messages.scrollTop < 48
        }}>
          {history?.olderCursor ? <button type="button" className="button button--compact" disabled={history.loading} onClick={() => void loadOlderHistory()}>
            {history.loading ? locale === 'zh-CN' ? '正在加载…' : 'Loading…' : locale === 'zh-CN' ? '加载更早内容' : 'Load earlier output'}
          </button> : null}
          {displayedMessages.map((message, index) => <article key={active!.id + ':' + index} className={'coding-cli-message is-' + message.role + (message.role === 'assistant' && active!.status === 'running' && index === displayedMessages.length - 1 ? ' is-streaming' : '')}>
            <strong>{message.role === 'user' ? 'You' : pluginName(selected)}</strong>
            {message.images?.map((image, imageIndex) =>
              <img key={imageIndex} loading="lazy" alt={`Attachment ${imageIndex + 1}`}
                style={{ maxWidth: '100%', maxHeight: 320 }} src={`data:${image.mimeType};base64,${image.data}`} />)}
            {message.role === 'assistant'
              ? <AssistantReply message={message} streaming={active!.status === 'running' && index === displayedMessages.length - 1} />
              : <p>{message.text}</p>}
          </article>)}
          {!active && pendingTurn ? <>
            <article className="coding-cli-message is-user is-pending"><strong>You</strong><p>{pendingTurn.prompt}</p></article>
            <article className="coding-cli-message is-assistant is-streaming"><strong>{pluginName(pendingTurn.provider)}</strong><p /></article>
          </> : null}
          {active?.error && !timedOut ? <p className="coding-cli-panel__error" role="alert">{active.error}</p> : null}
        </div>
      </div>
      <form className="coding-cli-composer" onSubmit={submit}>
        <ComposerNotice errorClass="coding-cli-panel__error" hintClass="coding-cli-composer__hint"
          errors={[requestError]} hints={[!cwd && copy.noProject]} />
        {onSendToTerminal && skillPicker.open ? <SlashSkillPicker skills={skillPicker.filtered} selected={skillPicker.selected} locale={locale} onChoose={skillPicker.choose} /> : null}
        <textarea ref={promptRef} value={prompt} onChange={(event) => {
          setPrompt(event.target.value)
          if (onSendToTerminal) skillPicker.update(event.target.value, event.target.selectionStart, (event.nativeEvent as InputEvent).isComposing)
        }} onClick={(event) => { if (onSendToTerminal) skillPicker.update(prompt, event.currentTarget.selectionStart) }}
          onCompositionStart={() => { if (onSendToTerminal) skillPicker.update(prompt, promptRef.current?.selectionStart ?? prompt.length, true) }}
          onCompositionEnd={(event) => { if (onSendToTerminal) skillPicker.update(event.currentTarget.value, event.currentTarget.selectionStart) }}
          placeholder={onSendToTerminal ? t('composer.placeholder.agentTerminal', { agent: terminalTarget ?? providerName }) : copy.placeholder} disabled={!cwd} rows={3} onKeyDown={(event) => {
          if (onSendToTerminal && skillPicker.onKeyDown(event)) return
          if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey
            || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
          event.preventDefault()
          if (!event.repeat) event.currentTarget.form?.requestSubmit()
        }} />
        {onSendToTerminal ? <SelectedSkillChips skills={selectedSkills} locale={locale} onRemove={(index) => setSelectedSkills((current) => current.filter((_, itemIndex) => itemIndex !== index))} /> : null}
        <div className="composer__footer">
          <div className="composer__controls">
            <IconButton label={copy.newSession} disabled={!cwd || sending || rpcRunning} onClick={() => {
              setActiveId(null)
              setPrompt('')
              setSelectedSkills([])
              setRequestError('')
              onLaunch?.(provider, true)
            }}>
              <Plus size={17} />
            </IconButton>
            {picker}
            {botPicker}
          </div>
          {rpcRunning ? <button type="button" className="button button--danger" onClick={() => void cancel()}>{copy.stop}</button> : <button type="submit" className="button button--primary" disabled={!cwd || !(onSendToTerminal ? prompt.trim() || selectedSkills.length : prompt.trim()) || sending}>{sending ? sendingText : copy.send}</button>}
        </div>
      </form>
    </section> : null}
  </>
}
