import type { DistributionError, SdkResult } from './types'

export function ok<T>(value: T): SdkResult<T> {
  return { ok: true, value }
}

export function fail<T = never>(code: DistributionError, message: string): SdkResult<T> {
  return { ok: false, code, message }
}
