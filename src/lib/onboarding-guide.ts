import type { CodingCliPluginStatus, PrimeModelCatalog } from '@/types/api'

export type OnboardingCheckId = 'cli' | 'provider' | 'project'
export type OnboardingCheckStatus = 'ready' | 'missing' | 'unknown'

export interface OnboardingCheck {
  id: OnboardingCheckId
  status: OnboardingCheckStatus
  title: string
  detail: string
  advice: string
}

export interface OnboardingChecklist {
  title: string
  items: OnboardingCheck[]
  nextStep: string
  complete: boolean
}

export interface OnboardingGuideInput {
  zh: boolean
  harness?: string
  cliPlugins?: readonly CodingCliPluginStatus[]
  providerCatalog?: PrimeModelCatalog | null
  projectId?: string
  projectPath?: string
}

function cliDetectionCheck(input: OnboardingGuideInput): OnboardingCheck {
  const { zh, harness, cliPlugins } = input
  const plugin = harness && cliPlugins ? cliPlugins.find((item) => item.id === harness) : undefined
  const name = plugin?.name || harness?.toUpperCase() || (zh ? '当前 CLI' : 'the active CLI')
  const title = zh ? '安装并启用 CLI' : 'Install and enable the CLI'

  if (!harness || !cliPlugins) {
    return {
      id: 'cli',
      status: 'unknown',
      title,
      detail: zh ? `未收到 ${name} 的检测结果。` : `No detection result is available for ${name}.`,
      advice: zh
        ? '请在插件页的“编程智能体插件”区域点击“重新检测”；若仍未出现，请安装 CLI 后再检测。'
        : 'Use Detect again in Coding agent plugins on this page; if it is still missing, install the CLI and detect again.',
    }
  }
  if (!plugin) {
    return {
      id: 'cli',
      status: 'unknown',
      title,
      detail: zh ? `检测结果中没有 ${name} 的状态。` : `The detection results do not include a status for ${name}.`,
      advice: zh ? '请在插件页的“编程智能体插件”区域点击“重新检测”，确认当前 CLI 已安装并启用。' : 'Use Detect again in Coding agent plugins to confirm the active CLI is installed and enabled.',
    }
  }
  if (plugin.ready) {
    const version = plugin.executableVersion ? ` (${plugin.executableVersion})` : ''
    return {
      id: 'cli',
      status: 'ready',
      title,
      detail: zh ? `${name} 已检测并启用${version}。` : `${name} is detected and enabled${version}.`,
      advice: zh ? '无需操作。' : 'No action needed.',
    }
  }
  if (!plugin.available) {
    const issue = plugin.executableIssue
    const detail = zh
      ? `${name} 未检测到 CLI${issue === 'invalid-path' || issue === 'override-invalid' ? '，配置的可执行文件路径无效。' : '。'}`
      : `${name} was not detected${issue === 'invalid-path' || issue === 'override-invalid' ? ', and the configured executable path is invalid.' : '.'}`
    const advice =
      issue === 'invalid-path' || issue === 'override-invalid'
        ? zh
          ? '请在“编程智能体插件”中修正可执行文件路径或恢复自动检测，然后重新检测。'
          : 'Fix the executable path or restore automatic detection under Coding agent plugins, then detect again.'
        : zh
          ? '请在“编程智能体插件”中安装 CLI、将它加入 PATH，或配置可执行文件路径，然后重新检测。'
          : 'Install the CLI, add it to PATH, or configure its executable path under Coding agent plugins, then detect again.'
    return { id: 'cli', status: 'missing', title, detail, advice }
  }
  if (!plugin.compatible) {
    return {
      id: 'cli',
      status: 'missing',
      title,
      detail: zh ? `${name} 的插件与当前 AIO 版本不兼容。` : `The ${name} plugin is incompatible with this AIO version.`,
      advice: zh ? '请更新 AIO 或使用兼容的插件版本后重新检测。' : 'Update AIO or use a compatible plugin version, then detect again.',
    }
  }
  if (!plugin.installed) {
    return {
      id: 'cli',
      status: 'missing',
      title,
      detail: zh ? `${name} 的插件尚未安装。` : `The ${name} plugin is not installed.`,
      advice: zh ? '请在“编程智能体插件”中安装并启用该插件。' : 'Install and enable this plugin under Coding agent plugins.',
    }
  }
  if (!plugin.enabled) {
    return {
      id: 'cli',
      status: 'missing',
      title,
      detail: zh ? `${name} 的插件已禁用。` : `The ${name} plugin is disabled.`,
      advice: zh ? '请在“编程智能体插件”中启用该插件。' : 'Enable this plugin under Coding agent plugins.',
    }
  }
  return {
    id: 'cli',
    status: 'missing',
    title,
    detail: zh ? `${name} 尚未就绪。` : `${name} is not ready yet.`,
    advice: zh ? '请在“编程智能体插件”中检查插件状态并重新检测。' : 'Check the plugin status under Coding agent plugins and detect again.',
  }
}

