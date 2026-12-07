import type { LlmGatewayUpstream } from '@/types/api'

export type GatewayDriver = 'openai-compatible' | 'anthropic-compatible'

export interface GatewayProviderPreset {
  id: string
  label: string
  driver: GatewayDriver
  baseURL: string
  /** Suggested environment variable; users may replace it or store a key instead. */
  keyEnv?: string
  models: string[]
  /** Google exposes Gemini through an OpenAI-compatible endpoint for this gateway. */
  note?: string
}

export const GATEWAY_DRIVERS: Array<{ id: GatewayDriver; label: string }> = [
  { id: 'openai-compatible', label: 'OpenAI compatible' },
  { id: 'anthropic-compatible', label: 'Anthropic compatible' },
]

export const GATEWAY_PROVIDER_PRESETS: GatewayProviderPreset[] = [
  {
    id: 'deepseek',
    label: 'DeepSeek',
    driver: 'openai-compatible',
    baseURL: 'https://api.deepseek.com',
    keyEnv: 'DEEPSEEK_API_KEY',
    models: ['deepseek-v4-pro', 'deepseek-flash', 'deepseek-v4-flash'],
  },
  {
    id: 'deepseek-anthropic',
    label: 'DeepSeek (Anthropic)',
    driver: 'anthropic-compatible',
    baseURL: 'https://api.deepseek.com/anthropic',
    keyEnv: 'DEEPSEEK_API_KEY',
    models: ['deepseek-v4-pro', 'deepseek-flash', 'deepseek-v4-flash'],
  },
  {
    id: 'openai',
    label: 'OpenAI',
    driver: 'openai-compatible',
    baseURL: 'https://api.openai.com/v1',
    keyEnv: 'OPENAI_API_KEY',
    models: ['gpt-5.4', 'gpt-5.3-codex-spark', 'gpt-4.1', 'o4-mini'],
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    driver: 'anthropic-compatible',
    baseURL: 'https://api.anthropic.com/v1',
    keyEnv: 'ANTHROPIC_API_KEY',
    models: ['claude-sonnet-5', 'claude-opus-5-5', 'claude-haiku-5-5'],
  },
  {
    id: 'google',
    label: 'Google Gemini',
    driver: 'openai-compatible',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
    keyEnv: 'GEMINI_API_KEY',
    models: ['gemini-pro-latest', 'gemini-flash-latest', 'gemini-3-flash-preview'],
    note: 'Gemini is reached through its OpenAI-compatible endpoint; AIO does not expose a native Gemini endpoint.',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    driver: 'openai-compatible',
    baseURL: 'https://openrouter.ai/api/v1',
    keyEnv: 'OPENROUTER_API_KEY',
    models: ['anthropic/claude-opus-5.5', 'deepseek/deepseek-v4-pro', 'moonshotai/kimi-k3'],
  },
  {
    id: 'moonshot',
    label: 'Moonshot AI',
    driver: 'openai-compatible',
    baseURL: 'https://api.moonshot.ai/v1',
    keyEnv: 'MOONSHOT_API_KEY',
    models: ['kimi-k3', 'kimi-k3.1-pro', 'kimi-k2.7-code'],
  },
  {
    id: 'moonshot-cn',
    label: 'Moonshot AI (China)',
    driver: 'openai-compatible',
    baseURL: 'https://api.moonshot.cn/v1',
    keyEnv: 'MOONSHOT_API_KEY',
    models: ['kimi-k3', 'kimi-k3.1-pro', 'kimi-k2.7-code'],
  },
  {
    id: 'zai',
    label: 'Z.AI',
    driver: 'openai-compatible',
    baseURL: 'https://api.z.ai/api/paas/v4',
    keyEnv: 'ZHIPU_API_KEY',
    models: ['glm-5.3', 'glm-5.2', 'glm-4.7'],
  },
  {
    id: 'zai-coding',
    label: 'Z.AI Coding Plan',
    driver: 'openai-compatible',
    baseURL: 'https://api.z.ai/api/coding/paas/v4',
    keyEnv: 'ZHIPU_API_KEY',
    models: ['glm-5.3', 'glm-5.2', 'glm-5-turbo'],
  },
  {
    id: 'alibaba',
    label: 'Alibaba DashScope',
    driver: 'openai-compatible',
    baseURL: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    keyEnv: 'DASHSCOPE_API_KEY',
    models: ['qwen3.6-plus', 'qwen3-coder-flash', 'qwen3.5-plus'],
  },
  {
    id: 'alibaba-cn',
    label: 'Alibaba DashScope (China)',
    driver: 'openai-compatible',
    baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    keyEnv: 'DASHSCOPE_API_KEY',
    models: ['qwen3.6-plus', 'qwen3-coder-flash', 'qwen3.5-plus'],
  },
  {
    id: 'alibaba-token-plan-openai',
    label: 'Alibaba Token Plan (OpenAI)',
    driver: 'openai-compatible',
    baseURL: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    keyEnv: 'ALIYUN_API_KEY',
    models: ['deepseek-v4.1-flash-1017'],
  },
  {
    id: 'alibaba-token-plan',
    label: 'Alibaba Token Plan',
    driver: 'anthropic-compatible',
    baseURL: 'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic',
    keyEnv: 'ALIYUN_API_KEY',
    models: ['deepseek-v4.1-flash-1017'],
  },
  {
    id: 'siliconflow',
    label: 'SiliconFlow',
    driver: 'openai-compatible',
    baseURL: 'https://api.siliconflow.com/v1',
    keyEnv: 'SILICONFLOW_API_KEY',
    models: ['moonshotai/Kimi-K3', 'moonshotai/Kimi-K2.7-Code', 'zai-org/GLM-5.3'],
  },
  {
    id: 'siliconflow-cn',
    label: 'SiliconFlow (China)',
    driver: 'openai-compatible',
    baseURL: 'https://api.siliconflow.cn/v1',
    keyEnv: 'SILICONFLOW_CN_API_KEY',
    models: ['Pro/moonshotai/Kimi-K2.6', 'Pro/zai-org/GLM-5', 'Pro/deepseek-ai/DeepSeek-V3.2'],
  },
  {
    id: 'groq',
    label: 'Groq',
    driver: 'openai-compatible',
    baseURL: 'https://api.groq.com/openai/v1',
    keyEnv: 'GROQ_API_KEY',
    models: ['llama-3.3-70b-versatile', 'openai/gpt-oss-120b', 'qwen/qwen3.8-27b'],
  },
  {
    id: 'xai',
    label: 'xAI',
    driver: 'openai-compatible',
    baseURL: 'https://api.x.ai/v1',
    keyEnv: 'XAI_API_KEY',
    models: ['grok-4.7', 'grok-4.5', 'grok-4.3'],
  },
  {
    id: 'mistral',
    label: 'Mistral',
    driver: 'openai-compatible',
    baseURL: 'https://api.mistral.ai/v1',
    keyEnv: 'MISTRAL_API_KEY',
    models: ['mistral-medium-latest', 'devstral-latest', 'codestral-latest'],
  },
  {
    id: 'minimax',
    label: 'MiniMax',
    driver: 'anthropic-compatible',
    baseURL: 'https://api.minimax.io/anthropic/v1',
    keyEnv: 'MINIMAX_API_KEY',
    models: ['MiniMax-M3', 'MiniMax-M2.7', 'MiniMax-M2'],
  },
  {
    id: 'minimax-cn',
    label: 'MiniMax (China)',
    driver: 'anthropic-compatible',
    baseURL: 'https://api.minimax.cn/anthropic/v1',
    keyEnv: 'MINIMAX_API_KEY',
    models: ['MiniMax-M3', 'MiniMax-M2.7', 'MiniMax-M2'],
  },
  {
    id: 'volcengine',
    label: 'Volcengine Ark',
    driver: 'openai-compatible',
    baseURL: 'https://ark.cn-beijing.volces.com/api/v3',
    keyEnv: 'ARK_API_KEY',
    models: ['doubao-seed-2-1-pro-260628', 'doubao-seed-2-1-turbo-260628', 'deepseek-v4-pro-ga-260813'],
  },
  {
    id: 'ollama',
    label: 'Ollama Cloud',
    driver: 'openai-compatible',
    baseURL: 'https://ollama.com/v1',
    keyEnv: 'OLLAMA_API_KEY',
    models: ['deepseek-v4-pro', 'kimi-k2.7-code', 'gpt-oss:120b'],
  },
  {
    id: 'lmstudio',
    label: 'LM Studio (local)',
    driver: 'openai-compatible',
    baseURL: 'http://127.0.0.1:1234/v1',
    models: ['openai/gpt-oss-20b', 'qwen/qwen3-coder-30b'],
  },
  {
    id: 'together',
    label: 'Together AI',
    driver: 'openai-compatible',
    baseURL: 'https://api.together.xyz/v1',
    keyEnv: 'TOGETHER_API_KEY',
    models: ['moonshotai/Kimi-K3', 'openai/gpt-oss-120b', 'zai-org/GLM-5.3'],
  },
  {
    id: 'fireworks',
    label: 'Fireworks AI',
    driver: 'openai-compatible',
    baseURL: 'https://api.fireworks.ai/inference/v1',
    keyEnv: 'FIREWORKS_API_KEY',
    models: ['accounts/fireworks/models/kimi-k3', 'accounts/fireworks/models/glm-5p3', 'accounts/fireworks/models/deepseek-v4p1-flash-1017'],
  },
  {
    id: 'deepinfra',
    label: 'DeepInfra',
    driver: 'openai-compatible',
    baseURL: 'https://api.deepinfra.com/v1/openai',
    keyEnv: 'DEEPINFRA_API_KEY',
    models: ['moonshotai/Kimi-K3', 'zai-org/GLM-5.3', 'openai/gpt-oss-120b'],
  },
  {
    id: 'cerebras',
    label: 'Cerebras',
    driver: 'openai-compatible',
    baseURL: 'https://api.cerebras.ai/v1',
    keyEnv: 'CEREBRAS_API_KEY',
    models: ['gpt-oss-120b', 'qwen-3.8-27b'],
  },
  {
    id: 'perplexity',
    label: 'Perplexity',
    driver: 'openai-compatible',
    baseURL: 'https://api.perplexity.ai',
    keyEnv: 'PERPLEXITY_API_KEY',
    models: ['sonar-pro', 'sonar'],
  },
  {
    id: 'cohere',
    label: 'Cohere',
    driver: 'openai-compatible',
    baseURL: 'https://api.cohere.ai/compatibility/v1',
    keyEnv: 'COHERE_API_KEY',
    models: ['command-a-plus-05-2026', 'command-a-03-2025'],
  },
]

