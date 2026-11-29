import { Bot, Cpu, X } from 'lucide-react'
import { forwardRef, useCallback, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { HeadlessBotWorkspace, type HeadlessBotWorkspaceHandle } from './HeadlessBotWorkspace'
import { useI18n } from '@/lib/i18n'
import type { CodingCliPluginStatus, MessageEnterAction, TerminalAgent } from '@/types/api'
import './HeadlessWorkspaceTabs.css'

interface HeadlessWorkspaceTab {
  id: string
  projectId: string
  cwd: string
  provider: TerminalAgent
  role?: 'bot'
  ordinal: number
  running: boolean
}

interface TabScope {
  tabs: HeadlessWorkspaceTab[]
  activeId: string
}

export interface HeadlessWorkspaceTabsHandle {
  openTab(provider: TerminalAgent, role?: 'bot'): void
  showConversation(projectId?: string, cwd?: string): void
}

const LEGACY_ID = 'conversation'
const PROVIDER_NAMES: Record<TerminalAgent, string> = { omp: 'OMP', claude: 'Claude Code', codex: 'Codex' }

function scopeKey(projectId?: string, cwd?: string): string | undefined {
  return projectId && cwd ? `${projectId}\0${cwd}` : undefined
}

export const HeadlessWorkspaceTabs = forwardRef<HeadlessWorkspaceTabsHandle, {
  projectId?: string
  cwd?: string
  cliPlugins?: CodingCliPluginStatus[]
  legacy(visible: boolean, controls: ReactNode): ReactNode
  messageEnterAction?: MessageEnterAction | 'send' | 'newline'
}>(function HeadlessWorkspaceTabs({ projectId, cwd, cliPlugins, legacy, messageEnterAction }, forwardedRef) {
  const { locale } = useI18n()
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
    setScopes((current) => {
      const scope = current[key] ?? { tabs: [], activeId: LEGACY_ID }
      const ordinal = Math.max(0, ...scope.tabs.filter((tab) => tab.provider === provider && tab.role === role).map((tab) => tab.ordinal)) + 1
      const tab: HeadlessWorkspaceTab = {
        id: `${provider}-${role ?? 'ordinary'}-${++sequence.current}`,
        projectId,
        cwd,
        provider,
        role,
        ordinal,
        running: false,
      }
      return { ...current, [key]: { tabs: [...scope.tabs, tab], activeId: tab.id } }
    })
  }, [cwd, projectId])

  const showConversation = useCallback((targetProjectId = projectId, targetCwd = cwd) => {
    const targetScope = scopeKey(targetProjectId, targetCwd)
    if (!targetScope) return
    setScopes((current) => ({ ...current, [targetScope]: { ...(current[targetScope] ?? { tabs: [] }), activeId: LEGACY_ID } }))
  }, [cwd, projectId])

  useImperativeHandle(forwardedRef, () => ({ openTab, showConversation }), [openTab, showConversation])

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
  const tabName = (tab: HeadlessWorkspaceTab) => `${PROVIDER_NAMES[tab.provider]}${tab.role ? ' Bot' : ''} ${tab.ordinal}`
  const allTabs = Object.entries(scopes).flatMap(([scope, value]) => value.tabs.map((tab) => ({ scope, tab })))

  useLayoutEffect(() => {
    activeTabRef.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [currentScope, visibleScope.activeId, visibleScope.tabs.length])

  const creationMenus = <div className="headless-workspace-tabs__menus">
      <label className="headless-workspace-tabs__new"><Cpu size={13} /><span className="sr-only">{copy.ordinary}</span><select data-testid="headless-new-runtime" value="" disabled={!currentScope} onChange={(event) => { const provider = event.target.value as TerminalAgent; if (provider) openTab(provider); event.target.value = '' }}><option value="">+</option>{(['omp', 'claude', 'codex'] as const).map((provider) => <option value={provider} disabled={optionDisabled(provider)} key={provider}>{PROVIDER_NAMES[provider]}{optionDisabled(provider) ? ` (${copy.unavailable})` : ''}</option>)}</select></label>
      <label className="headless-workspace-tabs__new"><Bot size={13} /><span className="sr-only">{copy.bot}</span><select data-testid="headless-new-bot" value="" disabled={!currentScope} onChange={(event) => { const provider = event.target.value as TerminalAgent; if (provider) openTab(provider, 'bot'); event.target.value = '' }}><option value="">+</option>{(['omp', 'claude', 'codex'] as const).map((provider) => <option value={provider} disabled={optionDisabled(provider)} key={provider}>{PROVIDER_NAMES[provider]} Bot{optionDisabled(provider) ? ` (${copy.unavailable})` : ''}</option>)}</select></label>
  </div>

  return <section className="headless-workspace-tabs" data-testid="headless-workspace-tabs">
    <header className="headless-workspace-tabs__bar">
      <div className="headless-workspace-tabs__list" role="tablist" aria-label={copy.conversation}>
        <button ref={visibleScope.activeId === LEGACY_ID ? activeTabRef : undefined} type="button" role="tab" aria-selected={visibleScope.activeId === LEGACY_ID} className={visibleScope.activeId === LEGACY_ID ? 'is-active' : ''} onClick={() => select(LEGACY_ID)}>OMP</button>
        {visibleScope.tabs.map((tab) => <div className={visibleScope.activeId === tab.id ? 'headless-workspace-tab is-active' : 'headless-workspace-tab'} key={tab.id} data-provider={tab.provider} data-role={tab.role ?? 'ordinary'}>
          <button ref={visibleScope.activeId === tab.id ? activeTabRef : undefined} type="button" role="tab" aria-label={tabName(tab)} aria-selected={visibleScope.activeId === tab.id} onClick={() => select(tab.id)}>{tabName(tab)}{tab.running ? <span className="headless-workspace-tab__running" title={copy.running} aria-hidden="true" /> : null}</button>
          <button type="button" className="headless-workspace-tab__close" aria-label={(tab.running ? copy.cancelClose : copy.close).replace('{name}', tabName(tab))} onClick={() => void close(currentScope!, tab.id)}><X size={12} /></button>
        </div>)}
      </div>
    </header>
    <div className="headless-workspace-tabs__pages">
      <div className="headless-workspace-tabs__page" data-headless-tab={LEGACY_ID} hidden={visibleScope.activeId !== LEGACY_ID}>{legacy(visibleScope.activeId === LEGACY_ID, creationMenus)}</div>
      {allTabs.map(({ scope, tab }) => <div className="headless-workspace-tabs__page" data-headless-tab={tab.id} hidden={scope !== currentScope || visibleScope.activeId !== tab.id} key={`${scope}:${tab.id}`}>
        <HeadlessBotWorkspace
          ref={(value) => { if (value) workspaceRefs.current.set(tab.id, value); else workspaceRefs.current.delete(tab.id) }}
          projectId={tab.projectId}
          cwd={tab.cwd}
          choice={tab.provider}
          role={tab.role ?? 'ordinary'}
          botPicker={creationMenus}
          available={!optionDisabled(tab.provider)}
          messageEnterAction={messageEnterAction}
          visible={scope === currentScope && visibleScope.activeId === tab.id}
          onRunningChange={(running) => setRunning(scope, tab.id, running)}
        />
      </div>)}
    </div>
  </section>
})