function providerConfigurationCheck(input: OnboardingGuideInput): OnboardingCheck {
  const { zh, harness, cliPlugins, providerCatalog } = input
  const plugin = harness && cliPlugins ? cliPlugins.find((item) => item.id === harness) : undefined
  const name = plugin?.name || harness?.toUpperCase() || (zh ? '当前 CLI' : 'the active CLI')
  const title = zh ? '检查模型提供方配置' : 'Check model provider configuration'

  if (harness !== 'omp') {
    return {
      id: 'provider',
      status: 'unknown',
      title,
      detail: zh ? `当前 App 状态未提供 ${name} 的提供方配置信息。` : `Provider configuration for ${name} is not available from the current App state.`,
      advice: zh
        ? `请在“设置”中查看 ${name} 的提供方配置，或在终端中完成提供方设置；AIO 不会读取凭据。`
        : `Check ${name} provider configuration in Settings or complete provider setup in a terminal; AIO does not read credentials.`,
    }
  }

  if (!providerCatalog || providerCatalog.providers.length === 0) {
    return {
      id: 'provider',
      status: 'unknown',
      title,
      detail: zh ? '无法从当前 App 状态读取提供方目录。' : 'The provider catalog is not available from the current App state.',
      advice: zh
        ? '请打开“设置 > 提供方”刷新目录，并确认至少有一个提供方已配置、已启用且至少有一个可用模型。'
        : 'Open Settings > Providers to refresh the catalog, and confirm a provider is configured, enabled, and has at least one available model.',
    }
  }

  const providers = providerCatalog.providers
  const ready = providers.find((provider) => provider.configured && provider.enabled && provider.availableModelCount > 0)
  if (ready) {
    return {
      id: 'provider',
      status: 'ready',
      title,
      detail: zh
        ? `提供方配置已就绪：${ready.name}（${ready.availableModelCount} 个可用模型）。配置检查不代表已验证真实连接。`
        : `Provider configuration is ready: ${ready.name} (${ready.availableModelCount} available models). A configuration check does not verify live connectivity.`,
      advice: zh ? '无需操作。' : 'No action needed.',
    }
  }

  const configured = providers.filter((provider) => provider.configured)
  if (configured.length === 0) {
    return {
      id: 'provider',
      status: 'missing',
      title,
      detail: zh ? '提供方目录中没有已配置的提供方。' : 'No configured provider was found in the provider catalog.',
      advice: zh
        ? '请打开“设置 > 提供方”完成提供方配置，并确认已启用且至少有一个可用模型；AIO 不会读取凭据。'
        : 'Open Settings > Providers to configure a provider and confirm it is enabled with at least one available model; AIO does not read credentials.',
    }
  }

  const enabled = configured.filter((provider) => provider.enabled)
  if (enabled.length === 0) {
    return {
      id: 'provider',
      status: 'missing',
      title,
      detail: zh ? '已配置的提供方均已禁用。' : 'All configured providers are disabled.',
      advice: zh
        ? '请在“设置 > 提供方”启用至少一个已配置的提供方，并确认它至少有一个可用模型。'
        : 'Enable at least one configured provider in Settings > Providers, and confirm it has an available model.',
    }
  }

  return {
    id: 'provider',
    status: 'missing',
    title,
    detail: zh ? '已配置并启用的提供方没有可用模型。' : 'Configured and enabled providers have no available models.',
    advice: zh
      ? '请在“设置 > 提供方”为已启用的提供方启用或配置至少一个可用模型，然后刷新模型目录。'
      : 'Enable or configure at least one available model for an enabled provider in Settings > Providers, then refresh the model catalog.',
  }
}

function projectSelectionCheck(input: OnboardingGuideInput): OnboardingCheck {
  const { zh, projectId, projectPath } = input
  const title = zh ? '选择项目' : 'Select a project'
  if (projectId?.trim() && projectPath?.trim()) {
    return {
      id: 'project',
      status: 'ready',
      title,
      detail: zh ? `当前项目：${projectPath}` : `Current project: ${projectPath}`,
      advice: zh ? '无需操作。' : 'No action needed.',
    }
  }
  return {
    id: 'project',
    status: 'missing',
    title,
    detail: zh ? '尚未选择项目。' : 'No project is selected.',
    advice: zh ? '请先在侧边栏选择或添加项目，再回到插件页绑定“新手引导”。' : 'Choose or add a project in the sidebar, then return to Plugins to bind the onboarding guide.',
  }
}

export function buildOnboardingChecklist(input: OnboardingGuideInput): OnboardingChecklist {
  const items = [cliDetectionCheck(input), providerConfigurationCheck(input), projectSelectionCheck(input)]
  const next = items.find((item) => item.status !== 'ready')
  return {
    title: input.zh ? '新手引导检查清单' : 'Onboarding checklist',
    items,
    nextStep:
      next?.advice ??
      (input.zh ? '所有检查项已就绪；仅基于现有配置与检测状态，未执行真实连接测试。' : 'All checks are ready based on current configuration and detection state; live connectivity was not tested.'),
    complete: !next,
  }
}

export function onboardingStatusLabel(status: OnboardingCheckStatus, zh: boolean): string {
  if (status === 'ready') return zh ? '已就绪' : 'Ready'
  if (status === 'unknown') return zh ? '未知' : 'Unknown'
  return zh ? '待完成' : 'Action needed'
}
