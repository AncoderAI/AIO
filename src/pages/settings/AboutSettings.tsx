import { CircleHelp, FileDown, FolderOpen } from 'lucide-react'
import { useEffect, useState } from 'react'
import { AppMark, DevCorner } from '@/components/ui'
import { errorMessage } from '@/lib/errors'
import { useI18n } from '@/lib/i18n'
import type { AppMeta, DiagnosticsExportResult, DiagnosticsSummary } from '@/types/api'

interface AboutSettingsProps {
  meta?: AppMeta | null
  onOpenDocs(): void
  onDiagnosticsSummary(): Promise<DiagnosticsSummary>
  onExportDiagnostics(): Promise<DiagnosticsExportResult>
  onRevealDiagnostics(): Promise<boolean>
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB']
  let value = bytes / 1024
  let unitIndex = 0
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024
    unitIndex += 1
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unitIndex]}`
}

export function AboutSettings({ meta, onOpenDocs, onDiagnosticsSummary, onExportDiagnostics, onRevealDiagnostics }: AboutSettingsProps) {
  const { t } = useI18n()
  const [summary, setSummary] = useState<DiagnosticsSummary | null>(null)
  const [exporting, setExporting] = useState(false)
  const [revealing, setRevealing] = useState(false)
  const [exportedPath, setExportedPath] = useState('')
  const [diagnosticsError, setDiagnosticsError] = useState('')

  useEffect(() => {
    let cancelled = false
    void onDiagnosticsSummary().then((result) => { if (!cancelled) setSummary(result) }).catch(() => undefined)
    return () => { cancelled = true }
  }, [])

  const exportDiagnostics = async (): Promise<void> => {
    setExporting(true)
    setDiagnosticsError('')
    setExportedPath('')
    try {
      const result = await onExportDiagnostics()
      if (result.ok) setExportedPath(result.path)
      else if ('reason' in result) setDiagnosticsError(result.reason)
    } catch (error) {
      setDiagnosticsError(errorMessage(error))
    } finally {
      setExporting(false)
    }
  }

  const revealDiagnostics = async (): Promise<void> => {
    setRevealing(true)
    setDiagnosticsError('')
    try {
      if (!await onRevealDiagnostics()) setDiagnosticsError(t('settings.aboutPage.diagnostics.revealFailed'))
    } catch (error) {
      setDiagnosticsError(errorMessage(error))
    } finally {
      setRevealing(false)
    }
  }

  return (
    <>
      <header><h1>{t('settings.aboutPage.title')}</h1><p>{t('settings.aboutPage.subtitle')}</p></header>
      <section className="about-card"><DevCorner><AppMark size={48} /></DevCorner><div><h2>AncoderWork</h2><p>{t('settings.aboutPage.versionLabel', { version: meta?.version ?? '0.1.0' })}</p></div></section>
      <section className="settings-group">
        <div className="settings-row"><span><strong>{t('settings.aboutPage.platform')}</strong><small>{meta?.platform ?? 'macOS'}</small></span></div>
        <div className="settings-row"><span><strong>{t('settings.aboutPage.homeDirectory')}</strong><small className="mono">{meta?.homeDir ?? '—'}</small></span></div>
        <div className="settings-row"><span><strong>{t('settings.aboutPage.helpAndDocs')}</strong></span><button className="button" type="button" onClick={onOpenDocs}><CircleHelp size={13} /> {t('settings.aboutPage.openDocs')}</button></div>
      </section>
      <section className="settings-group">
        <h2>{t('settings.aboutPage.diagnostics.title')}</h2>
        <p className="settings-group__description">{t('settings.aboutPage.diagnostics.description')}</p>
        <div className="settings-row">
          <span>
            <strong>{t('settings.aboutPage.diagnostics.logLocation')}</strong>
            <small className="mono">{summary ? `${summary.directory} · ${formatBytes(summary.totalBytes)}` : t('common.loading')}</small>
          </span>
          <div className="settings-row-actions">
            <button type="button" className="button" disabled={revealing} onClick={() => { void revealDiagnostics() }}>
              <FolderOpen size={13} /> {t('settings.aboutPage.diagnostics.openFolder')}
            </button>
            <button type="button" className="button button--primary" disabled={exporting} onClick={() => { void exportDiagnostics() }}>
              <FileDown size={13} /> {exporting ? t('settings.aboutPage.diagnostics.exporting') : t('settings.aboutPage.diagnostics.export')}
            </button>
          </div>
        </div>
        {exportedPath ? <p className="settings-status mono" role="status">{t('settings.aboutPage.diagnostics.exported', { path: exportedPath })}</p> : null}
        {diagnosticsError ? <p className="settings-error" role="alert">{diagnosticsError}</p> : null}
      </section>
    </>
  )
}
