import { useEffect, useRef, useState } from 'react'
import { writeClipboardText } from '@/lib/clipboard'
import { openExternalUrl } from '@/lib/desktop-actions'
import { errorMessage } from '@/lib/errors'
import { useI18n, type MessageKey } from '@/lib/i18n'
import { publishGrokBuildStatus, useGrokBuildStatus } from '@/hooks/useGrokBuildStatus'
import type { GrokBuildStatus } from '@/types/api'

const STATUS_LABELS = {
  'logged-out': 'settings.grokBuild.loggedOut',
  waiting: 'settings.grokBuild.waiting',
  'logged-in': 'settings.grokBuild.loggedIn',
  expired: 'settings.grokBuild.expired',
  failed: 'settings.grokBuild.failed',
} satisfies Record<GrokBuildStatus['status'], MessageKey>

export function GrokBuildProviderSettings() {
  const { t, locale } = useI18n()
  const provider = window.prime?.grokBuild
  const status = useGrokBuildStatus()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)
  const openRequested = useRef(false)
  const authorizationUrl = status?.status === 'waiting' ? status.url : undefined
  useEffect(() => {
    if (!authorizationUrl || !openRequested.current || !window.prime?.app) return
    openRequested.current = false
    void openExternalUrl(window.prime.app, authorizationUrl).then((failure) => {
      if (failure) setError(failure)
    })
  }, [authorizationUrl])
  if (!provider) return null

  const perform = async (action: () => Promise<GrokBuildStatus>) => {
    setPending(true)
    setError('')
    setCopied(false)
    try {
      publishGrokBuildStatus(await action())
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setPending(false)
    }
  }
  const copyLink = async (url: string) => {
    try {
      await writeClipboardText(url)
      setCopied(true)
    } catch (reason) {
      setError(errorMessage(reason))
    }
  }
  const enabled = status?.enabled !== false
  const waiting = status?.status === 'waiting'
  const signedIn = status?.status === 'logged-in'
  const expiresAt = status?.expiresAt === undefined ? undefined : new Date(status.expiresAt)
  const beginLogin = (changeAccount = false) => perform(async () => {
    if (changeAccount) {
      const signedOut = await provider.logout()
      if (signedOut.status !== 'logged-out') return signedOut
    }
    openRequested.current = true
    try {
      const next = await provider.login()
      if (next.status !== 'waiting') openRequested.current = false
      return next
    } catch (reason) {
      openRequested.current = false
      throw reason
    }
  })
  const openLogin = async (url: string) => {
    if (!window.prime?.app) return
    setError(await openExternalUrl(window.prime.app, url) ?? '')
  }

  return <section className="settings-group" aria-label={t('settings.grokBuild.title')}>
    <h2>{t('settings.grokBuild.title')}</h2>
    <p className="settings-group__description">{t('settings.grokBuild.description')}</p>
    <label className="settings-toggle">
      <span>
        <strong>{t('settings.grokBuild.enabled')}</strong>
        <small role="status">{t(status ? STATUS_LABELS[status.status] : 'settings.grokBuild.checking')}</small>
      </span>
      <input type="checkbox" checked={Boolean(status && enabled)} disabled={pending || !status}
        onChange={(event) => {
          const next = event.currentTarget.checked
          void perform(() => provider.setEnabled(next))
        }} />
      <i aria-hidden="true"><span /></i>
    </label>
    {signedIn && status.email ? <p>{status.email}</p> : null}
    {signedIn && expiresAt && Number.isFinite(expiresAt.valueOf()) ?
      <p>{t('settings.grokBuild.expires', { time: expiresAt.toLocaleDateString(locale) })}</p> : null}
    <div className="settings-row"><div className="settings-row-actions">
      {waiting ? <>
        <button type="button" className="button" disabled={pending} onClick={() => {
          openRequested.current = false
          void perform(() => provider.cancelLogin())
        }}>{t('common.cancel')}</button>
        {authorizationUrl ? <>
          <button type="button" className="button" onClick={() => void openLogin(authorizationUrl)}>{t('settings.grokBuild.openLogin')}</button>
          <button type="button" className="button" onClick={() => void copyLink(authorizationUrl)}>{t(copied ? 'common.copied' : 'settings.grokBuild.copyLink')}</button>
        </> : null}
      </> : signedIn ? <>
        <button type="button" className="button" disabled={pending || !enabled} onClick={() => void beginLogin(true)}>{t('settings.grokBuild.changeAccount')}</button>
        <button type="button" className="button" disabled={pending} onClick={() => void perform(() => provider.logout())}>{t('settings.grokBuild.logout')}</button>
      </> : <button type="button" className="button" disabled={pending || !enabled || !status} onClick={() => void beginLogin()}>{t('settings.grokBuild.login')}</button>}
    </div></div>
    {error || status?.error ? <p className="settings-error" role="alert">{error || status?.error}</p> : null}
  </section>
}
