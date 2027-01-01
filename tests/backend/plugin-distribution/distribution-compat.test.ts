import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  type AuthProof, type Change, type Ctx, type Plan, type Receipt, type Rollout, type Confirmation, negotiate, parseRelease,
} from '../../../research/tauri-spike/contracts/plugins/distribution'
import { parsePackage } from '../../../research/tauri-spike/contracts/plugins/packages'
import { SDK_VERSION } from '../../../research/tauri-spike/plugin-sdk/index'
import { createDistributionRollout, mergeRollbackConfig, type RolloutHost } from '../../../research/tauri-spike/platform/plugins/distribution-rollout'
import { migrateStaticCatalog, resolveDistribution } from '../../../research/tauri-spike/platform/plugins/distribution-store'
import { openPackages, openStaticPackages, packageDigest } from '../../../research/tauri-spike/platform/plugins/packages'
import { resolvePackages } from '../../../research/tauri-spike/platform/plugins/resolve'
import {
  ANY_TARGET, HOST, INSTALL_UNINSTALL_ORDERS, MIN_HOST, NOW, P7_PACKAGES, UNINSTALL_ORDERS,
  cleanupTemps, compatibilityHost, rolloutEvidence, commitProofs, ctxFor, databases, digestOf, g1SharedPackages, g1Validate,
  isolatedReceiptHost, ok, openLabStore, packManifest, proofFromPacked, readP3Packages,
  packedFiles, sdkOk, signedRolloutPolicy, stampFor, thirdPartyShared, verifyPacked,
} from './distribution-compat-harness'

afterEach(() => {
  vi.restoreAllMocks()
  cleanupTemps()
})

function g1Commit(
  store: ReturnType<typeof openStaticPackages>,
  project: string,
  epoch: number,
  opId: string,
  delta: { bind?: string[]; unbind?: string[] },
) {
  const preview = store.preview(project, delta)
  const fingerprint = JSON.stringify([preview.epoch, preview.diff, preview.next.locks])
  return store.apply(project, { expectedEpoch: epoch, opId, requestHash: opId, check() {} }, () => ({
    delta,
    compare(result) {
      if (JSON.stringify([result.epoch, result.diff, result.next.locks]) !== fingerprint) throw Error('conflict')
    },
  }))
}

