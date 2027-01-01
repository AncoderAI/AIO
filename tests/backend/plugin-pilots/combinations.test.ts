import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { openPackages, packageDigest } from '../../../research/tauri-spike/platform/plugins/packages'
import { createOnboardingPilot, manifest as onboardingManifest } from './onboarding'
import { createTracePilot, traceDigest, manifest as traceManifest } from './trace'
import { createWiki, type WikiPage, wikiDigest, manifest as wikiManifest } from './wiki'

const traceSample = '{"type":"step"}\n'
const readyState = { cliInstalled: true, authenticated: true, projectSelected: true } as const
const wikiPages: WikiPage[] = [{ id: 'synthetic-wiki-page', title: 'Synthetic cache guide', text: 'Synthetic test content only.' }]

type Store = ReturnType<typeof openPackages>

interface Pilot {
  id: string
  digest: string
  manifest: string
  call(project: string): void
}

function createPilots(store: Store): Pilot[] {
  const wiki = createWiki(store, () => wikiPages)
  const onboarding = createOnboardingPilot(store)
  const trace = createTracePilot(store)
  return [
    {
      id: 'pilot-wiki',
      digest: wikiDigest,
      manifest: wikiManifest,
      call(project) {
        expect(wiki.search(project, 'synthetic').map((hit) => hit.id)).toEqual(['synthetic-wiki-page'])
      },
    },
    {
      id: 'pilot-onboarding',
      digest: packageDigest(onboardingManifest),
      manifest: onboardingManifest,
      call(project) {
        expect(onboarding.plan(project, readyState)).toMatchObject({ ready: true, next: null })
      },
    },
    {
      id: 'pilot-trace',
      digest: traceDigest,
      manifest: traceManifest,
      call(project) {
        expect(trace.run(project, traceSample)).toEqual({ steps: 1, errors: 0, knownTokens: 0, unknownUsage: 1, malformedLines: 0 })
      },
    },
  ]
}

function trusted(): Set<string> {
  return new Set([wikiDigest, packageDigest(onboardingManifest), traceDigest])
}

function expectDenied(pilot: Pilot, project: string) {
  expect(() => pilot.call(project)).toThrow(/not bound/i)
}

function boundDigests(store: Store, project: string) {
  return store
    .project(project)
    .packages.map((item) => item.digest)
    .sort()
}

