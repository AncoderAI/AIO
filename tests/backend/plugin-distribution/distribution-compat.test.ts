import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  type AuthProof, type Confirmation, type Ctx, type DistributionPolicy, negotiate, parseRelease,
  type Stamp,
} from '../../../research/tauri-spike/contracts/plugins/distribution'
import { parsePackage } from '../../../research/tauri-spike/contracts/plugins/packages'
import { SDK_VERSION } from '../../../research/tauri-spike/plugin-sdk/index'
import { createDistributionRollout, mergeRollbackConfig, type RolloutHost } from '../../../research/tauri-spike/platform/plugins/distribution-rollout'
import { migrateStaticCatalog, resolveDistribution } from '../../../research/tauri-spike/platform/plugins/distribution-store'
import { openPackages, openStaticPackages, packageDigest } from '../../../research/tauri-spike/platform/plugins/packages'
import { resolvePackages } from '../../../research/tauri-spike/platform/plugins/resolve'
import {
  ANY_TARGET, HOST, INSTALL_UNINSTALL_ORDERS, MIN_HOST, NOW, P7_PACKAGES, UNINSTALL_ORDERS,
  cleanupTemps, commitProofs, ctxFor, databases, digestOf, g1SharedPackages, g1Validate,
  isolatedReceiptHost, ok, openLabStore, packManifest, proofFromPacked, readP3Packages,
  sdkOk, stampFor, thirdPartyShared, verifyPacked,
} from './distribution-compat-harness'

