import { Bot } from 'lucide-react'
import type { TerminalAgent } from '@/types/api'
import { useI18n } from '@/lib/i18n'
import { useChoiceFrequency } from '@/hooks/useChoiceFrequency'

export type BotChoice = 'none' | TerminalAgent

interface BotSelectorProps {
  value: BotChoice
  disabled?: boolean
  frequencyKey?: string
  onChange(value: BotChoice): void
}

export function BotSelector({ value, disabled, frequencyKey, onChange }: BotSelectorProps) {
  const { t } = useI18n()
  const { countSelection, rankOptions } = useChoiceFrequency(frequencyKey)
  const options = rankOptions((['none', 'omp', 'claude', 'codex'] as const).map((value) => ({
    value, label: t(`bot.option.${value}`),
  })))
  return (
    <label className="bot-selector" title={t('bot.selector.title')}>
      <Bot size={13} aria-hidden="true" />
      <select data-testid="bot-selector" aria-label={t('bot.selector.aria')} value={value} disabled={disabled} onChange={(event) => {
        const selected = event.target.value as BotChoice
        countSelection(selected)
        onChange(selected)
      }}>
        {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    </label>
  )
}