export function presetToUpstream(preset: GatewayProviderPreset, id = preset.id): LlmGatewayUpstream {
  return {
    id,
    label: preset.label,
    baseURL: preset.baseURL,
    driver: preset.driver,
    ...(preset.keyEnv ? { apiKeyEnv: preset.keyEnv } : {}),
    models: [...preset.models],
  }
}

export function uniqueProviderId(base: string, upstreams: readonly LlmGatewayUpstream[]): string {
  const used = new Set(upstreams.map((upstream) => upstream.id))
  const normalized = base.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'provider'
  const candidate = /^[a-z0-9]/.test(normalized) ? normalized : `p-${normalized}`
  if (!used.has(candidate)) return candidate
  let index = 2
  while (used.has(`${candidate}-${index}`)) index += 1
  return `${candidate}-${index}`
}

export function presetById(id: string): GatewayProviderPreset | undefined {
  return GATEWAY_PROVIDER_PRESETS.find((preset) => preset.id === id)
}
export interface QuickProviderInput {
  url: string
  model: string
  apiKey: string
  label?: string
  driver?: GatewayDriver
  upstreams: readonly LlmGatewayUpstream[]
  routes: Record<string, unknown>
}

export interface QuickProviderResult {
  upstream: LlmGatewayUpstream
  route: string
}

