import { memo, useEffect, useRef, useState } from 'react'
import { useI18n } from '@/lib/i18n'
import { useMathRenderingEnabled } from '@/hooks/useMathRenderingEnabled'
import './MarkdownFormula.css'

interface FormulaProps {
  tex: string
  source: string
  display: boolean
}

export const MarkdownFormula = memo(function MarkdownFormula(props: FormulaProps) {
  const [enabled] = useMathRenderingEnabled()
  return enabled ? <TypesetFormula {...props} /> : <span>{props.source}</span>
})

function TypesetFormula({ tex, source, display }: FormulaProps) {
  const host = useRef<HTMLSpanElement>(null)
  const { t } = useI18n()
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 1500)
    return () => window.clearTimeout(timer)
  }, [copied])

  useEffect(() => {
    const target = host.current
    if (!target) return
    let active = true
    target.textContent = source
    void Promise.all([import('katex'), import('katex/dist/katex.min.css')]).then(([{ default: katex }]) => {
      if (!active) return
      katex.render(tex, target, {
        displayMode: display, trust: false, throwOnError: true, strict: 'ignore',
        maxSize: 20, maxExpand: 1000,
      })
    }).catch(() => {
      if (active) target.textContent = source
    })
    return () => { active = false }
  }, [tex, source, display])

  const label = copied ? t('common.copied') : `${t('common.copy')} LaTeX`
  return (
    <span className={display ? 'markdown-formula is-display' : 'markdown-formula'}>
      <span ref={host} className="markdown-formula-content" />
      <button type="button" aria-label={label} title={label}
        onClick={() => void navigator.clipboard?.writeText(source).then(() => setCopied(true), () => setCopied(false))}>
        {copied ? '✓' : '⧉'}
      </button>
    </span>
  )
}
