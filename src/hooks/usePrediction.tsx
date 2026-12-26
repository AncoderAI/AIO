import { useI18n } from '@/lib/i18n'
import { type KeyboardEvent, type RefObject, useCallback, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  type Prediction, readInputPredictionEnabled, readPredictionEnabled, subscribePrediction, subscribePredictionSettings,
  useInputPredictionEnabled, usePredictionEnabled,
} from '@/lib/prediction'
import { safeDraft, validatePrediction } from '@/lib/prediction-protocol'
import './prediction.css'

interface Options {
  ref: RefObject<HTMLTextAreaElement | null>
  scope: string
  blocked: boolean
  ordinary?: boolean
  inputJob?: string
  value: string
  update(value: string): void
  action?(item: Prediction): Promise<boolean> | undefined
}
type Candidate = { item: Prediction; draft: string; cursor: number }

function eligible(input: HTMLTextAreaElement | null): input is HTMLTextAreaElement {
  return Boolean(input && !input.disabled && document.activeElement === input
    && input.selectionStart === input.selectionEnd && !input.closest('[hidden],[inert],[aria-hidden=true]')
    && !document.querySelector('[aria-modal=true],dialog[open]'))
}

export function usePrediction({ ref, scope, blocked, ordinary, inputJob, value, update, action }: Options) {
  const { locale } = useI18n()
  const chinese = locale === 'zh-CN'
  const enabled = usePredictionEnabled() && !blocked
  const inputEnabled = useInputPredictionEnabled()
  const [candidate, show] = useState<Candidate>()
  const liveScope = useRef<string | undefined>(undefined)
  const turn = useRef<string | undefined>(undefined)
  const version = useRef(0)
  const timer = useRef<number | undefined>(undefined)
  const composing = useRef(false)
  const pending = useRef<{ draft: string; cursor: number; job: string } | undefined>(undefined)
  const caret = useRef<number | undefined>(undefined)
  const actionJob = useRef<string | undefined>(undefined)
  const cancel = useCallback(() => {
    actionJob.current = undefined
    turn.current = undefined
    pending.current = undefined
    version.current++
    window.clearTimeout(timer.current)
    show(undefined)
  }, [])
  const begin = useCallback((id?: string) => {
    if (liveScope.current !== scope || !enabled || !readPredictionEnabled()) return
    cancel()
    id ??= crypto.randomUUID()
    turn.current = id
    return id
  }, [scope, enabled, cancel])
  const finish = useCallback((id?: string, prediction?: Prediction) => {
    const input = ref.current
    if (!id || turn.current !== id) return
    turn.current = undefined
    const item = validatePrediction(prediction)
    if (!item || !readPredictionEnabled() || !eligible(input) || input.value || composing.current) return
    show({ item, draft: '', cursor: 0 })
  }, [ref])
  useLayoutEffect(() => {
    cancel()
    if (!enabled) return
    liveScope.current = scope
    const stop = ordinary && subscribePrediction(({ id, answer }, done) => {
      if (done) finish(id, answer)
      else begin(id)
    })
    const settingsChanged = () => {
      if (!readPredictionEnabled() || (pending.current && !readInputPredictionEnabled())) cancel()
    }
    const stopSettings = subscribePredictionSettings(settingsChanged)
    window.addEventListener('blur', cancel)
    return () => {
      liveScope.current = undefined
      if (stop) stop()
      stopSettings()
      window.removeEventListener('blur', cancel)
      turn.current = undefined
      version.current++
      window.clearTimeout(timer.current)
    }
  }, [scope, ordinary, enabled, cancel, begin, finish])
  useLayoutEffect(() => {
    if (caret.current !== undefined) {
      ref.current?.setSelectionRange(caret.current, caret.current)
      caret.current = undefined
    }
    if (actionJob.current && actionJob.current !== inputJob) cancel()
    if (pending.current && (!inputEnabled || pending.current.draft !== value || pending.current.job !== inputJob)) cancel()
    if (candidate && (candidate.draft !== value || (candidate.draft && !inputEnabled))) cancel()
  }, [ref, value, candidate, inputEnabled, inputJob, cancel])

  function schedule(input: HTMLTextAreaElement) {
    cancel()
    const draft = input.value
    if (!enabled || !inputEnabled || !inputJob || !draft.trim() || composing.current || !safeDraft(draft)) return
    const cursor = input.selectionStart
    pending.current = { draft, cursor, job: inputJob }
    const sequence = version.current
    const valid = () => sequence === version.current && eligible(input) && input.value === draft
      && input.selectionStart === cursor && readInputPredictionEnabled()
    timer.current = window.setTimeout(async () => {
      if (!valid()) return
      try {
        const suffix = await window.prime?.headless?.predictInput?.(inputJob, draft, cursor)
        const item = validatePrediction({ type: 'text', value: suffix })
        if (item && valid()) show({ item, draft, cursor })
      } catch { /* Never retry through the active conversation. */ }
    }, 400)
  }
  const active = enabled && candidate?.draft === value ? candidate : undefined
  const item = active?.item
  const input = ref.current
  const info = item?.type === 'info' ? <div className="prediction-info" role="note">{chinese ? '预测' : 'Prediction'} · {item.value}</div> : null
  const transcript = ordinary && info ? input?.closest('.conversation-pane')?.querySelector('.transcript__inner') : null
  const label = item?.type === 'git' ? (chinese ? '查看 Git 变更' : 'View Git changes')
    : item?.type === 'directory' ? `${chinese ? '展开目录' : 'Expand directory'} ${item.path}`
      : item?.type === 'file' ? `${chinese ? '查看文件' : 'View file'} ${item.path}${item.line ? ':' + item.line : ''}` : undefined

  async function navigate(item: Prediction, input: HTMLTextAreaElement) {
    const sequence = version.current
    actionJob.current = inputJob
    const valid = () => version.current === sequence && readPredictionEnabled() && eligible(input)
      && ref.current === input && !input.value && !composing.current
    try {
      const success = await action?.(item)
      if (success !== true || !inputJob || !valid()) return
      const next = validatePrediction(await window.prime?.headless?.predictAfterAction?.(inputJob, item))
      if (next && valid()) show({ item: next, draft: '', cursor: 0 })
    } catch { /* Never retry through the active conversation. */ }
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || composing.current) return true
    if (event.defaultPrevented
      || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || event.repeat) return false
    if (event.key !== 'Tab' && event.key !== 'Escape') return false
    if (!active || !item) {
      if (event.key === 'Escape') cancel()
      return false
    }
    if (!eligible(input) || input !== event.currentTarget || input.value !== active.draft || input.selectionStart !== active.cursor
      || !readPredictionEnabled() || (active.draft && !readInputPredictionEnabled())) {
      cancel()
      return false
    }
    if (event.key === 'Tab' && (item.type === 'info' || (label && !action))) return false
    event.preventDefault()
    event.stopPropagation()
    cancel()
    if (event.key === 'Escape') return true
    if (item.type === 'text') {
      input.setRangeText(item.value, active.cursor, active.cursor, 'end')
      caret.current = input.selectionStart
      update(input.value)
      schedule(input)
    } else if (label) void navigate(item, input)
    return true
  }

  return {
    begin, finish, cancel, onKeyDown,
    info: transcript ? createPortal(info, transcript) : info,
    card: label && action ? <div className="prediction-card"><strong>{label}</strong><span>{chinese ? 'Tab 执行 · Esc 取消' : 'Tab to open · Esc to dismiss'}</span></div> : null,
    ghost: item?.type === 'text' && active && input
      ? <Ghost input={input} draft={value} cursor={active.cursor} text={item.value} /> : null,
    handlers: {
      title: enabled && inputEnabled && !inputJob
        ? (chinese ? '当前会话暂不支持隔离续写，仅提供轮末预测。' : 'Isolated completion is unavailable for this session. Only end-of-turn predictions are available.')
        : undefined,
      onBlur: cancel,
      onInput: () => { if (ref.current) schedule(ref.current) },
      onCompositionStart: () => { composing.current = true; cancel() },
      onCompositionEnd: () => { composing.current = false; if (ref.current) schedule(ref.current) },
      onSelect: () => {
        const expected = pending.current ?? active
        if (expected && ref.current?.value === expected.draft
          && (ref.current.selectionStart !== expected.cursor || ref.current.selectionEnd !== expected.cursor)) cancel()
      },
    },
  }
}

function Ghost({ input, draft, cursor, text }: { input: HTMLTextAreaElement; draft: string; cursor: number; text: string }) {
  const mirror = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const node = mirror.current!
    const style = getComputedStyle(input)
    const position = () => {
      Object.assign(node.style, {
        left: input.offsetLeft + 'px', top: input.offsetTop + 'px', width: input.clientWidth + 'px',
        height: input.clientHeight + 'px', padding: style.padding, font: style.font, lineHeight: style.lineHeight,
        letterSpacing: style.letterSpacing, textAlign: style.textAlign, color: style.color,
      })
      node.scrollTop = input.scrollTop
      node.scrollLeft = input.scrollLeft
    }
    position()
    input.style.caretColor = style.color
    input.classList.add('prediction-active')
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(position) : undefined
    observer?.observe(input)
    input.addEventListener('scroll', position)
    return () => {
      observer?.disconnect()
      input.removeEventListener('scroll', position)
      input.classList.remove('prediction-active')
      input.style.removeProperty('caret-color')
    }
  }, [input])
  return <div ref={mirror} aria-hidden="true" className="prediction-ghost">{draft.slice(0, cursor)}<span>{text}</span>{draft.slice(cursor)}</div>
}
