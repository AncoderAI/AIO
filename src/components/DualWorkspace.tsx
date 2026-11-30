import { ChevronLeft, ChevronRight, PanelLeftClose, PanelRightClose } from 'lucide-react'
import type { ReactNode } from 'react'
import { useI18n } from '@/lib/i18n'
import { IconButton } from './ui'
import './DualWorkspace.css'

export interface DualWorkspaceProps {
  terminal: ReactNode
  headless: ReactNode
  terminalCollapsed: boolean
  headlessCollapsed: boolean
  onToggleTerminal(): void
  onToggleHeadless(): void
}

export function DualWorkspace({ terminal, headless, terminalCollapsed, headlessCollapsed, onToggleTerminal, onToggleHeadless }: DualWorkspaceProps) {
  const { t } = useI18n()
  return <div
    className="dual-workspace"
    data-terminal-collapsed={terminalCollapsed || undefined}
    data-headless-collapsed={headlessCollapsed || undefined}
    data-testid="dual-workspace"
  >
    <section className="dual-workspace__pane" data-workspace-pane="headless" data-collapsed={headlessCollapsed || undefined}>
      <header className="dual-workspace__header">
        <IconButton
          size="small"
          label={t(headlessCollapsed ? 'dualWorkspace.headless.expand' : 'dualWorkspace.headless.collapse')}
          data-testid="toggle-headless-workspace"
          aria-expanded={!headlessCollapsed}
          aria-controls="dual-workspace-headless-content"
          onClick={onToggleHeadless}
        >{headlessCollapsed ? <ChevronRight size={14} /> : <PanelLeftClose size={14} />}</IconButton>
        <strong>{t('dualWorkspace.headless.title')}</strong>
      </header>
      <div id="dual-workspace-headless-content" className="dual-workspace__content" hidden={headlessCollapsed}>{headless}</div>
    </section>
    <section className="dual-workspace__pane" data-workspace-pane="terminal" data-collapsed={terminalCollapsed || undefined}>
      <header className="dual-workspace__header">
        <strong>{t('dualWorkspace.terminal.title')}</strong>
        <IconButton
          size="small"
          label={t(terminalCollapsed ? 'dualWorkspace.terminal.expand' : 'dualWorkspace.terminal.collapse')}
          data-testid="toggle-terminal-workspace"
          aria-expanded={!terminalCollapsed}
          aria-controls="dual-workspace-terminal-content"
          onClick={onToggleTerminal}
        >{terminalCollapsed ? <ChevronLeft size={14} /> : <PanelRightClose size={14} />}</IconButton>
      </header>
      <div id="dual-workspace-terminal-content" className="dual-workspace__content" hidden={terminalCollapsed}>{terminal}</div>
    </section>
  </div>
}
