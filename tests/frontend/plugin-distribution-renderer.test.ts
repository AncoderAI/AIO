// @vitest-environment node
import { cleanupTemps, compatibilityHost, openLabStore, rolloutEvidence } from '../backend/plugin-distribution/distribution-compat-harness'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  type Ctx, type HostCapabilities, type Plan, type Result, negotiate, parseRelease,
} from '../../research/tauri-spike/contracts/plugins/distribution'
import {
  type DistributionPolicyOptions, type PolicyWatermark, type ProtectedDistribution,
  createDistributionPolicy, verifyEd25519,
} from '../../research/tauri-spike/platform/plugins/distribution-policy'
import { isValidDistributionResult, type PrimeWorkApi } from '../../src/types/api'
import v from '../backend/plugin-distribution/vectors/v1.json'

vi.mock('../../src/main', () => ({}))

const start = v.initial.lastSync
const zero = '0'.repeat(64)
const bytes = (file: { raw: string; sig: string }) => ({ raw: Buffer.from(file.raw), sig: Buffer.from(file.sig) })
const files = { manifest: Buffer.from(v.manifest), release: Buffer.from(v.release.raw), signature: Buffer.from(v.release.sig) }
const ctx: Ctx = {
  principal: {
    identityDomain: 'lab', subjectId: 'alice', session: 's', window: 'w', strength: 'strong',
    expiresAt: start + 300000000, authEpoch: 1,
  },
  projectInstance: 'p1', root: '/p', action: 'preview', grantId: 'g', requestId: 'req', deadline: start + 300000000,
}

function value<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.code)
  return result.value
}

async function realPlan() {
  const input: ProtectedDistribution = {
    device: 'pc', domain: 'lab', sourceId: 'lab', channel: 'trial', host: structuredClone(v.host),
    epoch: 0, sdkKeyIds: [], root: v.root, delegations: [bytes(v.delegations[0])], history: [],
    head: bytes(v.policies[0]), local: [], catalogGeneration: 4, auditTail: zero, pending: false,
    reapproved: () => false,
  }
  input.history = [{ ...bytes(v.policies[0]), receivedAt: Math.max(start, JSON.parse(v.policies[0].raw).publishedAt) }]
  const state = {
    now: start, audits: [] as string[],
    saved: {
      domain: 'lab', device: 'pc', rootId: v.root.keyId, rootRevision: 0, rootDigest: zero,
      sequence: 0, policyDigest: zero, denyGeneration: 0, denyDigest: zero, lowerBound: start,
      lastSync: start, catalogGeneration: 4, auditTail: zero,
    } as PolicyWatermark | undefined,
  }
  const options: DistributionPolicyOptions = {
    read: () => input, now: () => state.now, verify: verifyEd25519,
    audit: event => { state.audits.push(event.code) },
    store: {
      read: () => state.saved,
      publish(previous, next) {
        expect(previous).toEqual(state.saved)
        state.saved = structuredClone(next)
      },
      close() {},
    },
  }
  const api = createDistributionPolicy(options)
  const stamp = value(await api.refreshPolicy(ctx, 'lab'))
  const proof = value(await api.verifyRelease(ctx, files, stamp))
  const load = async (_ctx: Ctx, digest: string) => {
    if (digest !== proof.releaseDigest) throw Error('denied')
    return files
  }
  const host = compatibilityHost(api, openLabStore().open(), load, rolloutEvidence(load).evidence)
  try {
    const plan = value(await host.preview('p1', { sourceId: 'lab', releaseDigest: proof.releaseDigest })) as Plan
    expect(plan.proofs).toEqual([proof])
    expect(plan.diff).toEqual({ bound: [proof.sha256], removed: [], retained: [] })
    return { plan, proof: plan.proofs[0] }
  } finally {
    host.close()
  }
}

type RendererInvokeArgs = { channel: string; args: unknown[] }

async function loadRenderer(options: { caps: unknown; channel: (channel: string, input: unknown, requestId: string) => unknown }) {
  const invoke = vi.fn(async (_command: string, args: RendererInvokeArgs) => {
    if (args.channel === 'plugins:project-capabilities') return options.caps
    if (args.channel === 'plugins:project-confirm') return null
    return options.channel(args.channel, args.args[0], args.args[1] as string)
  })
  const listen = vi.fn(async () => () => undefined)
  const win = {
    __TAURI__: { core: { invoke }, event: { listen } },
    location: { origin: 'http://tauri.localhost' },
    setTimeout,
    clearTimeout,
  }
  vi.stubGlobal('window', win)
  vi.stubGlobal('navigator', { platform: 'Win32' })
  vi.resetModules()
  await import('../../research/tauri-spike/workbench-renderer')
  await new Promise(resolve => setTimeout(resolve, 0))
  return { prime: (win as unknown as { prime: PrimeWorkApi }).prime }
}

describe('distribution renderer real negotiation compatibility', () => {
  afterEach(() => {
    cleanupTemps()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  it('accepts a real signed negotiate() Proof and Plan with scalar negotiated versions', async () => {
    const release = value(parseRelease(Buffer.from(v.release.raw)))
    expect(release.interfaces.panel.methods.openPanel).toEqual([2, 1, 3])
    const negotiated = value(negotiate(release, v.host as unknown as HostCapabilities))
    expect(negotiated.contributions.panel).toEqual({
      methods: { openPanel: 2 }, events: { changed: 1 }, blocked: [], degraded: [],
    })

    vi.spyOn(Date, 'now').mockReturnValue(start)
    const { plan, proof } = await realPlan()
    expect(proof.compatibility.contributions.panel).toEqual({
      methods: { openPanel: 2 }, events: { changed: 1 }, blocked: [], degraded: [],
    })
    expect(isValidDistributionResult({ action: 'preview' }, plan)).toBe(true)

    const renderer = await loadRenderer({
      caps: { v: 1, nativeBridge: true, projectGrants: true, distributionV1: true },
      channel: () => ({ ok: true, value: plan }),
    })
    const distribution = renderer.prime.plugins.distributionV1!
    const scope = { v: 1 as const, projectId: 'p1', projectPath: '/repo', grantId: 'g1' }
    const preview = { ...scope, action: 'preview' as const, sourceId: 'lab', releaseDigest: proof.releaseDigest }
    await expect(distribution(preview)).resolves.toEqual({ ok: true, value: plan })
    await expect(distribution({ ...scope, action: 'confirm' as const, planId: plan.planId }))
      .resolves.toEqual({ ok: true, value: plan })

    const withSelection = (methods: unknown, events: unknown = { changed: 1 }) => ({
      ...plan,
      proofs: [{
        ...proof,
        compatibility: {
          ...proof.compatibility,
          contributions: { panel: { methods, events, blocked: [], degraded: [] } },
        },
      }],
    })
    for (const invalid of [
      withSelection({ openPanel: [2] }),
      withSelection({ openPanel: 0 }),
      withSelection({ openPanel: '2' }),
      withSelection({ openPanel: 1.5 }),
      withSelection({}, { changed: [1] }),
    ]) {
      expect(isValidDistributionResult({ action: 'preview' }, invalid)).toBe(false)
      const badRenderer = await loadRenderer({
        caps: { v: 1, nativeBridge: true, projectGrants: true, distributionV1: true },
        channel: () => ({ ok: true, value: invalid }),
      })
      await expect(badRenderer.prime.plugins.distributionV1!(preview))
        .resolves.toMatchObject({ ok: false, code: 'unavailable' })
    }
  })
})