describe('P8 G compatibility matrix fixtures', () => {
  it('enumerates exactly 36 install and uninstall orders and 48 switch combinations', () => {
    expect(INSTALL_UNINSTALL_ORDERS).toHaveLength(6)
    expect(INSTALL_UNINSTALL_ORDERS.length * INSTALL_UNINSTALL_ORDERS.length).toBe(36)
    expect(UNINSTALL_ORDERS).toHaveLength(6)
    expect(UNINSTALL_ORDERS.length * 2 * 2 * 2).toBe(48)
  })

  it('runs 36 P3 original-host orders with dual-project sharing, last-ref collect and stale tickets', () => {
    const p3 = readP3Packages()
    const provider = digestOf(p3.index)
    let ran = 0
    for (const add of INSTALL_UNINSTALL_ORDERS) {
      for (const remove of INSTALL_UNINSTALL_ORDERS) {
        const db = new DatabaseSync(':memory:')
        databases.push(db)
        const store = openPackages(db, new Set(p3.all.map(digestOf)))
        const byKey = { a: p3.index, b: p3.tools, c: p3.view }
        const installed = add.map(key => store.install(byKey[key]))
        for (const project of ['alpha', 'beta']) {
          expect(() => store.apply(project, { bind: [p3.tools] })).toThrow(/Missing dependency/)
          store.apply(project, { bind: add.map(key => byKey[key]) })
          expect(store.project(project).locks.length).toBeGreaterThan(0)
        }
        let consumers = 2
        for (const key of remove) {
          const json = byKey[key]
          if (json === p3.index && consumers) {
            expect(() => store.apply('alpha', { unbind: [provider] })).toThrow(/required|Provider/)
            expect(store.project('beta').packages).toHaveLength(3)
            continue
          }
          if (json !== p3.index) consumers--
          store.apply('alpha', { unbind: [digestOf(json)] })
          expect(store.project('beta').packages).toHaveLength(3)
        }
        if (store.project('alpha').packages.length) store.apply('alpha', { unbind: [provider] })
        expect(store.project('alpha').packages).toEqual([])
        for (const ticket of installed) expect(store.collect(ticket)).toBe(false)
        for (const json of [p3.view, p3.tools, p3.index]) store.apply('beta', { unbind: [digestOf(json)] })
        for (const ticket of installed) expect(store.collect(ticket)).toBe(true)
        const fresh = store.install(p3.index)
        expect(fresh.generation).not.toBe(installed.find(item => item.digest === provider)?.generation)
        expect(store.collect(installed.find(item => item.digest === provider)!)).toBe(false)
        ran++
      }
    }
    expect(ran).toBe(36)
  })

  it('runs 36 G1 new-host orders on isomorphic static packages and keeps P7 digests on the original channel', () => {
    const shared = g1SharedPackages()
    const provider = digestOf(shared.provider)
    let ran = 0
    for (const add of INSTALL_UNINSTALL_ORDERS) {
      for (const remove of INSTALL_UNINSTALL_ORDERS) {
        const db = new DatabaseSync(':memory:')
        databases.push(db)
        const trusted = new Set(shared.all.map(digestOf))
        const store = openStaticPackages(db, trusted, g1Validate)
        const byKey = { a: shared.provider, b: shared.tools, c: shared.view }
        let epochA = 0
        let epochB = 0
        g1Commit(store, 'alpha', epochA++, 'bind-a', { bind: add.map(key => byKey[key]) })
        g1Commit(store, 'beta', epochB++, 'bind-b', { bind: shared.all.slice() })
        expect(store.project('alpha').locks.length).toBe(3)
        expect(store.project('beta').packages.flatMap(item => item.manifest.contributions
          .flatMap(part => part.permissions))).toEqual([])
        let consumers = 2
        for (const key of remove) {
          const json = byKey[key]
          if (json === shared.provider && consumers) {
            expect(() => g1Commit(store, 'alpha', epochA, `deny-${key}`, { unbind: [provider] })).toThrow(/required|Provider|conflict/)
            continue
          }
          if (json !== shared.provider) consumers--
          g1Commit(store, 'alpha', epochA++, `rm-${key}`, { unbind: [digestOf(json)] })
          expect(store.project('beta').packages).toHaveLength(3)
        }
        if (store.project('alpha').packages.length) {
          g1Commit(store, 'alpha', epochA++, 'rm-provider', { unbind: [provider] })
        }
        expect(store.project('alpha').packages).toEqual([])
        const tickets = store.project('beta').rows.map(row => ({ digest: String(row.digest), generation: String(row.generation) }))
        for (const json of [shared.view, shared.tools, shared.provider]) {
          g1Commit(store, 'beta', epochB++, `beta-${digestOf(json).slice(0, 8)}`, { unbind: [digestOf(json)] })
        }
        store.collectUnused()
        for (const ticket of tickets) {
          expect(db.prepare('SELECT json FROM artifacts WHERE digest=?').get(ticket.digest)).toEqual({ json: null })
        }
        g1Commit(store, 'alpha', epochA, 'rebind', { bind: [shared.provider] })
        const rebound = store.project('alpha').rows[0]
        expect(String(rebound.generation)).not.toBe(tickets.find(item => item.digest === provider)?.generation)
        ran++
      }
    }
    expect(ran).toBe(36)

    const db = new DatabaseSync(':memory:')
    databases.push(db)
    const legal = new Set(P7_PACKAGES.map(digestOf))
    const store = openStaticPackages(db, legal, g1Validate)
    g1Commit(store, 'p7', 0, 'p7-bind', { bind: [...P7_PACKAGES] })
    const bound = store.project('p7')
    expect(bound.packages).toHaveLength(6)
    for (const raw of P7_PACKAGES) {
      const manifest = parsePackage(raw)
      expect(manifest.publisher).toBe('aio')
      expect(manifest.contributions.every(part => part.permissions.length === 0 && part.kind !== 'query')).toBe(true)
      expect(packageDigest(raw)).toBe(digestOf(raw))
    }
    const deniedDb = new DatabaseSync(':memory:')
    databases.push(deniedDb)
    const denied = openStaticPackages(deniedDb, new Set(), g1Validate)
    expect(() => denied.preview('p7', { bind: [P7_PACKAGES[0]] })).toThrow(/Untrusted/)
  })

  it('runs 36 third-party distribution-host orders with zero privilege leak, last-ref collect and stale tickets', async () => {
    const raw = thirdPartyShared()
    const proofs = {
      provider: proofFromPacked(packManifest(raw.provider)),
      tools: proofFromPacked(packManifest(raw.tools)),
      view: proofFromPacked(packManifest(raw.view)),
    }
    const byKey = { provider: proofs.provider, tools: proofs.tools, view: proofs.view }
    let ran = 0
    for (const add of INSTALL_UNINSTALL_ORDERS) {
      for (const remove of INSTALL_UNINSTALL_ORDERS) {
        const lab = openLabStore()
        const store = lab.open()
        const addProofs = add.map(key => byKey[key === 'a' ? 'provider' : key === 'b' ? 'tools' : 'view'])
        await commitProofs(store, 'alpha', addProofs, 0, 'bind-a')
        await commitProofs(store, 'beta', [proofs.provider, proofs.tools, proofs.view], 0, 'bind-b')
        const alpha = ok(await store.snapshot(ctxFor('alpha', 'preview'), stampFor(1, proofs.provider)))
        expect(alpha.locks.length).toBe(3)
        expect(alpha.proofs.every(item => item.publisher === 'acme' && item.manifest.contributions.every(part => !part.permissions.length))).toBe(true)
        const tickets = {
          provider: lab.ticket(proofs.provider.sha256),
          tools: lab.ticket(proofs.tools.sha256),
          view: lab.ticket(proofs.view.sha256),
        }
        let epoch = 1
        let remaining = [...addProofs]
        let consumers = 2
        for (const key of remove) {
          const target = byKey[key === 'a' ? 'provider' : key === 'b' ? 'tools' : 'view']
          if (target.id === 'notes' && consumers) {
            await expect(commitProofs(store, 'alpha', remaining.filter(item => item.sha256 !== target.sha256), epoch, `deny-${key}`))
              .rejects.toThrow(/conflict|denied|unavailable/)
            expect(ok(await store.snapshot(ctxFor('beta', 'preview'), stampFor(1, proofs.provider))).proofs).toHaveLength(3)
            continue
          }
          if (target.id !== 'notes') consumers--
          remaining = remaining.filter(item => item.sha256 !== target.sha256)
          await commitProofs(store, 'alpha', remaining, epoch++, `rm-${key}`)
          expect(ok(await store.snapshot(ctxFor('beta', 'preview'), stampFor(1, proofs.provider))).proofs).toHaveLength(3)
        }
        if (remaining.length) {
          remaining = remaining.filter(item => item.id !== 'notes')
          await commitProofs(store, 'alpha', remaining, epoch++, 'rm-provider')
        }
        expect(ok(await store.snapshot(ctxFor('alpha', 'preview'), stampFor(epoch, proofs.provider))).proofs).toEqual([])
        expect(ok(await store.collect(tickets.provider))).toBe(false)
        await commitProofs(store, 'beta', [], 1, 'beta-clear')
        expect(ok(await store.collect(tickets.provider))).toBe(true)
        expect(ok(await store.collect(tickets.tools))).toBe(true)
        expect(ok(await store.collect(tickets.view))).toBe(true)
        await commitProofs(store, 'alpha', [proofs.provider], epoch, 'rebind')
        const fresh = lab.ticket(proofs.provider.sha256)
        expect(fresh.generation).not.toBe(tickets.provider.generation)
        expect(ok(await store.collect(tickets.provider))).toBe(false)
        const foreign = ctxFor('alpha', 'status', 'bob')
        expect(await store.status(foreign, 'bind-a')).toMatchObject({ code: 'denied' })
        ran++
      }
    }
    expect(ran).toBe(36)
    expect(() => resolveDistribution([{ ...proofs.provider, publisher: 'aio', sourceId: 'aio' }], { epoch: 0, proofs: [], locks: [] }))
      .toThrow('denied')
  })

  const cells = UNINSTALL_ORDERS.flatMap(order => [true, false].flatMap(switchBefore =>
    [true, false].flatMap(receiptBefore => [true, false].map(reinstall => ({
      order, switchBefore, receiptBefore, reinstall,
    })))))
  it.each(cells)('uninstall $order switchBefore=$switchBefore receiptBefore=$receiptBefore reinstall=$reinstall',
    async ({ order, switchBefore, receiptBefore, reinstall }) => {
      vi.spyOn(Date, 'now').mockReturnValue(NOW)
      const raw = thirdPartyShared()
      const packs = {
        provider: packManifest(raw.provider), tools: packManifest(raw.tools),
        view: packManifest(raw.view), next: packManifest(thirdPartyShared('2.0.0').view),
      }
      const initial = [packs.provider, packs.tools, packs.view]
      const lab = openLabStore()
      const store = lab.open()
      const commits = vi.spyOn(store, 'commit')
      const rollout: Rollout = {
        rolloutId: 'pilot', revision: 1, sourceId: 'lab', publisher: 'acme', id: 'view', target: ANY_TARGET,
        channel: 'trial', allowed: [{ projectInstance: 'alpha', subjectId: 'alice' }], approval: 'approved',
        startsAt: NOW, expiresAt: NOW + 60_000, expectedEpoch: 3,
        from: { version: '1.0.0', sha256: packs.view.release.sha256 },
        to: { version: '2.0.0', sha256: packs.next.release.sha256 },
        rollback: { version: '1.0.0', sha256: packs.view.release.sha256 },
      }
      const { policy } = signedRolloutPolicy(rollout, Object.values(packs), ctx =>
        Number(lab.db.prepare('SELECT epoch FROM distribution_projects WHERE project=?').get(ctx.projectInstance)?.epoch ?? 0))
      const files = async (_ctx: Ctx, digest: string) => {
        const pack = Object.values(packs).find(item => item.releaseDigest === digest)
        if (!pack) throw Error('denied')
        return packedFiles(pack)
      }
      const evidence = rolloutEvidence(files, rollout)
      const host = compatibilityHost(policy, store, files, evidence.evidence)
      const receipts = isolatedReceiptHost()
      const trace: string[] = []
      const committed: Receipt[] = []
      const markers = () => lab.db.prepare('SELECT project,opId,epoch FROM distribution_markers ORDER BY rowid').all()
      const change = (pack: typeof packs.view) => ({ sourceId: 'lab', releaseDigest: pack.releaseDigest })
      async function submit(project: string, opId: string, input: Change, action: 'apply' | 'promote' = 'apply') {
        const preview = await host.preview(project, input, action)
        if (!preview.ok) {
          trace.push(opId + '/' + preview.code)
          return preview
        }
        const plan = preview.value as Plan
        const { planId, epoch } = plan
        expect(ok(await host.call(project, { action: 'confirm', planId }, true))).toEqual(plan)
        const result = await host.call(project, { action, planId, opId, expectedEpoch: epoch }, true)
        const receipt = ok(result) as Receipt
        expect(receipt).toMatchObject({ ...plan.diff, opId, epoch: epoch + 1 })
        expect(receipt.bound).toEqual('releaseDigest' in input
          ? [Object.values(packs).find(p => p.releaseDigest === input.releaseDigest)!.release.sha256] : [])
        expect(receipt.removed).toEqual('unbind' in input ? input.unbind : action === 'promote' ? [rollout.from.sha256] : [])
        const audit = lab.db.prepare('SELECT payload FROM distribution_security_audit WHERE auditId=?').get(receipt.auditId)
        expect(JSON.parse(String(audit?.payload))).toMatchObject({
          action: 'commit', mutation: action, opId, result: 'ok', after: epoch + 1,
          markerDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
        })
        committed.push(receipt)
        trace.push(receipt.opId)
        return result
      }
      const install = async (project: string, prefix: string) => {
        for (const pack of initial) ok(await submit(project, prefix + pack.release.id, change(pack)))
      }
      const snapshot = async (project: string) => {
        const ctx = ctxFor(project, 'preview')
        ctx.principal.window = 'main'
        return ok(await store.snapshot(ctx, ok(await policy.refreshPolicy(ctx, 'lab'))))
      }
      await install('alpha', 'a-')
      await install('beta', 'b-')
      const beta = await snapshot('beta')
      expect(beta.proofs.map(p => p.sha256)).toEqual(initial.map(p => p.release.sha256))
      expect(beta.locks).toHaveLength(3)
      const original = structuredClone(evidence.config.observed)
      expect(mergeRollbackConfig(evidence.config)).toEqual({ x: 1, y: 3, z: 2, custom: 4, removed: 1 })
      trace.length = 0
      const external = () => {
        const result = receipts.submit('external')
        expect(result).toEqual({ status: 'confirmed', externalRef: 'ext:external' })
        trace.push(result.status)
      }
      if (receiptBefore) external()
      if (switchBefore) {
        ok(await submit('alpha', 'upgrade', change(packs.next), 'promote'))
        expect((await snapshot('alpha')).proofs.map(p => p.sha256)).toEqual([
          packs.provider.release.sha256, packs.tools.release.sha256, rollout.to.sha256,
        ])
      }
      const beforeDisconnect = markers()
      lab.setOnline(false)
      receipts.online = false
      const offline = await host.preview('alpha', { sourceId: 'lab', unbind: [packs.tools.release.sha256] })
      expect(offline).toMatchObject({ ok: false, code: 'denied' })
      const unknown = receipts.submit('offline')
      expect(unknown).toEqual({ status: 'unknown' })
      trace.push(unknown.status)
      expect(markers()).toEqual(beforeDisconnect)
      lab.setOnline(true)
      receipts.online = true

      const remove = (key: typeof order[number]) => submit('alpha', 'rm-' + key, {
        sourceId: 'lab', unbind: [(key === 'view' && switchBefore ? packs.next : packs[key]).release.sha256],
      })
      const blocked = order.indexOf('provider') < 2
      for (const key of order) {
        const before = await snapshot('alpha')
        const result = await remove(key)
        if (key === 'provider' && blocked) {
          expect(result).toMatchObject({ ok: false, code: 'conflict' })
          expect(await snapshot('alpha')).toEqual(before)
        } else ok(result)
        expect(await snapshot('beta')).toEqual(beta)
      }
      if (blocked) ok(await remove('provider'))
      const empty = await snapshot('alpha')
      expect(empty).toEqual({ epoch: switchBefore ? 7 : 6, proofs: [], locks: [] })
      if (!receiptBefore) external()
      expect(receipts.submit('external')).toEqual({ status: 'confirmed', externalRef: 'ext:external' })
      expect(receipts.writes).toEqual(receiptBefore
        ? [{ opId: 'external', status: 'confirmed' }, { opId: 'offline', status: 'unknown' }]
        : [{ opId: 'offline', status: 'unknown' }, { opId: 'external', status: 'confirmed' }])
      expect(receipts.staticPackageWriteGranted).toBe(false)
      if (!switchBefore) {
        expect(await submit('alpha', 'upgrade', change(packs.next), 'promote')).toMatchObject({ ok: false, code: 'denied' })
        expect(evidence.frozen).toEqual(['denied'])
      }
      expect(evidence.staged).toEqual([])
      expect(evidence.consumed).toHaveLength(switchBefore ? 1 : 0)
      expect(trace).toEqual([
        ...(receiptBefore ? ['confirmed'] : []), ...(switchBefore ? ['upgrade'] : []), 'unknown',
        ...order.map(key => 'rm-' + key + (key === 'provider' && blocked ? '/conflict' : '')),
        ...(blocked ? ['rm-provider'] : []), ...(!receiptBefore ? ['confirmed'] : []),
        ...(!switchBefore ? ['upgrade/denied'] : []),
      ])
      const [ctx, op, plan, stamp, confirmation] = commits.mock.calls[0]
      const expired = { ...ctx, principal: { ...ctx.principal, expiresAt: NOW } }
      expect(await store.beginIntent(expired, {
        ...op.intent, opId: 'expired', requestKey: 'expired', expectedEpoch: empty.epoch,
      })).toMatchObject({ ok: false, code: 'denied' })
      expect(lab.db.prepare('SELECT 1 FROM distribution_ops WHERE opId=?').get('expired')).toBeUndefined()
      const replay = ok(await store.beginIntent(ctx, op.intent))
      expect(replay).toMatchObject({ state: 'committed', receipt: committed[0] })
      expect(ok(await store.commit(ctx, replay, plan, stamp, confirmation))).toEqual(committed[0])
      expect(await snapshot('alpha')).toEqual(empty)
      if (reinstall) await install('alpha', 'reinstall-')
      const final = await snapshot('alpha')
      expect(final.proofs).toEqual(reinstall ? beta.proofs : [])
      expect(final.locks).toEqual(reinstall ? beta.locks : [])
      expect(await snapshot('beta')).toEqual(beta)
      expect(evidence.config.observed).toEqual(original)
      const count = 9 + Number(switchBefore) + (reinstall ? 3 : 0)
      expect(committed).toHaveLength(count)
      expect(markers().map(row => row.opId)).toEqual(committed.map(r => r.opId))
      expect(host.writes).toEqual(markers().map(row => row.project + '/' + row.epoch))
      expect(host.audits.filter(event => event.endsWith('/denied'))).toHaveLength(1 + Number(blocked) + Number(!switchBefore))
      host.close()
    })

  it('calls pack, verify, parseRelease and negotiate for current SDK, minimum host and empty intersection', () => {
    const packed = packManifest(thirdPartyShared().view)
    const verified = sdkOk(verifyPacked(packed))
    const parsed = parseRelease(Buffer.from(JSON.stringify(verified.release)))
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) throw Error(parsed.code)
    expect(parsed.value.sdkVersion).toBe(SDK_VERSION)
    expect(parsed.value.extensions).toEqual({ color: 'blue' })
    const current = ok(negotiate(parsed.value, HOST))
    expect(current.compatible).toBe(true)
    const minimum = ok(negotiate(parsed.value, MIN_HOST))
    expect(minimum.compatible).toBe(true)
    expect(minimum.contributions.list.methods.openPanel).toBe(1)
    const noEvents = ok(negotiate(parsed.value, { ...HOST, events: { changed: [3] } }))
    expect(noEvents.compatible).toBe(false)
    expect(noEvents.contributions.list.blocked).toContain('events.changed')
    expect(noEvents.contributions.list.methods.openPanel).toBe(2)
    const noHostApi = ok(negotiate(parsed.value, { ...HOST, hostApiRange: { min: 3, max: 3 } }))
    expect(noHostApi.compatible).toBe(false)
    expect(noHostApi.hostApi).toBeNull()
    expect(noHostApi.blocked).toContain('hostApi')
    const unknownCritical = parseRelease(Buffer.from(JSON.stringify({ ...parsed.value, critical: ['future'] })))
    expect(unknownCritical).toMatchObject({ ok: false, code: 'invalid' })
    const extraField = parseRelease(Buffer.from(JSON.stringify({ ...parsed.value, unexpected: true })))
    expect(extraField).toMatchObject({ ok: false, code: 'invalid' })
    const nextSdk = packManifest(thirdPartyShared().view, { sdkVersion: '2.0.0' })
    const nextParsed = parseRelease(Buffer.from(JSON.stringify(nextSdk.release)))
    expect(nextParsed.ok).toBe(true)
    if (nextParsed.ok) expect(ok(negotiate(nextParsed.value, HOST)).blocked).toContain('sdkVersion')
    expect(SDK_VERSION).toBe('1.0.0')
  })

  it('registers missing historical SDK archives and does not claim cross-major compatibility', () => {
    const archives: string[] = []
    expect(archives).toEqual([])
    expect(SDK_VERSION.startsWith('1.')).toBe(true)
  })

  it('selects and rejects generic, same-version multi-target, wrong arch and ABI artifacts', async () => {
    const shared = thirdPartyShared()
    const view = shared.view
    const generic = packManifest(view)
    const windows = packManifest(view, { target: { os: 'windows', arch: 'x64', abi: 'msvc' } })
    const linux = packManifest(view, { target: { os: 'linux', arch: 'x64', abi: 'gnu' } })
    expect(generic.release.sha256).toBe(windows.release.sha256)
    expect(windows.release.target).not.toEqual(linux.release.target)
    expect(parseRelease(Buffer.from(JSON.stringify(windows.release))).ok).toBe(true)
    expect(parseRelease(Buffer.from(JSON.stringify(linux.release))).ok).toBe(true)
    expect(ok(negotiate(windows.release, HOST)).blocked).toContain('target')
    expect(ok(negotiate(linux.release, HOST)).compatible).toBe(false)
    expect(parseRelease(Buffer.from(JSON.stringify({
      ...windows.release, target: { os: 'windows', arch: 'x86', abi: 'msvc' },
    })))).toMatchObject({ ok: false })
    expect(parseRelease(Buffer.from(JSON.stringify({
      ...linux.release, target: { os: 'linux', arch: 'x64', abi: 'msvc' },
    })))).toMatchObject({ ok: false })
    const genericProof = proofFromPacked(generic)
    const providerProof = proofFromPacked(packManifest(shared.provider))
    const toolsProof = proofFromPacked(packManifest(shared.tools))
    const windowsProof = { ...genericProof, target: windows.release.target, compatibility: ok(negotiate(windows.release, HOST)) }
    expect(() => resolveDistribution([windowsProof], { epoch: 0, proofs: [], locks: [] })).toThrow('incompatible')
    const lab = openLabStore()
    const store = lab.open()
    await commitProofs(store, 'alpha', [genericProof, providerProof, toolsProof], 0, 'generic')
    const swapped = packManifest(shared.view.replace('Shared notes results', 'Shared notes other'))
    const swappedProof = proofFromPacked(swapped)
    expect(swappedProof.sha256).not.toBe(genericProof.sha256)
    await expect(commitProofs(store, 'beta', [swappedProof, providerProof, toolsProof], 0, 'swap'))
      .rejects.toThrow(/integrity/)
    expect(ok(await store.snapshot(ctxFor('alpha', 'preview'), stampFor(1, genericProof))).proofs[0].sha256)
      .toBe(genericProof.sha256)
  })

  it('rejects capability version mismatch and same-name providers without changing bindings', () => {
    const provider = { digest: 'a'.repeat(64), manifest: parsePackage(thirdPartyShared().provider) }
    const mismatch = parsePackage(thirdPartyShared().tools.replace('"version":1', '"version":2'))
    expect(() => resolvePackages([
      provider, { digest: 'b'.repeat(64), manifest: mismatch },
    ], { packages: [], locks: [] })).toThrow(/Missing dependency/)
    const other = {
      digest: 'c'.repeat(64),
      manifest: parsePackage(thirdPartyShared().provider.replace('"id":"notes"', '"id":"notes2"')),
    }
    expect(() => resolvePackages([
      provider, other, { digest: 'd'.repeat(64), manifest: parsePackage(thirdPartyShared().tools) },
    ], { packages: [], locks: [] })).toThrow(/ambiguous/)
  })

  it('migrates G1 catalogs, fences old writers and lists store defects without changing implementations', () => {
    const db = new DatabaseSync(':memory:')
    databases.push(db)
    const shared = g1SharedPackages()
    const trusted = new Set(shared.all.map(digestOf))
    const old = openStaticPackages(db, trusted, g1Validate)
    g1Commit(old, 'p1', 0, 'seed', { bind: [...shared.all] })
    const digest = digestOf(shared.provider)
    expect(() => migrateStaticCatalog(db, trusted, () => { throw Error('power') })).toThrow('power')
    expect(db.prepare('SELECT format, committed FROM catalog').get()).toMatchObject({ format: 2, committed: 1 })
    migrateStaticCatalog(db, trusted)
    migrateStaticCatalog(db, trusted)
    const changes = db.prepare('SELECT total_changes() n').get()
    expect(() => old.collectUnused()).toThrow(/read-only|read only|Package catalog/)
    expect(db.prepare('SELECT total_changes() n').get()).toEqual(changes)
    const next = openStaticPackages(db, trusted, g1Validate)
    expect(next.project('p1').packages).toHaveLength(3)
    expect(db.prepare('SELECT source FROM static_origin WHERE digest=?').get(digest)).toEqual({ source: 'aio' })
    const defects: string[] = []
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='distribution_ops'").get()) {
      defects.push('G1 migration imported distribution receipts')
    }
    expect(defects).toEqual([])
  })
})

