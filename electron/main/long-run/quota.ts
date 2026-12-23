import type { SubscriptionUsage } from '../../../src/types/api'
import { resolveExecutable, runProcess, type ExecutableSource } from '../process-utils'
import { isRecord } from '../validation'

const DEFAULT_TIMEOUT_MS = 15_000
const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024
const DEFAULT_CACHE_TTL_MS = 30_000
const MAX_FUTURE_RESET_MS = 400 * 24 * 60 * 60_000

/** Optional runtime identity used to ignore unrelated provider/account reports. */
export interface OmpQuotaScope {
  provider?: string
  modelId?: string
  accountId?: string
  /** Bypass the short live-report cache after an observed quota failure. */
  force?: boolean
}

/** Result intentionally contains no account identifiers or raw provider output. */
export interface OmpQuotaProbeResult {
  exhausted: boolean
  /** Absolute epoch milliseconds for the next useful availability check. */
  resumeAt?: number
  message?: string
  /** The CLI had no relevant, conclusive report. This never means available. */
  unknown?: boolean
}

export interface OmpQuotaServiceOptions {
  timeoutMs?: number
  maxOutputBytes?: number
  cacheTtlMs?: number
}

interface UsageLimit {
  label?: string
  windowLabel?: string
  status?: string
  scope: { provider?: string; accountId?: string; modelId?: string }
  amount: {
    unit?: string
    used?: number
    limit?: number
    remaining?: number
    usedFraction?: number
    remainingFraction?: number
  }
  resetsAt?: number
}

interface UsageReport {
  provider: string
  accountId?: string
  limits: UsageLimit[]
}

interface CachedReports {
  fetchedAt: number
  reports: UsageReport[]
}

interface ReportAssessment {
  applicable: boolean
  known: boolean
  blocked: boolean
  resumeAt?: number
}

/**
 * Read-only bridge to `omp usage --json` for unattended scheduling. OMP owns
 * credentials and provider calls; this service never opens its credential
 * database or returns identities/raw usage payloads to the caller.
 */
export class OmpQuotaService {
  private cache: CachedReports | undefined
  private inFlight: Promise<CachedReports | OmpQuotaProbeResult> | undefined
  private readonly timeoutMs: number
  private readonly maxOutputBytes: number
  private readonly cacheTtlMs: number

  constructor(
    private readonly executable: ExecutableSource,
    options: OmpQuotaServiceOptions = {},
  ) {
    this.timeoutMs = boundedOption(options.timeoutMs, DEFAULT_TIMEOUT_MS, 1_000, 60_000)
    this.maxOutputBytes = boundedOption(options.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES, 4_096, 16 * 1024 * 1024)
    this.cacheTtlMs = boundedOption(options.cacheTtlMs, DEFAULT_CACHE_TTL_MS, 0, 10 * 60_000)
  }

  /**
   * `model` is accepted as a convenience for the night-task scheduler. It can
   * be either `provider/model` or an opaque model id; callers needing account
   * matching may pass an OmpQuotaScope instead.
   */
  async probe(model?: string | OmpQuotaScope, options: { force?: boolean } = {}): Promise<OmpQuotaProbeResult> {
    const scope = { ...(typeof model === 'string' ? scopeFromModelSelector(model) : model ?? {}), force: options.force === true || (typeof model === 'object' && model?.force === true) }
    const reports = await this.getReports(scope.force)
    if (!('reports' in reports)) return reports
    return determineQuota(reports.reports, scope)
  }

  async list(force = false): Promise<SubscriptionUsage[]> {
    const result = await this.getReports(force).catch(() => undefined)
    if (!result || !('reports' in result)) throw new Error('Subscription usage is unavailable')

    const accountCounts = new Map<string, number>()
    const subscriptions: SubscriptionUsage[] = []
    for (const { provider, limits } of result.reports) {
      if (!/^[a-z][a-z0-9_-]{0,79}$/i.test(provider)) continue
      const accountIndex = (accountCounts.get(provider) ?? 0) + 1
      accountCounts.set(provider, accountIndex)
      subscriptions.push({ provider, accountIndex, limits: limits.map(toSubscriptionLimit) })
    }
    return subscriptions
  }

