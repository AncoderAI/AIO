import { Square, Send } from 'lucide-react'
import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react'
import type { BotChoice } from './BotSelector'
import { MarkdownText } from './MarkdownText'
import { IconButton } from './ui'
import { errorMessage } from '@/lib/errors'
import { useI18n } from '@/lib/i18n'
import { useStableCallback } from '@/hooks/useStableCallback'
import type { HeadlessJob, HeadlessSession, HeadlessTask, MessageEnterAction } from '@/types/api'
import './HeadlessBotWorkspace.css'

interface HeadlessBotMessage {
  role: 'user' | 'assistant'
  text: string
}

interface HeadlessBotScope {
  draft: string
  messages: HeadlessBotMessage[]
  resume?: string
  job?: HeadlessJob
  processing?: boolean
  error?: string
  queued?: string[]
  queuePaused?: boolean
}

type ScopeMap = Record<string, HeadlessBotScope>

function scopeKey(projectId: string | undefined, cwd: string | undefined, choice: BotChoice, role: 'bot' | 'ordinary'): string | undefined {
  return projectId && cwd && choice !== 'none' ? `${projectId}\0${cwd}\0${choice}\0${role}` : undefined
}

function updateAssistant(messages: HeadlessBotMessage[], text: string): HeadlessBotMessage[] {
  const next = [...messages]
  const last = next.at(-1)
  if (last?.role === 'assistant') next[next.length - 1] = { role: 'assistant', text }
  else next.push({ role: 'assistant', text })
  return next
}

export interface HeadlessBotWorkspaceHandle {
  cancel(): Promise<boolean>
}

const PROVIDER_NAMES = { omp: 'OMP', claude: 'Claude Code', codex: 'Codex' } as const

