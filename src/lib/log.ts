import type { DiagnosticsLogLevel } from '@/types/api'

/**
 * Thin renderer-side wrapper around `window.prime.diagnostics.log`. Silently
 * degrades when `window.prime` is unavailable (tests, or a render that
 * somehow happens before the preload bridge is attached) so call sites never
 * need their own guard. Never throws: a logging call must not be the reason
 * an error handler itself fails.
 */
function send(level: DiagnosticsLogLevel, message: string, detail?: Record<string, unknown>): void {
  try { window.prime?.diagnostics?.log(level, message, detail) } catch { /* best effort */ }
}

export const rendererLog = {
  debug: (message: string, detail?: Record<string, unknown>) => send('debug', message, detail),
  info: (message: string, detail?: Record<string, unknown>) => send('info', message, detail),
  warn: (message: string, detail?: Record<string, unknown>) => send('warn', message, detail),
  error: (message: string, detail?: Record<string, unknown>) => send('error', message, detail),
}