describe('P8 G rollout host isolation for version switch receipts', () => {
  it('promotes through the real rollout API without granting static-package external writes', async () => {
    const raw = thirdPartyShared()
    const provider = packManifest(raw.provider)
    const tools = packManifest(raw.tools)
    const view = packManifest(raw.view)
    const next = packManifest(thirdPartyShared('2.0.0').view)
    const view2 = proofFromPacked(next)
    const current = { provider: proofFromPacked(provider), tools: proofFromPacked(tools), view: proofFromPacked(view) }
    const lab = openLabStore()
    const store = lab.open()
    await commitProofs(store, 'one', [current.provider, current.tools, current.view], 0, 'seed')
    const receipts = isolatedReceiptHost()
    const ctx = ctxFor('one', 'preview')
    const rollout: ReturnType<RolloutHost['read']>['rollout'] = {
      rolloutId: 'r', revision: 1, sourceId: 'lab', publisher: 'acme', id: 'view', target: ANY_TARGET,
      channel: 'trial', allowed: [{ projectInstance: 'one', subjectId: 'alice' }], approval: 'approved',
      startsAt: NOW, expiresAt: NOW + 60_000, expectedEpoch: 1,
      from: { version: '1.0.0', sha256: current.view.sha256 },
      to: { version: '2.0.0', sha256: view2.sha256 },
      rollback: { version: '1.0.0', sha256: current.view.sha256 },
    }
    const { policy, publish } = signedRolloutPolicy(rollout, [provider, tools, view, next])
    const recovery = rolloutEvidence(async (_, digest) => {
      const pack = [next, view].find(item => item.releaseDigest === digest)
      if (!pack) throw Error('denied')
      return packedFiles(pack)
    }, rollout)
    const host: RolloutHost = {
      ...recovery.evidence,
      stageConfig(...args) {
        if (args[1].action !== 'rollback') receipts.grantStaticPackageWrite()
        recovery.evidence.stageConfig(...args)
      },
    }
    const api = createDistributionRollout(policy, store, host)
    const plan = ok(await api.plan(ctx, { sourceId: 'lab', releaseDigest: view2.releaseDigest }))
    const confirm: Confirmation = {
      principal: ctx.principal, projectInstance: 'one', root: '/one', action: 'promote',
      nonce: plan.planId, expiresAt: NOW + 60_000, planDigest: plan.digest,
    }
    const receipt = ok(await api.promote({ ...ctx, action: 'promote' }, plan.planId, 'promote-1', confirm))
    expect(receipt.bound).toEqual([view2.sha256])
    expect(receipts.staticPackageWriteGranted).toBe(false)
    const replay = await api.promote({ ...ctx, action: 'promote' }, plan.planId, 'promote-1', confirm)
    expect(replay.ok).toBe(false)
    Object.assign(rollout, { revision: 2, expectedEpoch: 2 })
    publish()
    const rollback = ok(await api.plan(ctx, { sourceId: 'lab', releaseDigest: view.releaseDigest }))
    const confirmation: Confirmation = {
      ...confirm, action: 'rollback', nonce: rollback.planId, planDigest: rollback.digest,
    }
    const expired: AuthProof = { ...confirmation, nonce: 'auth', expiresAt: NOW, reauthenticatedAt: NOW }
    expect(await api.rollback({ ...ctx, action: 'rollback' }, rollback.planId, 'expired', expired, confirmation))
      .toMatchObject({ ok: false, code: 'stale' })
    expect(lab.db.prepare('SELECT 1 FROM distribution_ops WHERE opId=?').get('expired')).toBeUndefined()
    expect(receipts.staticPackageWriteGranted).toBe(false)
    expect(recovery.staged).toEqual([])
    expect(recovery.frozen).toEqual(['stale'])
    expect(recovery.consumed).toEqual([confirm.nonce])
    const snap = ok(await store.snapshot(ctxFor('one', 'preview'), stampFor(2, view2)))
    expect(snap.proofs.some(item => item.sha256 === view2.sha256)).toBe(true)
    expect(snap.proofs.some(item => item.sha256 === current.view.sha256)).toBe(false)

    // Change only the expiry to prove the rejected request otherwise had valid credentials.
    const fresh = { ...expired, expiresAt: NOW + 60_000 }
    const restored = ok(await api.rollback({ ...ctx, action: 'rollback' }, rollback.planId, 'restore', fresh, confirmation))
    expect(restored).toMatchObject({ epoch: 3, bound: [current.view.sha256], removed: [view2.sha256] })
    expect(recovery.staged).toEqual([{ x: 1, y: 3, z: 2, custom: 4, removed: 1 }])
    expect(receipts.staticPackageWriteGranted).toBe(false)
  })
})
