import { Square, Send, X } from 'lucide-react'
import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type FormEvent, type KeyboardEvent, type ReactNode } from 'react'
import type { BotChoice } from './BotSelector'
import { IconButton } from './ui'
import { CLAUDE_TURN_TIMEOUT_MESSAGE, errorMessage } from '@/lib/errors'
import type { FilePreviewLink } from '@/lib/file-preview-link'
import { pasteIntoTextarea, preserveSelectionForRightClickPaste } from '@/lib/right-click-paste'
import { useI18n } from '@/lib/i18n'
import { useStableCallback } from '@/hooks/useStableCallback'
import { isComposerImage, MAX_COMPOSER_FILE_COUNT, MAX_COMPOSER_IMAGE_SOURCE_BYTES, readPromptImage } from '@/hooks/useComposerImages'
import type { HeadlessJob, HeadlessSession, HeadlessStartOptions, HeadlessTask, MessageEnterAction } from '@/types/api'
import type { CodingActivity } from '@/types/coding'
import { AssistantReply } from './CodingActivityList'
import { HeadlessMessageActions } from './HeadlessMessageActions'
import './HeadlessBotWorkspace.css'

interface HeadlessBotMessage {
  role: 'user' | 'assistant'
  text: string
  images?: DraftImage[]
  activities?: CodingActivity[]
  timestamp?: number
  durationMs?: number
}

interface DraftImage {
  id: string
  file: File
  name: string
}

function ImagePreview({ image, onRemove }: { image: DraftImage; onRemove?(): void }) {
  const { t } = useI18n()
  const [url, setUrl] = useState('')
  useEffect(() => {
    if (typeof URL.createObjectURL !== 'function') return
    const preview = URL.createObjectURL(image.file)
    setUrl(preview)
    return () => URL.revokeObjectURL(preview)
  }, [image.file])
  return <span className="headless-image-preview" title={image.name}>
    {url ? <img src={url} alt={image.name} /> : <span>{image.name}</span>}
    {onRemove ? <IconButton size="small" label={t('composer.attachments.removeNamed', { name: image.name })} onClick={onRemove}><X size={12} /></IconButton> : null}
  </span>
}

interface QueuedMessage {
  id: number
  text: string
  images?: DraftImage[]
  awaitingWorkspace?: boolean
  submittedAt?: number
}

interface HeadlessBotScope {
  draft: string
  images?: DraftImage[]
  messages: HeadlessBotMessage[]
  resume?: string
  job?: HeadlessJob
  processing?: boolean
  error?: string
  queued?: QueuedMessage[]
  queuePaused?: boolean
  supplementing?: number
  supplementError?: string
}

type ScopeMap = Record<string, HeadlessBotScope>

function scopeKey(projectId: string | undefined, cwd: string | undefined, choice: BotChoice | 'grok-build', role: 'bot' | 'ordinary'): string | undefined {
  return projectId && cwd && choice !== 'none' ? `${projectId}\0${cwd}\0${choice}\0${role}` : undefined
}

function updateAssistant(messages: HeadlessBotMessage[], job: HeadlessJob): HeadlessBotMessage[] {
  const next = [...messages]
  const last = next.at(-1)
  const activities = job.activities ?? job.tools?.map((tool): CodingActivity => {
    const status = tool.status === 'running' && job.status !== 'running' ? 'interrupted' : tool.status
    return /^(bash|powershell|shell)$/i.test(tool.name)
      ? { id: tool.id, kind: 'command', command: tool.name, output: '', status, textOffset: tool.textOffset }
      : { ...tool, kind: 'tool', status }
  })
  const value: HeadlessBotMessage = {
    role: 'assistant', text: job.text,
    activities: activities ?? (last?.role === 'assistant' ? last.activities : undefined),
    timestamp: job.completedAt,
    durationMs: job.startedAt !== undefined && job.completedAt !== undefined ? Math.max(0, job.completedAt - job.startedAt) : undefined,
  }
  if (last?.role === 'assistant') next[next.length - 1] = value
  else next.push(value)
  return next
}

export interface HeadlessBotWorkspaceHandle {
  cancel(): Promise<boolean>
}

