import { HEADLESS_MAX_CONCURRENCY } from '@/lib/headless-limits'
import { useI18n } from '@/lib/i18n'
import type { SettingsSectionProps } from './contracts'
import { DraftSettingField } from './DraftSettingField'
import { HeadlessDispatchStatus } from './HeadlessDispatchStatus'
import { SettingsToggle } from './SettingsToggle'

export function HeadlessDispatchPreferences({ settings, onUpdate }: SettingsSectionProps) {
  const { t } = useI18n()
  return <section className="settings-group">
    <h2>{t('settings.agent.resources.headless.title')}</h2>
    <p className="settings-group__description">{t('settings.agent.resources.headless.description')}</p>
    <SettingsToggle
      checked={settings.headlessAutoConcurrency}
      onChange={(headlessAutoConcurrency) => { void onUpdate({ headlessAutoConcurrency }) }}
      label={t('settings.agent.resources.headlessAuto.label')}
      description={t('settings.agent.resources.headlessAuto.description')}
    />
    {typeof window !== 'undefined' && window.prime?.headless?.dispatchStatus ? <HeadlessDispatchStatus /> : null}
    <DraftSettingField
      id="resource-limit-headlessMaxActiveJobs"
      label={t('settings.agent.resources.headlessJobs.label')}
      description={t('settings.agent.resources.headlessJobs.description')}
      committedValue={String(settings.headlessMaxActiveJobs)}
      disabled={settings.headlessAutoConcurrency}
      validate={(raw) => {
        const value = Number(raw)
        return /^[0-9]+$/.test(raw.trim()) && Number.isSafeInteger(value) && value >= 1 && value <= HEADLESS_MAX_CONCURRENCY
          ? '' : t('settings.agent.resources.invalid', { minimum: 1, maximum: HEADLESS_MAX_CONCURRENCY })
      }}
      normalize={(raw) => String(Number(raw))}
      onCommit={(raw) => onUpdate({ headlessMaxActiveJobs: Number(raw) })}
    />
  </section>
}
