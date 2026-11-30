import { PanelRightClose } from 'lucide-react'
import type { BrowserAnnotationsApi } from '@/hooks/useBrowserAnnotations'
import type { StampedPointerEvent } from '@/hooks/useAgentBrowserTabs'
import { useI18n } from '@/lib/i18n'
import type { AgentBrowserTabRecord } from '@/types/api'
import type { AgentSlotRect } from './AgentBrowserLayer'
import { BrowserPanel } from './inspector/BrowserPanel'
import { IconButton, useFocusTrap } from './ui'

interface InspectorProps {
  platform?: NodeJS.Platform
  onClose(): void
  browserHome: string
  browserAnnotations: BrowserAnnotationsApi
  agentBrowserTabs: AgentBrowserTabRecord[]
  activeAgentTabId: string | null
  agentPreviewSelected: boolean
  onSelectAgentTab(tabId: string): void
  onCloseAgentTab(tabId: string): void
  onShowBrowserPreview(): void
  onAgentSlotRect(rect: AgentSlotRect | null): void
  agentSessionKey?: string
  onPreviewContext(webContentsId: number | null, sessionFile: string | null): void
  previewPointerEvent: StampedPointerEvent | null
  onNavigateAgentTab(tabId: string, action: 'back' | 'forward' | 'reload'): void
  onOpenExternal(url: string): void
  overlay?: boolean
}

export function Inspector({ onClose, browserHome, browserAnnotations, agentBrowserTabs, activeAgentTabId, agentPreviewSelected, onSelectAgentTab, onCloseAgentTab, onShowBrowserPreview, onAgentSlotRect, agentSessionKey, onPreviewContext, previewPointerEvent, onNavigateAgentTab, onOpenExternal, overlay = false, platform = 'darwin' }: InspectorProps) {
  const { t } = useI18n()
  const inspectorRef = useFocusTrap<HTMLElement>(overlay, onClose)
  return <aside ref={inspectorRef} className="inspector" aria-label={t('inspector.aria.panel')} tabIndex={overlay ? -1 : undefined}>
    <div className="inspector__tabs">
      <strong id="inspector-browser-title">{t('inspector.tabs.browser')}</strong>
      <span className="inspector__tab-spacer"/>
      <IconButton label={t('inspector.actions.close')} onClick={onClose}><PanelRightClose size={15}/></IconButton>
    </div>
    <div className="inspector__body" role="region" aria-labelledby="inspector-browser-title">
      <BrowserPanel platform={platform} home={browserHome} onOpenExternal={onOpenExternal} annotations={browserAnnotations} agentTabs={agentBrowserTabs} activeAgentTabId={activeAgentTabId} previewSelected={agentPreviewSelected} onSelectAgentTab={onSelectAgentTab} onCloseAgentTab={onCloseAgentTab} onShowPreview={onShowBrowserPreview} onAgentSlotRect={onAgentSlotRect} agentSessionKey={agentSessionKey} onPreviewContext={onPreviewContext} previewPointerEvent={previewPointerEvent} onNavigateAgentTab={onNavigateAgentTab}/>
    </div>
  </aside>
}