  private getReports(force = false): Promise<CachedReports | OmpQuotaProbeResult> {
    const cached = this.cache
    return !force && cached && Date.now() - cached.fetchedAt <= this.cacheTtlMs
      ? Promise.resolve(cached)
      : this.fetchReports()
  }

  private async fetchReports(): Promise<CachedReports | OmpQuotaProbeResult> {
    if (this.inFlight) return this.inFlight
    const operation = this.fetchReportsUncached()
    this.inFlight = operation
    try { return await operation }
    finally {
      if (this.inFlight === operation) this.inFlight = undefined
    }
  }

  private async fetchReportsUncached(): Promise<CachedReports | OmpQuotaProbeResult> {
    const executable = resolveExecutable(this.executable)
    if (!executable) return unknown('OMP executable was not found')
    let result: Awaited<ReturnType<typeof runProcess>>
    try {
      result = await runProcess(executable, ['usage', '--json'], {
        timeoutMs: this.timeoutMs,
        maxBytes: this.maxOutputBytes,
      })
    } catch {
      return unknown('OMP usage probe failed to start')
    }
    if (result.outputExceeded) return unknown('OMP usage probe output exceeded its safety limit')
    if (result.timedOut) return unknown('OMP usage probe timed out')
    if (result.code !== 0) return unknown(`OMP usage probe exited with status ${result.code}`)
    let payload: unknown
    try { payload = JSON.parse(result.stdout) as unknown }
    catch { return unknown('OMP usage probe returned malformed JSON') }
    const reports = parseReports(payload)
    if (!reports) return unknown('OMP usage probe returned an invalid report shape')
    const cache = { fetchedAt: Date.now(), reports }
    this.cache = cache
    return cache
  }
}

function toSubscriptionLimit(limit: UsageLimit): SubscriptionUsage['limits'][number] {
  const { label, windowLabel, amount, resetsAt } = limit
  const displayLabel = label && windowLabel && label !== windowLabel && !label.startsWith(`${windowLabel} (`)
    ? `${label} · ${windowLabel}`
    : label ?? windowLabel ?? 'Quota'
  const unit = subscriptionUnit(amount.unit)
  const total = amount.limit ?? (unit === 'percent' && amount.used !== undefined ? 100 : undefined)
  const remaining = amount.remaining ?? (total !== undefined && amount.used !== undefined
    ? Math.max(0, total - amount.used)
    : undefined)
  const remainingFraction = amount.remainingFraction ?? (amount.usedFraction === undefined ? undefined : 1 - amount.usedFraction)
  const percent = remainingFraction !== undefined ? remainingFraction * 100
    : remaining !== undefined && total !== undefined && total > 0 ? (remaining / total) * 100
    : unit === 'percent' ? remaining
    : undefined
  return {
    label: displayLabel,
    ...(remaining !== undefined ? { remaining } : {}),
    ...(total !== undefined ? { total } : {}),
    ...(percent !== undefined ? { remainingPercent: Math.min(100, Math.max(0, percent)) } : {}),
    ...(unit !== undefined ? { unit } : {}),
    ...(resetsAt !== undefined ? { resetsAt } : {}),
  }
}

/** Evaluate OMP's normalized usage records without interpreting unknown as healthy. */
export function determineQuota(reports: readonly UsageReport[], scope: OmpQuotaScope = {}): OmpQuotaProbeResult {
  if (reports.length === 0) return unknown('OMP did not report usage for any authenticated account')
  const assessments = reports.map((report) => assessReport(report, scope)).filter((result) => result.applicable)
  if (assessments.length === 0) return unknown('OMP did not report usage for the selected provider or model')

  const known = assessments.filter((result) => result.known)
  if (known.length === 0) return unknown('OMP usage reports do not contain a conclusive quota state')
  const healthy = known.filter((result) => !result.blocked)
  const blocked = known.filter((result) => result.blocked)

  // A report represents one account. One healthy matching account is enough to
  // avoid falsely pausing a task merely because another account is depleted.
  if (healthy.length > 0) {
    return blocked.length > 0 || known.length !== assessments.length
      ? { exhausted: false, unknown: true, message: 'Some matching OMP usage reports are unavailable or exhausted; availability is not conclusive.' }
      : { exhausted: false }
  }
  // If an account has no usable report, it could be the selected credential;
  // do not assert every account is exhausted in that case.
  if (known.length !== assessments.length) return unknown('Some matching OMP usage reports are unavailable; quota availability is not conclusive')

  const resumeAt = combinedResumeAt(blocked)
  return {
    exhausted: true,
    resumeAt,
    message: resumeAt === undefined
      ? 'All relevant OMP usage reports are exhausted; OMP did not provide a reset time.'
      : 'All relevant OMP usage reports are exhausted.',
  }
}

