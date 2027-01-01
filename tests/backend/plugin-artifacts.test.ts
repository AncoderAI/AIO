import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { ARTIFACT_RELATIONS, type ArtifactRevisionInput, canonicalJson, parseArtifactRevisionInput, parseArtifactSignoffInput } from '../../research/tauri-spike/contracts/plugins/platform-workflows'
import { openArtifactStore } from '../../research/tauri-spike/platform/plugins/artifact-store'

const databases: DatabaseSync[] = []

afterEach(() => {
  while (databases.length) {
    try {
      databases.pop()?.close()
    } catch {
      /* already closed */
    }
  }
})

function memoryStore() {
  const db = new DatabaseSync(':memory:')
  databases.push(db)
  let tick = 0
  const store = openArtifactStore(db, { now: () => `2026-01-01T00:00:${String(tick++).padStart(2, '0')}Z` })
  return { db, store }
}

function revisionInput(overrides: Partial<ArtifactRevisionInput> = {}): ArtifactRevisionInput {
  return {
    projectId: 'project-a',
    artifactId: 'artifact-1',
    revision: '1',
    content: { title: 'Report', body: 'hello' },
    source: 'manual',
    author: 'alice',
    tool: 'workbench',
    environment: 'local',
    inputs: { seed: 1 },
    classification: 'internal',
    ...overrides,
  }
}

function digest(text: string) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function count(db: DatabaseSync, table: string) {
  const row = db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }
  return Number(row.count)
}

