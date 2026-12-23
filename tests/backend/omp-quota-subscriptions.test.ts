import { beforeEach, describe, expect, it, vi } from 'vitest'
import { OmpQuotaService } from '../../electron/main/long-run/quota'
import { runProcess } from '../../electron/main/process-utils'

vi.mock('../../electron/main/process-utils', () => ({
  resolveExecutable: (executable: string | null) => executable,
  runProcess: vi.fn(),
}))

const run = vi.mocked(runProcess)
const reset = 1_798_046_400_000
const codexLimit = {
  id: 'openai-codex:primary',
  label: '5 Hour',
  scope: { provider: 'openai-codex', windowId: '5h', shared: true },
  window: { id: '5h', label: '5 Hour', durationMs: 18_000_000, resetsAt: reset },
  amount: { used: 25, limit: 100, remaining: 75, usedFraction: 0.25, remainingFraction: 0.75, unit: 'percent' },
  status: 'ok',
}

function output(payload: unknown) {
  const stdout = JSON.stringify(payload)
  run.mockResolvedValue({
    code: 0,
    signal: null,
    stdout,
    stderr: '',
    timedOut: false,
    outputExceeded: false,
    stdoutBytes: Buffer.byteLength(stdout),
    stderrBytes: 0,
  })
}

describe('OMP subscription usage', () => {
  beforeEach(() => { run.mockReset() })

  it('preserves every provider, account and window through the shared quota probe', async () => {
    const monthly = { id: 'monthly', label: 'Monthly', resetsAt: reset }
    output({
      generatedAt: reset - 1000,
      reports: [
        {
          provider: 'openai-codex',
          limits: [
            codexLimit,
            {
              ...codexLimit,
              id: 'openai-codex:secondary',
              label: '7 Day',
              window: { id: '7d', label: '7 Day', resetsAt: reset + 604_800_000 },
              amount: { unit: 'percent', used: 100 },
            },
          ],
        },
        {
          provider: 'cursor',
          limits: [
            {
              id: 'cursor:usd:individual-api',
              scope: { provider: 'cursor', windowId: monthly.id },
              label: 'Other Models',
              window: monthly,
              amount: { unit: 'usd', used: 8, limit: 20 },
            },
            {
              id: 'cursor:usd:individual-ondemand',
              scope: { provider: 'cursor', windowId: monthly.id },
              label: 'On-Demand Usage',
              window: monthly,
              amount: { unit: 'usd', used: 2 },
            },
          ],
        },
        { provider: 'openai-codex', limits: [codexLimit] },
        {
          provider: 'another-service',
          limits: [{
            scope: { provider: 'another-service' },
            label: 'Requests',
            amount: { unit: 'requests', remaining: 0, limit: 50, usedFraction: 1.5 },
          }],
        },
      ],
      accountsWithoutUsage: [],
      disabledCredentials: [],
      capacity: {},
    })
    const service = new OmpQuotaService('omp')
    const [subscriptions, probe] = await Promise.all([
      service.list(), service.probe('openai-codex/model'),
    ])

    expect(subscriptions).toEqual([
      { provider: 'openai-codex', accountIndex: 1, limits: [
        { label: '5 Hour', remaining: 75, total: 100, remainingPercent: 75, unit: 'percent', resetsAt: reset },
        { label: '7 Day', remaining: 0, total: 100, remainingPercent: 0, unit: 'percent', resetsAt: reset + 604_800_000 },
      ] },
      { provider: 'cursor', accountIndex: 1, limits: [
        { label: 'Other Models · Monthly', remaining: 12, total: 20, remainingPercent: 60, unit: 'usd', resetsAt: reset },
        { label: 'On-Demand Usage · Monthly', unit: 'usd', resetsAt: reset },
      ] },
      { provider: 'openai-codex', accountIndex: 2, limits: [
        { label: '5 Hour', remaining: 75, total: 100, remainingPercent: 75, unit: 'percent', resetsAt: reset },
      ] },
      { provider: 'another-service', accountIndex: 1, limits: [
        { label: 'Requests', remaining: 0, total: 50, remainingPercent: 0, unit: 'requests' },
      ] },
    ])
    expect(probe).toEqual({ exhausted: false })
    expect(await service.list()).toEqual(subscriptions)
    expect(run).toHaveBeenCalledExactlyOnceWith('omp', ['usage', '--json'], expect.any(Object))
    output({ reports: [] })
    expect(await service.list(true)).toEqual([])
    expect(run).toHaveBeenCalledTimes(2)
  })

  it('omits identity, diagnostics, raw payloads and identity-bearing labels', async () => {
    output({
      reports: [{
        provider: 'openai-codex',
        metadata: { accountId: 'private-account', email: 'private@example.test', orgName: 'Private Org' },
        raw: { error: 'private diagnostic' },
        limits: [{
          ...codexLimit,
          label: 'Quota for Private Org',
          notes: ['private@example.test'],
        }, {
          ...codexLimit,
          label: 'private@example.test',
          window: { ...codexLimit.window, label: 'private-account' },
          amount: { unit: 'percent', remainingFraction: 1.2 },
        }],
      }],
    })

    expect(await new OmpQuotaService('omp').list()).toEqual([
      { provider: 'openai-codex', accountIndex: 1, limits: [
        { label: '5 Hour', remaining: 75, total: 100, remainingPercent: 75, unit: 'percent', resetsAt: reset },
        { label: 'Quota', remainingPercent: 100, unit: 'percent', resetsAt: reset },
      ] },
    ])
  })

  it('returns an empty list for an empty report and uses a generic error for CLI failures', async () => {
    output({ reports: [] })
    await expect(new OmpQuotaService('omp').list()).resolves.toEqual([])

    run.mockRejectedValueOnce(new Error('private@example.test C:\\private\\omp.exe'))
    await expect(new OmpQuotaService('omp').list()).rejects.toThrow(/^Subscription usage is unavailable$/)

    output({ reports: 'private diagnostic' })
    await expect(new OmpQuotaService('omp').list()).rejects.toThrow(/^Subscription usage is unavailable$/)
  })
})
