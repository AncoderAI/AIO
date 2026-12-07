import { BrainCircuit } from 'lucide-react'
import type { GatewayAgentId } from '@/types/api'
import type { GatewayModelRoute } from '@/hooks/useGatewayAgentModels'
import { useI18n } from '@/lib/i18n'
import { MenuSelect } from './ui'

interface GatewayModelSelectorProps {
  kind: 'agent' | 'bot'
  agent?: string
  value?: string
  runningValue?: string
  pendingValue?: string
  routes: readonly GatewayModelRoute[]
  disabled?: boolean
  busy?: boolean
  onChange(route: string): void
}

const SUPPORTED_AGENTS = new Set<GatewayAgentId>(['omp', 'claude', 'pi'])

export function GatewayModelSelector({ kind, agent, value, runningValue, pendingValue, routes, disabled, busy, onChange }: GatewayModelSelectorProps) {
  const { locale } = useI18n()
  const copy = locale === 'zh-CN'
    ? { agentLabel: '选择 Agent 使用的 LLM', botLabel: '选择 Bot 使用的 LLM', search: '搜索模型…', empty: '没有匹配的模型' }
    : { agentLabel: 'Select the LLM used by the agent', botLabel: 'Select the LLM used by the Bot', search: 'Search models…', empty: 'No matching models' }
  const supported = agent !== undefined && SUPPORTED_AGENTS.has(agent as GatewayAgentId)
  const selected = routes.find((route) => route.id === value)
  const configuredLabel = selected
    ? [...new Set([selected.preferredProviderLabel, selected.id, selected.preferredModel].filter(Boolean))].join(' · ')
    : value || 'LLM'
  const valueLabel = runningValue && runningValue !== value
    ? `${runningValue}（运行中） · ${configuredLabel}（新任务）`
    : configuredLabel
  const pendingLabel = pendingValue && (locale === 'zh-CN' ? `等待切换到 ${pendingValue}` : `Switching to ${pendingValue}`)
  const options = routes.map((route) => ({
    value: route.id,
    label: route.id,
    hint: route.preferredModel
      ? [route.preferredProviderLabel ?? route.preferredProvider, route.preferredModel].filter(Boolean).join(' · ')
      : undefined,
  }))

  return <div data-testid={`${kind}-model-selector`}>
    <MenuSelect
      compact
      label={kind === 'agent' ? copy.agentLabel : copy.botLabel}
      icon={<BrainCircuit size={13} />}
      value={value ?? ''}
      valueLabel={pendingLabel || valueLabel}
      groups={[{ key: 'gateway-models', options }]}
      searchPlaceholder={copy.search}
      emptySearchLabel={copy.empty}
      disabled={disabled || busy || !supported || routes.length === 0}
      onChange={onChange}
    />
  </div>
}
