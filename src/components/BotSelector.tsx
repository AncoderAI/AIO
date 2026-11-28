import { Bot } from 'lucide-react'
import type { TerminalAgent } from '@/types/api'
import { useI18n } from '@/lib/i18n'

export type BotChoice = 'none' | TerminalAgent

interface BotSelectorProps {
  value: BotChoice
  disabled?: boolean
  onChange(value: BotChoice): void
}

export function BotSelector({ value, disabled, onChange }: BotSelectorProps) {
  const { t } = useI18n()
  return (
    <label className="bot-selector" title={t('bot.selector.title')}>
      <Bot size={13} aria-hidden="true" />
      <select data-testid="bot-selector" aria-label={t('bot.selector.aria')} value={value} disabled={disabled} onChange={(event) => onChange(event.target.value as BotChoice)}>
        <option value="none">{t('bot.option.none')}</option>
        <option value="omp">{t('bot.option.omp')}</option>
        <option value="claude">{t('bot.option.claude')}</option>
        <option value="codex">{t('bot.option.codex')}</option>
      </select>
    </label>
  )
}
