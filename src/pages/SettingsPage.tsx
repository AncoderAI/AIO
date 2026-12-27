import { Bot, Boxes, ChevronRight, Info, LockKeyhole, MessagesSquare, Settings2, Sun, Terminal } from 'lucide-react'
import { useEffect, useState, type ComponentType, type ReactNode } from 'react'
import { errorMessage } from '@/lib/errors'
import { useI18n, type MessageKey } from '@/lib/i18n'
import { detectRendererPlatform } from '@/lib/platform-shortcuts'
import { BrowserGlobe, Modal } from '@/components/ui'
import type { AppMeta, AppSettings, DiagnosticsExportResult, DiagnosticsSummary, PrimeModelCatalog } from '@/types/api'
import { AboutSettings } from './settings/AboutSettings'
import { AgentSettings, PredictionSettings } from './settings/AgentSettings'
import { AppearanceSettings } from './settings/AppearanceSettings'
import { BrowserSettings } from './settings/BrowserSettings'
import type { SettingsSection, SettingsUpdate } from './settings/contracts'
import { FeishuSettings } from './settings/FeishuSettings'
import { GeneralSettings } from './settings/GeneralSettings'
import { GrokBuildProviderSettings } from './settings/GrokBuildProviderSettings'
import { HeadlessDispatchPreferences } from './settings/HeadlessDispatchPreferences'
import { PrivacySettings } from './settings/PrivacySettings'
import { ProvidersSettings } from './settings/ProviderSettings'
import { TerminalSettings } from './settings/TerminalSettings'

const sections: Array<{ id: SettingsSection; label: MessageKey; icon: ComponentType<{ size?: number }> }> = [
  { id: 'general', label: 'settings.general', icon: Settings2 },
  { id: 'appearance', label: 'settings.appearance', icon: Sun },
  { id: 'agent', label: 'settings.harness', icon: Bot },
  { id: 'providers', label: 'settings.providers', icon: Boxes },
  { id: 'browser', label: 'settings.browser', icon: BrowserGlobe },
  { id: 'terminal', label: 'settings.terminal', icon: Terminal },
  { id: 'feishu', label: 'settings.feishu', icon: MessagesSquare },
  { id: 'privacy', label: 'settings.privacy', icon: LockKeyhole },
  { id: 'about', label: 'settings.about', icon: Info },
]

interface SettingsPageProps {
  cliSettings?: ReactNode
  showOmpSettings?: boolean
  settings: AppSettings
  meta?: AppMeta | null
  providerCatalog: PrimeModelCatalog | null
  onUpdate: SettingsUpdate
  onResetBrowser(): Promise<void> | void
  onOpenDocs(): void
  onDiagnosticsSummary(): Promise<DiagnosticsSummary>
  onExportDiagnostics(): Promise<DiagnosticsExportResult>
  onRevealDiagnostics(): Promise<boolean>
  onRefreshProviders(): Promise<void>
  onRefreshHarnesses(): Promise<void>
  onSetProviderEnabled(providerId: string, enabled: boolean): Promise<void>
  onSetAllProvidersEnabled(): Promise<void>
  onSetAllProvidersDisabled(): Promise<void>
  onSetModelEnabled(modelKey: string, enabled: boolean): Promise<void>
  initialSection?: SettingsSection
  /** Re-applies initialSection for repeated navigation requests to the same section. */
  initialSectionRequestId?: number
}

