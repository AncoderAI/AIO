import { Bot } from 'lucide-react'
import type { TerminalAgent } from '@/types/api'
import { useI18n } from '@/lib/i18n'
import { useChoiceFrequency } from '@/hooks/useChoiceFrequency'
import { MenuSelect } from './ui'

export type BotChoice = 'none' | TerminalAgent

interface BotSelectorProps {
  compactMenu?: boolean
  value: BotChoice
  disabled?: boolean
  frequencyKey?: string
  onChange(value: BotChoice): void
}

export function BotSelector({ compactMenu, value, disabled, frequencyKey, onChange }: BotSelectorProps) {
  const { t } = useI18n()
  const { countSelection, rankOptions } = useChoiceFrequency(frequencyKey)
  const options = rankOptions((['none', 'omp', 'claude', 'codex'] as const).map((value) => ({
    value, label: t(`bot.option.${value}`),
  })))
  const select = (choice: BotChoice) => {
    countSelection(choice)
    onChange(choice)
  }
  if (compactMenu) return <div data-testid="bot-selector">
    <MenuSelect compact label={t('bot.selector.aria')} icon={<Bot size={13} />} value={value} valueLabel={t(`bot.option.${value}`)} disabled={disabled}
      groups={[{ key: 'terminal-bots', options }]} onChange={(choice) => select(choice as BotChoice)} />
  </div>
  return (
    <label className="bot-selector" title={t('bot.selector.title')}>
      <Bot size={13} aria-hidden="true" />
      <select data-testid="bot-selector" aria-label={t('bot.selector.aria')} value={value} disabled={disabled} onChange={(event) => select(event.target.value as BotChoice)}>
        {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    </label>
  )
}
