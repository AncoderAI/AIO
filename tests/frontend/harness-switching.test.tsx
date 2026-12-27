// @vitest-environment jsdom

import { act, type ReactNode, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Sidebar } from '../../src/components/Sidebar'
import { useAgentEvents } from '../../src/hooks/useAgentEvents'
import { useBootstrap } from '../../src/hooks/useBootstrap'
import { useProviderCatalog } from '../../src/hooks/useProviderCatalog'
import { DEFAULT_SETTINGS } from '../../src/lib/data'
import { AgentSettings } from '../../src/pages/settings/AgentSettings'
import { ProviderSettings } from '../../src/pages/settings/ProviderSettings'
import { SettingsPage } from '../../src/pages/SettingsPage'
import type { AppMeta, AppSettings, HarnessId, PrimeModelCatalog, PrimeWorkApi, ProjectRecord, RuntimeInfo, SessionRecord } from '../../src/types/api'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

const ompProject: ProjectRecord = {
  id: 'omp-project', harness: 'omp', name: 'OMP project', path: '/omp', folders: ['/omp'], primaryFolder: '/omp', pinned: false,
  createdAt: '2026-01-01T00:00:00.000Z', lastOpenedAt: '2026-01-01T00:00:00.000Z', sessionCount: 1,
}
const ompSession: SessionRecord = {
  id: 'omp-session', harness: 'omp', projectPath: '/omp', filePath: '/omp-sessions/current.jsonl', title: 'OMP session',
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', status: 'idle', depth: 0,
}
const ompRuntime: RuntimeInfo = { runtimeId: 'omp-runtime', harness: 'omp', cwd: '/omp', sessionFile: ompSession.filePath, isStreaming: false }
const backgroundRuntime: RuntimeInfo = { runtimeId: 'background-runtime', harness: 'omp', cwd: '/omp', sessionFile: '/omp-sessions/background.jsonl', isStreaming: false }

const meta: AppMeta = {
  version: '1', platform: 'darwin', homeDir: '/Users/you',
  harnesses: { omp: { path: '/usr/local/bin/omp', version: '17.2.11' } },
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.restoreAllMocks()
})

function Probe({ children }: { children?: ReactNode }) { return <>{children}</> }

