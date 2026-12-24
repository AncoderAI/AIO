// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GatewaySettings } from '../../src/pages/settings/GatewaySettings'
import type { CodingCliPluginStatus, LlmGatewayConfig, LlmGatewayStatus, LlmGatewayTraceEntry, PrimeWorkApi } from '../../src/types/api'

const config: LlmGatewayConfig = {
  tokenEnv: 'AIO_GATEWAY_TOKEN',
  port: 3425,
  strategy: 'order',
  upstreams: [{ id: 'deepseek', label: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', driver: 'openai-compatible', apiKeyEnv: 'DEEPSEEK_KEY', models: ['deepseek-chat'] }],
  routes: { fast: [{ provider: 'deepseek', model: 'deepseek-chat' }] },
}
const status: LlmGatewayStatus = {
  phase: 'running',
  url: 'http://127.0.0.1:3425',
  port: 3425,
  configPath: 'C:/data/llm-gateway.json',
  runtimeConfigPath: 'C:/data/llm-gateway.runtime.json',
  tracePath: 'C:/data/llm-gateway-trace.jsonl',
  tokenEnv: 'AIO_GATEWAY_TOKEN',
  tokenReady: true,
  tokenSource: 'environment',
  restartRequired: false,
  credentials: { deepseek: true },
  sdkAvailable: true,
  sdkPath: 'C:/probe-sidecar/gateway-runtime.cjs',
}
const traceEntries: LlmGatewayTraceEntry[] = [
  { seq: 1, routeId: 1, at: '2026-12-05T00:00:00.000Z', model: 'fast', dialect: 'openai-chat', provider: 'deepseek', candidateModel: 'deepseek-chat', attempt: 0, outcome: 'next', error: '429' },
  { seq: 2, routeId: 1, at: '2026-12-05T00:00:01.000Z', model: 'fast', dialect: 'openai-chat', provider: 'deepseek', candidateModel: 'deepseek-chat', attempt: 1, outcome: 'success' },
]

let root: Root
let container: HTMLDivElement
let saveCalls: LlmGatewayConfig[]
let clearCalls: number
let appliedAgents: string[]
let restoredAgents: string[]

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  saveCalls = []
  clearCalls = 0
  appliedAgents = []
  restoredAgents = []
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.restoreAllMocks()
})

function bridge(initialTrace = traceEntries, initialConfig = config): PrimeWorkApi {
  return {
    gateway: {
      status: async () => status,
      config: async () => initialConfig,
      saveConfig: async (next: LlmGatewayConfig) => { saveCalls.push(next); return next },
      start: async () => status,
      stop: async () => ({ ...status, phase: 'stopped' }),
      token: async () => ({ tokenEnv: 'AIO_GATEWAY_TOKEN', source: 'environment', value: 'token-value' }),
      trace: async () => ({ entries: initialTrace, cursor: 2 }),
      clearTrace: async () => { clearCalls += 1; return true },
      probeModels: async () => ({ models: ['model-a', 'model-b'] }),
      agents: async () => ({
        omp: { agent: 'omp', applied: appliedAgents.includes('omp'), ...(appliedAgents.includes('omp') ? { model: 'fast' } : {}), configPath: 'C:/home/.omp/agent' },
        claude: { agent: 'claude', applied: restoredAgents.length > 0 && false, configPath: 'C:/home/.claude/settings.json' },
      }),
      applyAgent: async (agent: string, model: string) => { appliedAgents.push(agent); return { omp: { agent: 'omp', applied: agent === 'omp', model, configPath: 'C:/home/.omp/agent' }, claude: { agent: 'claude', applied: agent === 'claude', model, configPath: 'C:/home/.claude/settings.json' } } },
      restoreAgent: async (agent: string) => { restoredAgents.push(agent); return { omp: { agent: 'omp', applied: appliedAgents.includes('omp') && agent !== 'omp', configPath: 'C:/home/.omp/agent' }, claude: { agent: 'claude', applied: false, configPath: 'C:/home/.claude/settings.json' } } },
      onChanged: () => () => undefined,
    },
  } as unknown as PrimeWorkApi
}