export function SettingsPage({ cliSettings, showOmpSettings = true, settings, meta, providerCatalog, onUpdate, onResetBrowser, onOpenDocs, onRefreshProviders, onRefreshHarnesses, onSetProviderEnabled, onSetAllProvidersEnabled, onSetAllProvidersDisabled, onSetModelEnabled, onDiagnosticsSummary, onExportDiagnostics, onRevealDiagnostics, initialSection = 'general', initialSectionRequestId = 0 }: SettingsPageProps) {
  const [section, setSection] = useState<SettingsSection>(initialSection)
  const [confirmReset, setConfirmReset] = useState(false)
  const [resetting, setResetting] = useState(false)
  const [resetError, setResetError] = useState('')
  const { t } = useI18n()
  const platform = meta?.platform ?? detectRendererPlatform()
  const hasGrokBuild = Boolean(window.prime?.grokBuild)

  useEffect(() => { setSection(initialSection) }, [initialSection, initialSectionRequestId])

  const resetBrowser = async () => {
    setResetting(true)
    setResetError('')
    try {
      await onResetBrowser()
      setConfirmReset(false)
    } catch (error) {
      setResetError(errorMessage(error))
    } finally {
      setResetting(false)
    }
  }

  const content = (() => {
    switch (section) {
      case 'general': return <GeneralSettings settings={settings} onUpdate={onUpdate} platform={platform} />
      case 'appearance': return <AppearanceSettings settings={settings} onUpdate={onUpdate} />
      case 'agent': return <>
        {cliSettings}
        <PredictionSettings />
        {showOmpSettings && <AgentSettings settings={settings} meta={meta} onUpdate={onUpdate} onRefreshHarnesses={onRefreshHarnesses} />}
        <HeadlessDispatchPreferences settings={settings} onUpdate={onUpdate} />
      </>
      case 'providers': return <>
        {hasGrokBuild ? <GrokBuildProviderSettings /> : null}
        {showOmpSettings ? <ProvidersSettings harness={settings.activeHarness} catalog={providerCatalog} onRefresh={onRefreshProviders} onSetEnabled={onSetProviderEnabled} onSetAllEnabled={onSetAllProvidersEnabled} onSetAllDisabled={onSetAllProvidersDisabled} onSetModelEnabled={onSetModelEnabled} onOpenDocs={onOpenDocs} /> : hasGrokBuild ? null : cliSettings}
      </>
      case 'browser': return <BrowserSettings settings={settings} onUpdate={onUpdate} onRequestReset={() => { setResetError(''); setConfirmReset(true) }} />
      case 'terminal': return <TerminalSettings settings={settings} onUpdate={onUpdate} platform={platform} />
      case 'feishu': return <FeishuSettings />
      case 'privacy': return <PrivacySettings settings={settings} onUpdate={onUpdate} />
      case 'about': return <AboutSettings meta={meta} onOpenDocs={onOpenDocs} onDiagnosticsSummary={onDiagnosticsSummary} onExportDiagnostics={onExportDiagnostics} onRevealDiagnostics={onRevealDiagnostics} />
    }
  })()

  return (
    <div className="settings-page">
      <nav className="settings-nav" aria-label={t('settings.sections')}>
        {sections.filter((item) => item.id === 'feishu' ? Boolean(window.prime?.feishu) : showOmpSettings || hasGrokBuild || item.id !== 'providers').map((item) => {
          const Icon = item.icon
          return (
            <button type="button" key={item.id} className={section === item.id ? 'is-active' : ''} onClick={() => setSection(item.id)}>
              <Icon size={14} /><span>{t(item.label)}</span><ChevronRight size={12} />
            </button>
          )
        })}
      </nav>
      <div className="settings-content scroll-area"><div className="settings-content__inner">{content}</div></div>
      {confirmReset ? (
        <Modal
          title={t('settings.confirmReset.title')}
          onClose={() => { if (!resetting) setConfirmReset(false) }}
          footer={(
            <>
              <button type="button" className="button" disabled={resetting} onClick={() => setConfirmReset(false)}>{t('common.cancel')}</button>
              <button type="button" className="button button--danger" disabled={resetting} onClick={() => { void resetBrowser() }}>{resetting ? t('settings.confirmReset.clearing') : t('settings.confirmReset.clear')}</button>
            </>
          )}
        >
          <p>{t('settings.confirmReset.body')}</p>
          {resetError ? <p className="settings-error" role="alert">{resetError}</p> : null}
        </Modal>
      ) : null}
    </div>
  )
}
