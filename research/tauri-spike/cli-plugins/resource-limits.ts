import type { AppSettings } from '../../../src/types/api'

export type CodingCliResourceLimits = Pick<AppSettings,
  | 'claudeMaxTurnOutputMiB'
  | 'claudeMaxConnections'
  | 'codexMaxRuntimes'
  | 'cliDiagnosticRetentionMiB'
>

const DEFAULT_LIMITS: CodingCliResourceLimits = {
  claudeMaxTurnOutputMiB: 256,
  claudeMaxConnections: 4,
  codexMaxRuntimes: 6,
  cliDiagnosticRetentionMiB: 1,
}

let readLimits: (() => CodingCliResourceLimits) | undefined

export function configureCodingCliResourceLimits(provider: () => CodingCliResourceLimits): void {
  readLimits = provider
}

export function codingCliResourceLimits(): CodingCliResourceLimits {
  return readLimits?.() ?? DEFAULT_LIMITS
}
