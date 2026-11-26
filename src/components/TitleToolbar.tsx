import {
  GitBranch,
  PanelLeft,
  PanelRight,
  Terminal,
  X,
} from 'lucide-react'
import type { ProjectRecord, WorkspaceView } from '@/types/api'
import { useI18n, type MessageKey } from '@/lib/i18n'
import { shortcutLabel } from '@/lib/platform-shortcuts'
import { IconButton } from './ui'

const viewTitles: Record<Exclude<WorkspaceView, 'session'>, MessageKey> = {
  projects: 'nav.projects', activity: 'nav.activity', plugins: 'nav.capabilities', skills: 'nav.skills', settings: 'nav.settings',
}

interface TitleToolbarProps {
  project?: ProjectRecord
  view: WorkspaceView
  /** Active harness product name; the session view's fallback title. */
  productName?: string
  sidebarOpen: boolean
  inspectorOpen: boolean
  terminalOpen: boolean
  onToggleSidebar?(): void
  onToggleInspector(): void
  onToggleTerminal(): void
  onClosePage(): void
  platform?: NodeJS.Platform
}

export function TitleToolbar({ project, view, productName = 'Prime Work', sidebarOpen, inspectorOpen, terminalOpen, onToggleSidebar, onToggleInspector, onToggleTerminal, onClosePage, platform = 'darwin' }: TitleToolbarProps) {
  const { t } = useI18n()
  const sidebarShortcut = shortcutLabel(platform, ['Primary', 'B'])
  const terminalShortcut = shortcutLabel(platform, ['Primary', 'J'])
  return (
    <header className="title-toolbar drag-region">
      {!sidebarOpen && platform === 'darwin' ? <div className="traffic-light-clearance traffic-light-clearance--toolbar" aria-hidden="true" /> : null}
      <div className="title-toolbar__nav no-drag">
        {!sidebarOpen && onToggleSidebar ? <IconButton label={t('layout.showSidebar', { shortcut: sidebarShortcut })} onClick={onToggleSidebar}><PanelLeft size={16} /></IconButton> : null}
      </div>
      <div className="title-toolbar__identity">
        <strong>{project?.name ?? (view === 'session' ? productName : t(viewTitles[view]))}</strong>
        {project?.gitBranch && view === 'session' ? <span className="branch-pill"><GitBranch size={12} />{project.gitBranch}</span> : null}
      </div>
      <div className="title-toolbar__actions no-drag">
        <IconButton className={terminalOpen ? 'is-active' : ''} label={t('layout.toggleTerminal', { shortcut: terminalShortcut })} onClick={onToggleTerminal}><Terminal size={17} /></IconButton>
        {view === 'session' ? <IconButton className={inspectorOpen ? 'is-active' : ''} label={t('layout.toggleInspector')} onClick={onToggleInspector}><PanelRight size={16} /></IconButton> : null}
        {view !== 'session' && sidebarOpen && onToggleSidebar ? <IconButton label={t('layout.hideSidebar', { shortcut: sidebarShortcut })} onClick={onToggleSidebar}><PanelLeft size={16} /></IconButton> : null}
        {view !== 'session' ? <IconButton label={t('layout.closePage')} onClick={onClosePage}><X size={17} /></IconButton> : null}
      </div>
    </header>
  )
}