async function render(initialTrace = traceEntries, initialConfig = config) {
  await act(async () => {
    root.render(<GatewaySettings bridge={bridge(initialTrace, initialConfig)} />)
  })
}

const twoProviders: LlmGatewayConfig = {
  ...config,
  upstreams: [
    ...config.upstreams,
    { id: 'openai', label: 'OpenAI', baseURL: 'https://api.openai.com/v1', driver: 'openai-compatible', apiKeyEnv: 'OPENAI_API_KEY', models: ['deepseek-chat', 'gpt-4.1'] },
  ],
  routes: {},
}

function tab(label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((button) => button.textContent?.includes(label))
  if (!found) throw new Error(`Missing tab ${label}`)
  return found
}

function button(label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll<HTMLButtonElement>('button')].find((candidate) => candidate.textContent?.trim() === label)
  if (!found) throw new Error(`Missing button ${label}`)
  return found
}

async function click(element: HTMLElement) {
  await act(async () => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
}

function setControlValue(element: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, value: string) {
  const prototype = element instanceof HTMLSelectElement
    ? HTMLSelectElement.prototype
    : element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set
  if (!setter) throw new Error('No value setter')
  setter.call(element, value)
  element.dispatchEvent(new Event('input', { bubbles: true }))
  element.dispatchEvent(new Event('change', { bubbles: true }))
}

function inputByPlaceholder(placeholder: string): HTMLInputElement {
  const found = [...container.querySelectorAll<HTMLInputElement>('input')].find((input) => input.placeholder === placeholder)
  if (!found) throw new Error(`Missing input ${placeholder}`)
  return found
}

describe('gateway settings', () => {
  it('shows the running address and configured provider', async () => {
    await render()
    expect(container.querySelector('[role="tablist"] button')?.textContent).toContain('Providers')
    expect(container.textContent).toContain('http://127.0.0.1:3425')
    await click(tab('Providers'))
    expect(container.textContent).toContain('DeepSeek')
    expect(container.textContent).toContain('Key ready')
  })

  it('shows routing groups with their ordered members', async () => {
    await render()
    await click(tab('Routing groups'))
    const name = container.querySelector<HTMLInputElement>('input[aria-label="Rename group"]')
    expect(name?.value).toBe('fast')
    expect(container.textContent).toContain('DeepSeek/deepseek-chat')
  })

  it('updates the displayed provider name without changing saved route references', async () => {
    await render()
    await click(tab('Providers'))
    await click(container.querySelector<HTMLButtonElement>('button[aria-label="Edit provider"]')!)
    const editor = container.querySelector<HTMLFormElement>('.gateway-provider-editor')!
    const [id, label] = editor.querySelectorAll<HTMLInputElement>('input')
    expect(id.readOnly).toBe(true)
    expect(label.readOnly).toBe(false)
    await act(async () => {
      setControlValue(label, 'Company models')
      editor.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(saveCalls.at(-1)?.upstreams[0]).toMatchObject({ id: 'deepseek', label: 'Company models' })
    expect(saveCalls.at(-1)?.routes).toEqual(config.routes)
    await click(tab('Routing groups'))
    expect(container.textContent).toContain('Company models/deepseek-chat')
  })

  it('adds a provider from a preset', async () => {
    await render()
    await click(tab('Providers'))
    await click(button('Add provider'))
    const preset = container.querySelector<HTMLSelectElement>('.gateway-provider-editor select')
    expect(preset).not.toBeNull()
    await act(async () => setControlValue(preset!, 'openai'))
    const form = container.querySelector<HTMLFormElement>('.gateway-provider-editor')
    expect(form).not.toBeNull()
    await act(async () => {
      form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(saveCalls.at(-1)?.upstreams.map((upstream) => upstream.id)).toContain('openai')
  })

  it('accepts multiple manually entered model ids for a custom provider', async () => {
    await render()
    await click(tab('Providers'))
    await click(button('Add provider'))
    const preset = container.querySelector<HTMLSelectElement>('.gateway-provider-editor select')
    expect(preset).not.toBeNull()
    await act(async () => setControlValue(preset!, ''))
    await click(button('Add model id'))
    await click(button('Add model id'))
    const models = [...container.querySelectorAll<HTMLInputElement>('.gateway-provider-editor input[aria-label="Model id"]')]
    expect(models).toHaveLength(2)
    await act(async () => {
      setControlValue(models[0], 'custom-model-a')
      setControlValue(models[1], 'custom-model-b')
    })
    const form = container.querySelector<HTMLFormElement>('.gateway-provider-editor')
    await act(async () => {
      form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(saveCalls.at(-1)?.upstreams.at(-1)?.models).toEqual(['custom-model-a', 'custom-model-b'])
  })

  it('adds a quick provider with a display name and connects both agents', async () => {
    await render()
    await click(tab('Providers'))
    await act(async () => {
      setControlValue(inputByPlaceholder('API URL'), 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1')
      setControlValue(inputByPlaceholder('Model id'), 'deepseek-v4.1-flash-1017')
      setControlValue(inputByPlaceholder('API key'), 'sk-test-key')
      setControlValue(inputByPlaceholder('Display name'), '  Aliyun Bailian  ')
    })
    await click(button('Add and connect'))
    const saved = saveCalls.at(-1)
    expect(saved?.upstreams.at(-1)).toMatchObject({
      baseURL: 'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic',
      driver: 'anthropic-compatible',
      label: 'Aliyun Bailian',
      apiKey: 'sk-test-key',
      models: ['deepseek-v4.1-flash-1017'],
    })
    expect(saved?.routes['deepseek-v4.1-flash-1017']).toHaveLength(1)
    expect(saved?.routes['deepseek-v4.1-flash-1017'][0].provider).toBe(saved?.upstreams.at(-1)?.id)
    await click(tab('Routing groups'))
    expect(container.textContent).toContain('Aliyun Bailian/deepseek-v4.1-flash-1017')
    expect(appliedAgents).toEqual(expect.arrayContaining(['omp', 'claude']))
  })

  it.each([
    ['OpenAI', 'openai-compatible', 'https://api.deepseek.com/v1/chat/completions', 'https://api.deepseek.com/v1'],
    ['Anthropic', 'anthropic-compatible', 'https://provider.example/v1/messages', 'https://provider.example'],
  ])('uses the manually selected %s format for quick add', async (_name, driver, url, baseURL) => {
    await render()
    await click(tab('Providers'))
    const format = container.querySelector<HTMLSelectElement>('.gateway-quick select[aria-label="API format"]')!
    expect(format.value).toBe('')
    await act(async () => {
      setControlValue(inputByPlaceholder('API URL'), url)
      setControlValue(inputByPlaceholder('Model id'), 'quick-model')
      setControlValue(format, driver)
    })
    await click(button('Add and connect'))
    expect(saveCalls.at(-1)?.upstreams.at(-1)).toMatchObject({ driver, baseURL, models: ['quick-model'] })
    expect(format.value).toBe('')
  })

  it('creates a routing group with its first member', async () => {
    await render()
    await click(tab('Routing groups'))
    await act(async () => setControlValue(inputByPlaceholder('New group name'), 'backup'))
    await click(button('Create group'))
    expect(saveCalls.at(-1)?.routes.backup).toEqual([{ provider: 'deepseek', model: 'deepseek-chat' }])
  })

  it('adds a template group and shows automatic groups', async () => {
    await render(traceEntries, twoProviders)
    await click(tab('Routing groups'))
    expect(container.textContent).toContain('auto-deepseek-chat')
    const cards = [...container.querySelectorAll<HTMLElement>('.gateway-template')]
    expect(cards).toHaveLength(2)
    expect(cards.map((item) => item.querySelector('strong')?.textContent)).toEqual(['Failover candidates', 'Round-robin candidates'])
    expect(container.textContent).not.toContain('Hard to strong')
    expect(container.textContent).not.toContain('Cheap first')
    expect(container.textContent).not.toContain('Plan first')
    expect(container.textContent).not.toContain('Fastest first')
    expect(saveCalls).toHaveLength(0)
    const card = cards.find((item) => item.textContent?.includes('Failover candidates'))
    expect(card).toBeDefined()
    const add = [...card!.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent?.trim() === 'Add')
    await click(add!)
    expect(saveCalls.at(-1)?.routes.steady).toEqual([
      { provider: 'deepseek', model: 'deepseek-chat' },
      { provider: 'openai', model: 'deepseek-chat' },
    ])
    expect(saveCalls.at(-1)?.strategy).toBe(config.strategy)
    expect(saveCalls.at(-1)?.routes.fast).toEqual(twoProviders.routes.fast)
  })

  it('persists routing settings', async () => {
    await render(traceEntries, twoProviders)
    await click(tab('Routing groups'))
    await click(button('Goes to the back'))
    expect(saveCalls.at(-1)?.defaults?.sink).toBe(true)
    const autoSwitch = container.querySelector<HTMLButtonElement>('button[role="switch"]')
    expect(autoSwitch).not.toBeNull()
    await click(autoSwitch!)
    expect(saveCalls.at(-1)?.autoGroups?.enabled).toBe(false)
  })

  it('saves automatic switching settings', async () => {
    await render(traceEntries, { ...config, autoSwitch: { enabled: true, strategy: 'health', intervalSeconds: 30, windowMinutes: 15 } })
    await click(tab('Settings'))
    const checkbox = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find((input) => input.closest('label')?.textContent?.includes('Enable auto switch'))
    expect(checkbox?.checked).toBe(true)
    const strategy = container.querySelector<HTMLSelectElement>('.gateway-config select')
    expect(strategy).not.toBeNull()
    await act(async () => setControlValue(strategy!, 'rotate'))
    await click(button('Apply settings'))
    expect(saveCalls.at(-1)?.autoSwitch).toEqual({ enabled: true, strategy: 'rotate', intervalSeconds: 30, windowMinutes: 15 })
  })

  it('switches the global routing mode', async () => {
    await render()
    await click(tab('Routing groups'))
    await click(button('Round robin'))
    expect(saveCalls.at(-1)?.strategy).toBe('rotate')
  })

  it('connects and disconnects an agent through the gateway', async () => {
    await render()
    await click(tab('Agents'))
    expect(container.textContent).toContain('Claude Code')
    await click(button('Connect'))
    expect(appliedAgents).toContain('omp')
    await click(button('Disconnect'))
    expect(restoredAgents).toContain('omp')
  })

  it('only offers agents whose plugin is installed', async () => {
    const plugins: CodingCliPluginStatus[] = [
      { id: 'omp', name: 'OMP', version: '1.0.0', installed: true, enabled: true, compatible: true, available: true, ready: true },
      { id: 'claude', name: 'Claude Code', version: '1.0.0', installed: false, enabled: false, compatible: true, available: false, ready: false },
    ]
    await act(async () => {
      root.render(<GatewaySettings bridge={bridge()} plugins={plugins} />)
    })
    await click(tab('Agents'))
    expect([...container.querySelectorAll('.gateway-agent strong')].map((node) => node.textContent)).toEqual(['OMP'])
  })

  it('summarizes and clears the routing trace', async () => {
    await render()
    expect(container.textContent).toContain('fast')
    expect(container.textContent).toContain('success')
    await click(button('Clear trace'))
    expect(clearCalls).toBe(1)
    expect(container.textContent).not.toContain('success')
  })
})