function assessReport(report: UsageReport, scope: OmpQuotaScope): ReportAssessment {
  if (scope.provider && !sameIdentifier(scope.provider, report.provider)) return { applicable: false, known: false, blocked: false }
  if (scope.accountId && report.accountId && !sameIdentifier(scope.accountId, report.accountId)) {
    return { applicable: false, known: false, blocked: false }
  }
  const limits = report.limits.filter((limit) => limitMatches(limit, scope))
  if (limits.length === 0) return { applicable: false, known: false, blocked: false }
  const exhausted = limits.filter(isExhausted)
  const known = limits.some(hasQuotaSignal)
  if (exhausted.length === 0) return { applicable: true, known, blocked: false }
  return { applicable: true, known: true, blocked: true, resumeAt: reportResumeAt(exhausted) }
}

function combinedResumeAt(blocked: readonly ReportAssessment[]): number | undefined {
  if (blocked.length === 0) return undefined
  // Every report must provide a reliable reset before a global wake time is
  // claimed. Multiple accounts may recover independently, so the earliest
  // account that can become usable is the useful first recheck.
  if (blocked.some((result) => result.resumeAt === undefined)) return undefined
  return Math.min(...blocked.map((result) => result.resumeAt!))
}

function reportResumeAt(limits: readonly UsageLimit[]): number | undefined {
  const now = Date.now()
  const resets = limits.map((limit) => limit.resetsAt).filter((value): value is number => value !== undefined && value > now && value <= now + MAX_FUTURE_RESET_MS)
  // All simultaneous exhausted windows for an account must drain before that
  // account is usable, hence the latest reset instead of the earliest one.
  return resets.length === limits.length && resets.length > 0 ? Math.max(...resets) : undefined
}

function limitMatches(limit: UsageLimit, scope: OmpQuotaScope): boolean {
  if (scope.provider && limit.scope.provider && !sameIdentifier(scope.provider, limit.scope.provider)) return false
  if (scope.modelId && limit.scope.modelId && !sameIdentifier(scope.modelId, limit.scope.modelId)) return false
  if (scope.accountId && limit.scope.accountId && !sameIdentifier(scope.accountId, limit.scope.accountId)) return false
  return true
}

function isExhausted(limit: UsageLimit): boolean {
  if (limit.status && limit.status !== 'unknown') return limit.status === 'exhausted'
  const amount = limit.amount
  if (amount.usedFraction !== undefined && amount.usedFraction >= 1) return true
  if (amount.remainingFraction !== undefined && amount.remainingFraction <= 0) return true
  if (amount.used !== undefined && amount.limit !== undefined && amount.limit >= 0 && amount.used >= amount.limit) return true
  if (amount.remaining !== undefined && amount.remaining <= 0) return true
  return amount.unit === 'percent' && amount.used !== undefined && amount.used >= 100
}

function hasQuotaSignal(limit: UsageLimit): boolean {
  if (limit.status && limit.status !== 'unknown') return true
  const amount = limit.amount
  return amount.usedFraction !== undefined || amount.remainingFraction !== undefined
    || (amount.used !== undefined && amount.limit !== undefined && amount.limit >= 0)
    || amount.remaining !== undefined
    || (amount.unit === 'percent' && amount.used !== undefined)
}