function withTempDatabase(run: (path: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'aio-plugin-pilots-'))
  const path = join(dir, 'packages.sqlite')
  try {
    run(path)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

it('allows only bound pilots across all eight binding subsets', () => {
  withTempDatabase((path) => {
    const db = new DatabaseSync(path)
    try {
      const store = openPackages(db, trusted())
      const pilots = createPilots(store)

      for (let mask = 0; mask < 8; mask++) {
        const project = `synthetic-project-${mask}`
        const selected = pilots.filter((_, index) => (mask & (1 << index)) !== 0)
        if (selected.length) store.apply(project, { bind: selected.map((pilot) => pilot.manifest) })

        expect(boundDigests(store, project)).toEqual(selected.map((pilot) => pilot.digest).sort())
        for (const pilot of pilots) {
          if (selected.includes(pilot)) pilot.call(project)
          else expectDenied(pilot, project)
        }
        expect(boundDigests(store, project)).toEqual(selected.map((pilot) => pilot.digest).sort())
      }
    } finally {
      db.close()
    }
  })
})

it('keeps other pilots working when one binding is removed', () => {
  withTempDatabase((path) => {
    const db = new DatabaseSync(path)
    try {
      const store = openPackages(db, trusted())
      const pilots = createPilots(store)

      for (const target of pilots) {
        const project = `synthetic-unbind-${target.id}`
        const others = pilots.filter((pilot) => pilot !== target)
        store.apply(project, { bind: pilots.map((pilot) => pilot.manifest) })

        store.apply(project, { unbind: [target.digest] })
        expectDenied(target, project)
        for (const other of others) other.call(project)
        expect(boundDigests(store, project)).toEqual(others.map((pilot) => pilot.digest).sort())

        store.apply(project, { bind: [target.manifest] })
        target.call(project)
        for (const other of others) other.call(project)
      }
    } finally {
      db.close()
    }
  })
})

it('keeps bindings independent between projects', () => {
  withTempDatabase((path) => {
    const db = new DatabaseSync(path)
    try {
      const store = openPackages(db, trusted())
      const pilots = createPilots(store)
      const [wiki, onboarding, trace] = pilots
      const alpha = 'synthetic-alpha'
      const beta = 'synthetic-beta'
      const gamma = 'synthetic-gamma'

      store.apply(alpha, { bind: [wiki.manifest, trace.manifest] })
      store.apply(beta, { bind: [onboarding.manifest] })

      wiki.call(alpha)
      trace.call(alpha)
      expectDenied(onboarding, alpha)
      onboarding.call(beta)
      expectDenied(wiki, beta)
      expectDenied(trace, beta)
      for (const pilot of pilots) expectDenied(pilot, gamma)

      store.apply(alpha, { unbind: [wiki.digest] })
      expectDenied(wiki, alpha)
      trace.call(alpha)
      onboarding.call(beta)
      expectDenied(wiki, beta)
      expectDenied(trace, beta)

      store.apply(beta, { unbind: [onboarding.digest] })
      trace.call(alpha)
      for (const pilot of pilots) expectDenied(pilot, beta)
      expect(boundDigests(store, alpha)).toEqual([trace.digest])
      expect(boundDigests(store, beta)).toEqual([])
      expect(boundDigests(store, gamma)).toEqual([])
    } finally {
      db.close()
    }
  })
})

it('revalidates persisted bindings after closing and reopening the database', () => {
  withTempDatabase((path) => {
    const alpha = 'synthetic-reopen-alpha'
    const beta = 'synthetic-reopen-beta'
    const initial = new DatabaseSync(path)
    try {
      const store = openPackages(initial, trusted())
      const pilots = createPilots(store)
      const [wiki, onboarding, trace] = pilots

      store.apply(alpha, { bind: [wiki.manifest, trace.manifest] })
      store.apply(beta, { bind: [onboarding.manifest] })
      expect(boundDigests(store, alpha)).toEqual([trace.digest, wiki.digest].sort())
      expect(boundDigests(store, beta)).toEqual([onboarding.digest])
    } finally {
      initial.close()
    }

    const reopened = new DatabaseSync(path)
    try {
      const store = openPackages(reopened, trusted())
      expect(store.readOnly).toBe(false)
      const pilots = createPilots(store)
      const [wiki, onboarding, trace] = pilots

      wiki.call(alpha)
      trace.call(alpha)
      expectDenied(onboarding, alpha)
      onboarding.call(beta)
      expectDenied(wiki, beta)
      expectDenied(trace, beta)
      expect(boundDigests(store, alpha)).toEqual([trace.digest, wiki.digest].sort())
      expect(boundDigests(store, beta)).toEqual([onboarding.digest])

      store.apply(alpha, { unbind: [wiki.digest], bind: [onboarding.manifest] })
      expectDenied(wiki, alpha)
      onboarding.call(alpha)
      trace.call(alpha)
    } finally {
      reopened.close()
    }

    const verified = new DatabaseSync(path)
    try {
      const store = openPackages(verified, trusted())
      const pilots = createPilots(store)
      const [wiki, onboarding, trace] = pilots

      expectDenied(wiki, alpha)
      onboarding.call(alpha)
      trace.call(alpha)
      onboarding.call(beta)
      expectDenied(wiki, beta)
      expectDenied(trace, beta)
      expect(boundDigests(store, alpha)).toEqual([onboarding.digest, trace.digest].sort())
      expect(boundDigests(store, beta)).toEqual([onboarding.digest])
    } finally {
      verified.close()
    }
  })
})