async function click(element: Element) {
  await act(async () => {
    element.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
}

describe('bootstrap startup', () => {
  const otherProject = { ...ompProject, id: 'other', path: '/other', primaryFolder: '/other', folders: ['/other'] }

  it('loads the current project at startup and requests titles only when history opens', async () => {
    const summaries = deferred<SessionRecord[]>()
    const listInitial = vi.fn(async () => [ompProject, otherProject])
    const listProjects = vi.fn(async () => [ompProject, otherProject])
    const listSessions = vi.fn(() => summaries.promise)
    const read = vi.fn()
    const listRuntimes = vi.fn()
    const bridge = {
      projects: { listInitial, list: listProjects },
      sessions: { list: listSessions, read, onChanged: () => () => undefined },
      agent: { list: listRuntimes },
      app: { getMeta: async () => meta },
    } as unknown as PrimeWorkApi
    const workspaceRef = { current: { generation: 0, project: undefined as ProjectRecord | undefined } }
    const activateWorkspace = vi.fn((project?: ProjectRecord) => {
      workspaceRef.current = { generation: workspaceRef.current.generation + 1, project }
      return workspaceRef.current.generation
    })
    const reportError = vi.fn()

    function BootstrapProbe({ ready, expanded = false }: { ready: boolean; expanded?: boolean }) {
      const [projects, setProjects] = useState<ProjectRecord[]>([])
      const [sessions, setSessions] = useState<SessionRecord[]>([])
      const { workspaceReady, initialized } = useBootstrap({
        bridge, ready, activeProject: projects[0], loadSessionCatalog: expanded, setProjects, setSessions, workspaceRef, activateWorkspace, reportError,
      })
      return <output>{String(workspaceReady)} {String(initialized)} {projects.map((project) => project.name).join(',')} {sessions.map((session) => session.title).join(',')}</output>
    }

    await act(async () => root.render(<BootstrapProbe ready={false} />))
    expect(listInitial).not.toHaveBeenCalled()
    expect(listSessions).not.toHaveBeenCalled()
    await act(async () => root.render(<BootstrapProbe ready />))
    expect(listInitial).toHaveBeenCalledExactlyOnceWith('omp', true)
    expect(listSessions).not.toHaveBeenCalled()
    expect(listProjects).not.toHaveBeenCalled()
    expect(container.textContent?.trim()).toBe('true true OMP project')

    await act(async () => root.render(<BootstrapProbe ready expanded />))
    expect(listSessions).toHaveBeenCalledExactlyOnceWith('/omp', true, 'omp')
    expect(container.textContent?.trim()).toBe('true false OMP project')

    await act(async () => summaries.resolve([ompSession]))
    expect(container.textContent).toBe('true true OMP project OMP session')
    expect(activateWorkspace).toHaveBeenCalledExactlyOnceWith(ompProject)
    expect(read).not.toHaveBeenCalled()
    expect(listRuntimes).not.toHaveBeenCalled()
  })

  it('drops a previous project response after switching and scopes change events to the current project', async () => {
    const previous = deferred<SessionRecord[]>()
    const otherSession = { ...ompSession, projectPath: '/other', filePath: '/other/session.jsonl', title: 'Other session' }
    const listSessions = vi.fn((path: string) => path === '/omp' ? previous.promise : Promise.resolve([otherSession]))
    let onChanged: ((event: { filePath?: string; harness?: HarnessId }) => void) | undefined
    const bridge = {
      projects: { listInitial: async () => [ompProject] },
      sessions: {
        list: listSessions,
        onChanged: (callback: typeof onChanged) => { onChanged = callback; return () => undefined },
      },
      app: { getMeta: async () => meta },
    } as unknown as PrimeWorkApi
    const workspaceRef = { current: { generation: 0, project: ompProject } }
    const setProjects = vi.fn()
    const reportError = vi.fn()
    const activateWorkspace = () => 0

    function BootstrapProbe({ project }: { project: ProjectRecord }) {
      const [sessions, setSessions] = useState<SessionRecord[]>([])
      useBootstrap({ bridge, activeProject: project, setProjects, setSessions, workspaceRef, activateWorkspace, reportError })
      return <output>{sessions.map((session) => session.title).join(',')}</output>
    }
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await act(async () => root.render(<BootstrapProbe project={ompProject} />))
      workspaceRef.current = { generation: 1, project: otherProject }
      await act(async () => root.render(<BootstrapProbe project={otherProject} />))
      await act(async () => previous.resolve([ompSession]))
      expect(container.textContent).toBe('Other session')
      await act(async () => {
        onChanged?.({ filePath: otherSession.filePath })
        vi.advanceTimersByTime(80)
      })
      expect(listSessions.mock.calls.map(([path]) => path)).toEqual(['/omp', '/other', '/other'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('paints cached sessions while switching back to a project', async () => {
    const otherSession = { ...ompSession, projectPath: '/other', filePath: '/other/session.jsonl', title: 'Other session' }
    const ompCatalog = deferred<SessionRecord[]>()
    const otherCatalog = deferred<SessionRecord[]>()
    const pending = deferred<SessionRecord[]>()
    let ompCalls = 0
    const listSessions = vi.fn((path: string) => path === '/omp'
      ? (++ompCalls === 1 ? ompCatalog.promise : pending.promise)
      : otherCatalog.promise)
    const bridge = {
      projects: { listInitial: async () => [ompProject] },
      sessions: { list: listSessions, onChanged: () => () => undefined },
      app: { getMeta: async () => meta },
    } as unknown as PrimeWorkApi
    const workspaceRef = { current: { generation: 0, project: ompProject } }
    const setProjects = vi.fn()
    const reportError = vi.fn()
    const activateWorkspace = () => 0
    function BootstrapProbe({ project }: { project: ProjectRecord }) {
      const [sessions, setSessions] = useState<SessionRecord[]>([])
      useBootstrap({
        bridge, activeProject: project, setProjects, setSessions, workspaceRef, activateWorkspace, reportError,
      })
      return <output>{sessions.map((session) => session.title).join(',')}</output>
    }

    await act(async () => root.render(<BootstrapProbe project={ompProject} />))
    await act(async () => ompCatalog.resolve([ompSession]))
    expect(container.textContent).toBe('OMP session')
    workspaceRef.current = { generation: 1, project: otherProject }
    await act(async () => root.render(<BootstrapProbe project={otherProject} />))
    await act(async () => otherCatalog.resolve([otherSession]))
    expect(container.textContent).toBe('Other session')
    workspaceRef.current = { generation: 2, project: ompProject }
    await act(async () => root.render(<BootstrapProbe project={ompProject} />))
    // The refresh is still pending, so the rows come from the cached catalog.
    expect(container.textContent).toBe('OMP session')
    expect(listSessions.mock.calls.map(([path]) => path)).toEqual(['/omp', '/other', '/omp'])
  })
})

describe('inactive runtime event isolation', () => {
  it('keeps events from a background runtime away from visible state', async () => {
    let handler!: (payload: { runtimeId: string; event: Record<string, unknown> }) => void
    const bridge = {
      agent: { onEvent: (callback: typeof handler) => { handler = callback; return () => undefined } },
    } as unknown as PrimeWorkApi
    const setSessions = vi.fn()
    const setRuntime = vi.fn()
    const queueAgentEvent = vi.fn()
    const reconcileTranscriptForEvent = vi.fn()
    // The workspace shows one session; another runtime keeps streaming in
    // the background with its own session file still registered.
    const runtimeSessionsRef = { current: new Map([[backgroundRuntime.runtimeId, '/omp-sessions/background.jsonl']]) }
    function AgentEventsProbe() {
      useAgentEvents({
        bridge,
        runtimeIdRef: { current: ompRuntime.runtimeId },
        runtimeSessionsRef,
        runtimeOwnerRef: { current: { runtimeId: ompRuntime.runtimeId, generation: 1 } },
        workspaceRef: { current: { generation: 1, sessionFile: ompSession.filePath, cwd: '/omp' } },
        setSessions,
        setRuntime,
        queueAgentEvent,
        reconcileTranscriptForEvent,
        showExtensionUi: vi.fn(),
        clearExtensionUi: vi.fn(),
        refreshGit: vi.fn(async () => undefined),
        refreshGitOnTerminalEvent: true,
        activeSessionVisible: true,
      })
      return <Probe />
    }
    await act(async () => { root.render(<AgentEventsProbe />) })
    act(() => {
      handler({ runtimeId: backgroundRuntime.runtimeId, event: { type: 'agent_start' } })
      handler({ runtimeId: backgroundRuntime.runtimeId, event: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'x' } } })
      handler({ runtimeId: backgroundRuntime.runtimeId, event: { type: 'agent_end' } })
    })
    // Lifecycle updates only touch records whose filePath matches; the visible
    // catalog has none, so the session list is unchanged.
    for (const [updater] of setSessions.mock.calls) {
      expect((updater as (sessions: SessionRecord[]) => SessionRecord[])([ompSession])).toEqual([ompSession])
    }
    expect(setRuntime).not.toHaveBeenCalled()
    expect(queueAgentEvent).not.toHaveBeenCalled()
    expect(reconcileTranscriptForEvent).not.toHaveBeenCalled()

    // The visible runtime's own events still update state.
    act(() => { handler({ runtimeId: ompRuntime.runtimeId, event: { type: 'agent_start' } }) })
    expect(setRuntime).toHaveBeenCalled()
    expect(queueAgentEvent).toHaveBeenCalledTimes(1)
  })
})

describe('sidebar brand', () => {
  const noop = () => undefined
  function renderSidebar(catalogLoading = false) {
    return act(async () => {
      root.render(
        <Sidebar
          projects={[ompProject]}
          sessions={[ompSession]}
          activeView="session"
          catalogLoading={catalogLoading}
          activeHarness="omp"
          onSelectProject={noop}
          onSelectSession={noop}
          onNavigate={noop}
          onNewSession={noop}
          onAddProject={noop}
          onRemoveProject={noop}
          onClose={noop}
          onOpenPalette={noop}
          onRenameSession={async () => undefined}
          onArchiveSession={async () => undefined}
        />,
      )
    })
  }

  it('shows the active harness as a static, non-interactive label', async () => {
    await renderSidebar()

    expect(container.querySelector('.sidebar__footer button[title="Plugins"]')?.textContent).toBe('Plugins')
    expect(container.querySelector('.brand-switcher__trigger')).toBeNull()
    const brand = container.querySelector('.sidebar__brand')
    expect(brand).not.toBeNull()
    expect(brand!.tagName).toBe('DIV')
    expect(brand!.textContent).toContain('OMP')
    expect(brand!.querySelector('button')).toBeNull()
    expect(brand!.querySelector('.brand-mark__dev')?.textContent).toBe('DEV')
    expect(brand!.getAttribute('title')).toContain('Development build')
  })

  it('keeps project rows in place while the catalog refreshes', async () => {
    await renderSidebar(true)

    expect(container.querySelector('.project-row__main')).not.toBeNull()
    expect(container.querySelector('.sidebar__empty')).toBeNull()
  })
})

describe('provider catalog', () => {
  const ompCatalog: PrimeModelCatalog = {
    primeVersion: '17.2.11', refreshedAt: '2026-08-06T00:00:00.000Z',
    models: [{ key: 'openai-codex/gpt-5.6-luna', provider: 'openai-codex', id: 'gpt-5.6-luna', name: 'Luna GPT-5.6', reasoning: true, input: ['text', 'image'], contextWindow: 400_000, maxTokens: 128_000, availableThinkingLevels: ['low', 'medium', 'high'], fastModeSupported: false, available: true }],
    providers: [{ id: 'openai-codex', name: 'OpenAI Codex', authMethod: 'external', configured: true, authLabel: 'Credentials managed by the omp CLI', modelCount: 1, availableModelCount: 1, enabled: true }],
  }

  it('waits for persisted settings before loading a provider catalog', async () => {
    const catalog = vi.fn(async () => ompCatalog)
    const bridge = {
      providers: { catalog },
    } as unknown as PrimeWorkApi
    const reportError = vi.fn()
    function CatalogProbe({ ready }: { ready: boolean }) {
      useProviderCatalog({ bridge, ready, harness: 'omp', runtime: null, syncRuntime: async () => undefined, reportError, t: (key) => key })
      return <Probe />
    }

    await act(async () => { root.render(<CatalogProbe ready={false} />); await Promise.resolve() })
    expect(catalog).not.toHaveBeenCalled()
    await act(async () => { root.render(<CatalogProbe ready />); await Promise.resolve() })
    expect(catalog).toHaveBeenCalledWith(false, 'omp')
  })

  it('loads the catalog and updates the model selection', async () => {
    const catalogMock = vi.fn().mockResolvedValueOnce(ompCatalog)
    const bridge = {
      providers: { catalog: catalogMock },
    } as unknown as PrimeWorkApi
    let state!: ReturnType<typeof useProviderCatalog>
    const syncRuntime = async () => undefined
    const reportError = vi.fn()
    function CatalogProbe() {
      state = useProviderCatalog({ bridge, harness: 'omp', runtime: null, syncRuntime, reportError, t: (key) => key })
      return <Probe />
    }
    await act(async () => { root.render(<CatalogProbe />); await Promise.resolve() })
    expect(catalogMock).toHaveBeenCalledWith(false, 'omp')
    expect(state.catalog).toBe(ompCatalog)

    act(() => state.changeModel('openai-codex/gpt-5.6-luna'))
    expect(state.model).toBe('openai-codex/gpt-5.6-luna')
  })
})

describe('harness settings surfaces', () => {
  it('keeps shared headless concurrency settings available without OMP settings', async () => {
    const noop = () => undefined
    const noopAsync = async () => undefined
    await act(async () => root.render(<SettingsPage
      showOmpSettings={false}
      settings={DEFAULT_SETTINGS}
      meta={meta}
      providerCatalog={null}
      initialSection="agent"
      onUpdate={noop}
      onResetBrowser={noop}
      onOpenDocs={noop}
      onRefreshProviders={noopAsync}
      onRefreshHarnesses={noopAsync}
      onSetProviderEnabled={noopAsync}
      onSetAllProvidersEnabled={noopAsync}
      onSetAllProvidersDisabled={noopAsync}
      onSetModelEnabled={noopAsync}
      onDiagnosticsSummary={async () => ({ directory: '', files: [], totalBytes: 0 })}
      onExportDiagnostics={async () => ({ ok: false, canceled: true }) as const}
      onRevealDiagnostics={async () => true}
    />))
    expect(container.textContent).toContain('Headless task dispatch')
    expect(container.textContent).toContain('Automatic headless concurrency')
  })

  it('follows a changed initial section while the settings page stays mounted', async () => {
    const noop = () => undefined
    const noopAsync = async () => undefined
    const renderSettings = (initialSection: 'general' | 'agent', initialSectionRequestId = 0) => (
      <SettingsPage
        settings={DEFAULT_SETTINGS}
        meta={meta}
        providerCatalog={null}
        initialSection={initialSection}
        initialSectionRequestId={initialSectionRequestId}
        onUpdate={noop}
        onResetBrowser={noop}
        onOpenDocs={noop}
        onRefreshProviders={noopAsync}
        onRefreshHarnesses={noopAsync}
        onSetProviderEnabled={noopAsync}
        onSetAllProvidersEnabled={noopAsync}
        onSetAllProvidersDisabled={noopAsync}
        onSetModelEnabled={noopAsync}
        onDiagnosticsSummary={async () => ({ directory: '', files: [], totalBytes: 0 })}
        onExportDiagnostics={async () => ({ ok: false, canceled: true }) as const}
        onRevealDiagnostics={async () => true}
      />
    )

    await act(async () => { root.render(renderSettings('general')) })
    expect(container.querySelector('h1')?.textContent).toBe('General')
    await act(async () => { root.render(renderSettings('agent')); await Promise.resolve() })
    expect(container.querySelector('h1')?.textContent).toBe('Harness')
    expect(container.querySelector('.settings-nav .is-active')?.textContent).toContain('Harness')

    await click([...container.querySelectorAll<HTMLButtonElement>('.settings-nav button')].find((button) => button.textContent?.includes('General'))!)
    expect(container.querySelector('h1')?.textContent).toBe('General')
    await act(async () => { root.render(renderSettings('agent', 1)); await Promise.resolve() })
    expect(container.querySelector('h1')?.textContent).toBe('Harness')
  })

  it('shows the single omp harness and its approval mode', async () => {
    const onUpdate = vi.fn()
    const onRefreshHarnesses = vi.fn(async () => undefined)
    const settings: AppSettings = { ...DEFAULT_SETTINGS, activeHarness: 'omp' }
    await act(async () => { root.render(<AgentSettings settings={settings} meta={meta} onUpdate={onUpdate} onRefreshHarnesses={onRefreshHarnesses} />) })
    expect(container.textContent).toContain('Default harness')
    expect(container.textContent).toContain('OMP approval mode')
    expect(container.textContent).toContain('OMP is ready')
    expect([...container.querySelectorAll<HTMLSelectElement>('select')[0].options].map((option) => option.textContent)).toEqual(['OMP Work'])

    const refresh = [...container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.includes('Refresh harnesses'))!
    await click(refresh)
    expect(onRefreshHarnesses).toHaveBeenCalledTimes(1)

    const selects = [...container.querySelectorAll<HTMLSelectElement>('select')]
    expect(selects).toHaveLength(2)
    const approvalSelect = selects[1]
    expect([...approvalSelect.options].map((option) => option.textContent)).toEqual([
      'Inherit omp config',
      'Always ask',
      'Prompt for exec only (write)',
      'YOLO (never prompt)',
    ])
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(approvalSelect, 'write')
      approvalSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(onUpdate).toHaveBeenCalledWith({ ompApprovalMode: 'write' })
  })

  it('renders OMP provider toggles while keeping credentials CLI-owned', async () => {
    const catalog: PrimeModelCatalog = {
      primeVersion: '17.2.11', refreshedAt: '2026-08-06T00:00:00.000Z',
      models: [{ key: 'openai-codex/gpt-5.6-luna', provider: 'openai-codex', id: 'gpt-5.6-luna', name: 'Luna GPT-5.6', reasoning: true, input: ['text'], contextWindow: 400_000, maxTokens: 128_000, availableThinkingLevels: ['low', 'high'], fastModeSupported: false, available: true }],
      providers: [
        { id: 'openai-codex', name: 'OpenAI Codex', authMethod: 'external', configured: true, authLabel: 'Credentials managed by the omp CLI', modelCount: 1, availableModelCount: 1, enabled: true },
        { id: 'anthropic', name: 'Anthropic', authMethod: 'external', configured: true, modelCount: 0, availableModelCount: 0, enabled: true },
      ],
    }
    const noopAsync = async () => undefined
    await act(async () => {
      root.render(<ProviderSettings harness="omp" catalog={catalog} onRefresh={noopAsync} onSetEnabled={noopAsync} onSetAllEnabled={noopAsync} onSetAllDisabled={noopAsync} onSetModelEnabled={noopAsync} onOpenDocs={() => undefined} />)
    })

    expect(container.textContent).toContain('OMP catalogue')
    expect(container.textContent).toContain('Credentials managed by the omp CLI')
    expect(container.querySelectorAll('input[type="checkbox"]')).toHaveLength(2)
    const buttonLabels = [...container.querySelectorAll('button')].map((button) => button.textContent ?? '')
    expect(buttonLabels.some((text) => text.includes('Hide all'))).toBe(true)
    expect(buttonLabels.some((text) => text.includes('Credential setup'))).toBe(true)
    for (const label of ['Connect', 'Reconnect', 'Add key', 'Replace key']) {
      expect(buttonLabels.some((text) => text.includes(label))).toBe(false)
    }
  })
})
