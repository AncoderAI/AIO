import { Bot, BrainCircuit, SlidersHorizontal, SquareTerminal, X } from 'lucide-react'
import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { HeadlessBotWorkspace, type HeadlessBotWorkspaceHandle } from './HeadlessBotWorkspace'
import type { FilePreviewLink } from '@/lib/file-preview-link'
import { isNotGitRepository } from '@/lib/errors'
import { useI18n } from '@/lib/i18n'
import { MenuSelect } from './ui'
import { useChoiceFrequency } from '@/hooks/useChoiceFrequency'
import { useGrokBuildStatus } from '@/hooks/useGrokBuildStatus'
import { useModelCatalog } from '@/hooks/useModelCatalog'
import type { CodingCliPluginStatus, HeadlessProvider, HeadlessSession, MessageEnterAction, TerminalAgent } from '@/types/api'
import './HeadlessWorkspaceTabs.css'

interface HeadlessWorkspaceTab {
  id: string
  projectId: string
  cwd: string
  ownerProjectId: string
  sourceCwd: string
  sourceBranch?: string
  provider: HeadlessProvider
  companionProvider?: HeadlessProvider
  role?: 'bot'
  botConversationId?: string
  ordinal: number
  running: boolean
  runningModelRoute?: string
  codexModel?: string
  codexReasoningEffort?: string
  grokBuildModel?: string
  initialSession?: HeadlessSession
  resume?: string
  branch?: string
  preparing?: boolean
  preparationError?: string
}

interface TabScope {
  tabs: HeadlessWorkspaceTab[]
  activeId: string
  codexModel?: string
  codexReasoningEffort?: string
}

interface TabPreparation {
  scope: string
  root: string
  provider: Exclude<HeadlessProvider, 'grok-build'>
  role?: 'bot'
  generation: number
  idle: boolean
  submitted: boolean
  worktreeId?: string
}

export interface HeadlessWorkspaceTabsHandle {
  openTab(provider: HeadlessProvider, role?: 'bot'): void
  showConversation(projectId?: string, cwd?: string): void
  restoreSession(session: HeadlessSession, projectCwd: string, ownerProjectId?: string): void
}

const LEGACY_ID = 'conversation'
const PROVIDER_NAMES: Record<HeadlessProvider, string> = { pi: 'PI', omp: 'OMP', claude: 'Claude Code', codex: 'Codex', 'grok-build': 'Grok Build' }
const EFFORT_LABELS: Record<string, [string, string]> = {
  none: ['关闭', 'None'], minimal: ['极低', 'Minimal'], low: ['低', 'Low'], medium: ['中', 'Medium'],
  high: ['高', 'High'], xhigh: ['超高', 'Extra high'], max: ['最高', 'Max'], ultra: ['极限', 'Ultra'],
}

function scopeKey(projectId?: string, cwd?: string): string | undefined {
  return projectId && cwd ? `${projectId}\0${cwd}` : undefined
}

