import { Check, Copy, Eye, EyeOff, KeyRound, RefreshCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import { errorMessage } from '@/lib/errors'
import { DEFAULT_GATEWAY_PORT } from '@/lib/gateway-defaults'
import type { Translate } from '@/lib/i18n'
import type { LlmGatewayAutoSwitchStrategy, LlmGatewayConfig, LlmGatewayStatus, LlmGatewayToken } from '@/types/api'

interface GatewayConfigPanelProps {
  config: LlmGatewayConfig
  status: LlmGatewayStatus | null
  draft: string
  busy: boolean
  t: Translate
  token: LlmGatewayToken | null
  showToken: boolean
  copied: boolean
  onDraftChange(value: string): void
  onSaveDraft(): Promise<void>
  onReload(): Promise<void>
  onChange(next: LlmGatewayConfig): Promise<void>
  onToggleToken(): void
  onCopyToken(): void
}

export function GatewayConfigPanel({
  config, status, draft, busy, t, token, showToken, copied,
  onDraftChange, onSaveDraft, onReload, onChange, onToggleToken, onCopyToken,
}: GatewayConfigPanelProps) {
  const [port, setPort] = useState(String(config.port ?? DEFAULT_GATEWAY_PORT))
  const [tokenEnv, setTokenEnv] = useState(config.tokenEnv ?? 'AIO_GATEWAY_TOKEN')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [copiedSnippet, setCopiedSnippet] = useState('')
  const [autoEnabled, setAutoEnabled] = useState(config.autoSwitch?.enabled ?? false)
  const [autoStrategy, setAutoStrategy] = useState<LlmGatewayAutoSwitchStrategy>(config.autoSwitch?.strategy ?? 'balanced')
  const [autoInterval, setAutoInterval] = useState(String(config.autoSwitch?.intervalSeconds ?? 60))
  const [autoWindow, setAutoWindow] = useState(String(config.autoSwitch?.windowMinutes ?? 30))

  useEffect(() => {
    setPort(String(config.port ?? DEFAULT_GATEWAY_PORT))
    setTokenEnv(config.tokenEnv ?? 'AIO_GATEWAY_TOKEN')
    setAutoEnabled(config.autoSwitch?.enabled ?? false)
    setAutoStrategy(config.autoSwitch?.strategy ?? 'balanced')
    setAutoInterval(String(config.autoSwitch?.intervalSeconds ?? 60))
    setAutoWindow(String(config.autoSwitch?.windowMinutes ?? 30))
  }, [config.port, config.tokenEnv, config.autoSwitch?.enabled, config.autoSwitch?.strategy, config.autoSwitch?.intervalSeconds, config.autoSwitch?.windowMinutes])

  const baseURL = status?.url ?? `http://127.0.0.1:${port || DEFAULT_GATEWAY_PORT}`
  const snippets = {
    openai: `OPENAI_BASE_URL=${baseURL}/v1\nOPENAI_API_KEY=<gateway-token>`,
    anthropic: `ANTHROPIC_BASE_URL=${baseURL}\nANTHROPIC_API_KEY=<gateway-token>`,
  }

  const copySnippet = async (key: 'openai' | 'anthropic') => {
    try {
      await navigator.clipboard.writeText(snippets[key])
      setCopiedSnippet(key)
      window.setTimeout(() => setCopiedSnippet(''), 1_500)
    } catch (failure) {
      setError(errorMessage(failure))
    }
  }

  const applySettings = async () => {
    const nextPort = Number(port)
    if (!Number.isSafeInteger(nextPort) || nextPort < 1 || nextPort > 65535) {
      setError(t('gateway.settings.portInvalid'))
      return
    }
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(tokenEnv.trim())) {
      setError(t('gateway.settings.tokenEnvInvalid'))
      return
    }
    const intervalSeconds = Number(autoInterval)
    const windowMinutes = Number(autoWindow)
    if (!Number.isSafeInteger(intervalSeconds) || intervalSeconds < 15 || intervalSeconds > 3600
      || !Number.isSafeInteger(windowMinutes) || windowMinutes < 5 || windowMinutes > 1440) {
      setError(t('gateway.autoSwitch.range'))
      return
    }
    setError('')
    setNotice('')
    try {
      await onChange({
        ...config,
        port: nextPort,
        tokenEnv: tokenEnv.trim(),
        autoSwitch: { enabled: autoEnabled, strategy: autoStrategy, intervalSeconds, windowMinutes },
      })
      setNotice(t('gateway.settings.applied'))
    } catch (failure) {
      setError(errorMessage(failure))
    }
  }

  return (
    <div className="gateway-config">
      <div className="gateway-config__meta">
        <label>
          <span>{t('gateway.autoSwitch.enabled')}</span>
          <input type="checkbox" checked={autoEnabled} disabled={busy} onChange={(event) => setAutoEnabled(event.target.checked)} />
        </label>
        <label>
          <span>{t('gateway.autoSwitch.strategy')}</span>
          <select value={autoStrategy} disabled={!autoEnabled || busy} onChange={(event) => setAutoStrategy(event.target.value as LlmGatewayAutoSwitchStrategy)}>
            <option value="health">{t('gateway.autoSwitch.health')}</option>
            <option value="balanced">{t('gateway.autoSwitch.balanced')}</option>
            <option value="rotate">{t('gateway.autoSwitch.rotate')}</option>
          </select>
        </label>
        <label>
          <span>{t('gateway.autoSwitch.interval')}</span>
          <input value={autoInterval} inputMode="numeric" disabled={!autoEnabled || busy} onChange={(event) => setAutoInterval(event.target.value)} />
        </label>
        <label>
          <span>{t('gateway.autoSwitch.window')}</span>
          <input value={autoWindow} inputMode="numeric" disabled={!autoEnabled || busy} onChange={(event) => setAutoWindow(event.target.value)} />
        </label>
      </div>
      <p className="gateway-hint">{t('gateway.autoSwitch.hint')}</p>
      {status?.autoSwitch?.lastChangeAt ? (
        <p className="gateway-hint">{t('gateway.autoSwitch.lastRun', { time: new Date(status.autoSwitch.lastChangeAt).toLocaleTimeString() })}</p>
      ) : null}
      {status?.autoSwitch?.error ? (
        <p className="gateway-warning">{t('gateway.autoSwitch.error', { error: status.autoSwitch.error })}</p>
      ) : null}
      <div className="gateway-config__meta">
        <label>
          <span>{t('gateway.settings.port')}</span>
          <input value={port} inputMode="numeric" disabled={busy} onChange={(event) => setPort(event.target.value)} />
        </label>
        <label>
          <span>{t('gateway.settings.tokenEnv')}</span>
          <input value={tokenEnv} spellCheck={false} disabled={busy} onChange={(event) => setTokenEnv(event.target.value)} />
        </label>
        <label>
          <span>{t('gateway.settings.configPath')}</span>
          <input readOnly value={status?.configPath ?? ''} />
        </label>
        <label>
          <span>{t('gateway.settings.runtimePath')}</span>
          <input readOnly value={status?.runtimeConfigPath ?? ''} />
        </label>
        <label>
          <span>{t('gateway.settings.tracePath')}</span>
          <input readOnly value={status?.tracePath ?? ''} />
        </label>
        <label>
          <span>{t('gateway.settings.sdk')}</span>
          <input readOnly value={status?.sdkPath ?? t('gateway.settings.sdkMissing')} />
        </label>
      </div>
      <div className="gateway-form-actions">
        <button type="button" className="button button--primary" disabled={busy} onClick={() => void applySettings()}>
          {t('gateway.settings.apply')}
        </button>
        <button type="button" className="button" disabled={busy} onClick={() => void onReload()}>
          <RefreshCw size={12} /> {t('gateway.settings.reload')}
        </button>
        {status?.restartRequired ? <span className="gateway-warning">{t('gateway.settings.restartRequired')}</span> : null}
      </div>
      {error ? <p className="settings-error" role="alert">{error}</p> : null}
      {notice ? <p className="settings-notice" role="status">{notice}</p> : null}

      <div className="gateway-token">
        <div>
          <strong><KeyRound size={13} /> {t('gateway.settings.token')}</strong>
          <small>{t('gateway.settings.tokenHint')}</small>
        </div>
        <div className="gateway-token__actions">
          {showToken && token?.value ? <code className="gateway-token__value">{token.value}</code> : null}
          <button type="button" className="button" disabled={busy} onClick={onToggleToken}>
            {showToken ? <EyeOff size={13} /> : <Eye size={13} />} {showToken ? t('gateway.settings.hide') : t('gateway.settings.reveal')}
          </button>
          {showToken && token?.value ? (
            <button type="button" className="button" onClick={onCopyToken}>
              {copied ? <Check size={13} /> : <Copy size={13} />} {copied ? t('gateway.copied') : t('gateway.copy')}
            </button>
          ) : null}
        </div>
      </div>

      <div className="gateway-snippets">
        <div className="gateway-snippet">
          <header>
            <strong>OpenAI</strong>
            <button type="button" className="button" onClick={() => void copySnippet('openai')}>
              {copiedSnippet === 'openai' ? <Check size={12} /> : <Copy size={12} />} {copiedSnippet === 'openai' ? t('gateway.copied') : t('gateway.copy')}
            </button>
          </header>
          <pre>{snippets.openai}</pre>
        </div>
        <div className="gateway-snippet">
          <header>
            <strong>Anthropic</strong>
            <button type="button" className="button" onClick={() => void copySnippet('anthropic')}>
              {copiedSnippet === 'anthropic' ? <Check size={12} /> : <Copy size={12} />} {copiedSnippet === 'anthropic' ? t('gateway.copied') : t('gateway.copy')}
            </button>
          </header>
          <pre>{snippets.anthropic}</pre>
        </div>
      </div>

      <label className="gateway-config__editor">
        <span>{t('gateway.settings.json')}</span>
        <textarea spellCheck={false} value={draft} onChange={(event) => onDraftChange(event.target.value)} />
      </label>
      <div className="gateway-config__actions">
        <button type="button" className="button" disabled={busy} onClick={() => void onReload()}>
          {t('gateway.settings.reload')}
        </button>
        <button type="button" className="button button--primary" disabled={busy} onClick={() => void onSaveDraft()}>
          {t('gateway.settings.save')}
        </button>
        <span className="gateway-hint">{t('gateway.settings.applyLive')}</span>
      </div>
    </div>
  )
}