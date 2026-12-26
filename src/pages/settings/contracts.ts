import type { AppMeta, AppSettings } from '@/types/api'

export type SettingsSection = 'general' | 'appearance' | 'agent' | 'providers' | 'browser' | 'terminal' | 'feishu' | 'privacy' | 'about'

export type SettingsUpdate = (patch: Partial<AppSettings>) => Promise<void> | void

export interface SettingsSectionProps {
  settings: AppSettings
  onUpdate: SettingsUpdate
}

export interface SettingsMetaSectionProps extends SettingsSectionProps {
  meta?: AppMeta | null
  onRefreshHarnesses(): Promise<void>
}

export const SETTINGS_FIELD_SECTIONS = {
  theme: 'appearance',
  locale: 'appearance',
  interfaceFontScale: 'appearance',
  sidebarOpen: 'general',
  inspectorOpen: 'general',
  showFileChangesPopup: 'general',
  keepRunningInBackground: 'general',
  launchAtLogin: 'general',
  terminalOpen: 'terminal',
  defaultInspectorTab: 'general',
  browserHome: 'browser',
  browserAskForDownloads: 'browser',
  terminalShell: 'terminal',
  reduceMotion: 'appearance',
  headlessWorkspaceCards: 'appearance',
  showReasoningSummaries: 'agent',
  showToolCalls: 'agent',
  messageEnterAction: 'agent',
  runtimePaths: 'agent',
  enabledHarnesses: 'agent',
  telemetry: 'privacy',
  askUserEnabled: 'agent',
  browserEnabled: 'agent',
  ompDisabledProviders: 'providers',
  ompDisabledModels: 'providers',
  activeHarness: 'agent',
  ompApprovalMode: 'agent',
  onboardingCompleted: 'general',
  claudeMaxTurnOutputMiB: 'agent',
  claudeMaxConnections: 'agent',
  codexMaxRuntimes: 'agent',
  headlessMaxActiveJobs: 'agent',
  headlessAutoConcurrency: 'agent',
  cliDiagnosticRetentionMiB: 'agent',
  codingHistoryRetentionSessions: 'agent',
} as const satisfies Record<keyof AppSettings, SettingsSection>
