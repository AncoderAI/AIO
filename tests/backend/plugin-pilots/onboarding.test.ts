import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { it } from 'vitest'
import { parsePackage } from '../../../research/tauri-spike/contracts/plugins/packages'
import { openPackages, packageDigest } from '../../../research/tauri-spike/platform/plugins/packages'
import { createOnboardingPilot, manifest, type SyntheticCliState } from './onboarding'

const ready: SyntheticCliState = { cliInstalled: true, authenticated: true, projectSelected: true }
const missing: SyntheticCliState = { cliInstalled: false, authenticated: false, projectSelected: false }

function withStore(run: (store: ReturnType<typeof openPackages>, db: DatabaseSync) => void, trusted = new Set([packageDigest(manifest)])) {
  const db = new DatabaseSync(':memory:')
  try {
    run(openPackages(db, trusted), db)
  } finally {
    db.close()
  }
}

it('exports a unique static manifest that real SQLite accepts', () => {
  assert.equal(typeof manifest, 'string')
  const parsed = parsePackage(manifest)
  assert.equal(parsed.publisher, 'aio')
  assert.equal(parsed.id, 'pilot-onboarding')
  assert.equal(parsed.hostApi, 1)
  assert.ok(parsed.contributions.length > 0)
  for (const part of parsed.contributions) {
    assert.ok(['query', 'skill', 'command', 'panel'].includes(part.kind))
    assert.equal(part.activation, 'manual')
    assert.deepEqual(part.provides, [])
    assert.deepEqual(part.requires, [])
    assert.deepEqual(part.optional, [])
    assert.deepEqual(part.permissions, part.kind === 'query' ? ['symbols.read'] : [])
  }

  withStore((store) => {
    const bound = store.apply('alpha', { bind: [manifest] })
    assert.equal(bound.packages.length, 1)
    assert.equal(bound.packages[0].digest, packageDigest(manifest))
    assert.equal(bound.packages[0].manifest.id, 'pilot-onboarding')
    assert.deepEqual(bound.locks, [])
    assert.deepEqual(store.project('alpha'), bound)
  })
})

it('uses the real project binding for every call and isolates projects', () => {
  withStore((store, db) => {
    const pilot = createOnboardingPilot(store)
    assert.throws(() => pilot.plan('alpha', missing), /not bound/i)

    store.apply('alpha', { bind: [manifest] })
    const snapshot = Object.freeze({ ...missing })
    const writes = () => Number(db.prepare('SELECT total_changes() AS count').get()?.count)
    const before = writes()
    const plan = pilot.plan('alpha', snapshot)
    assert.deepEqual(
      plan.steps.map((step) => [step.id, step.status]),
      [
        ['install-cli', 'missing'],
        ['authenticate', 'missing'],
        ['select-project', 'missing'],
      ],
    )
    assert.equal(plan.ready, false)
    assert.equal(plan.next, 'install-cli')
    assert.equal(writes(), before)
    assert.deepEqual(snapshot, missing)

    assert.throws(() => pilot.plan('beta', ready), /not bound/i)
    store.apply('beta', { bind: [manifest] })
    const beta = pilot.plan('beta', ready)
    assert.equal(beta.ready, true)
    assert.equal(beta.next, null)
    assert.ok(beta.steps.every((step) => step.status === 'ready'))

    store.apply('alpha', { unbind: [packageDigest(manifest)] })
    assert.throws(() => pilot.plan('alpha', ready), /not bound/i)
    assert.equal(pilot.plan('beta', ready).ready, true)
    assert.deepEqual(store.project('alpha'), { packages: [], locks: [] })
    assert.equal(store.project('beta').packages.length, 1)
  })
})

