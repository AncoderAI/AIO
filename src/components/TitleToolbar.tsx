import {
  GitBranch,
  PanelRight,
  Terminal,
  X,
} from 'lucide-react'
import type { PointerEvent as ReactPointerEvent, ReactNode } from 'react'
import type { ProjectRecord, WorkspaceView } from '@/types/api'
import { useI18n, type MessageKey } from '@/lib/i18n'
import { shortcutLabel } from '@/lib/platform-shortcuts'
import { IconButton } from './ui'
import { AgentWorktreeList } from './AgentWorktreeList'

const viewTitles: Record<Exclude<WorkspaceView, 'session'>, MessageKey> = {
  memory: 'nav.memory',
  usage: 'usage.title',
  projects: 'nav.projects', activity: 'nav.activity', plugins: 'nav.capabilities', skills: 'nav.skills', settings: 'nav.settings', gateway: 'gateway.title',
}

interface TitleToolbarProps {
  project?: ProjectRecord
  view: WorkspaceView
  /** Active harness product name; the session view's fallback title. */
  productName?: string
  sidebarOpen: boolean
  inspectorOpen: boolean
  showInspector?: boolean
  onToggleInspector(): void
  onRevealInspector(): void
  onLeaveInspector(event: ReactPointerEvent<HTMLElement>): void
  terminalOpen: boolean
  onToggleTerminal(): void
  onCreateTerminal?(): void
  onClosePage(): void
  platform?: NodeJS.Platform
  notice?: ReactNode
}

export function TitleToolbar({ project, view, productName = 'Prime Work', sidebarOpen, inspectorOpen, showInspector = true, onToggleInspector, onRevealInspector, onLeaveInspector, terminalOpen, onToggleTerminal, onCreateTerminal, onClosePage, platform = 'darwin', notice }: TitleToolbarProps) {
  const { t } = useI18n()
  return (
    <header className={`title-toolbar drag-region${notice ? ' title-toolbar--with-notice' : ''}`}>
      {!sidebarOpen && platform === 'darwin' ? <div className="traffic-light-clearance traffic-light-clearance--toolbar" aria-hidden="true" /> : null}
      <div className="title-toolbar__identity">
        <strong>{project?.name ?? (view === 'session' ? productName : t(viewTitles[view]))}</strong>
        {project?.gitBranch && view === 'session' ? <span className="branch-pill"><GitBranch size={12} />{project.gitBranch}</span> : null}
      </div>
      {notice ? <div className="title-toolbar__notice no-drag">{notice}</div> : null}
      <div className="title-toolbar__actions no-drag">
        {view === 'session' ? <>
          {onCreateTerminal && project ? <AgentWorktreeList cwd={project.primaryFolder} projectId={project.id} /> : null}
          {onCreateTerminal
            ? <IconButton data-testid="toolbar-new-terminal" label={t('terminal.new')} onClick={onCreateTerminal}><Terminal size={17} /></IconButton>
            : <IconButton className={terminalOpen ? 'is-active' : ''} label={t('layout.toggleTerminal', { shortcut: shortcutLabel(platform, ['Primary', 'J']) })} onClick={onToggleTerminal}><Terminal size={17} /></IconButton>}
          {showInspector ? <IconButton data-testid="inspector-hover-trigger" className={inspectorOpen ? 'is-active' : ''} label={t('layout.toggleInspector')} onPointerEnter={onRevealInspector} onPointerLeave={onLeaveInspector} onFocus={onRevealInspector} onClick={onToggleInspector}><PanelRight size={16} /></IconButton> : null}
        </> : <IconButton className="title-toolbar__close-page" label={t('layout.closePage')} onClick={onClosePage}><X size={17} /></IconButton>}
      </div>
    </header>
  )
}
