import { Bot, SquareTerminal, X } from 'lucide-react'
import { forwardRef, useCallback, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { HeadlessBotWorkspace, type HeadlessBotWorkspaceHandle } from './HeadlessBotWorkspace'
import type { FilePreviewLink } from '@/lib/file-preview-link'
import { isNotGitRepository } from '@/lib/errors'
import { useI18n } from '@/lib/i18n'
import { MenuSelect } from './ui'
import { useChoiceFrequency } from '@/hooks/useChoiceFrequency'
import type { CodingCliPluginStatus, HeadlessSession, MessageEnterAction, TerminalAgent } from '@/types/api'
import './HeadlessWorkspaceTabs.css'

interface HeadlessWorkspaceTab {
  id: string
  projectId: string
  cwd: string
  provider: TerminalAgent
  role?: 'bot'
  ordinal: number
  running: boolean
  initialSession?: HeadlessSession
  resume?: string
  branch?: string
}

interface TabScope {
  tabs: HeadlessWorkspaceTab[]
  activeId: string
}

export interface HeadlessWorkspaceTabsHandle {
  openTab(provider: TerminalAgent, role?: 'bot'): void
  showConversation(projectId?: string, cwd?: string): void
  restoreSession(session: HeadlessSession, projectCwd: string, ownerProjectId?: string): void
}

const LEGACY_ID = 'conversation'
const PROVIDER_NAMES: Record<TerminalAgent, string> = { omp: 'OMP', claude: 'Claude Code', codex: 'Codex' }

function scopeKey(projectId?: string, cwd?: string): string | undefined {
  return projectId && cwd ? `${projectId}\0${cwd}` : undefined
}

export const HeadlessWorkspaceTabs = forwardRef<HeadlessWorkspaceTabsHandle, {
  projectId?: string
  cwd?: string
  nonGitProject?: boolean
  defaultProvider?: TerminalAgent
  cliPlugins?: CodingCliPluginStatus[]
  legacy(visible: boolean, controls: ReactNode): ReactNode
  legacyTitle?: string
  messageEnterAction?: MessageEnterAction | 'send' | 'newline'
  onActiveHistoryChange?(id?: string): void
  onError?(error: unknown): void
  onOpenFileLink?(cwd: string, file: FilePreviewLink): void
}>(function HeadlessWorkspaceTabs({ projectId, cwd, nonGitProject, defaultProvider, cliPlugins, legacy, legacyTitle, messageEnterAction, onActiveHistoryChange, onError, onOpenFileLink }, forwardedRef) {
  const { locale, t } = useI18n()
  const cliFrequency = useChoiceFrequency('headless-cli')
  const botFrequency = useChoiceFrequency('headless-bot')
  const [scopes, setScopes] = useState<Record<string, TabScope>>({})
  const sequence = useRef(0)
  const workspaceRefs = useRef(new Map<string, HeadlessBotWorkspaceHandle>())
  const activeTabRef = useRef<HTMLButtonElement>(null)
  const currentScope = scopeKey(projectId, cwd)
  const visibleScope = currentScope ? scopes[currentScope] ?? { tabs: [], activeId: LEGACY_ID } : { tabs: [], activeId: LEGACY_ID }
  const copy = locale === 'zh-CN' ? {
    conversation: '对话', ordinary: '新建无头任务', bot: '新建无头 Bot', close: '关闭 {name}', cancelClose: '取消任务并关闭 {name}', unavailable: '不可用', running: '正在运行',
  } : {
    conversation: 'Conversation', ordinary: 'New headless task', bot: 'New headless Bot', close: 'Close {name}', cancelClose: 'Cancel task and close {name}', unavailable: 'Unavailable', running: 'Running',
  }

  const openTab = useCallback((provider: TerminalAgent, role?: 'bot') => {
    if (!projectId || !cwd) return
    const key = scopeKey(projectId, cwd)!
    const appendTab = (target: { projectId: string; cwd: string; branch?: string }) => setScopes((current) => {
      const scope = current[key] ?? { tabs: [], activeId: LEGACY_ID }
      const ordinal = Math.max(0, ...scope.tabs.filter((tab) => tab.provider === provider && tab.role === role).map((tab) => tab.ordinal)) + 1
      const tab: HeadlessWorkspaceTab = {
        id: `${provider}-${role ?? 'ordinary'}-${++sequence.current}`,
        projectId: target.projectId,
        cwd: target.cwd,
        branch: target.branch,
        provider,
        role,
        ordinal,
        running: false,
      }
      return { ...current, [key]: { tabs: [...scope.tabs, tab], activeId: tab.id } }
    })
    if (nonGitProject) {
      appendTab({ projectId, cwd })
      return
    }
    const create = window.prime?.projects.createAgentWorktree
    if (!create) {
      onError?.(new Error('Session worktree creation is unavailable'))
      return
    }
    void create(cwd, { kind: 'headless', agent: provider, role }).then(appendTab, (error: unknown) => {
      if (isNotGitRepository(error)) appendTab({ projectId, cwd })
      else onError?.(error)
    })
  }, [cwd, nonGitProject, onError, projectId])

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
        provider: session.pluginId,
        role: session.role,
        ordinal: 0,
        running: false,
        initialSession: session,
        resume: session.resume,
      }
      return { ...current, [key]: { tabs: [...scope.tabs, tab], activeId: tab.id } }
    })
  }, [])

  useImperativeHandle(forwardedRef, () => ({ openTab, showConversation, restoreSession }), [openTab, showConversation, restoreSession])

  const select = (id: string) => {
    if (!currentScope) return
    setScopes((current) => ({ ...current, [currentScope]: { ...(current[currentScope] ?? { tabs: [] }), activeId: id } }))
  }

  const setRunning = (scope: string, id: string, running: boolean) => {
    setScopes((current) => {
      const existing = current[scope]
      if (!existing) return current
      return { ...current, [scope]: { ...existing, tabs: existing.tabs.map((tab) => tab.id === id ? { ...tab, running } : tab) } }
    })
  }

  const close = async (scopeKeyValue: string, id: string) => {
    const scope = scopes[scopeKeyValue]
    const tab = scope?.tabs.find((candidate) => candidate.id === id)
    if (!scope || !tab) return
    if (tab.running) await workspaceRefs.current.get(id)?.cancel()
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

  const status = (provider: TerminalAgent) => cliPlugins?.find((plugin) => plugin.id === provider)
  const optionDisabled = (provider: TerminalAgent) => {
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

  const menuOptions = (bot: boolean) => (['omp', 'claude', 'codex'] as const).map((provider) => ({
    value: provider,
    label: bot ? t(`bot.option.${provider}`) : PROVIDER_NAMES[provider],
    disabled: optionDisabled(provider),
    hint: optionDisabled(provider) ? copy.unavailable : undefined,
  }))
  const creationMenus = (tab?: HeadlessWorkspaceTab) => {
    const provider = tab?.provider ?? defaultProvider
    const bot = tab?.role === 'bot' ? tab.provider : undefined
    return <div className="headless-workspace-tabs__menus">
      <div data-testid="headless-new-runtime"><MenuSelect compact label={copy.ordinary} icon={<SquareTerminal size={13} />}
        value={provider ?? ''} valueLabel={provider ? PROVIDER_NAMES[provider] : '—'}
        disabled={!currentScope} groups={[{ key: 'runtime', options: cliFrequency.rankOptions(menuOptions(false)) }]}
        onChange={(value) => { cliFrequency.countSelection(value); openTab(value as TerminalAgent) }} /></div>
      <div data-testid="headless-new-bot"><MenuSelect compact label={copy.bot} icon={<Bot size={13} />}
        value={bot ?? 'none'} valueLabel={t(`bot.option.${bot ?? 'none'}`)}
        disabled={!currentScope} groups={[{ key: 'bot', options: botFrequency.rankOptions([...menuOptions(true), { value: 'none', label: t('bot.option.none') }]) }]}
        onChange={(value) => {
          botFrequency.countSelection(value)
          if (value !== 'none') {
            openTab(value as TerminalAgent, 'bot')
          } else if (bot) {
            select([...visibleScope.tabs].reverse().find((candidate) => candidate.provider === bot && !candidate.role)?.id ?? LEGACY_ID)
          }
        }} /></div>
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
      <div className="headless-workspace-tabs__page" data-headless-tab={LEGACY_ID} hidden={visibleScope.activeId !== LEGACY_ID}>{legacy(visibleScope.activeId === LEGACY_ID, creationMenus())}</div>
      {allTabs.map(({ scope, tab }) => <div className="headless-workspace-tabs__page" data-headless-tab={tab.id} hidden={scope !== currentScope || visibleScope.activeId !== tab.id} key={`${scope}:${tab.id}`}>
        <HeadlessBotWorkspace
          ref={(value) => { if (value) workspaceRefs.current.set(tab.id, value); else workspaceRefs.current.delete(tab.id) }}
          projectId={tab.projectId}
          cwd={tab.cwd}
          choice={tab.provider}
          role={tab.role ?? 'ordinary'}
          botPicker={creationMenus(tab)}
          initialSession={tab.initialSession}
          onResumeChange={(resume) => setScopes((current) => {
            const stored = current[scope]
            if (!stored) return current
            return { ...current, [scope]: { ...stored, tabs: stored.tabs.map((item) => item.id === tab.id ? { ...item, resume } : item) } }
          })}
          available={!optionDisabled(tab.provider)}
          messageEnterAction={messageEnterAction}
          visible={scope === currentScope && visibleScope.activeId === tab.id}
          onRunningChange={(running) => setRunning(scope, tab.id, running)}
          onOpenFileLink={onOpenFileLink}
        />
      </div>)}
    </div>
  </section>
})
