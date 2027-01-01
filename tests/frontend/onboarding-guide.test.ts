import { describe, expect, it } from 'vitest'
import { buildOnboardingChecklist, type OnboardingGuideInput } from '../../src/lib/onboarding-guide'
import type { CodingCliPluginStatus, PrimeModelCatalog } from '../../src/types/api'

const readyPlugin: CodingCliPluginStatus = {
  id: 'omp',
  name: 'OMP',
  version: '1.0.0',
  installed: true,
  enabled: true,
  compatible: true,
  available: true,
  ready: true,
  executableVersion: '1.2.3',
}

type Provider = PrimeModelCatalog['providers'][number]

function provider(overrides: Partial<Provider> = {}): Provider {
  return {
    id: 'openai-codex',
    name: 'OpenAI Codex',
    authMethod: 'external',
    configured: true,
    authLabel: 'Credentials managed by the omp CLI',
    modelCount: 1,
    availableModelCount: 1,
    enabled: true,
    ...overrides,
  }
}

function catalog(...providers: Provider[]): PrimeModelCatalog {
  return {
    primeVersion: '0.7.0',
    refreshedAt: '2026-08-06T00:00:00.000Z',
    models: [],
    providers,
  }
}

describe('onboarding guide checklist', () => {
  it('builds a ready provider configuration checklist without claiming live connectivity or exposing auth labels', () => {
    const zh = buildOnboardingChecklist({
      zh: true,
      harness: 'omp',
      cliPlugins: [readyPlugin],
      providerCatalog: catalog(provider()),
      projectId: 'a',
      projectPath: '/repo',
    })
    expect(zh.complete).toBe(true)
    expect(zh.title).toBe('新手引导检查清单')
    expect(zh.items.map((item) => item.status)).toEqual(['ready', 'ready', 'ready'])
    expect(zh.items[0].detail).toContain('OMP 已检测并启用 (1.2.3)')
    expect(zh.items[1].id).toBe('provider')
    expect(zh.items[1].title).toBe('检查模型提供方配置')
    expect(zh.items[1].detail).toContain('提供方配置已就绪：OpenAI Codex（1 个可用模型）')
    expect(zh.items[1].detail).toContain('配置检查不代表已验证真实连接')
    expect(zh.items[1].detail).not.toContain('Credentials managed by the omp CLI')
    expect(zh.items[2].detail).toBe('当前项目：/repo')
    expect(zh.nextStep).toContain('未执行真实连接测试')
    expect(JSON.stringify(zh)).not.toContain('已登录')
    expect(JSON.stringify(zh)).not.toContain('登录成功')

    const en = buildOnboardingChecklist({
      zh: false,
      harness: 'omp',
      cliPlugins: [readyPlugin],
      providerCatalog: catalog(provider()),
      projectId: 'a',
      projectPath: '/repo',
    })
    expect(en.complete).toBe(true)
    expect(en.items[0].detail).toContain('OMP is detected and enabled (1.2.3)')
    expect(en.items[1].title).toBe('Check model provider configuration')
    expect(en.items[1].detail).toContain('Provider configuration is ready: OpenAI Codex (1 available models)')
    expect(en.items[1].detail).toContain('does not verify live connectivity')
    expect(JSON.stringify(en)).not.toContain('Credentials managed by the omp CLI')
    expect(en.nextStep).toContain('live connectivity was not tested')
  })

  it('reports disabled, model-less, unconfigured and missing provider catalogs accurately', () => {
    const base: OnboardingGuideInput = {
      zh: false,
      harness: 'omp',
      cliPlugins: [readyPlugin],
      projectId: 'a',
      projectPath: '/repo',
    }

    const disabled = buildOnboardingChecklist({
      ...base,
      providerCatalog: catalog(provider({ configured: true, enabled: false, availableModelCount: 1 })),
    })
    expect(disabled.complete).toBe(false)
    expect(disabled.items[1].status).toBe('missing')
    expect(disabled.items[1].detail).toBe('All configured providers are disabled.')
    expect(disabled.items[1].advice).toContain('Enable at least one configured provider')

    const noModels = buildOnboardingChecklist({
      ...base,
      providerCatalog: catalog(provider({ configured: true, enabled: true, availableModelCount: 0 })),
    })
    expect(noModels.complete).toBe(false)
    expect(noModels.items[1].status).toBe('missing')
    expect(noModels.items[1].detail).toBe('Configured and enabled providers have no available models.')
    expect(noModels.items[1].advice).toContain('at least one available model')

    const unconfigured = buildOnboardingChecklist({
      ...base,
      providerCatalog: catalog(provider({ configured: false, enabled: true, availableModelCount: 2 })),
    })
    expect(unconfigured.complete).toBe(false)
    expect(unconfigured.items[1].status).toBe('missing')
    expect(unconfigured.items[1].detail).toBe('No configured provider was found in the provider catalog.')
    expect(unconfigured.items[1].advice).toContain('configure a provider')
    expect(JSON.stringify(unconfigured)).not.toContain('Credentials managed by the omp CLI')

    const missingCatalog = buildOnboardingChecklist({ ...base, providerCatalog: null })
    expect(missingCatalog.items[1].status).toBe('unknown')
    expect(missingCatalog.items[1].detail).toBe('The provider catalog is not available from the current App state.')
    expect(missingCatalog.items[1].advice).toContain('refresh the catalog')
    expect(missingCatalog.nextStep).toContain('Open Settings > Providers')

    const emptyCatalog = buildOnboardingChecklist({ ...base, providerCatalog: catalog() })
    expect(emptyCatalog.items[1].status).toBe('unknown')
    expect(emptyCatalog.items[1].detail).toBe('The provider catalog is not available from the current App state.')

    const mixedCatalog = buildOnboardingChecklist({
      ...base,
      providerCatalog: catalog(provider({ id: 'disabled', name: 'Disabled', enabled: false }), provider({ id: 'ready', name: 'Ready', availableModelCount: 3 })),
    })
    expect(mixedCatalog.items[1].status).toBe('ready')
    expect(mixedCatalog.items[1].detail).toContain('Ready (3 available models)')
  })

  it('explicitly reports unknown detection and non-OMP provider state instead of guessing', () => {
    const missingState = buildOnboardingChecklist({
      zh: false,
      harness: 'omp',
      projectId: 'a',
      projectPath: '/repo',
    })
    expect(missingState.complete).toBe(false)
    expect(missingState.items.slice(0, 2).map((item) => item.status)).toEqual(['unknown', 'unknown'])
    expect(missingState.items[0].detail).toContain('No detection result')
    expect(missingState.items[1].detail).toContain('provider catalog is not available')
    expect(missingState.nextStep).toContain('Detect again')

    const unknownOtherCli = buildOnboardingChecklist({
      zh: false,
      harness: 'claude',
      cliPlugins: [{ ...readyPlugin, id: 'claude', name: 'Claude Code' }],
      providerCatalog: catalog(provider()),
      projectId: 'a',
      projectPath: '/repo',
    })
    expect(unknownOtherCli.items[0].status).toBe('ready')
    expect(unknownOtherCli.items[1].status).toBe('unknown')
    expect(unknownOtherCli.items[1].detail).toContain('Claude Code')
    expect(unknownOtherCli.items[1].advice).toContain('Claude Code provider configuration')
    expect(unknownOtherCli.nextStep).toContain('Claude Code provider configuration')

    const grokPlugin = { ...readyPlugin, id: 'grok-build', name: 'Grok Build' } as unknown as CodingCliPluginStatus
    const staleGrokStatus = {
      zh: false,
      harness: 'grok-build',
      cliPlugins: [grokPlugin],
      providerCatalog: catalog(provider()),
      projectId: 'a',
      projectPath: '/repo',
      grokBuildStatus: { status: 'logged-in', email: 'private@example.test' },
    } as unknown as OnboardingGuideInput
    const grok = buildOnboardingChecklist(staleGrokStatus)
    expect(grok.items[1].status).toBe('unknown')
    expect(grok.items[1].detail).toContain('Provider configuration for Grok Build is not available')
    expect(JSON.stringify(grok)).not.toContain('signed in')
    expect(JSON.stringify(grok)).not.toContain('private@example.test')
  })

  it('turns missing CLI, plugin and provider facts into actionable next steps', () => {
    const missingCli: CodingCliPluginStatus = {
      ...readyPlugin,
      available: false,
      ready: false,
      installed: false,
      executableVersion: undefined,
      executableIssue: 'not-found',
    }
    const cli = buildOnboardingChecklist({
      zh: false,
      harness: 'omp',
      cliPlugins: [missingCli],
      providerCatalog: catalog(provider({ configured: false, availableModelCount: 0 })),
      projectId: 'a',
      projectPath: '/repo',
    })
    expect(cli.items[0].status).toBe('missing')
    expect(cli.items[0].detail).toContain('was not detected')
    expect(cli.items[0].advice).toContain('add it to PATH')
    expect(cli.items[1].status).toBe('missing')
    expect(cli.items[1].detail).toContain('No configured provider')
    expect(cli.items[1].advice).toContain('configure a provider')
    expect(cli.nextStep).toContain('add it to PATH')

    const invalidPath = buildOnboardingChecklist({
      zh: true,
      harness: 'omp',
      cliPlugins: [{ ...readyPlugin, available: false, ready: false, executableIssue: 'invalid-path' }],
      providerCatalog: catalog(provider()),
      projectId: 'a',
      projectPath: '/repo',
    })
    expect(invalidPath.items[0].advice).toContain('修正可执行文件路径')

    const incompatible = buildOnboardingChecklist({
      zh: false,
      harness: 'omp',
      cliPlugins: [{ ...readyPlugin, compatible: false, ready: false }],
      providerCatalog: catalog(provider()),
      projectId: 'a',
      projectPath: '/repo',
    })
    expect(incompatible.items[0].advice).toContain('Update AIO')

    const disabled = buildOnboardingChecklist({
      zh: false,
      harness: 'omp',
      cliPlugins: [{ ...readyPlugin, enabled: false, ready: false }],
      providerCatalog: catalog(provider()),
      projectId: 'a',
      projectPath: '/repo',
    })
    expect(disabled.items[0].advice).toContain('Enable this plugin')
  })

  it('shows a project selection prompt when no project is selected', () => {
    const zh = buildOnboardingChecklist({ zh: true, harness: 'omp', cliPlugins: [readyPlugin], providerCatalog: catalog(provider()) })
    expect(zh.complete).toBe(false)
    expect(zh.items[2].status).toBe('missing')
    expect(zh.items[2].detail).toBe('尚未选择项目。')
    expect(zh.nextStep).toContain('侧边栏选择或添加项目')
    const en = buildOnboardingChecklist({ zh: false, harness: 'omp', cliPlugins: [readyPlugin], providerCatalog: catalog(provider()) })
    expect(en.items[2].detail).toBe('No project is selected.')
    expect(en.nextStep).toContain('Choose or add a project')
  })
})