/**
 * Infer the endpoint and protocol for known vendors in automatic mode.
 * An explicit driver uses the supplied base URL and selected protocol.
 */
export function quickProvider({ url, model, apiKey, label, driver: selectedDriver, upstreams, routes }: QuickProviderInput): QuickProviderResult {
  const parsed = new URL(url.trim())
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new TypeError('API URL must be http or https')
  parsed.hash = ''
  parsed.search = ''
  const inputPath = parsed.pathname.replace(/\/+$/, '')
  parsed.pathname = inputPath.replace(/\/(v1\/messages|messages|chat\/completions)$/, '')
  const host = parsed.hostname.toLowerCase()
  const path = parsed.pathname
  let baseURL = parsed.toString().replace(/\/+$/, '')
  let driver: GatewayDriver = selectedDriver ?? (/anthropic|\/messages$/i.test(inputPath) ? 'anthropic-compatible' : 'openai-compatible')
  if (!selectedDriver && host.endsWith('.aliyuncs.com') && path.startsWith('/compatible-mode')) {
    baseURL = `${parsed.origin}/apps/anthropic`
    driver = 'anthropic-compatible'
  } else if (!selectedDriver && host === 'api.deepseek.com' && (path === '' || path === '/v1' || path === '/anthropic')) {
    baseURL = 'https://api.deepseek.com/anthropic'
    driver = 'anthropic-compatible'
  }
  const id = uniqueProviderId(host, upstreams)
  const name = model.trim()
  if (!name) throw new TypeError('Model id is required')
  let route = name
  let index = 2
  while (routes[route]) route = `${name}-${index++}`
  return {
    upstream: {
      id,
      baseURL,
      driver,
      label: label?.trim() || host,
      ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      models: [name],
    },
    route,
  }
}
