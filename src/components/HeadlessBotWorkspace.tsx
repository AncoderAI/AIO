import { Square, Send } from 'lucide-react'
import { useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react'
import type { BotChoice } from './BotSelector'
import { MarkdownText } from './MarkdownText'
import { errorMessage } from '@/lib/errors'
import { useI18n } from '@/lib/i18n'
import type { HeadlessJob, HeadlessTask } from '@/types/api'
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
  starting?: boolean
  error?: string
}

type ScopeMap = Record<string, HeadlessBotScope>

function scopeKey(projectId: string | undefined, cwd: string | undefined, choice: BotChoice): string | undefined {
  return projectId && cwd && choice !== 'none' ? `${projectId}\0${cwd}\0${choice}` : undefined
}

function updateAssistant(messages: HeadlessBotMessage[], text: string): HeadlessBotMessage[] {
  const next = [...messages]
  const last = next.at(-1)
  if (last?.role === 'assistant') next[next.length - 1] = { role: 'assistant', text }
  else next.push({ role: 'assistant', text })
  return next
}

export function HeadlessBotWorkspace({
  projectId,
  cwd,
  choice,
  botPicker,
  available = true,
  messageEnterAction = 'send',
}: {
  projectId?: string
  cwd?: string
  choice: BotChoice
  botPicker: ReactNode
  available?: boolean
  messageEnterAction?: 'send' | 'newline'
}) {
  const { t } = useI18n()
  const [scopes, setScopes] = useState<ScopeMap>({})
  const tasks = useRef(new Map<string, HeadlessTask>())
  const inFlight = useRef(new Set<string>())
  const key = scopeKey(projectId, cwd, choice)
  const scope = key ? scopes[key] ?? { draft: '', messages: [] } : undefined
  const running = scope?.job?.status === 'running'
  const busy = Boolean(scope?.starting || running)
  const providerName = choice === 'none' ? '' : t(`bot.option.${choice}`)
  const canSubmit = Boolean(key && available && window.prime?.headless?.run && scope?.draft.trim() && !busy)

  const patch = (target: string, change: (current: HeadlessBotScope) => HeadlessBotScope) => {
    setScopes((current) => ({ ...current, [target]: change(current[target] ?? { draft: '', messages: [] }) }))
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!key || !projectId || !cwd || choice === 'none' || !canSubmit || !scope || inFlight.current.has(key)) return
    inFlight.current.add(key)
    const prompt = scope.draft.trim()
    let admitted = false
    patch(key, (current) => ({
      ...current,
      draft: '',
      job: undefined,
      starting: true,
      error: undefined,
      messages: [...current.messages, { role: 'user', text: prompt }, { role: 'assistant', text: '' }],
    }))
    try {
      const run = window.prime?.headless?.run
      if (!run) throw new Error(t('headlessBot.unavailable', { bot: providerName }))
      const task = await run({
        pluginId: choice,
        projectId,
        cwd,
        prompt,
        resume: scope.resume,
        role: 'bot',
      }, (job) => {
        patch(key, (current) => ({
          ...current,
          job,
          resume: job.resume ?? current.resume,
          error: job.status === 'failed' ? job.error ?? t('headlessBot.failed') : undefined,
          messages: updateAssistant(current.messages, job.text),
        }))
      })
      admitted = true
      tasks.current.set(key, task)
      patch(key, (current) => ({ ...current, starting: false }))
      const final = await task.result
      patch(key, (current) => ({
        ...current,
        job: final,
        starting: false,
        resume: final.resume ?? current.resume,
        error: final.status === 'failed' ? final.error ?? t('headlessBot.failed') : undefined,
        messages: updateAssistant(current.messages, final.text),
      }))
    } catch (error) {
      patch(key, (current) => ({
        ...current,
        draft: admitted ? current.draft : current.draft || prompt,
        messages: admitted ? current.messages : current.messages.slice(0, -2),
        error: errorMessage(error),
        job: undefined,
        starting: false,
      }))
    } finally {
      tasks.current.delete(key)
      inFlight.current.delete(key)
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey
      || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || messageEnterAction !== 'send') return
    event.preventDefault()
    if (!event.repeat) event.currentTarget.form?.requestSubmit()
  }

  const cancel = async () => {
    if (!key) return
    const task = tasks.current.get(key)
    if (!task) return
    try { await task.cancel() }
    catch (error) { patch(key, (current) => ({ ...current, error: errorMessage(error) })) }
  }

  const displayedMessages = useMemo(() => scope?.messages ?? [], [scope?.messages])
  return <section className="headless-bot-workspace" data-testid="headless-bot-workspace" data-choice={choice} aria-label={t('headlessBot.aria')}>
    <div className="headless-bot-workspace__messages scroll-area" aria-live="polite">
      {displayedMessages.map((message, index) => <article className={`headless-bot-message is-${message.role}`} key={`${message.role}:${index}`}>
        <strong>{message.role === 'user' ? t('headlessBot.you') : providerName}</strong>
        {message.role === 'assistant' ? <MarkdownText text={message.text} streaming={running && index === displayedMessages.length - 1} /> : <p>{message.text}</p>}
      </article>)}
      {!displayedMessages.length ? <p className="headless-bot-workspace__empty">{choice === 'none' ? t('headlessBot.select') : t('headlessBot.empty', { bot: providerName })}</p> : null}
    </div>
    <form className="headless-bot-workspace__composer" onSubmit={(event) => void submit(event)}>
      {scope?.error ? <p className="headless-bot-workspace__error" role="alert">{scope.error}</p> : null}
      {!projectId || !cwd ? <p className="headless-bot-workspace__hint">{t('headlessBot.noProject')}</p> : null}
      {!available && choice !== 'none' ? <p className="headless-bot-workspace__hint">{t('headlessBot.unavailable', { bot: providerName })}</p> : null}
      <textarea
        data-testid="headless-bot-input"
        value={scope?.draft ?? ''}
        rows={3}
        disabled={!key || !available || busy}
        placeholder={choice === 'none' ? t('headlessBot.select') : t('headlessBot.placeholder', { bot: providerName })}
        onChange={(event) => { if (key) patch(key, (current) => ({ ...current, draft: event.target.value })) }}
        onKeyDown={onKeyDown}
      />
      <footer>
        <div>{botPicker}</div>
        {running && !scope?.starting ? <button type="button" className="button button--danger" data-testid="headless-bot-cancel" onClick={() => void cancel()}><Square size={13} />{t('headlessBot.stop')}</button>
          : <button type="submit" className="button button--primary" disabled={!canSubmit}><Send size={13} />{t('headlessBot.send')}</button>}
      </footer>
    </form>
  </section>
}