export const HeadlessWorkspaceTabs = forwardRef<HeadlessWorkspaceTabsHandle, {
  projectId?: string
  cwd?: string
  branch?: string
  nonGitProject?: boolean
  defaultProvider?: TerminalAgent
  cliPlugins?: CodingCliPluginStatus[]
  legacy(visible: boolean, controls: ReactNode, codexModel?: string, codexReasoningEffort?: string): ReactNode
  legacyTitle?: string
  messageEnterAction?: MessageEnterAction | 'send' | 'newline'
  getModelRoute?(provider: HeadlessProvider): string | undefined
  resolveModelRoute?(provider: HeadlessProvider, fallback?: string): Promise<string | undefined>
  renderModelPicker?(provider: HeadlessProvider | undefined, role: 'ordinary' | 'bot', disabled: boolean, route?: string, companion?: boolean): ReactNode
  onActiveHistoryChange?(id?: string): void
  onError?(error: unknown): void
  onOpenFileLink?(cwd: string, file: FilePreviewLink): void
}>(function HeadlessWorkspaceTabs({ projectId, cwd, branch, nonGitProject, defaultProvider, cliPlugins, legacy, legacyTitle, messageEnterAction, getModelRoute, resolveModelRoute, renderModelPicker, onActiveHistoryChange, onError, onOpenFileLink }, forwardedRef) {
  const { locale, t } = useI18n()
  const grokBuild = useGrokBuildStatus()
  const grokBuildReady = grokBuild?.status === 'logged-in' && grokBuild.enabled !== false
  const cliFrequency = useChoiceFrequency('headless-cli')
  const botFrequency = useChoiceFrequency('headless-bot')
  const [scopes, setScopes] = useState<Record<string, TabScope>>({})
  const grokCatalog = useModelCatalog('aio.grok-build.models.v1', grokBuildReady ? grokBuild.email ?? '' : undefined,
    () => window.prime?.grokBuild?.listModels?.() ?? Promise.resolve([]))
  const codexCatalog = useModelCatalog('aio.codex.models.v1', cwd,
    (projectRoot) => window.prime?.headless?.listCodexModels?.(projectRoot) ?? Promise.resolve([]))
  const preparations = useRef(new Map<string, TabPreparation>())
  const workspaceRefs = useRef(new Map<string, HeadlessBotWorkspaceHandle>())
  const activeTabRef = useRef<HTMLButtonElement>(null)
  const currentScope = scopeKey(projectId, cwd)
  const visibleScope = currentScope ? scopes[currentScope] ?? { tabs: [], activeId: LEGACY_ID } : { tabs: [], activeId: LEGACY_ID }
  const copy = locale === 'zh-CN' ? {
    conversation: '对话', ordinary: '新建无头任务', bot: '新建无头 Bot', close: '关闭 {name}', cancelClose: '取消任务并关闭 {name}', unavailable: '不可用', running: '正在运行',
  } : {
    conversation: 'Conversation', ordinary: 'New headless task', bot: 'New headless Bot', close: 'Close {name}', cancelClose: 'Cancel task and close {name}', unavailable: 'Unavailable', running: 'Running',
  }

  const updateTab = useCallback((key: string, id: string, changes: Partial<HeadlessWorkspaceTab>) => {
    setScopes((current) => {
      const scope = current[key]
      if (!scope?.tabs.some((tab) => tab.id === id)) return current
      return { ...current, [key]: { ...scope, tabs: scope.tabs.map((tab) => tab.id === id ? { ...tab, ...changes } : tab) } }
    })
  }, [])

  const discardWorktree = useCallback((root: string, id: string) => {
    void window.prime?.projects.discardUnusedAgentWorktree?.(root, id).catch((error: unknown) => onError?.(error))
  }, [onError])

  const prepareTab = useCallback(async (id: string, entry: TabPreparation) => {
    const generation = ++entry.generation
    entry.idle = false
    const current = () => preparations.current.get(id) === entry && entry.generation === generation
    try {
      const create = window.prime?.projects.createAgentWorktree
      if (!create) throw new Error('Session worktree creation is unavailable')
      const target = await create(entry.root, { kind: 'headless', agent: entry.provider, role: entry.role })
      if (!current()) {
        discardWorktree(entry.root, target.id)
        return
      }
      entry.worktreeId = target.id
      updateTab(entry.scope, id, { preparing: false, projectId: target.projectId, cwd: target.cwd, branch: target.branch })
    } catch (error) {
      if (!current()) return
      if (isNotGitRepository(error)) {
        preparations.current.delete(id)
        updateTab(entry.scope, id, { preparing: false, cwd: entry.root })
      } else {
        updateTab(entry.scope, id, { preparing: false, preparationError: (error instanceof Error ? error.message : String(error)) || 'Session worktree creation failed' })
        onError?.(error)
      }
    }
  }, [discardWorktree, onError, updateTab])

  // A finished session that committed nothing has its worktree and branch recycled. Keep the
  // transcript in the tab and prepare a fresh worktree so the next message still runs isolated.
  useEffect(() => {
    const subscribe = window.prime?.headless?.onWorktreeRecycled
    if (!subscribe) return
    return subscribe(({ worktreeId }) => {
      const recycled = [...preparations.current.entries()]
        .filter(([, entry]) => entry.worktreeId === worktreeId)
        .map(([id]) => id)
      if (!recycled.length) return
      for (const id of recycled) {
        const entry = preparations.current.get(id)!
        entry.worktreeId = undefined
        entry.idle = true
        entry.submitted = false
      }
      const stale = new Set(recycled)
      setScopes((current) => {
        let changed = false
        const next = Object.fromEntries(Object.entries(current).map(([key, scope]) => {
          const tabs = scope.tabs.map((tab) => stale.has(tab.id)
            ? { ...tab, preparing: true, preparationError: undefined, branch: undefined }
            : tab)
          if (tabs.some((tab, index) => tab !== scope.tabs[index])) changed = true
          return [key, { ...scope, tabs }]
        }))
        return changed ? next : current
      })
    })
  }, [])

  const draftChanged = (id: string, hasContent: boolean) => {
    const entry = preparations.current.get(id)
    if (!entry || entry.submitted) return
    if (hasContent) {
      if (entry.idle) void prepareTab(id, entry)
    } else if (!entry.idle) {
      entry.idle = true
      entry.generation++
      if (entry.worktreeId) discardWorktree(entry.root, entry.worktreeId)
      entry.worktreeId = undefined
      updateTab(entry.scope, id, { preparing: true, preparationError: undefined, branch: undefined })
    }
  }

  const openTab = useCallback((provider: HeadlessProvider, role?: 'bot') => {
    if (!projectId || !cwd) return
    if (provider === 'grok-build' && !grokBuildReady) return
    const key = scopeKey(projectId, cwd)!
    // Tab ids also scope persisted pending input. A random id prevents a new
    // tab from inheriting a stale queue left by an earlier AIO run.
    const id = crypto.randomUUID()
    const preparing = !nonGitProject && provider !== 'grok-build'
    setScopes((current) => {
      const scope = current[key] ?? { tabs: [], activeId: LEGACY_ID }
      const activeTab = scope.tabs.find((candidate) => candidate.id === scope.activeId)
      const ordinal = Math.max(0, ...scope.tabs.filter((tab) => tab.provider === provider && tab.role === role).map((tab) => tab.ordinal)) + 1
      const tab: HeadlessWorkspaceTab = {
        id,
        projectId,
        cwd,
        ownerProjectId: projectId,
        sourceCwd: cwd,
        sourceBranch: branch,
        preparing,
        provider,
        ...(role === 'bot' ? { companionProvider: activeTab && !activeTab.role ? activeTab.provider : defaultProvider } : {}),
        role,
        ...(role === 'bot' ? { botConversationId: crypto.randomUUID() } : {}),
        ordinal,
        running: false,
      }
      return { ...current, [key]: { ...scope, tabs: [...scope.tabs, tab], activeId: tab.id } }
    })
    if (preparing) {
      const entry = { scope: key, root: cwd, provider, role, generation: 0, idle: false, submitted: false }
      preparations.current.set(id, entry)
      void prepareTab(id, entry)
    }
  }, [branch, cwd, getModelRoute, grokBuildReady, nonGitProject, prepareTab, projectId])

  const showConversation = useCallback((targetProjectId = projectId, targetCwd = cwd) => {
    const targetScope = scopeKey(targetProjectId, targetCwd)
    if (!targetScope) return
    setScopes((current) => ({ ...current, [targetScope]: { ...(current[targetScope] ?? { tabs: [] }), activeId: LEGACY_ID } }))
  }, [cwd, projectId])

  const restoreSession = useCallback((session: HeadlessSession, projectCwd: string, ownerProjectId = session.projectId) => {
    const key = scopeKey(ownerProjectId, projectCwd)!
    setScopes((current) => {
      const scope = current[key] ?? { tabs: [], activeId: LEGACY_ID }
      const existing = scope.tabs.find((tab) => tab.initialSession?.id === session.id || (
        session.resume && tab.resume === session.resume && tab.provider === session.pluginId && tab.role === session.role
      ))
      if (existing) return { ...current, [key]: { ...scope, activeId: existing.id } }
      const tab: HeadlessWorkspaceTab = {
        id: `history-${session.id}`,
        projectId: session.projectId,
        cwd: session.cwd,
        ownerProjectId,
        sourceCwd: projectCwd,
        provider: session.pluginId,
        role: session.role,
        botConversationId: session.botConversationId ?? (session.role === 'bot' ? session.id : undefined),
        ordinal: 0,
        running: false,
        initialSession: session,
        resume: session.resume,
      }
      return { ...current, [key]: { ...scope, tabs: [...scope.tabs, tab], activeId: tab.id } }
    })
  }, [getModelRoute])

  useImperativeHandle(forwardedRef, () => ({ openTab, showConversation, restoreSession }), [openTab, showConversation, restoreSession])

  const select = (id: string) => {
    if (!currentScope) return
    setScopes((current) => ({ ...current, [currentScope]: { ...(current[currentScope] ?? { tabs: [] }), activeId: id } }))
  }

  const setRunning = (scope: string, id: string, running: boolean, route?: string) => {
    setScopes((current) => {
      const existing = current[scope]
      if (!existing) return current
      return { ...current, [scope]: { ...existing, tabs: existing.tabs.map((tab) => tab.id === id
        ? { ...tab, running, runningModelRoute: running ? route : undefined }
        : tab) } }
    })
  }

  const close = async (scopeKeyValue: string, id: string) => {
    const scope = scopes[scopeKeyValue]
    const tab = scope?.tabs.find((candidate) => candidate.id === id)
    if (!scope || !tab) return
    if (tab.running) await workspaceRefs.current.get(id)?.cancel()
    const entry = preparations.current.get(id)
    preparations.current.delete(id)
    if (entry?.worktreeId && !entry.submitted) discardWorktree(entry.root, entry.worktreeId)
    setScopes((current) => {
      const latest = current[scopeKeyValue]
      if (!latest) return current
      const index = latest.tabs.findIndex((candidate) => candidate.id === id)
      if (index < 0) return current
      const tabs = latest.tabs.filter((candidate) => candidate.id !== id)
      const activeId = latest.activeId === id ? latest.tabs[index + 1]?.id ?? latest.tabs[index - 1]?.id ?? LEGACY_ID : latest.activeId
      return { ...current, [scopeKeyValue]: { tabs, activeId } }
    })
  }

  const status = (provider: HeadlessProvider) => cliPlugins?.find((plugin) => plugin.id === provider)
  const optionDisabled = (provider: HeadlessProvider) => {
    if (provider === 'grok-build') return !grokBuildReady
    if (provider === 'pi') return status(provider)?.ready !== true
    const plugin = status(provider)
    return Boolean(cliPlugins && (!plugin?.installed || !plugin.enabled || !plugin.compatible || !plugin.ready))
  }
  const tabName = (tab: HeadlessWorkspaceTab) => {
    const provider = PROVIDER_NAMES[tab.provider] + (tab.role ? ' Bot' : '')
    return tab.initialSession ? provider : `${provider} ${tab.ordinal}`
  }
  const allTabs = Object.entries(scopes).flatMap(([scope, value]) => value.tabs.map((tab) => ({ scope, tab })))

  useLayoutEffect(() => {
    activeTabRef.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [currentScope, visibleScope.activeId, visibleScope.tabs.length])
  const selectedTab = visibleScope.tabs.find((tab) => tab.id === visibleScope.activeId)
  const activeHistoryId = selectedTab?.initialSession?.id
  useLayoutEffect(() => { onActiveHistoryChange?.(activeHistoryId) }, [activeHistoryId, onActiveHistoryChange])

  const menuOptions = (bot: boolean) => {
    const providers: HeadlessProvider[] = ['omp', 'claude', 'codex']
    if (window.prime?.grokBuild) providers.push('grok-build')
    if (status('pi')) providers.push('pi')
    return providers.map((provider) => ({
      value: provider,
      label: bot ? t(`bot.option.${provider}`) : PROVIDER_NAMES[provider],
      disabled: optionDisabled(provider),
      hint: optionDisabled(provider) ? provider === 'grok-build' ? t('settings.grokBuild.loginHint') : copy.unavailable : undefined,
    }))
  }
  const creationMenus = (tab?: HeadlessWorkspaceTab) => {
    const provider = tab?.role === 'bot' ? tab.companionProvider ?? defaultProvider : tab?.provider ?? defaultProvider
    const bot = tab?.role === 'bot' ? tab.provider : undefined
    const grokPicker = (tab: HeadlessWorkspaceTab) => {
      const key = scopeKey(tab.ownerProjectId, tab.sourceCwd)
      const value = tab.grokBuildModel ?? ''
      const chinese = locale === 'zh-CN'
      const defaultLabel = chinese ? 'AIO 默认模型' : 'AIO default model'
      const selected = value ? grokCatalog.models.find(({ id }) => id === value)?.displayName ?? value : defaultLabel
      const status = grokCatalog.loading ? (chinese ? '正在加载模型…' : 'Loading models…')
        : grokCatalog.error ? (chinese ? '加载失败，重新打开可重试' : 'Loading failed. Reopen to retry')
          : (chinese ? '没有可用模型' : 'No models available')
      const options = grokCatalog.models.map(({ id, displayName, description }) => ({ value: id, label: displayName || id, hint: description ?? id }))
      return <div data-testid="headless-grok-build-model-picker"><MenuSelect compact
        label={tab.role === 'bot' ? (chinese ? 'Grok Build Bot 模型' : 'Grok Build Bot model') : (chinese ? 'Grok Build 模型' : 'Grok Build model')}
        icon={<BrainCircuit size={13} />} value={value}
        valueLabel={tab.running && (tab.runningModelRoute ?? '') !== value ? (chinese ? `下一轮：${selected}` : `Next turn: ${selected}`) : selected}
        disabled={!key || !grokBuildReady || !window.prime?.grokBuild?.listModels}
        groups={[{ key: 'models', options: [{ value: '', label: defaultLabel }, ...(options.length ? options : [{ value: 'status', label: status, disabled: true }])] }]}
        searchPlaceholder={chinese ? '搜索 Grok Build 模型…' : 'Search Grok Build models…'}
        emptySearchLabel={chinese ? '没有匹配模型' : 'No matching models'}
        onOpen={grokCatalog.refreshIfStale}
        onChange={(model) => { if (key) updateTab(key, tab.id, { grokBuildModel: model || undefined }) }}
      /></div>
    }
    const codexPicker = (role: 'ordinary' | 'bot') => {
      const projectRoot = tab?.sourceCwd ?? cwd
      const key = tab ? scopeKey(tab.ownerProjectId, tab.sourceCwd) : currentScope
      const catalog = codexCatalog
      const models = catalog?.models ?? []
      const value = (tab ? tab.codexModel : visibleScope.codexModel) ?? ''
      const effort = tab ? tab.codexReasoningEffort : visibleScope.codexReasoningEffort
      const selectedModel = models.find((entry) => entry.model === value)
      const effortOptions = selectedModel?.supportedReasoningEfforts ?? []
      const name = (model: string) => models.find((entry) => entry.model === model)?.displayName ?? model
      const chinese = locale === 'zh-CN'
      const effortLabel = (item: string) => EFFORT_LABELS[item]?.[chinese ? 0 : 1] ?? item
      const selectedEffort = effort ?? selectedModel?.defaultReasoningEffort
      const saveModel = (codexModel: string, codexReasoningEffort?: string) => {
        if (!key) return
        if (tab) updateTab(key, tab.id, { codexModel, codexReasoningEffort })
        else setScopes((current) => ({
          ...current,
          [key]: { ...(current[key] ?? { tabs: [], activeId: LEGACY_ID }), codexModel, codexReasoningEffort },
        }))
      }
      const defaultLabel = chinese ? '沿用 Codex 默认模型' : 'Use Codex default'
      const catalogStatus = catalog?.loading ? (chinese ? '正在加载模型…' : 'Loading models…')
        : catalog?.error ? (chinese ? '加载失败，重新打开可重试' : 'Loading failed. Reopen to retry')
          : (chinese ? '没有可用模型' : 'No models available')
      const options = models.map((model) => ({
        value: model.model,
        label: model.displayName,
        hint: model.isDefault ? (chinese ? 'Codex 推荐默认模型' : 'Codex recommended default') : model.description ?? model.model,
      }))
      const running = tab?.running ? tab.runningModelRoute : undefined
      const selectedLabel = value ? name(value) : defaultLabel
      return <><div data-testid="headless-codex-model-picker"><MenuSelect compact
        label={role === 'bot' ? (chinese ? 'Codex Bot 模型' : 'Codex Bot model') : (chinese ? 'Codex 模型' : 'Codex model')}
        icon={<BrainCircuit size={13} />} value={value}
        valueLabel={tab?.running && (running ?? '') !== value ? (chinese ? `下一轮：${selectedLabel}` : `Next turn: ${selectedLabel}`) : selectedLabel}
        disabled={!key || !projectRoot || !window.prime?.headless?.listCodexModels}
        groups={[{ key: 'models', options: options.length ? options : [{ value: '', label: catalogStatus, disabled: true }] }]}
        searchPlaceholder={chinese ? '搜索 Codex 模型…' : 'Search Codex models…'}
        emptySearchLabel={chinese ? '没有匹配模型' : 'No matching models'}
        onOpen={catalog.refreshIfStale}
        onChange={(model) => {
          const next = models.find((entry) => entry.model === model)
          const nextEffort = next?.supportedReasoningEfforts?.some((item) => item.reasoningEffort === effort)
            ? effort : next?.defaultReasoningEffort
          saveModel(model, nextEffort)
        }}
      /></div>
        <div data-testid="headless-codex-effort-picker"><MenuSelect compact
          label={chinese ? 'Codex 思考强度' : 'Codex reasoning effort'}
          icon={<SlidersHorizontal size={13} />}
          value={selectedEffort ?? ''}
          valueLabel={selectedEffort ? effortLabel(selectedEffort) : (chinese ? '思考强度' : 'Reasoning')}
          disabled={!key || !effortOptions.length}
          groups={[{ key: 'effort', options: effortOptions.map((item) => ({
            value: item.reasoningEffort, label: effortLabel(item.reasoningEffort), hint: item.description,
          })) }]}
          onChange={(nextEffort) => saveModel(value, nextEffort)}
        /></div></>
    }
    return <div className="headless-workspace-tabs__menus">
      <div data-testid="headless-new-runtime"><MenuSelect compact label={copy.ordinary} icon={<SquareTerminal size={13} />}
        value={provider ?? ''} valueLabel={provider ? PROVIDER_NAMES[provider] : '—'}
        disabled={!currentScope} groups={[{ key: 'runtime', options: cliFrequency.rankOptions(menuOptions(false)) }]}
        onChange={(value) => { cliFrequency.countSelection(value); openTab(value as HeadlessProvider) }} /></div>
      {tab?.provider === 'grok-build' && !tab.role ? grokPicker(tab)
        : provider === 'codex' && !tab?.role ? codexPicker('ordinary') : renderModelPicker?.(provider, 'ordinary', !currentScope, tab && !tab.role && tab.running ? tab.runningModelRoute : undefined, Boolean(tab?.role))}
      <div data-testid="headless-new-bot"><MenuSelect compact label={copy.bot} icon={<Bot size={13} />}
        value={bot ?? 'none'} valueLabel={t(`bot.option.${bot ?? 'none'}`)}
        disabled={!currentScope} groups={[{ key: 'bot', options: botFrequency.rankOptions([...menuOptions(true), { value: 'none', label: t('bot.option.none') }]) }]}
        onChange={(value) => {
          botFrequency.countSelection(value)
          if (value !== 'none') {
            openTab(value as HeadlessProvider, 'bot')
          } else if (bot) {
            select([...visibleScope.tabs].reverse().find((candidate) => candidate.provider === bot && !candidate.role)?.id ?? LEGACY_ID)
          }
        }} /></div>
      {bot === 'grok-build' && tab ? grokPicker(tab)
        : bot === 'codex' ? codexPicker('bot') : renderModelPicker?.(bot, 'bot', !currentScope || !bot, tab?.role === 'bot' && tab.running ? tab.runningModelRoute : undefined)}
    </div>
  }

  return <section className="headless-workspace-tabs" data-testid="headless-workspace-tabs">
    {legacyTitle || visibleScope.tabs.length ? <header className="headless-workspace-tabs__bar">
      <div className="headless-workspace-tabs__list" role="tablist" aria-label={copy.conversation}>
        {legacyTitle ? <div className={visibleScope.activeId === LEGACY_ID ? 'headless-workspace-tab is-active' : 'headless-workspace-tab'}>
          <button ref={visibleScope.activeId === LEGACY_ID ? activeTabRef : undefined} type="button" role="tab" aria-selected={visibleScope.activeId === LEGACY_ID} onClick={() => select(LEGACY_ID)}>{legacyTitle}</button>
        </div> : null}
        {visibleScope.tabs.map((tab) => <div className={visibleScope.activeId === tab.id ? 'headless-workspace-tab is-active' : 'headless-workspace-tab'} key={tab.id} data-provider={tab.provider} data-role={tab.role ?? 'ordinary'}>
          <button ref={visibleScope.activeId === tab.id ? activeTabRef : undefined} type="button" role="tab" aria-label={tabName(tab)} title={tab.branch ? `${tab.branch}
${tab.cwd}` : undefined} aria-selected={visibleScope.activeId === tab.id} onClick={() => select(tab.id)}>{tabName(tab)}{tab.running ? <span className="headless-workspace-tab__running" title={copy.running} aria-hidden="true" /> : null}</button>
          {tab.branch ? <small>{tab.branch.split('/').at(-1)}</small> : null}
          <button type="button" className="headless-workspace-tab__close" aria-label={(tab.running ? copy.cancelClose : copy.close).replace('{name}', tabName(tab))} onClick={() => void close(currentScope!, tab.id)}><X size={11} /></button>
        </div>)}
      </div>
    </header> : null}
    <div className="headless-workspace-tabs__pages">
      <div className="headless-workspace-tabs__page" data-headless-tab={LEGACY_ID} hidden={visibleScope.activeId !== LEGACY_ID}>{legacy(visibleScope.activeId === LEGACY_ID, creationMenus(), visibleScope.codexModel, visibleScope.codexReasoningEffort)}</div>
      {allTabs.map(({ scope, tab }) => <div className="headless-workspace-tabs__page" data-headless-tab={tab.id} hidden={scope !== currentScope || visibleScope.activeId !== tab.id} key={`${scope}:${tab.id}`}>
        {tab.preparationError && <button className="button button--compact" type="button" onClick={() => {
          const entry = preparations.current.get(tab.id)
          if (!entry) return
          updateTab(scope, tab.id, { preparing: true, preparationError: undefined })
          void prepareTab(tab.id, entry)
        }}>{locale === 'zh-CN' ? '重试创建会话' : 'Retry session creation'}</button>}
        <HeadlessBotWorkspace
          ref={(value) => { if (value) workspaceRefs.current.set(tab.id, value); else workspaceRefs.current.delete(tab.id) }}
          tabId={tab.id}
          onDraftContentChange={(hasContent) => draftChanged(tab.id, hasContent)}
          onMessageAccepted={() => {
            const entry = preparations.current.get(tab.id)
            if (!entry) return
            if (entry.idle) void prepareTab(tab.id, entry)
            entry.submitted = true
          }}
          preparing={tab.preparing}
          preparationError={tab.preparationError}
          projectId={tab.preparing || tab.preparationError ? undefined : tab.projectId}
          cwd={tab.preparing || tab.preparationError ? undefined : tab.cwd}
          ownerProjectId={tab.ownerProjectId}
          sourceCwd={tab.sourceCwd}
          sourceBranch={tab.sourceBranch}
          choice={tab.provider}
          model={tab.provider === 'grok-build' ? tab.grokBuildModel
            : tab.provider === 'codex' ? tab.codexModel : getModelRoute?.(tab.provider)}
          codexReasoningEffort={tab.codexReasoningEffort}
          resolveModelRoute={resolveModelRoute}
          role={tab.role ?? 'ordinary'}
          botPicker={creationMenus(tab)}
          initialSession={tab.initialSession}
          botConversationId={tab.botConversationId}
          onResumeChange={(resume) => setScopes((current) => {
            const stored = current[scope]
            if (!stored) return current
            return { ...current, [scope]: { ...stored, tabs: stored.tabs.map((item) => item.id === tab.id ? { ...item, resume } : item) } }
          })}
          available={!optionDisabled(tab.provider)}
          messageEnterAction={messageEnterAction}
          visible={scope === currentScope && visibleScope.activeId === tab.id}
          onRunningChange={(running, route) => setRunning(scope, tab.id, running, route)}
          onOpenFileLink={onOpenFileLink}
        />
      </div>)}
    </div>
  </section>
})