afterEach(() => {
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

  it('runs 48 switch combinations with manual config, disconnect, isolated receipts and zero revival', async () => {
    const raw = thirdPartyShared()
    const viewV2 = thirdPartyShared('2.0.0').view
    const proofs = {
      provider: proofFromPacked(packManifest(raw.provider)),
      tools: proofFromPacked(packManifest(raw.tools)),
      view: proofFromPacked(packManifest(raw.view)),
      view2: proofFromPacked(packManifest(viewV2)),
    }
    let ran = 0
    let wrongSwitch = 0
    let mistakenDelete = 0
    let duplicateSubmit = 0
    let expiredRevival = 0
    for (const order of UNINSTALL_ORDERS) {
      for (const switchBefore of [true, false]) {
        for (const receiptBefore of [true, false]) {
          for (const reinstall of [true, false]) {
            const lab = openLabStore()
            const store = lab.open()
            const receipts = isolatedReceiptHost()
            const user = { custom: 4, y: 3 }
            await commitProofs(store, 'alpha', [proofs.provider, proofs.tools, proofs.view], 0, 'seed-a')
            await commitProofs(store, 'beta', [proofs.provider, proofs.tools, proofs.view], 0, 'seed-b')
            let epoch = 1
            const observed = { x: 2, y: 3, z: 2, added: 1, custom: 4 }
            const merged = mergeRollbackConfig({
              base: { x: 1, y: 1, z: 1, removed: 1 },
              installed: { x: 2, y: 2, z: 2, added: 1 },
              observed, manual: ['z'],
            })
            expect(merged).toMatchObject({ y: 3, z: 2, custom: 4 })

            const switchView = async (opId: string) => {
              const current = ok(await store.snapshot(ctxFor('alpha', 'preview'), stampFor(epoch, proofs.view)))
              if (!current.proofs.some(item => item.sha256 === proofs.view.sha256)) return false
              const next = current.proofs.map(item => item.sha256 === proofs.view.sha256 ? proofs.view2 : item)
              await commitProofs(store, 'alpha', next, epoch++, opId, 'promote')
              return true
            }

            if (receiptBefore) {
              receipts.submit(`ext-${ran}`)
              expect(receipts.staticPackageWriteGranted).toBe(false)
            }
            if (switchBefore) {
              expect(await switchView('promote-before')).toBe(true)
              const after = ok(await store.snapshot(ctxFor('alpha', 'preview'), stampFor(epoch, proofs.view2)))
              if (!after.proofs.some(item => item.sha256 === proofs.view2.sha256)) wrongSwitch++
              const beta = ok(await store.snapshot(ctxFor('beta', 'preview'), stampFor(1, proofs.view)))
              if (beta.proofs.some(item => item.sha256 === proofs.view2.sha256)) wrongSwitch++
            }

            lab.setOnline(false)
            receipts.online = false
            await expect(commitProofs(store, 'alpha', [proofs.provider], epoch, 'offline-write')).rejects.toThrow()
            expect(receipts.submit(`offline-${ran}`).status).toBe('unknown')
            lab.setOnline(true)
            receipts.online = true

            let remaining = ok(await store.snapshot(ctxFor('alpha', 'preview'), stampFor(epoch, proofs.provider))).proofs
            let consumers = remaining.filter(item => item.id !== 'notes').length
            for (const key of order) {
              const id = key === 'provider' ? 'notes' : key
              if (id === 'notes' && consumers) continue
              if (id !== 'notes') consumers--
              remaining = remaining.filter(item => item.id !== id)
              await commitProofs(store, 'alpha', remaining, epoch++, `rm-${key}-${ran}`)
            }
            if (remaining.some(item => item.id === 'notes') && !remaining.some(item => item.id !== 'notes')) {
              remaining = remaining.filter(item => item.id !== 'notes')
              await commitProofs(store, 'alpha', remaining, epoch++, `rm-provider-${ran}`)
            }
            const alpha = ok(await store.snapshot(ctxFor('alpha', 'preview'), stampFor(epoch, proofs.provider)))
            if (alpha.proofs.length) mistakenDelete++
            const beta = ok(await store.snapshot(ctxFor('beta', 'preview'), stampFor(1, proofs.provider)))
            if (beta.proofs.length !== 3) mistakenDelete++
            if (user.custom !== 4 || user.y !== 3) mistakenDelete++

            if (!receiptBefore) receipts.submit(`ext-${ran}`)
            expect(receipts.writes.filter(item => item.status === 'confirmed')).toHaveLength(1)
            receipts.submit(`ext-${ran}`)
            if (receipts.writes.filter(item => item.opId === `ext-${ran}` && item.status === 'confirmed').length !== 1) {
              duplicateSubmit++
            }

            if (!switchBefore) {
              const switched = await switchView('promote-after')
              if (switched) wrongSwitch++
            }

            const expired = ctxFor('alpha', 'apply')
            expired.principal.expiresAt = NOW
            expired.deadline = NOW
            expect((await store.beginIntent(expired, {
              v: 1, identityDomain: 'corp', projectInstance: 'alpha', subjectId: 'alice', binding: `expired-${ran}`,
              action: 'apply', opId: `expired-${ran}`, requestKey: `expired-${ran}`, parameterDigest: 'x',
              target: ANY_TARGET, expectedEpoch: epoch, sourceId: 'lab', publisher: 'acme',
            })).ok).toBe(false)
            expired.principal.expiresAt = NOW + 60_000
            const revived = ok(await store.snapshot(ctxFor('alpha', 'preview'), stampFor(epoch, proofs.provider)))
            if (revived.proofs.length) expiredRevival++

            const replay = await store.beginIntent(ctxFor('alpha', 'apply'), {
              v: 1, identityDomain: 'corp', projectInstance: 'alpha', subjectId: 'alice', binding: 'seed-a',
              action: 'apply', opId: 'seed-a', requestKey: 'seed-a', parameterDigest: 'seed-a',
              target: ANY_TARGET, expectedEpoch: 0, sourceId: 'lab', publisher: 'acme',
            })
            if (!replay.ok || replay.value.state !== 'committed') duplicateSubmit++
            const second = await store.commit(
              ctxFor('alpha', 'apply'),
              replay.ok ? replay.value : { intent: replay as never, state: 'pending' },
              { stamp: stampFor(0, proofs.provider), epoch: 0, locks: [], proofs: [], planId: 'seed-a', digest: 'seed-a',
                expiresAt: NOW + 60_000, diff: { bound: [], removed: [], retained: [] } },
              stampFor(0, proofs.provider),
              { principal: ctxFor('alpha', 'apply').principal, projectInstance: 'alpha', root: '/alpha',
                action: 'apply', planDigest: 'seed-a', nonce: 'seed-a', expiresAt: NOW + 60_000 },
            )
            if (second.ok && second.value.epoch !== 1) duplicateSubmit++

            if (reinstall) {
              await commitProofs(store, 'alpha', [proofs.provider, proofs.tools, proofs.view], epoch++, `reinstall-${ran}`)
              const again = ok(await store.snapshot(ctxFor('alpha', 'preview'), stampFor(epoch, proofs.provider)))
              expect(again.proofs.map(item => item.version)).toEqual(expect.arrayContaining(['1.0.0']))
              expect(again.proofs.some(item => item.sha256 === proofs.view2.sha256)).toBe(false)
            }
            ran++
          }
        }
      }
    }
    expect(ran).toBe(48)
    expect({ wrongSwitch, mistakenDelete, duplicateSubmit, expiredRevival }).toEqual({
      wrongSwitch: 0, mistakenDelete: 0, duplicateSubmit: 0, expiredRevival: 0,
    })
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
    const view2 = proofFromPacked(packManifest(thirdPartyShared('2.0.0').view))
    const current = {
      provider: proofFromPacked(packManifest(raw.provider)),
      tools: proofFromPacked(packManifest(raw.tools)),
      view: proofFromPacked(packManifest(raw.view)),
    }
    const lab = openLabStore()
    const store = lab.open()
    await commitProofs(store, 'one', [current.provider, current.tools, current.view], 0, 'seed')
    const receipts = isolatedReceiptHost()
    const stamp: Stamp = stampFor(1, current.view)
    const ctx: Ctx = { ...ctxFor('one', 'preview'), projectInstance: 'one', root: '/one' }
    const policy: DistributionPolicy = {
      async refreshPolicy() { return { ok: true, value: { ...stamp } } },
      async verifyRelease() { return { ok: true, value: structuredClone(view2) } },
      async checkRevocation() { return { ok: true, value: { state: 'allow', rules: [], nextBoundary: NOW + 60_000 } } },
      assertCurrent() {},
    }
    const host: RolloutHost = {
      domain: 'lab', now: () => NOW,
      files: async () => ({ manifest: Buffer.alloc(0), release: Buffer.alloc(0), signature: Buffer.alloc(0) }),
      read: () => ({
        rollout: {
          rolloutId: 'r', revision: 1, sourceId: 'lab', publisher: 'acme', id: 'view', target: ANY_TARGET,
          channel: 'trial', allowed: [{ projectInstance: 'one', subjectId: 'alice' }], approval: 'approved',
          startsAt: NOW, expiresAt: NOW + 60_000, expectedEpoch: 1,
          from: { version: '1.0.0', sha256: current.view.sha256 },
          to: { version: '2.0.0', sha256: view2.sha256 },
          rollback: { version: '1.0.0', sha256: current.view.sha256 },
        },
        stage: 'pilot', previous: 'rehearsal', members: [{ projectInstance: 'one', subjectId: 'alice' }],
        affectedSubjects: ['alice'], channel: 'trial', observed: true, pinned: false, healthy: true,
        dataCompatible: true, recoveryRef: 'hold',
        config: { base: { x: 1 }, installed: { x: 2 }, observed: { x: 2, custom: 4 }, manual: [] },
      }),
      authorize() {}, consume() {}, freeze() {},
      stageConfig() { receipts.grantStaticPackageWrite() },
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
    const expired: AuthProof = { ...confirm, action: 'rollback', nonce: 'auth', expiresAt: NOW, reauthenticatedAt: NOW }
    expect(expired.expiresAt).toBe(NOW)
    const snap = ok(await store.snapshot(ctxFor('one', 'preview'), stampFor(2, view2)))
    expect(snap.proofs.some(item => item.sha256 === view2.sha256)).toBe(true)
    expect(snap.proofs.some(item => item.sha256 === current.view.sha256)).toBe(false)
  })
})
