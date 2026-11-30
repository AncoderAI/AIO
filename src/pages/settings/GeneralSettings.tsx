import { useI18n } from '@/lib/i18n'
import type { SettingsSectionProps } from './contracts'
import { SettingsToggle } from './SettingsToggle'

export function GeneralSettings({ settings, onUpdate, platform }: SettingsSectionProps & { platform: NodeJS.Platform }) {
  const { t } = useI18n()
  return (
    <>
      <header><h1>{t('settings.general')}</h1><p>{t('settings.generalPage.description')}</p></header>
      <section className="settings-group">
        <h2>{t('settings.generalPage.window.title')}</h2>
        <SettingsToggle checked={settings.sidebarOpen} onChange={(sidebarOpen) => { void onUpdate({ sidebarOpen }) }} label={t('settings.generalPage.sidebar.label')} description={t('settings.generalPage.sidebar.description')} />
        <SettingsToggle checked={settings.showFileChangesPopup} onChange={(showFileChangesPopup) => { void onUpdate({ showFileChangesPopup }) }} label={t('settings.generalPage.fileChangesPopup.label')} description={t('settings.generalPage.fileChangesPopup.description')} />
      </section>
      {platform === 'darwin' || platform === 'win32' ? (
        <section className="settings-group">
          <h2>{t('settings.generalPage.startup.title')}</h2>
          <SettingsToggle checked={settings.keepRunningInBackground} onChange={(keepRunningInBackground) => { void onUpdate({ keepRunningInBackground }) }} label={t('settings.generalPage.keepRunning.label')} description={t('settings.generalPage.keepRunning.description')} />
          <SettingsToggle checked={settings.launchAtLogin} onChange={(launchAtLogin) => { void onUpdate({ launchAtLogin }) }} label={t('settings.generalPage.launchAtLogin.label')} description={t('settings.generalPage.launchAtLogin.description')} />
        </section>
      ) : null}
    </>
  )
}