it('requires a fresh binding after unbind and supports reinstall', () => {
  withStore((store) => {
    const pilot = createOnboardingPilot(store)
    const digest = packageDigest(manifest)
    store.apply('alpha', { bind: [manifest] })
    const ticket = store.installed().find((row) => row.digest === digest)
    assert.ok(ticket)
    assert.equal(store.collect(ticket), false)

    const reinstalled = store.install(manifest)
    assert.equal(reinstalled.digest, digest)
    assert.notEqual(reinstalled.generation, ticket.generation)
    assert.throws(() => store.hold(ticket, 'lease'), /Stale ticket/)
    assert.equal(pilot.plan('alpha', ready).ready, true)

    store.hold(reinstalled, 'lease')
    assert.throws(() => store.apply('alpha', { unbind: [digest] }), /Artifact held/)
    assert.equal(pilot.plan('alpha', ready).ready, true)
    store.release(reinstalled, 'lease')

    store.apply('alpha', { unbind: [digest] })
    assert.throws(() => pilot.plan('alpha', ready), /not bound/i)
    assert.equal(store.collect(reinstalled), true)
    assert.deepEqual(store.installed(), [])
    assert.throws(() => pilot.plan('alpha', ready), /not bound/i)

    const rebound = store.apply('alpha', { bind: [manifest] })
    assert.equal(rebound.packages[0].digest, digest)
    assert.equal(pilot.plan('alpha', ready).ready, true)
    const fresh = store.installed().find((row) => row.digest === digest)
    assert.ok(fresh)
    assert.notEqual(fresh.generation, reinstalled.generation)
    assert.throws(() => store.hold(reinstalled, 'lease'), /Stale ticket/)
  })
})

it('covers all synthetic states and rejects boundaries without writing', () => {
  withStore((store, db) => {
    const pilot = createOnboardingPilot(store)
    store.apply('alpha', { bind: [manifest] })
    const before = Number(db.prepare('SELECT total_changes() AS count').get()?.count)

    for (let mask = 0; mask < 8; mask++) {
      const state: SyntheticCliState = {
        cliInstalled: Boolean(mask & 1),
        authenticated: Boolean(mask & 2),
        projectSelected: Boolean(mask & 4),
      }
      const plan = pilot.plan('alpha', state)
      assert.deepEqual(
        plan.steps.map((step) => [step.id, step.status]),
        [
          ['install-cli', state.cliInstalled ? 'ready' : 'missing'],
          ['authenticate', state.authenticated ? 'ready' : 'missing'],
          ['select-project', state.projectSelected ? 'ready' : 'missing'],
        ],
      )
      assert.equal(plan.ready, mask === 7)
      assert.equal(plan.next, state.cliInstalled ? (state.authenticated ? (state.projectSelected ? null : 'select-project') : 'authenticate') : 'install-cli')
    }

    for (const invalid of [null, undefined, [], {}, { cliInstalled: true, authenticated: true }, { ...ready, extra: true }, { ...ready, cliInstalled: 1 }, { ...ready, authenticated: 'true' }]) {
      assert.throws(() => pilot.plan('alpha', invalid as SyntheticCliState), /Invalid synthetic CLI state/)
    }
    assert.throws(() => pilot.plan('', ready), /Invalid key/)
    assert.throws(() => pilot.plan(' ', ready), /Invalid key/)
    assert.throws(() => pilot.plan('a\0b', ready), /Invalid key/)
    assert.equal(Number(db.prepare('SELECT total_changes() AS count').get()?.count), before)
  })
})

it('rejects untrusted and read-only catalogs', () => {
  withStore((store) => {
    assert.throws(() => store.apply('alpha', { bind: [manifest] }), /Untrusted resource/)
    assert.throws(() => createOnboardingPilot(store).plan('alpha', ready), /not bound/i)
  }, new Set())

  const db = new DatabaseSync(':memory:')
  try {
    db.exec('CREATE TABLE catalog(format INTEGER, min_writer INTEGER, committed INTEGER); INSERT INTO catalog VALUES(1, 2, 1)')
    const store = openPackages(db, new Set([packageDigest(manifest)]))
    assert.equal(store.readOnly, true)
    assert.throws(() => createOnboardingPilot(store).plan('alpha', ready), /read-only/i)
  } finally {
    db.close()
  }
})