describe('platform artifacts P6a', () => {
  it('validates pure contract inputs, limits and canonical JSON', () => {
    expect(ARTIFACT_RELATIONS).toEqual(['derivesFrom', 'satisfies', 'verifiedBy', 'supersedes'])
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: 3 }] })).toBe('{"a":[{"c":3,"d":2}],"b":1}')
    expect(() => canonicalJson({ bad: undefined })).toThrow()
    expect(() => canonicalJson({ bad: Number.NaN })).toThrow()
    expect(() => canonicalJson({ bad: new Date() })).toThrow()
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    expect(() => canonicalJson(cyclic)).toThrow()

    const parsed = parseArtifactRevisionInput(revisionInput({ content: 1 }))
    expect(parsed.contentJson).toBe('1')
    expect(parsed.exportFormats).toEqual(['json'])
    expect(() => parseArtifactRevisionInput(revisionInput({ content: 'x'.repeat(256 * 1024 + 1) }))).toThrow()
    expect(() => parseArtifactRevisionInput(revisionInput({ exportFormats: ['text'] }))).toThrow()
    expect(() => parseArtifactRevisionInput(revisionInput({ exportFormats: ['json', 'json'] }))).toThrow()
    expect(() => parseArtifactRevisionInput(revisionInput({ source: 'bad\nsource' }))).toThrow()
    expect(() => parseArtifactRevisionInput({ ...revisionInput(), digest: 'self-reported' } as never)).toThrow()
    expect(
      parseArtifactSignoffInput({
        projectId: 'project-a',
        artifactId: 'artifact-1',
        revision: '1',
        signer: 'Alice',
        statement: 'line one\nline two',
      }).statement,
    ).toContain('\n')
    expect(() =>
      parseArtifactSignoffInput({
        projectId: 'project-a',
        artifactId: 'artifact-1',
        revision: '1',
        signer: 'Alice',
        statement: 'x'.repeat(4_097),
      }),
    ).toThrow()
  })

  it('creates immutable revisions with host-recomputed canonical digests', () => {
    const { store } = memoryStore()
    const content = { z: 1, a: [2, 3] }
    const first = store.createRevision(revisionInput({ content }))
    const expected = digest('{"a":[2,3],"z":1}')
    expect(first.digest).toBe(expected)
    expect(first.contentJson).toBe('{"a":[2,3],"z":1}')
    expect(first.content).toEqual(content)
    expect(first.inputsJson).toBe('{"seed":1}')
    expect(first.exportFormats).toEqual(['json'])

    expect(() => store.createRevision(revisionInput({ content: { z: 2, a: [2, 3] } }))).toThrow(/immutable/)
    const unchanged = store.get({ projectId: 'project-a', artifactId: 'artifact-1', revision: '1' })
    expect(unchanged.digest).toBe(expected)
    expect(unchanged.content).toEqual(content)

    const second = store.createRevision(revisionInput({ revision: '2', content: { a: [2, 3], z: 1 } }))
    expect(second.digest).toBe(expected)
    expect(store.list({ projectId: 'project-a' })).toHaveLength(2)
    expect(store.list({ projectId: 'project-a', artifactId: 'artifact-1' })).toHaveLength(2)
  })

  it('validates relation endpoints and enum, rejects duplicates and keeps relations append-only', () => {
    const { db, store } = memoryStore()
    store.createRevision(revisionInput({ artifactId: 'artifact-a', revision: '1' }))
    store.createRevision(revisionInput({ artifactId: 'artifact-a', revision: '2', content: { version: 2 } }))
    store.createRevision(revisionInput({ artifactId: 'artifact-b', revision: '1', content: { upstream: true } }))

    for (const relation of ARTIFACT_RELATIONS) {
      const record = store.addRelation({
        projectId: 'project-a',
        fromArtifactId: 'artifact-b',
        fromRevision: '1',
        relation,
        toArtifactId: 'artifact-a',
        toRevision: '1',
      })
      expect(record.relation).toBe(relation)
    }
    const supersedes = store.addRelation({
      projectId: 'project-a',
      fromArtifactId: 'artifact-a',
      fromRevision: '2',
      relation: 'supersedes',
      toArtifactId: 'artifact-a',
      toRevision: '1',
    })
    expect(supersedes).toEqual({
      fromArtifactId: 'artifact-a',
      fromRevision: '2',
      relation: 'supersedes',
      toArtifactId: 'artifact-a',
      toRevision: '1',
    })
    expect(() =>
      store.addRelation({
        projectId: 'project-a',
        fromArtifactId: 'artifact-a',
        fromRevision: '2',
        relation: 'supersedes',
        toArtifactId: 'artifact-a',
        toRevision: '1',
      }),
    ).toThrow(/already exists/)
    expect(() =>
      store.addRelation({
        projectId: 'project-a',
        fromArtifactId: 'artifact-b',
        fromRevision: '1',
        relation: 'unknown' as never,
        toArtifactId: 'artifact-a',
        toRevision: '1',
      }),
    ).toThrow()
    expect(() =>
      store.addRelation({
        projectId: 'project-a',
        fromArtifactId: 'artifact-b',
        fromRevision: '1',
        relation: 'satisfies',
        toArtifactId: 'missing',
        toRevision: '1',
      }),
    ).toThrow(/not found/)
    expect(() =>
      store.addRelation({
        projectId: 'project-a',
        fromArtifactId: 'artifact-a',
        fromRevision: '2',
        relation: 'supersedes',
        toArtifactId: 'artifact-a',
        toRevision: '9',
      }),
    ).toThrow(/not found/)
    expect(() =>
      store.addRelation({
        projectId: 'project-a',
        fromArtifactId: 'artifact-a',
        fromRevision: '2',
        relation: 'supersedes',
        toArtifactId: 'artifact-a',
        toRevision: '2',
      }),
    ).toThrow(/older revision/)
    expect(count(db, 'artifact_relations')).toBe(ARTIFACT_RELATIONS.length + 1)
  })

  it('binds signoffs to the digest and reports invalid signoffs without deleting them', () => {
    const { db, store } = memoryStore()
    const revision = store.createRevision(revisionInput())
    expect(() =>
      store.signoff({
        projectId: 'project-a',
        artifactId: 'artifact-1',
        revision: '1',
        signer: 'Alice',
        statement: 'ok',
        digest: revision.digest,
      } as never),
    ).toThrow()

    const signed = store.signoff({
      projectId: 'project-a',
      artifactId: 'artifact-1',
      revision: '1',
      signer: 'Alice',
      statement: 'Reviewed\nApproved',
    })
    expect(signed.digest).toBe(revision.digest)
    const before = store.verify({ projectId: 'project-a', artifactId: 'artifact-1', revision: '1' })
    expect(before.valid).toBe(true)
    expect(before.computedDigest).toBe(revision.digest)
    expect(before.signoffs).toHaveLength(1)
    expect(before.signoffs[0].valid).toBe(true)
    expect(before.signoffs[0].signedAt).toMatch(/^2026-01-01T00:00:0\dZ$/)

    db.prepare('UPDATE artifact_revisions SET content_json=? WHERE artifact_id=? AND revision=?').run('{"title":"Tampered"}', 'artifact-1', '1')
    const after = store.verify({ projectId: 'project-a', artifactId: 'artifact-1', revision: '1' })
    expect(after.valid).toBe(false)
    expect(after.computedDigest).not.toBe(after.storedDigest)
    expect(after.signoffs).toHaveLength(1)
    expect(after.signoffs[0].valid).toBe(false)
    expect(count(db, 'artifact_signoffs')).toBe(1)
    expect(() =>
      store.signoff({
        projectId: 'project-a',
        artifactId: 'artifact-1',
        revision: '1',
        signer: 'Bob',
        statement: 'Should fail',
      }),
    ).toThrow(/corrupt/)
  })

  it('exports JSON and text previews', () => {
    const { store } = memoryStore()
    const revision = store.createRevision(revisionInput({ content: { title: 'Report', values: [1, 2] } }))

    const json = store.export({ projectId: 'project-a', artifactId: 'artifact-1', revision: '1', format: 'json' })
    expect(json.mediaType).toBe('application/json')
    expect(json.digest).toBe(revision.digest)
    expect(JSON.parse(json.content)).toEqual({ title: 'Report', values: [1, 2] })

    const text = store.export({ projectId: 'project-a', artifactId: 'artifact-1', revision: '1', format: 'text' })
    expect(text.mediaType).toBe('text/plain')
    expect(text.content).toContain('"title": "Report"')
    expect(text.content).toContain('"values"')
    expect(() =>
      store.export({
        projectId: 'project-a',
        artifactId: 'artifact-1',
        revision: '1',
        format: 'xml' as never,
      }),
    ).toThrow()
  })

  it('isolates artifacts by project across reads and writes', () => {
    const { store } = memoryStore()
    store.createRevision(revisionInput({ projectId: 'project-a', artifactId: 'artifact-a' }))
    store.createRevision(revisionInput({ projectId: 'project-b', artifactId: 'artifact-b', content: { b: true } }))

    expect(store.list({ projectId: 'project-a' }).map((item) => item.artifactId)).toEqual(['artifact-a'])
    expect(store.list({ projectId: 'project-b' }).map((item) => item.artifactId)).toEqual(['artifact-b'])
    expect(() =>
      store.createRevision(
        revisionInput({
          projectId: 'project-b',
          artifactId: 'artifact-a',
          revision: '2',
          content: { takeover: true },
        }),
      ),
    ).toThrow(/Cross-project/)
    expect(() => store.get({ projectId: 'project-a', artifactId: 'artifact-b', revision: '1' })).toThrow(/Cross-project/)
    expect(() => store.list({ projectId: 'project-a', artifactId: 'artifact-b' })).toThrow(/Cross-project/)
    expect(() => store.verify({ projectId: 'project-a', artifactId: 'artifact-b', revision: '1' })).toThrow(/Cross-project/)
    expect(() =>
      store.export({
        projectId: 'project-a',
        artifactId: 'artifact-b',
        revision: '1',
        format: 'json',
      }),
    ).toThrow(/Cross-project/)
    expect(() =>
      store.signoff({
        projectId: 'project-a',
        artifactId: 'artifact-b',
        revision: '1',
        signer: 'Alice',
        statement: 'No',
      }),
    ).toThrow(/Cross-project/)
    expect(() =>
      store.addRelation({
        projectId: 'project-a',
        fromArtifactId: 'artifact-a',
        fromRevision: '1',
        relation: 'derivesFrom',
        toArtifactId: 'artifact-b',
        toRevision: '1',
      }),
    ).toThrow(/Cross-project/)
  })

  it('turns corrupted or incompatible catalogs read-only and rejects writes', () => {
    const first = memoryStore()
    first.store.createRevision(revisionInput())
    expect(first.store.readOnly).toBe(false)
    first.db.exec('UPDATE catalog SET format=2')
    expect(first.store.readOnly).toBe(true)
    const guarded = openArtifactStore(first.db)
    expect(guarded.readOnly).toBe(true)
    expect(() => guarded.createRevision(revisionInput({ revision: '2' }))).toThrow(/read-only/)
    expect(() =>
      guarded.addRelation({
        projectId: 'project-a',
        fromArtifactId: 'artifact-1',
        fromRevision: '1',
        relation: 'satisfies',
        toArtifactId: 'artifact-1',
        toRevision: '1',
      }),
    ).toThrow(/read-only/)
    expect(() =>
      guarded.signoff({
        projectId: 'project-a',
        artifactId: 'artifact-1',
        revision: '1',
        signer: 'Alice',
        statement: 'No write',
      }),
    ).toThrow(/read-only/)

    const second = memoryStore()
    second.store.createRevision(revisionInput())
    second.db.exec('DROP TABLE catalog')
    const damaged = openArtifactStore(second.db)
    expect(damaged.readOnly).toBe(true)
    expect(() => damaged.createRevision(revisionInput({ revision: '2' }))).toThrow(/read-only/)
  })
})