export const HeadlessBotWorkspace = forwardRef<HeadlessBotWorkspaceHandle, {
  projectId?: string
  cwd?: string
  choice: BotChoice
  role?: 'bot' | 'ordinary'
  botPicker?: ReactNode
  available?: boolean
  messageEnterAction?: MessageEnterAction | 'send' | 'newline'
  visible?: boolean
  showEmpty?: boolean
  initialSession?: HeadlessSession
  onResumeChange?(resume: string): void
  onRunningChange?(running: boolean): void
}>(function HeadlessBotWorkspace({
  projectId,
  cwd,
  choice,
  role = 'ordinary',
  botPicker,
  available = true,
  messageEnterAction = 'send',
  visible = true,
  showEmpty = true,
  initialSession,
  onResumeChange,
  onRunningChange,
}, forwardedRef) {
  const { locale, t } = useI18n()
  const key = scopeKey(projectId, cwd, choice, role)
  const [scopes, setScopes] = useState<ScopeMap>(() => key && initialSession
    ? { [key]: { draft: '', messages: initialSession.messages, resume: initialSession.resume } }
    : {})
  const tasks = useRef(new Map<string, HeadlessTask>())
  const inFlight = useRef(new Set<string>())
  const pendingCancels = useRef(new Map<string, { promise: Promise<boolean>; resolve(value: boolean): void }>())
  const runningChangeRef = useRef(onRunningChange)
  runningChangeRef.current = onRunningChange
  const scope = key ? scopes[key] ?? { draft: '', messages: [] } : undefined
  const running = scope?.job?.status === 'running'
  const busy = Boolean(scope?.processing)
  const providerName = choice === 'none' ? '' : role === 'bot' ? t(`bot.option.${choice}`) : PROVIDER_NAMES[choice]
  const ordinaryCopy = locale === 'zh-CN' ? {
    aria: '无头编程工作区', select: '选择编程智能体。', empty: `向 ${providerName} 发送任务。`, noProject: '请先打开项目。',
    unavailable: `${providerName} 当前不可用。`, placeholder: `向 ${providerName} 提问…`, failed: '无头任务失败。',
  } : {
    aria: 'Headless coding workspace', select: 'Select a coding agent.', empty: `Send a task to ${providerName}.`, noProject: 'Open a project first.',
    unavailable: `${providerName} is unavailable.`, placeholder: `Ask ${providerName}…`, failed: 'The headless task failed.',
  }
  const hasDraft = Boolean(scope?.draft.trim())
  const queuedCount = scope?.queued?.length ?? 0
  const canContinue = !initialSession || Boolean(scope?.resume)
  const canSubmit = Boolean(key && available && canContinue && window.prime?.headless?.run && (hasDraft || (!busy && scope?.queuePaused && queuedCount)))

  const patch = (target: string, change: (current: HeadlessBotScope) => HeadlessBotScope) => {
    setScopes((current) => ({ ...current, [target]: change(current[target] ?? { draft: '', messages: [] }) }))
  }

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (!key || !canSubmit) return
    patch(key, (current) => {
      const prompt = current.draft.trim()
      if (!prompt) return { ...current, queuePaused: false }
      const queued = current.queued ?? []
      return {
        ...current,
        draft: '',
        queued: current.error ? [prompt, ...queued] : [...queued, prompt],
        queuePaused: false,
      }
    })
  }

  const startTurn = useStableCallback(async (prompt: string) => {
    if (!key || !projectId || !cwd || choice === 'none' || inFlight.current.has(key)) return
    inFlight.current.add(key)
    let admitted = false
    patch(key, (current) => ({
      ...current,
      queued: current.queued?.slice(1),
      job: undefined,
      processing: true,
      error: undefined,
      messages: [...current.messages, { role: 'user', text: prompt }, { role: 'assistant', text: '' }],
    }))
    try {
      const run = window.prime?.headless?.run
      if (!run) throw new Error(role === 'bot' ? t('headlessBot.unavailable', { bot: providerName }) : ordinaryCopy.unavailable)
      const task = await run({
        pluginId: choice,
        projectId,
        cwd,
        prompt,
        resume: scope?.resume,
        ...(role === 'bot' ? { role: 'bot' as const } : {}),
      }, (job) => {
        if (job.status !== 'running') return
        patch(key, (current) => ({
          ...current,
          job,
          resume: job.resume ?? current.resume,
          messages: updateAssistant(current.messages, job.text),
        }))
      })
      admitted = true
      tasks.current.set(key, task)
      const pendingCancel = pendingCancels.current.get(key)
      if (pendingCancel) {
        void task.cancel().then(pendingCancel.resolve, () => pendingCancel.resolve(false)).finally(() => pendingCancels.current.delete(key))
      }
      const final = await task.result
      patch(key, (current) => ({
        ...current,
        job: final,
        processing: false,
        queuePaused: current.queuePaused || final.status !== 'completed',
        resume: final.resume ?? current.resume,
        error: final.status === 'failed' ? final.error ?? (role === 'bot' ? t('headlessBot.failed') : ordinaryCopy.failed) : undefined,
        messages: updateAssistant(current.messages, final.text),
      }))
    } catch (error) {
      pendingCancels.current.get(key)?.resolve(false)
      pendingCancels.current.delete(key)
      patch(key, (current) => ({
        ...current,
        draft: admitted ? current.draft : current.draft ? `${prompt}\n${current.draft}` : prompt,
        messages: admitted ? current.messages : current.messages.slice(0, -2),
        error: errorMessage(error),
        job: undefined,
        processing: false,
        queuePaused: true,
      }))
    } finally {
      tasks.current.delete(key)
      inFlight.current.delete(key)
    }
  })

  const nextPrompt = scope?.queued?.[0]
  useEffect(() => {
    if (available && !busy && !scope?.queuePaused && nextPrompt) void startTurn(nextPrompt)
  }, [available, busy, key, nextPrompt, scope?.queuePaused, startTurn])

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey
      || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || messageEnterAction === 'newline') return
    event.preventDefault()
    if (!event.repeat) event.currentTarget.form?.requestSubmit()
  }

  const cancel = useStableCallback(async (): Promise<boolean> => {
    if (!key) return false
    const task = tasks.current.get(key)
    if (task || inFlight.current.has(key)) patch(key, (current) => ({ ...current, queuePaused: true }))
    if (!task && inFlight.current.has(key)) {
      const existing = pendingCancels.current.get(key)
      if (existing) return existing.promise
      let resolve!: (value: boolean) => void
      const promise = new Promise<boolean>((done) => { resolve = done })
      pendingCancels.current.set(key, { promise, resolve })
      return promise
    }
    if (!task) return false
    try { return await task.cancel() }
    catch (error) { patch(key, (current) => ({ ...current, error: errorMessage(error) })); return false }
  })

  useImperativeHandle(forwardedRef, () => ({ cancel }), [cancel])
  useEffect(() => { runningChangeRef.current?.(busy) }, [busy])
  const reportResume = useStableCallback((resume: string) => onResumeChange?.(resume))
  const resume = scope?.resume
  useEffect(() => { if (resume) reportResume(resume) }, [resume, reportResume])

  const displayedMessages = useMemo(() => scope?.messages ?? [], [scope?.messages])
  if (!visible) return <section className="headless-bot-workspace" data-testid="headless-bot-workspace" data-choice={choice} data-role={role} hidden />
  const selectCopy = role === 'bot' ? t('headlessBot.select') : ordinaryCopy.select
  return <section className="headless-bot-workspace" data-testid="headless-bot-workspace" data-choice={choice} data-role={role} aria-label={role === 'bot' ? t('headlessBot.aria') : ordinaryCopy.aria}>
    <div className="headless-bot-workspace__messages scroll-area" aria-live="polite">
      {displayedMessages.map((message, index) => <article className={`headless-bot-message is-${message.role}`} key={`${message.role}:${index}`}>
        <strong>{message.role === 'user' ? t('headlessBot.you') : providerName}</strong>
        {message.role === 'assistant' ? <MarkdownText text={message.text} streaming={running && index === displayedMessages.length - 1} /> : <p>{message.text}</p>}
      </article>)}
      {showEmpty && !displayedMessages.length && (choice !== 'omp' || role === 'bot') ? <p className="headless-bot-workspace__empty">{choice === 'none' ? selectCopy : role === 'bot' ? t('headlessBot.empty', { bot: providerName }) : ordinaryCopy.empty}</p> : null}
    </div>
    <form className="headless-bot-workspace__composer" onSubmit={submit}>
      {scope?.error ? <p className="headless-bot-workspace__error" role="alert">{scope.error}</p> : null}
      {!projectId || !cwd ? <p className="headless-bot-workspace__hint">{role === 'bot' ? t('headlessBot.noProject') : ordinaryCopy.noProject}</p> : null}
      {!available && choice !== 'none' ? <p className="headless-bot-workspace__hint">{role === 'bot' ? t('headlessBot.unavailable', { bot: providerName }) : ordinaryCopy.unavailable}</p> : null}
      {!canContinue ? <p className="headless-bot-workspace__hint">{locale === 'zh-CN' ? '此会话未保存续接点。' : 'This session has no saved continuation point.'}</p> : null}
      <textarea
        data-testid="headless-bot-input"
        value={scope?.draft ?? ''}
        rows={3}
        disabled={!key || !available || !canContinue}
        placeholder={choice === 'none' ? selectCopy : role === 'bot' ? t('headlessBot.placeholder', { bot: providerName }) : ordinaryCopy.placeholder}
        onChange={(event) => { if (key) patch(key, (current) => ({ ...current, draft: event.target.value })) }}
        onKeyDown={onKeyDown}
      />
      <footer>
        <div>{botPicker}{queuedCount ? <span className="headless-bot-workspace__queued" aria-live="polite">{t('composer.queue.title')} · {queuedCount}</span> : null}</div>
        {busy && !hasDraft ? <IconButton label={t('headlessBot.stop')} className="headless-bot-workspace__stop" data-testid="headless-bot-cancel" onClick={() => void cancel()}><Square size={14} /></IconButton>
          : <button type="submit" className="icon-button" aria-label={t('headlessBot.send')} disabled={!canSubmit}><Send size={14} /></button>}
      </footer>
    </form>
  </section>
})