const PROVIDER_NAMES = { omp: 'OMP', claude: 'Claude Code', codex: 'Codex', 'grok-build': 'Grok Build' } as const

export const HeadlessBotWorkspace = forwardRef<HeadlessBotWorkspaceHandle, {
  tabId?: string
  preparing?: boolean
  preparationError?: string
  projectId?: string
  cwd?: string
  choice: BotChoice | 'grok-build'
  role?: 'bot' | 'ordinary'
  botPicker?: ReactNode
  available?: boolean
  messageEnterAction?: MessageEnterAction | 'send' | 'newline'
  visible?: boolean
  showEmpty?: boolean
  initialSession?: HeadlessSession
  onResumeChange?(resume: string): void
  onRunningChange?(running: boolean): void
  onDraftContentChange?(hasContent: boolean): void
  onMessageAccepted?(): void
  onOpenFileLink?(cwd: string, file: FilePreviewLink): void
}>(function HeadlessBotWorkspace({
  tabId,
  preparing = false,
  preparationError,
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
  onDraftContentChange,
  onMessageAccepted,
  onOpenFileLink,
}, forwardedRef) {
  const { locale, t } = useI18n()
  const openFileLink = useMemo(() => cwd && onOpenFileLink
    ? (file: FilePreviewLink) => onOpenFileLink(cwd, file)
    : undefined, [cwd, onOpenFileLink])
  const key = tabId ?? scopeKey(projectId, cwd, choice, role)
  const [editing, setEditing] = useState<{ key: string; index: number; text: string }>()
  const [actionError, setActionError] = useState<{ key: string; message: string }>()
  const [scopes, setScopes] = useState<ScopeMap>(() => key && initialSession
    ? { [key]: { draft: '', messages: initialSession.messages, resume: initialSession.resume } }
    : {})
  const tasks = useRef(new Map<string, HeadlessTask>())
  const inFlight = useRef(new Set<string>())
  const pendingCancels = useRef(new Map<string, { promise: Promise<boolean>; resolve(value: boolean): void }>())
  const queueSequence = useRef(0)
  const composing = useRef(false)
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
  const hasDraft = Boolean(scope?.draft.trim() || scope?.images?.length)
  const queuedCount = scope?.queued?.length ?? 0
  const canContinue = !initialSession || Boolean(scope?.resume)
  const canSend = Boolean(key && !preparationError && available && canContinue && window.prime?.headless?.run)
  const canDispatch = Boolean(canSend && !preparing && projectId && cwd)
  const canSubmit = canSend && (hasDraft || Boolean(!busy && scope?.queuePaused && queuedCount))

  const patch = (target: string, change: (current: HeadlessBotScope) => HeadlessBotScope) => {
    setScopes((current) => ({ ...current, [target]: change(current[target] ?? { draft: '', messages: [] }) }))
  }

  const pasteImages = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!key || !canSend) return
    const itemFiles = Array.from(event.clipboardData.items ?? []).flatMap((item) => {
      const file = item.kind === 'file' ? item.getAsFile() : null
      return file ? [file] : []
    })
    const files = (itemFiles.length ? itemFiles : Array.from(event.clipboardData.files ?? [])).filter((file) => /^image\//i.test(file.type))
    if (!files.length) return
    if (!event.clipboardData.getData('text/plain')) event.preventDefault()
    const incoming = files.map((file, index) => ({
      id: crypto.randomUUID(), file, name: file.name || t('composer.images.fallbackImageName', { index: index + 1 }),
    }))
    const nextImages = [...(scope?.images ?? []), ...incoming]
    if (incoming.every(({ file }) => isComposerImage(file)) && nextImages.length <= MAX_COMPOSER_FILE_COUNT
      && nextImages.reduce((size, image) => size + image.file.size, 0) <= MAX_COMPOSER_IMAGE_SOURCE_BYTES) {
      onDraftContentChange?.(true)
    }
    patch(key, (current) => {
      const images = [...(current.images ?? []), ...incoming]
      const unsupported = incoming.find(({ file }) => !isComposerImage(file))
      if (unsupported) return { ...current, error: t('composer.attachment.unsupportedSingle', { name: unsupported.name }) }
      if (images.length > MAX_COMPOSER_FILE_COUNT) return { ...current, error: t('composer.images.tooManyFiles', { max: MAX_COMPOSER_FILE_COUNT }) }
      if (images.reduce((size, image) => size + image.file.size, 0) > MAX_COMPOSER_IMAGE_SOURCE_BYTES) {
        return { ...current, error: t('composer.images.tooLarge') }
      }
      return { ...current, images, error: undefined }
    })
  }

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (!key || !canSubmit) return
    const id = ++queueSequence.current
    if (hasDraft) {
      onMessageAccepted?.()
      if (canDispatch && !busy && !queuedCount && !inFlight.current.has(key) && scope) {
        const text = scope.draft.trim() || t('composer.images.describe')
        void startTurn({ id, text, images: scope.images }, true)
        return
      }
    }
    const submittedAt = Date.now()
    patch(key, (current) => {
      const images = current.images
      const text = current.draft.trim() || (images?.length ? t('composer.images.describe') : '')
      if (!text) return { ...current, queuePaused: false }
      const queued = current.queued ?? []
      const message = { id, text, images, awaitingWorkspace: preparing, submittedAt }
      return {
        ...current,
        draft: '',
        images: undefined,
        queued: !preparing && current.error && !images?.length ? [message, ...queued] : [...queued, message],
        queuePaused: false,
      }
    })
  }

  const startTurn = useStableCallback(async (message: QueuedMessage, fromDraft = false) => {
    const prompt = message.text
    if (!canDispatch || !key || !projectId || !cwd || choice === 'none' || inFlight.current.has(key)) return
    inFlight.current.add(key)
    let admitted = false
    const startedAt = Date.now()
    patch(key, (current) => ({
      ...current,
      ...(fromDraft ? { draft: '', images: undefined, queuePaused: false } : { queued: current.queued?.slice(1) }),
      job: undefined,
      processing: true,
      error: undefined,
      messages: [...current.messages, { role: 'user', text: prompt, images: message.images, timestamp: message.submittedAt ?? startedAt }, { role: 'assistant', text: '' }],
    }))
    try {
      const run = window.prime?.headless?.run
      if (!run) throw new Error(role === 'bot' ? t('headlessBot.unavailable', { bot: providerName }) : ordinaryCopy.unavailable)
      const images = message.images?.length ? await Promise.all(message.images.map(({ file }) => readPromptImage(file))) : []
      const options: HeadlessStartOptions = {
        ...(images.length ? { images } : {}),
        pluginId: choice,
        projectId,
        cwd,
        prompt,
        resume: scope?.resume,
        ...(role === 'bot' ? { role: 'bot' } : {}),
      }
      if (images.length && new TextEncoder().encode(JSON.stringify({ id: Number.MAX_SAFE_INTEGER, channel: 'headless:start', args: [options] })).byteLength >= 2 * 1024 * 1024) {
        throw new Error(t('composer.attachment.tooLarge'))
      }
      const task = await run(options, (job) => {
        if (job.status !== 'running') return
        patch(key, (current) => ({
          ...current,
          job,
          resume: job.resume ?? current.resume,
          messages: updateAssistant(current.messages, job),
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
        messages: updateAssistant(current.messages, { ...final, startedAt: final.startedAt ?? startedAt, completedAt: final.completedAt ?? Date.now() }),
      }))
    } catch (error) {
      pendingCancels.current.get(key)?.resolve(false)
      pendingCancels.current.delete(key)
      patch(key, (current) => ({
        ...current,
        draft: admitted || message.images?.length ? current.draft : current.draft ? `${prompt}\n${current.draft}` : prompt,
        queued: !admitted && message.images?.length ? [message, ...(current.queued ?? [])] : current.queued,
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

  const nextMessage = scope?.queued?.[0]
  useEffect(() => {
    if (canDispatch && !busy && !scope?.queuePaused && scope?.supplementing === undefined && nextMessage) void startTurn(nextMessage)
  }, [canDispatch, busy, key, nextMessage, scope?.queuePaused, scope?.supplementing, startTurn])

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

  const supportsSupplement = choice === 'omp' || choice === 'codex' || choice === 'claude'
  const sendNow = async (message: QueuedMessage) => {
    if (!key || !canDispatch || scope?.supplementing !== undefined) return
    const promote = (current: HeadlessBotScope): HeadlessBotScope => {
      const queued = current.queued ?? []
      if (!queued.some(({ id }) => id === message.id)) return current
      return {
        ...current,
        queued: [message, ...queued.filter(({ id }) => id !== message.id)],
        queuePaused: false,
        supplementError: undefined,
      }
    }
    const task = busy && supportsSupplement && !message.awaitingWorkspace && !message.images?.length ? tasks.current.get(key) : undefined
    const headless = window.prime?.headless
    if (!task || !headless?.steer) {
      patch(key, promote)
      return
    }
    patch(key, (current) => ({ ...current, supplementing: message.id, supplementError: undefined }))
    try {
      const accepted = await headless.steer(task.id, message.text)
      patch(key, (current) => {
        const settled = { ...current, supplementing: undefined }
        if (!accepted) return { ...promote(settled), queuePaused: current.queuePaused }
        const messages = [...current.messages]
        const beforeReply = messages.at(-1)?.role === 'assistant' ? messages.length - 1 : messages.length
        messages.splice(beforeReply, 0, { role: 'user', text: message.text })
        return { ...settled, messages, queued: current.queued?.filter(({ id }) => id !== message.id) }
      })
    } catch (error) {
      patch(key, (current) => ({ ...current, supplementing: undefined, queuePaused: true, supplementError: errorMessage(error) }))
    }
  }

  useImperativeHandle(forwardedRef, () => ({ cancel }), [cancel])
  useEffect(() => { runningChangeRef.current?.(busy) }, [busy])
  const reportResume = useStableCallback((resume: string) => onResumeChange?.(resume))
  const resume = scope?.resume
  useEffect(() => { if (resume) reportResume(resume) }, [resume, reportResume])

  const pendingMessage = !busy && nextMessage?.awaitingWorkspace ? nextMessage : undefined
  const queuedMessages = pendingMessage ? scope?.queued?.slice(1) : scope?.queued
  const displayedMessages = useMemo<HeadlessBotMessage[]>(() => {
    const messages = scope?.messages ?? []
    return pendingMessage
      ? [...messages, { role: 'user', text: pendingMessage.text, images: pendingMessage.images, timestamp: pendingMessage.submittedAt }]
      : messages
  }, [pendingMessage, scope?.messages])
  const messagesRef = useRef<HTMLDivElement>(null)
  const followMessages = useRef(true)
  useLayoutEffect(() => { followMessages.current = true }, [key, visible])
  useLayoutEffect(() => {
    const messages = messagesRef.current
    if (visible && messages && followMessages.current) messages.scrollTop = messages.scrollHeight
  }, [visible, displayedMessages])
  if (!visible) return <section className="headless-bot-workspace" data-testid="headless-bot-workspace" data-choice={choice} data-role={role} hidden />
  const selectCopy = role === 'bot' ? t('headlessBot.select') : ordinaryCopy.select
  const formatTime = (time: number) => new Date(time).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hour12: false })
  const today = new Date().toDateString()
  let previousUserDate: string | undefined
  let previousUserTime: number | undefined
  const formatDuration = (durationMs: number) => {
    const seconds = Math.round(durationMs / 1_000)
    const units = [['hour', Math.floor(seconds / 3600)], ['minute', Math.floor(seconds / 60) % 60], ['second', seconds % 60]] as const
    return units.filter(([unit, value]) => value || (unit === 'second' && seconds === 0))
      .map(([unit, value]) => new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: 'short' }).format(value)).join(' ')
  }
  return <section className="headless-bot-workspace" data-testid="headless-bot-workspace" data-choice={choice} data-role={role} aria-label={role === 'bot' ? t('headlessBot.aria') : ordinaryCopy.aria}>
    <div className="headless-bot-workspace__messages scroll-area" ref={messagesRef} aria-live="polite" onScroll={(event) => {
      const messages = event.currentTarget
      followMessages.current = messages.scrollHeight - messages.clientHeight - messages.scrollTop < 48
    }}>
      {displayedMessages.map((message, index) => {
        const candidateDate = message.timestamp === undefined ? undefined : new Date(message.timestamp)
        const date = candidateDate && Number.isFinite(candidateDate.getTime()) ? candidateDate : undefined
        const time = date?.getTime()
        const isUser = message.role === 'user'
        const isEditing = editing && editing.key === key && editing.index === index ? editing : undefined
        const showDate = isUser && date && (previousUserDate !== date.toDateString()
          || (previousUserTime !== undefined && date.getTime() - previousUserTime >= 30 * 60_000))
        if (isUser && date) { previousUserDate = date.toDateString(); previousUserTime = time }
        const isPending = Boolean(pendingMessage && index === displayedMessages.length - 1)
        const editingAllowed = !isPending && isUser && Boolean(key && canSend && (message.text || message.images?.length))
        return <article className={`headless-bot-message is-${message.role}`} key={`${key}:${message.role}:${index}`}>
        {showDate && date ? <time className="headless-message-date" dateTime={date.toISOString()}>
          {date.toDateString() === today ? t('headlessBot.today') : date.toLocaleDateString(locale, { dateStyle: 'medium' })} {formatTime(date.getTime())}
        </time> : null}
        <strong>{message.role === 'user' ? t('headlessBot.you') : providerName}</strong>
        {message.images?.length ? <div className="headless-image-strip">{message.images.map((image) => <ImagePreview key={image.id} image={image} />)}</div> : null}
        {!isUser && time !== undefined && message.durationMs !== undefined ? <details className="headless-message-duration">
          <summary>{t('transcript.workedFor', { duration: formatDuration(message.durationMs) })}</summary>
          <span>{formatTime(time - message.durationMs)} – {formatTime(time)}</span>
        </details> : null}
        {message.role === 'assistant' ? <AssistantReply message={message} streaming={running && index === displayedMessages.length - 1} onOpenFileLink={openFileLink} /> : <p>{message.text}</p>}
        {isPending && preparing ? <small role="status">{locale === 'zh-CN' ? '正在准备工作目录…' : 'Preparing working directory…'}</small> : null}
        {isPending ? <IconButton size="small" label={t('composer.queue.deleteAria', { text: message.text })} onClick={() => {
          if (key) patch(key, (current) => ({ ...current, queued: current.queued?.filter(({ id }) => id !== pendingMessage?.id) }))
        }}><X size={12} /></IconButton> : (isUser || !busy || index < displayedMessages.length - 1) ? <HeadlessMessageActions
          role={message.role} text={message.text} timestamp={time}
          onError={(error) => { if (key) setActionError({ key, message: errorMessage(error) }) }}
          onEdit={editingAllowed && key ? () => setEditing({ key, index, text: message.text }) : undefined}
        /> : null}
        {isEditing && key ? <form className="headless-message-edit" onSubmit={(event) => {
          event.preventDefault()
          const text = isEditing.text.trim() || (message.images?.length ? t('composer.images.describe') : '')
          if (!text || !canSend) return
          const id = ++queueSequence.current
          patch(key, (current) => ({
            ...current, queuePaused: false, queued: [...(current.queued ?? []), { id, text, images: message.images }],
          }))
          setEditing(undefined)
        }}>
          <textarea aria-label={t('headlessBot.editMessage')} value={isEditing.text} rows={3}
            onChange={(event) => setEditing({ ...isEditing, text: event.target.value })} />
          <footer>
            <button type="button" className="button button--compact" onClick={() => setEditing(undefined)}>{t('common.cancel')}</button>
            <button type="submit" className="button button--compact" disabled={!canSend || (!isEditing.text.trim() && !message.images?.length)}>{t('headlessBot.sendEdited')}</button>
          </footer>
        </form> : null}
      </article>
      })}
      {showEmpty && !displayedMessages.length && (choice !== 'omp' || role === 'bot') ? <p className="headless-bot-workspace__empty">{choice === 'none' ? selectCopy : role === 'bot' ? t('headlessBot.empty', { bot: providerName }) : ordinaryCopy.empty}</p> : null}
    </div>
    {queuedMessages?.length ? <section className="headless-bot-workspace__queue composer-queue" aria-label={t('composer.queue.title')}>
      <div className="composer-queue__header" aria-live="polite">{t('composer.queue.title')} · {queuedMessages.length}</div>
      {scope?.supplementError ? <p className="headless-bot-workspace__error" role="alert">{scope.supplementError}</p> : null}
      <ol className="composer-queue__list scroll-area">
        {queuedMessages.map((message) => <li key={message.id} className="composer-queue__item">
          <span className="composer-queue__text" title={message.text}>{message.text}</span>
          <button type="button" className="button button--compact" disabled={!canDispatch || scope?.supplementing !== undefined}
            aria-label={t('composer.queue.sendNowAria', { text: message.text })}
            title={busy ? t(supportsSupplement && !message.images?.length ? 'headlessBot.supplementHint' : 'headlessBot.sendNextHint') : t('headlessBot.sendNow')}
            onClick={() => void sendNow(message)}>{t('headlessBot.sendNow')}</button>
          {message.awaitingWorkspace || message.images?.length ? <IconButton size="small" label={t('composer.queue.deleteAria', { text: message.text })} onClick={() => {
            if (key) patch(key, (current) => ({ ...current, queued: current.queued?.filter(({ id }) => id !== message.id) }))
          }}><X size={12} /></IconButton> : null}
        </li>)}
      </ol>
    </section> : null}
    <form className="headless-bot-workspace__composer" onSubmit={submit}>
      {actionError?.key === key && actionError ? <p className="headless-bot-workspace__error" role="alert">{actionError.message}</p> : null}
      {scope?.error && scope.error !== CLAUDE_TURN_TIMEOUT_MESSAGE ? <p className="headless-bot-workspace__error" role="alert">{scope.error}</p> : null}
      {preparationError ? <p className="headless-bot-workspace__error" role="alert">{preparationError}</p> : null}
      {!preparing && !preparationError && (!projectId || !cwd) ? <p className="headless-bot-workspace__hint">{role === 'bot' ? t('headlessBot.noProject') : ordinaryCopy.noProject}</p> : null}
      {!available && choice !== 'none' ? <p className="headless-bot-workspace__hint">{role === 'bot' ? t('headlessBot.unavailable', { bot: providerName }) : ordinaryCopy.unavailable}</p> : null}
      {!canContinue ? <p className="headless-bot-workspace__hint">{locale === 'zh-CN' ? '此会话未保存续接点。' : 'This session has no saved continuation point.'}</p> : null}
      {scope?.images?.length ? <div className="headless-image-strip" aria-label={t('composer.attachments.aria')}>
        {scope.images.map((image) => <ImagePreview key={image.id} image={image} onRemove={() => {
          if (!composing.current) onDraftContentChange?.(Boolean(scope.draft.trim() || scope.images?.some((item) => item.id !== image.id)))
          if (key) patch(key, (current) => ({ ...current, images: current.images?.filter(({ id }) => id !== image.id), error: undefined }))
        }} />)}
      </div> : null}
      <textarea
        onPaste={pasteImages}
        onMouseDown={preserveSelectionForRightClickPaste}
        onContextMenu={pasteIntoTextarea}
        data-testid="headless-bot-input"
        value={scope?.draft ?? ''}
        rows={3}
        disabled={!key || !available || !canContinue}
        placeholder={choice === 'none' ? selectCopy : role === 'bot' ? t('headlessBot.placeholder', { bot: providerName }) : ordinaryCopy.placeholder}
        onChange={(event) => {
          const draft = event.target.value
          if (!composing.current && !(event.nativeEvent as InputEvent).isComposing) {
            onDraftContentChange?.(Boolean(draft.trim() || scope?.images?.length))
          }
          if (key) patch(key, (current) => ({ ...current, draft }))
        }}
        onCompositionStart={() => { composing.current = true }}
        onCompositionEnd={(event) => {
          composing.current = false
          onDraftContentChange?.(Boolean(event.currentTarget.value.trim() || scope?.images?.length))
        }}
        onKeyDown={onKeyDown}
      />
      <footer>
        <div>{botPicker}</div>
        {busy && !hasDraft ? <IconButton label={t('headlessBot.stop')} className="headless-bot-workspace__stop" data-testid="headless-bot-cancel" onClick={() => void cancel()}><Square size={14} /></IconButton>
          : <button type="submit" className="icon-button" aria-label={t('headlessBot.send')} disabled={!canSubmit}><Send size={14} /></button>}
      </footer>
    </form>
  </section>
})