function parseReports(payload: unknown): UsageReport[] | null {
  if (!isRecord(payload) || !Array.isArray(payload.reports)) return null
  const reports: UsageReport[] = []
  for (const rawReport of payload.reports) {
    if (!isRecord(rawReport) || !Array.isArray(rawReport.limits)) continue
    const provider = safeIdentifier(rawReport.provider)
    if (!provider) continue
    const metadata = isRecord(rawReport.metadata) ? rawReport.metadata : undefined
    const identities = [metadata?.accountId, metadata?.email, metadata?.accountName, metadata?.orgId, metadata?.orgName]
    const limits = rawReport.limits.map((limit) => parseLimit(limit, identities)).filter((limit): limit is UsageLimit => limit !== null)
    reports.push({
      provider,
      accountId: safeIdentity(metadata?.accountId),
      limits,
    })
  }
  return reports
}

function parseLimit(raw: unknown, identities: readonly unknown[]): UsageLimit | null {
  if (!isRecord(raw)) return null
  const scope = isRecord(raw.scope) ? raw.scope : undefined
  const amount = isRecord(raw.amount) ? raw.amount : undefined
  if (!scope || !amount) return null
  const window = isRecord(raw.window) ? raw.window : undefined
  const privateValues = [...identities, scope.accountId, scope.projectId, scope.orgId]
  const status = typeof raw.status === 'string' && ['ok', 'warning', 'exhausted', 'unknown'].includes(raw.status) ? raw.status : undefined
  return {
    label: subscriptionLabel(raw.label, privateValues),
    windowLabel: subscriptionLabel(window?.label, privateValues),
    status,
    scope: {
      provider: safeIdentifier(scope.provider),
      accountId: safeIdentity(scope.accountId),
      modelId: safeIdentifier(scope.modelId),
    },
    amount: {
      unit: typeof amount.unit === 'string' ? amount.unit : undefined,
      used: nonNegativeFinite(amount.used),
      limit: nonNegativeFinite(amount.limit),
      remaining: nonNegativeFinite(amount.remaining),
      usedFraction: fraction(amount.usedFraction),
      remainingFraction: fraction(amount.remainingFraction),
    },
    resetsAt: epoch(window?.resetsAt),
  }
}

function subscriptionLabel(value: unknown, identities: readonly unknown[]): string | undefined {
  if (typeof value !== 'string' || !/^[\p{L}\p{M}\p{N} ()+%&.,:_–—-]{1,160}$/u.test(value)) return undefined
  const label = value.trim()
  if (!label) return undefined
  const lowerLabel = label.toLowerCase()
  const containsIdentity = identities.some((identity) => {
    if (typeof identity !== 'string') return false
    const normalized = identity.trim().toLowerCase()
    return normalized === lowerLabel || (normalized.length >= 4 && lowerLabel.includes(normalized))
  })
  return containsIdentity ? undefined : label
}

function subscriptionUnit(value: string | undefined): string | undefined {
  return value && ['percent', 'tokens', 'requests', 'credits', 'usd', 'minutes', 'bytes', 'unknown'].includes(value)
    ? value
    : undefined
}

function scopeFromModelSelector(model: string): OmpQuotaScope {
  const selector = model.trim()
  if (!selector || selector === 'auto' || selector.length > 512) return {}
  const separator = selector.indexOf('/')
  if (separator <= 0 || separator === selector.length - 1) return safeIdentifier(selector) ? { modelId: selector } : {}
  const provider = selector.slice(0, separator)
  const modelId = selector.slice(separator + 1)
  return safeIdentifier(provider) && safeIdentifier(modelId) ? { provider, modelId } : {}
}

function unknown(message: string): OmpQuotaProbeResult { return { exhausted: false, unknown: true, message } }
function sameIdentifier(left: string, right: string): boolean { return left.localeCompare(right, undefined, { sensitivity: 'accent' }) === 0 }
function safeIdentifier(value: unknown): string | undefined { return typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\0\r\n]/.test(value) ? value : undefined }
function safeIdentity(value: unknown): string | undefined { return typeof value === 'string' && value.length > 0 && value.length <= 1_024 && !/[\0\r\n]/.test(value) ? value : undefined }
function nonNegativeFinite(value: unknown): number | undefined { return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined }
function fraction(value: unknown): number | undefined { return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 10 ? value : undefined }
function epoch(value: unknown): number | undefined { return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined }
function boundedOption(value: unknown, fallback: number, min: number, max: number): number { return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback }
