import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { type ArtifactRevisionInput, canonicalJson } from '../../research/tauri-spike/contracts/plugins/platform-workflows'
import type { ArtifactScope, ProjectOperation } from '../../research/tauri-spike/contracts/plugins/static-packages'
import { openArtifactStore } from '../../research/tauri-spike/platform/plugins/artifact-store'
import { createProjectArtifactHost } from '../../research/tauri-spike/platform/plugins/project-artifacts-host'
import { createProjectGrants, type DesktopCaller, type ProjectGrants } from '../../research/tauri-spike/platform/plugins/project-grants'

const T0 = 1_700_000_000_000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const fixtures: HostFixture[] = []

afterEach(() => {
  while (fixtures.length) fixtures.pop()?.close()
})

function sha(value: string) {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function digestOf(content: unknown) {
  return sha(canonicalJson(content))
}

function baseRevision(overrides: Partial<ArtifactRevisionInput> & Pick<ArtifactRevisionInput, 'artifactId' | 'content'>): ArtifactRevisionInput {
  return {
    projectId: 'project-a',
    revision: 'r1',
    source: 'manual',
    author: 'alice',
    tool: 'workbench',
    environment: 'local',
    inputs: null,
    classification: 'internal',
    ...overrides,
  }
}

interface HostFixture {
  root: string
  dbPath: string
  projectId: string
  projectPath: string
  session: string
  grants: ProjectGrants
  host: ReturnType<typeof createProjectArtifactHost>
  clock: number
  state: {
    canonicalRoot: string
    instanceId: string
    generation: number
    policyEpoch: number
    expiresAt: number
    maxBytes: number
  }
  calls: {
    presented: Array<{ caller: DesktopCaller; plan: Record<string, any>; preview: Record<string, any> }>
    confirmations: Array<Record<string, any>>
    audits: Array<Record<string, any>>
    author: number
  }
  hooks: {
    onAuthor?: (count: number) => void
    onAudit?: (event: Record<string, any>) => void
    confirmation: boolean
    confirmationOpId?: string
  }
  caller(extra?: Partial<DesktopCaller>): DesktopCaller
  advance(ms: number): void
  issue(operations: readonly ProjectOperation[], scope: ArtifactScope | undefined, caller?: DesktopCaller): Promise<string>
  request(grantId: string, body: Record<string, unknown>): Record<string, unknown>
  invoke(grantId: string, body: Record<string, unknown>, caller?: DesktopCaller): Promise<Record<string, any>>
  close(): void
}

function setup(options: { root?: string; projectId?: string; projectPath?: string; session?: string; instanceId?: string; generation?: number } = {}): HostFixture {
  const root = options.root ?? mkdtempSync(join(tmpdir(), 'aio-project-artifacts-'))
  const projectId = options.projectId ?? 'project-a'
  const projectPath = options.projectPath ?? join(root, 'project-a')
  mkdirSync(projectPath, { recursive: true })
  const session = options.session ?? 'session-1'
  const dbPath = join(root, 'plugin-platform.db')
  const fixture = {
    root,
    dbPath,
    projectId,
    projectPath,
    session,
    clock: T0,
    state: {
      canonicalRoot: projectPath,
      instanceId: options.instanceId ?? 'instance-1',
      generation: options.generation ?? 1,
      policyEpoch: 1,
      expiresAt: T0 + 600_000,
      maxBytes: 256 * 1024,
    },
    calls: { presented: [], confirmations: [], audits: [], author: 0 },
    hooks: { confirmation: true } as HostFixture['hooks'],
  } as unknown as HostFixture

  fixture.caller = (extra = {}) => ({ windowId: 'window-a', subject: 'alice', deadline: fixture.clock + 30_000, ...extra })
  fixture.advance = (ms) => {
    fixture.clock += ms
  }

  const grants = createProjectGrants({
    session,
    authorize: async () => {},
    current: (_caller, _project, _operations, requestedScope) => ({
      canonicalRoot: fixture.state.canonicalRoot,
      instanceId: fixture.state.instanceId,
      generation: fixture.state.generation,
      policyEpoch: fixture.state.policyEpoch,
      expiresAt: fixture.state.expiresAt,
      maxBytes: fixture.state.maxBytes,
      ...(requestedScope ? { artifactScope: requestedScope } : {}),
    }),
    consumeConfirmation: () => true,
    now: () => fixture.clock,
  })
  fixture.grants = grants

  fixture.host = createProjectArtifactHost(root, {
    grants,
    author: (caller) => {
      fixture.calls.author++
      fixture.hooks.onAuthor?.(fixture.calls.author)
      return caller.subject
    },
    presentAppend: (caller, plan, preview) => {
      fixture.calls.presented.push({ caller, plan: plan as unknown as Record<string, any>, preview: preview as unknown as Record<string, any> })
    },
    consumeAppendConfirmation: (caller, confirmation) => {
      fixture.calls.confirmations.push({ ...confirmation })
      if (!fixture.hooks.confirmation) return false
      if (fixture.hooks.confirmationOpId && confirmation.opId !== fixture.hooks.confirmationOpId) return false
      return caller.subject === 'alice' || caller.subject === 'bob'
    },
    audit: (event) => {
      fixture.calls.audits.push({ ...event })
      fixture.hooks.onAudit?.(event as unknown as Record<string, any>)
    },
    now: () => fixture.clock,
  })

  fixture.issue = async (operations, scope, caller) => {
    const reply = await grants.handle(
      {
        v: 1,
        projectId,
        projectPath,
        action: 'request',
        operations: [...operations],
        ...(scope ? { artifactScope: scope } : {}),
      },
      caller ?? fixture.caller(),
    )
    if (!reply.ok) throw Error(`grant issue failed: ${reply.code}`)
    return (reply.value as { grantId: string }).grantId
  }
  fixture.request = (grantId, body) => ({ v: 1, projectId, projectPath, grantId, ...body })
  fixture.invoke = async (grantId, body, caller) => {
    const reply = await fixture.host.handle(fixture.request(grantId, body), caller ?? fixture.caller())
    return reply as unknown as Record<string, any>
  }
  fixture.close = () => {
    fixture.host.close()
    grants.close()
    rmSync(root, { recursive: true, force: true })
  }
  fixtures.push(fixture)
  return fixture
}

function withStore<T>(f: HostFixture, fn: (store: ReturnType<typeof openArtifactStore>, db: DatabaseSync) => T): T {
  const db = new DatabaseSync(f.dbPath)
  try {
    const store = openArtifactStore(db, { now: () => new Date(f.clock).toISOString() })
    return fn(store, db)
  } finally {
    db.close()
  }
}

function seed(f: HostFixture, inputs: Array<Partial<ArtifactRevisionInput> & Pick<ArtifactRevisionInput, 'artifactId' | 'content'>>) {
  return withStore(f, (store, db) => {
    const revisions = inputs.map((input) => store.createRevision(baseRevision({ projectId: f.projectId, ...input })))
    const map = db.prepare('INSERT OR IGNORE INTO artifact_project_instances(project_id, instance_id, artifact_id) VALUES(?, ?, ?)')
    for (const revision of revisions) map.run(revision.projectId, f.state.instanceId, revision.artifactId)
    return revisions
  })
}

function seedUnmapped(f: HostFixture, inputs: Array<Partial<ArtifactRevisionInput> & Pick<ArtifactRevisionInput, 'artifactId' | 'content'>>) {
  return withStore(f, (store) => inputs.map((input) => store.createRevision(baseRevision({ projectId: f.projectId, ...input }))))
}

function readScope(extra: Partial<ArtifactScope> = {}): ArtifactScope {
  return { classifications: ['internal'], objects: '*', ...extra }
}

function okValue<T = any>(reply: Record<string, any>): T {
  expect(reply.ok, JSON.stringify(reply)).toBe(true)
  expect(Object.keys(reply).sort()).toEqual(['ok', 'value'])
  return reply.value as T
}

function expectError(reply: Record<string, any>, code: string) {
  expect(reply.ok).toBe(false)
  expect(Object.keys(reply).sort()).toEqual(['code', 'ok', 'requestId'])
  expect(reply.code).toBe(code)
  expect(reply.requestId).toMatch(UUID)
  const serialized = JSON.stringify(reply)
  expect(serialized).not.toContain(fixtures[fixtures.length - 1]?.root ?? 'no-root')
  expect(serialized).not.toContain('project-')
}

function expectDenied(reply: Record<string, any>) {
  expectError(reply, 'denied')
}

describe('plugin project artifacts host (real host + real grants + temp SQLite)', () => {
  it('denies missing or forged tickets and strict request violations', async () => {
    const f = setup()
    seed(f, [{ artifactId: 'artifact-1', content: { title: 'Report', body: 'hello' } }])
    const grantId = await f.issue(['artifact.read'], readScope())

    expectError(await f.invoke('', { action: 'list' }), 'invalid')
    expectDenied(await f.invoke('00000000-0000-4000-8000-000000000000', { action: 'list' }))
    expectDenied((await f.host.handle(f.request(grantId, { action: 'list' }), undefined as never)) as unknown as Record<string, any>)
    expectDenied(await f.invoke(grantId, { action: 'list' }, f.caller({ windowId: '' })))
    expectDenied(await f.invoke(grantId, { action: 'list' }, f.caller({ subject: 'bob' })))
    expectError(await f.invoke(grantId, { action: 'list' }, f.caller({ deadline: f.clock })), 'timeout')

    expectError(await f.invoke(grantId, { action: 'list', extra: true }), 'invalid')
    expectError(await f.invoke(grantId, { action: 'unknown' }), 'invalid')
    expectError(await f.invoke(grantId, { action: 'get', artifactId: 'artifact-1' }), 'invalid')
    expectError(await f.invoke(grantId, { action: 'export', artifactId: 'artifact-1', revision: 'r1', expectedDigest: 'short', format: 'json' }), 'invalid')
    expectError(await f.invoke(grantId, { action: 'export', artifactId: 'artifact-1', revision: 'r1', expectedDigest: 'a'.repeat(64), format: 'html' }), 'invalid')
    const accessor = f.request(grantId, {})
    Object.defineProperty(accessor, 'action', { enumerable: true, get: () => 'list' })
    expectError((await f.host.handle(accessor, f.caller())) as unknown as Record<string, any>, 'invalid')
    const polluted = JSON.parse(
      `{"__proto__":{"ok":true},"v":1,"projectId":"project-a","projectPath":${JSON.stringify(f.projectPath)},"grantId":${JSON.stringify(grantId)},"action":"list"}`,
    ) as Record<string, unknown>
    expectError((await f.host.handle(polluted, f.caller())) as unknown as Record<string, any>, 'invalid')
    expect(({} as Record<string, unknown>).ok).toBeUndefined()
    expectError((await f.host.handle({ ...f.request(grantId, { action: 'list' }), v: 2 }, f.caller())) as unknown as Record<string, any>, 'invalid')
    expectError((await f.host.handle({ ...f.request(grantId, { action: 'list' }), projectPath: '' }, f.caller())) as unknown as Record<string, any>, 'invalid')
  })

  it('lets a read-only grant list, get and verify but denies export, append and out-of-scope objects', async () => {
    const f = setup()
    const [internal, secret] = seed(f, [
      { artifactId: 'artifact-1', revision: 'r1', content: { title: 'Report', body: 'hello' }, exportFormats: ['json', 'text'] },
      { artifactId: 'artifact-2', revision: 'r1', content: { title: 'Secret' }, classification: 'secret' },
    ])
    seed(f, [{ projectId: 'project-b', artifactId: 'other-1', revision: 'r1', content: { title: 'Other project' } }])
    const grantId = await f.issue(['artifact.read'], readScope())

    const page = okValue<{ items: Array<{ artifactId: string; digest: string }>; cursor?: string }>(await f.invoke(grantId, { action: 'list' }))
    expect(page.items.map((item) => item.artifactId)).toEqual(['artifact-1'])
    expect(page.cursor).toBeUndefined()

    const revision = okValue(await f.invoke(grantId, { action: 'get', artifactId: 'artifact-1', revision: 'r1' }))
    expect(revision.projectId).toBe('project-a')
    expect(revision.content).toEqual({ title: 'Report', body: 'hello' })
    expect(revision.author).toBe('alice')
    expect(revision.digest).toBe(internal.digest)
    expect(revision.exportFormats).toEqual(['json', 'text'])

    const verification = okValue(await f.invoke(grantId, { action: 'verify', artifactId: 'artifact-1', revision: 'r1' }))
    expect(verification).toMatchObject({ artifactId: 'artifact-1', revision: 'r1', storedDigest: internal.digest, computedDigest: internal.digest, valid: true })

    // No export or append authority on a read-only grant.
    expectDenied(await f.invoke(grantId, { action: 'export', artifactId: 'artifact-1', revision: 'r1', expectedDigest: internal.digest, format: 'json' }))
    expectDenied(
      await f.invoke(grantId, {
        action: 'previewAppend',
        draft: { artifactId: 'new-1', revision: 'r1', content: { a: 1 }, source: 'manual', tool: 'wb', environment: 'local', classification: 'internal' },
      }),
    )
    expectDenied(await f.invoke(grantId, { action: 'append', planId: 'plan-1', opId: 'op-1' }))
    expectDenied(await f.invoke(grantId, { action: 'appendStatus', opId: 'op-1' }))
    expect(f.calls.presented).toHaveLength(0)

    // Out-of-scope, cross-project and unknown objects are indistinguishable denials.
    const hidden = [
      await f.invoke(grantId, { action: 'get', artifactId: 'artifact-2', revision: 'r1' }),
      await f.invoke(grantId, { action: 'verify', artifactId: 'artifact-2', revision: 'r1' }),
      await f.invoke(grantId, { action: 'get', artifactId: 'other-1', revision: 'r1' }),
      await f.invoke(grantId, { action: 'verify', artifactId: 'other-1', revision: 'r1' }),
      await f.invoke(grantId, { action: 'get', artifactId: 'missing', revision: 'r1' }),
      await f.invoke(grantId, { action: 'list', artifactId: 'artifact-2' }),
      await f.invoke(grantId, { action: 'list', artifactId: 'other-1' }),
    ]
    for (const reply of hidden) expectDenied(reply)
    expect(secret.digest).not.toBe(internal.digest)

    // Object-limited grants cannot read other objects of the same classification.
    const limited = await f.issue(['artifact.read'], readScope({ objects: [{ artifactId: 'artifact-1', revision: 'r1', digest: internal.digest }] }))
    expect(okValue(await f.invoke(limited, { action: 'get', artifactId: 'artifact-1', revision: 'r1' })).digest).toBe(internal.digest)
    expectDenied(await f.invoke(limited, { action: 'get', artifactId: 'artifact-99', revision: 'r1' }))
    expectDenied(await f.invoke(limited, { action: 'list', artifactId: 'artifact-99' }))

    // Classification-scoped grants are isolated both ways.
    const secretOnly = await f.issue(['artifact.read'], { classifications: ['secret'], objects: '*' })
    expect(okValue<{ items: unknown[] }>(await f.invoke(secretOnly, { action: 'list' })).items).toHaveLength(1)
    expectDenied(await f.invoke(secretOnly, { action: 'get', artifactId: 'artifact-1', revision: 'r1' }))

    // Host maxBytes authority limits reads of oversized content.
    f.state.maxBytes = 8
    const tiny = await f.issue(['artifact.read'], readScope())
    expectError(await f.invoke(tiny, { action: 'get', artifactId: 'artifact-1', revision: 'r1' }), 'too_large')
    f.state.maxBytes = 256 * 1024
  })

  it('requires read for an export grant and permits one exact export with correct bytes', async () => {
    const f = setup()
    const [text, jsonArtifact] = seed(f, [
      { artifactId: 'text-1', revision: 'r1', content: 'line one\nline two', exportFormats: ['json', 'text'] },
      { artifactId: 'json-1', revision: 'r1', content: { title: 'Report', body: 'héllo', list: [1, 2] }, exportFormats: ['json', 'text'] },
    ])
    const exportScopeOf = (artifactId: string, revision: string, digest: string, format: 'json' | 'text'): ArtifactScope => ({
      classifications: ['internal'],
      objects: '*',
      export: { artifactId, revision, digest, format },
    })

    // Export without read cannot even be issued.
    const deniedGrant = await f.grants.handle(
      {
        v: 1,
        projectId: f.projectId,
        projectPath: f.projectPath,
        action: 'request',
        operations: ['artifact.export'],
        artifactScope: exportScopeOf('json-1', 'r1', jsonArtifact.digest, 'json'),
      },
      f.caller(),
    )
    expect(deniedGrant).toMatchObject({ ok: false, code: 'denied' })

    const jsonGrant = await f.issue(['artifact.read', 'artifact.export'], exportScopeOf('json-1', 'r1', jsonArtifact.digest, 'json'))
    const body = { action: 'export', artifactId: 'json-1', revision: 'r1', expectedDigest: jsonArtifact.digest, format: 'json' }
    // Mismatches are rejected without consuming the one export.
    expectDenied(await f.invoke(jsonGrant, { ...body, revision: 'r2' }))
    expectDenied(await f.invoke(jsonGrant, { ...body, expectedDigest: 'b'.repeat(64) }))
    expectDenied(await f.invoke(jsonGrant, { ...body, format: 'text' }))
    expectDenied(await f.invoke(jsonGrant, { ...body, artifactId: 'text-1' }))
    const exported = okValue(await f.invoke(jsonGrant, body))
    expect(exported).toEqual({
      projectId: 'project-a',
      artifactId: 'json-1',
      revision: 'r1',
      digest: jsonArtifact.digest,
      format: 'json',
      mediaType: 'application/json',
      content: canonicalJson({ title: 'Report', body: 'héllo', list: [1, 2] }),
    })
    expect(Buffer.from(exported.content, 'utf8')).toEqual(Buffer.from('{"body":"héllo","list":[1,2],"title":"Report"}', 'utf8'))
    expect(sha(exported.content)).toBe(jsonArtifact.digest)
    // Single use: replaying with the same grant is denied.
    expectDenied(await f.invoke(jsonGrant, body))

    // Text format returns the raw string reading copy and JSON keeps exact escaping.
    const textGrant = await f.issue(['artifact.read', 'artifact.export'], exportScopeOf('text-1', 'r1', text.digest, 'text'))
    const textBody = { action: 'export', artifactId: 'text-1', revision: 'r1', expectedDigest: text.digest, format: 'text' }
    const textExport = okValue(await f.invoke(textGrant, textBody))
    expect(textExport.format).toBe('text')
    expect(textExport.mediaType).toBe('text/plain')
    expect(textExport.content).toBe('line one\nline two')
    expect(Buffer.from(textExport.content, 'utf8').toString('hex')).toBe(Buffer.from('line one\nline two', 'utf8').toString('hex'))
    expectDenied(await f.invoke(textGrant, textBody))
    const jsonOfText = await f.issue(['artifact.read', 'artifact.export'], exportScopeOf('text-1', 'r1', text.digest, 'json'))
    expect(okValue(await f.invoke(jsonOfText, { ...textBody, format: 'json' })).content).toBe(JSON.stringify('line one\nline two'))

    // A corrupted row is reported as integrity, never as a valid read or export.
    const [corruptArtifact] = seed(f, [{ artifactId: 'corrupt-1', revision: 'r1', content: { title: 'Original' } }])
    const corruptGrant = await f.issue(['artifact.read', 'artifact.export'], exportScopeOf('corrupt-1', 'r1', corruptArtifact.digest, 'json'))
    const reader = await f.issue(['artifact.read'], readScope())
    const db = new DatabaseSync(f.dbPath)
    try {
      db.prepare('UPDATE artifact_revisions SET content_json=? WHERE artifact_id=? AND revision=?').run('{"title":"Tampered"}', 'corrupt-1', 'r1')
    } finally {
      db.close()
    }
    expectError(await f.invoke(reader, { action: 'get', artifactId: 'corrupt-1', revision: 'r1' }), 'integrity')
    expectError(await f.invoke(reader, { action: 'verify', artifactId: 'corrupt-1', revision: 'r1' }), 'integrity')
    expectError(await f.invoke(corruptGrant, { action: 'export', artifactId: 'corrupt-1', revision: 'r1', expectedDigest: corruptArtifact.digest, format: 'json' }), 'integrity')
  })

  it('filters by classification and object scope before paginating with single-use bound expiring cursors', async () => {
    const f = setup()
    const items = Array.from({ length: 55 }, (_, index) => ({
      artifactId: `page-${String(index).padStart(3, '0')}`,
      revision: 'r1',
      content: { index },
    }))
    const seeded = seed(f, [...items, ...Array.from({ length: 3 }, (_, index) => ({ artifactId: `secret-${index}`, revision: 'r1', content: { secret: index }, classification: 'secret' }))])
    seed(f, [{ projectId: 'project-b', artifactId: 'other-1', revision: 'r1', content: { other: true } }])

    const grantId = await f.issue(['artifact.read'], readScope())
    const first = okValue<{ items: Array<{ artifactId: string }>; cursor?: string }>(await f.invoke(grantId, { action: 'list' }))
    expect(first.items).toHaveLength(50)
    expect(first.items.every((item) => item.artifactId.startsWith('page-'))).toBe(true)
    expect(first.cursor).toMatch(UUID)
    const second = okValue<{ items: Array<{ artifactId: string }>; cursor?: string }>(await f.invoke(grantId, { action: 'list', cursor: first.cursor }))
    expect(second.items).toHaveLength(5)
    expect(second.cursor).toBeUndefined()
    const all = [...first.items, ...second.items].map((item) => item.artifactId)
    expect(new Set(all).size).toBe(55)
    expect(all).toEqual([...all].sort())
    // Cursors are single-use.
    expectError(await f.invoke(grantId, { action: 'list', cursor: first.cursor }), 'stale')

    // A cursor is bound to the granting authorization: another grant cannot use it.
    const otherGrant = await f.issue(['artifact.read'], readScope())
    const bound = okValue<{ items: Array<{ artifactId: string }>; cursor?: string }>(await f.invoke(otherGrant, { action: 'list' }))
    expectDenied(await f.invoke(grantId, { action: 'list', cursor: bound.cursor }))
    // The failed cross-grant attempt leaves the original cursor intact.
    expect(okValue<{ items: unknown[] }>(await f.invoke(otherGrant, { action: 'list', cursor: bound.cursor })).items).toHaveLength(5)

    // Cursors expire after the short lease even when the grant is still alive.
    const fresh = okValue<{ items: unknown[]; cursor?: string }>(await f.invoke(grantId, { action: 'list' }))
    f.advance(61_000)
    expectError(await f.invoke(grantId, { action: 'list', cursor: fresh.cursor }), 'stale')

    // Any change to the visible snapshot invalidates an outstanding cursor.
    const snapshotPage = okValue<{ items: unknown[]; cursor?: string }>(await f.invoke(grantId, { action: 'list' }))
    seed(f, [{ artifactId: 'page-999', revision: 'r1', content: { index: 999 } }])
    expectError(await f.invoke(grantId, { action: 'list', cursor: snapshotPage.cursor }), 'stale')

    // Per-artifact filter still enforces classification scope.
    expect(okValue<{ items: Array<{ artifactId: string }> }>(await f.invoke(grantId, { action: 'list', artifactId: 'page-001' })).items.map((item) => item.artifactId)).toEqual(['page-001'])
    expectDenied(await f.invoke(grantId, { action: 'list', artifactId: 'secret-0' }))
    expectDenied(await f.invoke(grantId, { action: 'list', artifactId: 'other-1' }))

    // Object-limited grants paginate over the filtered subset only.
    const limited = await f.issue(['artifact.read'], readScope({ objects: [{ artifactId: 'page-002', revision: 'r1', digest: seeded[2].digest }] }))
    const limitedPage = okValue<{ items: Array<{ artifactId: string }>; cursor?: string }>(await f.invoke(limited, { action: 'list' }))
    expect(limitedPage.items.map((item) => item.artifactId)).toEqual(['page-002'])
    expect(limitedPage.cursor).toBeUndefined()
    expectDenied(await f.invoke(limited, { action: 'list', artifactId: 'page-003' }))
    expectDenied(await f.invoke(limited, { action: 'get', artifactId: 'page-003', revision: 'r1' }))

    const secretGrant = await f.issue(['artifact.read'], { classifications: ['secret'], objects: '*' })
    const secretPage = okValue<{ items: Array<{ artifactId: string }> }>(await f.invoke(secretGrant, { action: 'list' }))
    expect(secretPage.items.map((item) => item.artifactId)).toEqual(['secret-0', 'secret-1', 'secret-2'])
  })

  it('previews appends only with append scope, host-assigned ids and size limits', async () => {
    const f = setup()
    const [input] = seed(f, [
      { artifactId: 'input-1', revision: 'r1', content: { seed: 1 } },
      { artifactId: 'secret-input', revision: 'r1', content: { seed: 2 }, classification: 'secret' },
    ])
    seed(f, [{ projectId: 'project-b', artifactId: 'other-input', revision: 'r1', content: { seed: 3 } }])
    const draft = (overrides: Record<string, unknown> = {}) => ({
      artifactId: 'forged-id',
      revision: 'r1',
      content: { title: 'Report', body: 'hello' },
      source: 'manual',
      tool: 'workbench',
      environment: 'local',
      classification: 'internal',
      exportFormats: ['json'],
      inputs: null,
      ...overrides,
    })

    // Read-only grant cannot preview append and the host never stages a plan.
    const readOnly = await f.issue(['artifact.read'], readScope())
    expectDenied(await f.invoke(readOnly, { action: 'previewAppend', draft: draft() }))
    expect(f.calls.presented).toHaveLength(0)

    const appendGrant = await f.issue(['artifact.append'], readScope({ append: { kind: 'new' } }))
    expectDenied(await f.invoke(appendGrant, { action: 'previewAppend', draft: draft({ classification: 'secret' }) }))
    expectDenied(await f.invoke(appendGrant, { action: 'previewAppend', draft: draft({ classification: 'public' }) }))
    expect(f.calls.presented).toHaveLength(0)

    // Host assigns the new artifact id and reports the canonical content digest.
    const preview = okValue(await f.invoke(appendGrant, { action: 'previewAppend', draft: draft() }))
    expect(preview.planId).toMatch(UUID)
    expect(preview.digest).toBe(digestOf({ title: 'Report', body: 'hello' }))
    expect(preview.summary).toMatchObject({ revision: 'r1', classification: 'internal', source: 'manual' })
    expect(preview.summary.artifactId).not.toBe('forged-id')
    expect(preview.summary.artifactId).toMatch(UUID)
    expect(f.calls.presented).toHaveLength(1)
    const staged = f.calls.presented[0]
    expect(staged.caller.subject).toBe('alice')
    expect(staged.plan.planId).toBe(preview.planId)
    expect(staged.plan.target).toEqual({ kind: 'new', artifactId: preview.summary.artifactId })
    expect(staged.plan.author).toBe('alice')
    expect(staged.plan.projectId).toBe('project-a')
    expect(staged.preview.requestDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(staged.preview.baseline).toMatch(/^[0-9a-f]{64}$/)
    expect(staged.preview.planId).toBe(preview.planId)
    expect(staged.preview.digest).toBe(preview.digest)
    expect(staged.preview.summary).toEqual(preview.summary)
    // The staged copy is detached from host memory.
    staged.plan.draft.content = { title: 'tampered' }
    staged.preview.digest = 'f'.repeat(64)

    // Draft shape and limit enforcement.
    expectError(await f.invoke(appendGrant, { action: 'previewAppend', draft: draft({ content: 'x'.repeat(256 * 1024 + 1) }) }), 'too_large')
    expectError(
      await f.invoke(appendGrant, {
        action: 'previewAppend',
        draft: draft({ inputs: Array.from({ length: 3000 }, (_, index) => ({ artifactId: `in-${index}`, revision: 'r1', digest: 'a'.repeat(64) })) }),
      }),
      'too_large',
    )
    expectError(await f.invoke(appendGrant, { action: 'previewAppend', draft: { ...draft(), projectId: 'project-b' } }), 'invalid')
    expectError(await f.invoke(appendGrant, { action: 'previewAppend', draft: { ...draft(), author: 'mallory' } }), 'invalid')
    expectError(await f.invoke(appendGrant, { action: 'previewAppend', draft: draft({ classification: '' }) }), 'invalid')
    expect(f.calls.presented).toHaveLength(1)

    // Input references require read authority and stay inside project, classification and scope.
    const inputDraft = (refs: unknown[]) => draft({ content: { derived: true }, inputs: refs })
    const ref = (overrides: Record<string, unknown> = {}) => ({ artifactId: 'input-1', revision: 'r1', digest: input.digest, ...overrides })
    // Without read authority every existing input reference is denied.
    expectDenied(await f.invoke(appendGrant, { action: 'previewAppend', draft: inputDraft([ref()]) }))
    const inputGrant = await f.issue(['artifact.read', 'artifact.append'], readScope({ append: { kind: 'new' } }))
    expectError(await f.invoke(inputGrant, { action: 'previewAppend', draft: inputDraft([ref({ artifactId: 'other-input' })]) }), 'denied')
    expectError(await f.invoke(inputGrant, { action: 'previewAppend', draft: inputDraft([ref({ projectId: 'project-b' })]) }), 'denied')
    expectError(await f.invoke(inputGrant, { action: 'previewAppend', draft: inputDraft([ref({ artifactId: 'secret-input' })]) }), 'denied')
    expectError(await f.invoke(inputGrant, { action: 'previewAppend', draft: inputDraft([ref({ digest: 'b'.repeat(64) })]) }), 'conflict')
    expectError(await f.invoke(inputGrant, { action: 'previewAppend', draft: inputDraft([ref({ revision: 'r9' })]) }), 'denied')
    const validInput = okValue(await f.invoke(inputGrant, { action: 'previewAppend', draft: inputDraft([ref()]) }))
    expect(validInput.summary.artifactId).toMatch(UUID)

    // Append-only grants cannot read existing content and cannot request existing targets.
    expectDenied(await f.invoke(appendGrant, { action: 'list' }))
    expectDenied(await f.invoke(appendGrant, { action: 'get', artifactId: 'input-1', revision: 'r1' }))
    const existingWithoutRead = await f.grants.handle(
      {
        v: 1,
        projectId: f.projectId,
        projectPath: f.projectPath,
        action: 'request',
        operations: ['artifact.append'],
        artifactScope: { classifications: ['internal'], objects: '*', append: { kind: 'existing', artifactId: 'input-1', revision: 'r1', digest: input.digest } },
      },
      f.caller(),
    )
    expect(existingWithoutRead).toMatchObject({ ok: false, code: 'denied' })
  })

  it('requires host confirmation bound to project, plan and op, allows one replay and reports conflict on variation', async () => {
    const f = setup()
    seed(f, [{ artifactId: 'input-1', revision: 'r1', content: { seed: 1 } }])
    const grantId = await f.issue(['artifact.read', 'artifact.append'], readScope({ append: { kind: 'new' } }))
    const draft = (content: unknown) => ({
      artifactId: 'claim-1',
      revision: 'r1',
      content,
      source: 'manual',
      tool: 'workbench',
      environment: 'local',
      classification: 'internal',
    })

    // Failed confirmation consumes the one-shot plan and cannot be replayed.
    const plan1 = okValue(await f.invoke(grantId, { action: 'previewAppend', draft: draft({ step: 1 }) }))
    f.hooks.confirmation = false
    expectDenied(await f.invoke(grantId, { action: 'append', planId: plan1.planId, opId: 'op-1' }))
    expect(f.calls.confirmations).toHaveLength(1)
    const confirmation = f.calls.confirmations[0]
    const stagedPlan1 = f.calls.presented.find((item) => item.plan.planId === plan1.planId)
    expect(stagedPlan1).toBeDefined()
    expect(confirmation).toMatchObject({
      projectId: 'project-a',
      opId: 'op-1',
      planId: plan1.planId,
      requestDigest: stagedPlan1?.preview.requestDigest,
      baseline: stagedPlan1?.preview.baseline,
      digest: plan1.digest,
      summary: plan1.summary,
    })
    expect(confirmation.requestDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(confirmation.baseline).toMatch(/^[0-9a-f]{64}$/)
    f.hooks.confirmation = true
    expectError(await f.invoke(grantId, { action: 'append', planId: plan1.planId, opId: 'op-1' }), 'stale')
    expectError(await f.invoke(grantId, { action: 'append', planId: plan1.planId, opId: 'op-2' }), 'stale')
    expect(f.calls.confirmations).toHaveLength(1)

    // The native confirmation must match the exact opId of the append request.
    const plan2 = okValue(await f.invoke(grantId, { action: 'previewAppend', draft: draft({ step: 2 }) }))
    f.hooks.confirmationOpId = 'op-expected'
    expectDenied(await f.invoke(grantId, { action: 'append', planId: plan2.planId, opId: 'op-other' }))
    expect(f.calls.confirmations.at(-1)?.opId).toBe('op-other')

    const plan3 = okValue(await f.invoke(grantId, { action: 'previewAppend', draft: draft({ step: 3 }) }))
    const receipt = okValue(await f.invoke(grantId, { action: 'append', planId: plan3.planId, opId: 'op-expected' }))
    expect(receipt.artifactId).toBe(plan3.summary.artifactId)
    expect(receipt.artifactId).not.toBe('claim-1')
    expect(receipt.artifactId).toMatch(UUID)
    expect(receipt.revision).toBe('r1')
    expect(receipt.digest).toBe(digestOf({ step: 3 }))
    expect(receipt.createdAt).toBeTypeOf('string')

    // Same planId and opId replay is idempotent and creates no extra revision.
    expect(okValue(await f.invoke(grantId, { action: 'append', planId: plan3.planId, opId: 'op-expected' }))).toEqual(receipt)
    expectError(await f.invoke(grantId, { action: 'append', planId: plan3.planId, opId: 'op-other' }), 'conflict')
    const status = okValue(await f.invoke(grantId, { action: 'appendStatus', opId: 'op-expected' }))
    expect(status).toEqual(receipt)

    // Reusing an opId for a different request is a conflict, never a second write.
    const plan4 = okValue(await f.invoke(grantId, { action: 'previewAppend', draft: draft({ step: 4 }) }))
    expectError(await f.invoke(grantId, { action: 'append', planId: plan4.planId, opId: 'op-expected' }), 'conflict')
    const plan5 = okValue(await f.invoke(grantId, { action: 'previewAppend', draft: draft({ step: 5 }) }))
    f.hooks.confirmationOpId = 'op-5'
    const second = okValue(await f.invoke(grantId, { action: 'append', planId: plan5.planId, opId: 'op-5' }))
    expect(second.artifactId).not.toBe(receipt.artifactId)

    // appendStatus only returns the caller's own receipt within scope.
    const bobGrant = await f.issue(['artifact.read', 'artifact.append'], readScope({ append: { kind: 'new' } }), f.caller({ windowId: 'window-b', subject: 'bob' }))
    expectDenied(await f.invoke(bobGrant, { action: 'appendStatus', opId: 'op-expected' }, f.caller({ windowId: 'window-b', subject: 'bob' })))
    expectDenied(await f.invoke(grantId, { action: 'appendStatus', opId: 'unknown-op' }))
    expect(f.calls.confirmations.filter((item) => item.opId === 'op-expected').length).toBeGreaterThan(0)

    // Read grant sees host-injected authorship and the host assigned identity.
    const readGrant = await f.issue(['artifact.read'], readScope())
    const stored = okValue(await f.invoke(readGrant, { action: 'get', artifactId: receipt.artifactId, revision: 'r1' }))
    expect(stored.content).toEqual({ step: 3 })
    expect(stored.author).toBe('alice')
    expect(stored.projectId).toBe('project-a')
    expect(stored.createdAt).toBe(receipt.createdAt)
    const page = okValue<{ items: Array<{ artifactId: string }> }>(await f.invoke(readGrant, { action: 'list' }))
    expect(page.items.filter((item) => item.artifactId === receipt.artifactId)).toHaveLength(1)
    expect(page.items.filter((item) => item.artifactId === second.artifactId)).toHaveLength(1)

    // Appending to an existing object stays bound to its classification and baseline.
    const [base] = seed(f, [{ artifactId: 'existing-1', revision: 'r1', content: { version: 1 } }])
    const existingGrant = await f.issue(
      ['artifact.read', 'artifact.append'],
      readScope({
        objects: [{ artifactId: 'existing-1', revision: 'r1', digest: base.digest }],
        append: { kind: 'existing', artifactId: 'existing-1', revision: 'r1', digest: base.digest },
      }),
    )
    const nextDraft = {
      ...draft({ version: 2 }),
      artifactId: 'existing-1',
      revision: 'r2',
    }
    expectDenied(await f.invoke(existingGrant, { action: 'previewAppend', draft: { ...nextDraft, classification: 'secret' } }))
    const existingPreview = okValue(await f.invoke(existingGrant, { action: 'previewAppend', draft: nextDraft }))
    expect(existingPreview.summary).toMatchObject({ artifactId: 'existing-1', revision: 'r2', classification: 'internal' })
    f.hooks.confirmationOpId = 'op-existing'
    const appended = okValue(await f.invoke(existingGrant, { action: 'append', planId: existingPreview.planId, opId: 'op-existing' }))
    expect(appended).toMatchObject({ artifactId: 'existing-1', revision: 'r2' })
    // The appended revision is outside the grant's object-limited read scope.
    expectDenied(await f.invoke(existingGrant, { action: 'get', artifactId: 'existing-1', revision: 'r2' }))
    expect(okValue(await f.invoke(readGrant, { action: 'get', artifactId: 'existing-1', revision: 'r2' })).content).toEqual({ version: 2 })
    // Re-adding an existing revision, with identical or different content, is never a new write.
    expectError(await f.invoke(existingGrant, { action: 'previewAppend', draft: { ...nextDraft, content: { version: 2 } } }), 'conflict')
    expectError(await f.invoke(existingGrant, { action: 'previewAppend', draft: { ...nextDraft, content: { version: 3 } } }), 'conflict')
  })

  it('rejects authorization changes before commit, mid-transaction and before the reply', async () => {
    const f = setup()
    const draft = (step: number) => ({
      artifactId: 'claim-1',
      revision: 'r1',
      content: { step },
      source: 'manual',
      tool: 'workbench',
      environment: 'local',
      classification: 'internal',
    })

    // Revocation, root change and window switch after preview all invalidate the plan grant.
    for (const change of ['revoke', 'root', 'switch'] as const) {
      const grantId = await f.issue(['artifact.read', 'artifact.append'], readScope({ append: { kind: 'new' } }))
      const plan = okValue(await f.invoke(grantId, { action: 'previewAppend', draft: draft(1) }))
      if (change === 'revoke') f.grants.revoke(grantId)
      if (change === 'root') f.state.canonicalRoot = join(f.root, 'moved')
      if (change === 'switch') f.grants.switchProject('window-a')
      expectDenied(await f.invoke(grantId, { action: 'append', planId: plan.planId, opId: `op-${change}` }))
      if (change === 'root') f.state.canonicalRoot = f.projectPath
    }

    // Authorization change between the committed work and the reply drops the value.
    const readGrant = await f.issue(['artifact.read'], readScope())
    const [seededArtifact] = seed(f, [{ artifactId: 'mid-1', revision: 'r1', content: { keep: true } }])
    f.hooks.onAudit = (event) => {
      if (event.code === 'ok') f.state.canonicalRoot = join(f.root, 'moved-reply')
    }
    expectDenied(await f.invoke(readGrant, { action: 'get', artifactId: 'mid-1', revision: 'r1' }))
    f.hooks.onAudit = undefined
    f.state.canonicalRoot = f.projectPath
    // The grant was revoked by the failed re-check; a fresh grant reads again.
    expectDenied(await f.invoke(readGrant, { action: 'get', artifactId: 'mid-1', revision: 'r1' }))
    const reopened = await f.issue(['artifact.read'], readScope())
    expect(okValue(await f.invoke(reopened, { action: 'get', artifactId: 'mid-1', revision: 'r1' })).digest).toBe(seededArtifact.digest)

    // A grant change injected during the write transaction rolls the insert back.
    const writeGrant = await f.issue(['artifact.read', 'artifact.append'], readScope({ append: { kind: 'new' } }))
    const plan = okValue(await f.invoke(writeGrant, { action: 'previewAppend', draft: draft(9) }))
    const authorCount = f.calls.author
    f.hooks.onAuthor = (count) => {
      if (count === authorCount + 2) f.state.generation += 1
    }
    expectDenied(await f.invoke(writeGrant, { action: 'append', planId: plan.planId, opId: 'op-rollback' }))
    f.hooks.onAuthor = undefined
    f.state.generation -= 1
    const reader = await f.issue(['artifact.read'], readScope())
    const page = okValue<{ items: Array<{ artifactId: string }> }>(await f.invoke(reader, { action: 'list' }))
    expect(page.items.map((item) => item.artifactId)).toEqual(['mid-1'])
    expectDenied(await f.invoke(writeGrant, { action: 'appendStatus', opId: 'op-rollback' }))
  })

  it('keeps history readable after restart with fresh grants and byte-identical exports', async () => {
    const f = setup()
    const grantId = await f.issue(['artifact.read', 'artifact.append'], readScope({ append: { kind: 'new' } }))
    const preview = okValue(
      await f.invoke(grantId, {
        action: 'previewAppend',
        draft: {
          artifactId: 'claim-1',
          revision: 'r1',
          content: { title: 'Keep', body: 'history', nested: [1, 2] },
          source: 'manual',
          tool: 'workbench',
          environment: 'local',
          classification: 'internal',
          exportFormats: ['json', 'text'],
        },
      }),
    )
    const receipt = okValue(await f.invoke(grantId, { action: 'append', planId: preview.planId, opId: 'op-keep' }))
    const exportGrant = await f.issue(
      ['artifact.read', 'artifact.export'],
      readScope({
        export: { artifactId: receipt.artifactId, revision: 'r1', digest: receipt.digest, format: 'json' },
      }),
    )
    const before = okValue(await f.invoke(exportGrant, { action: 'export', artifactId: receipt.artifactId, revision: 'r1', expectedDigest: receipt.digest, format: 'json' }))

    // Close the host and grants: the artifact database survives and only the grant is lost.
    f.host.close()
    f.grants.close()
    const restarted = setup({ root: f.root, projectId: 'project-a', projectPath: f.projectPath, session: 'session-2', instanceId: 'instance-1', generation: 2 })
    expect(restarted.dbPath).toBe(f.dbPath)

    // Old tickets are rejected by the restarted host.
    expectDenied(await restarted.invoke(grantId, { action: 'list' }))

    const readGrant = await restarted.issue(['artifact.read'], readScope())
    const page = okValue<{ items: Array<{ artifactId: string }> }>(await restarted.invoke(readGrant, { action: 'list' }))
    expect(page.items.map((item) => item.artifactId)).toEqual([receipt.artifactId])
    const stored = okValue(await restarted.invoke(readGrant, { action: 'get', artifactId: receipt.artifactId, revision: 'r1' }))
    expect(stored.content).toEqual({ title: 'Keep', body: 'history', nested: [1, 2] })
    expect(stored.author).toBe('alice')
    expect(stored.digest).toBe(receipt.digest)
    expect(okValue(await restarted.invoke(readGrant, { action: 'verify', artifactId: receipt.artifactId, revision: 'r1' })).valid).toBe(true)

    const newExportGrant = await restarted.issue(
      ['artifact.read', 'artifact.export'],
      readScope({
        export: { artifactId: receipt.artifactId, revision: 'r1', digest: receipt.digest, format: 'json' },
      }),
    )
    const after = okValue(await restarted.invoke(newExportGrant, { action: 'export', artifactId: receipt.artifactId, revision: 'r1', expectedDigest: receipt.digest, format: 'json' }))
    expect(after).toEqual(before)
    expect(Buffer.from(after.content, 'utf8')).toEqual(Buffer.from(before.content, 'utf8'))
    expect(sha(after.content)).toBe(receipt.digest)

    const textGrant = await restarted.issue(
      ['artifact.read', 'artifact.export'],
      readScope({
        classifications: ['internal'],
        export: { artifactId: receipt.artifactId, revision: 'r1', digest: receipt.digest, format: 'text' },
      }),
    )
    const text = okValue(await restarted.invoke(textGrant, { action: 'export', artifactId: receipt.artifactId, revision: 'r1', expectedDigest: receipt.digest, format: 'text' }))
    expect(text.mediaType).toBe('text/plain')
    const kept = { title: 'Keep', body: 'history', nested: [1, 2] }
    expect(text.content).toBe(JSON.stringify(JSON.parse(canonicalJson(kept)), null, 2))
  })

  it('isolates artifacts by project instance while keeping P6 store access and legacy-row denial', async () => {
    const f = setup({ instanceId: 'instance-1', generation: 1 })
    const [legacy] = seedUnmapped(f, [{ artifactId: 'legacy-1', revision: 'r1', content: { legacy: true } }])

    // P6 no-instance store access sees legacy rows created directly without an instance mapping.
    const p6Legacy = withStore(f, (store) => ({
      listed: store.list({ projectId: 'project-a' }).map((item) => item.artifactId),
      digest: store.get({ projectId: 'project-a', artifactId: 'legacy-1', revision: 'r1' }).digest,
    }))
    expect(p6Legacy.listed).toEqual(['legacy-1'])
    expect(p6Legacy.digest).toBe(legacy.digest)

    // A legacy row without an instance mapping is invisible and denied through G2.
    const legacyGrant = await f.issue(['artifact.read'], readScope())
    expect(okValue<{ items: Array<{ artifactId: string }> }>(await f.invoke(legacyGrant, { action: 'list' })).items).toEqual([])
    expectDenied(await f.invoke(legacyGrant, { action: 'get', artifactId: 'legacy-1', revision: 'r1' }))
    expectDenied(await f.invoke(legacyGrant, { action: 'verify', artifactId: 'legacy-1', revision: 'r1' }))
    expectDenied(await f.invoke(legacyGrant, { action: 'export', artifactId: 'legacy-1', revision: 'r1', expectedDigest: legacy.digest, format: 'json' }))

    // Creating an artifact through G2 on instance-1 makes it visible only to that instance.
    const appendGrant = await f.issue(['artifact.read', 'artifact.append'], readScope({ append: { kind: 'new' } }))
    const preview = okValue(
      await f.invoke(appendGrant, {
        action: 'previewAppend',
        draft: {
          artifactId: 'claim-1',
          revision: 'r1',
          content: { title: 'Instance one' },
          source: 'manual',
          tool: 'workbench',
          environment: 'local',
          classification: 'internal',
          exportFormats: ['json'],
        },
      }),
    )
    const receipt = okValue(await f.invoke(appendGrant, { action: 'append', planId: preview.planId, opId: 'op-instance-1' }))
    const originalRead = await f.issue(['artifact.read'], readScope())
    expect(okValue<{ items: Array<{ artifactId: string }> }>(await f.invoke(originalRead, { action: 'list' })).items.map((item) => item.artifactId)).toEqual([receipt.artifactId])
    expect(okValue(await f.invoke(originalRead, { action: 'get', artifactId: receipt.artifactId, revision: 'r1' })).content).toEqual({ title: 'Instance one' })
    expect(okValue(await f.invoke(originalRead, { action: 'verify', artifactId: receipt.artifactId, revision: 'r1' })).valid).toBe(true)
    expect(okValue(await f.invoke(appendGrant, { action: 'appendStatus', opId: 'op-instance-1' }))).toEqual(receipt)

    // P6 store access still sees both the legacy and G2-created artifacts after the P6/G2 paths.
    const p6After = withStore(f, (store) => ({
      listed: store.list({ projectId: 'project-a' }).map((item) => item.artifactId),
      legacy: store.get({ projectId: 'project-a', artifactId: 'legacy-1', revision: 'r1' }).digest,
      created: store.get({ projectId: 'project-a', artifactId: receipt.artifactId, revision: 'r1' }).digest,
    }))
    expect(p6After.listed).toHaveLength(2)
    expect(p6After.listed).toEqual(expect.arrayContaining(['legacy-1', receipt.artifactId]))
    expect(p6After.legacy).toBe(legacy.digest)
    expect(p6After.created).toBe(receipt.digest)

    // A replacement instance for the same project id/path cannot access the old instance's artifacts.
    f.host.close()
    f.grants.close()
    const second = setup({ root: f.root, projectId: f.projectId, projectPath: f.projectPath, session: 'session-2', instanceId: 'instance-2', generation: 2 })
    expect(second.dbPath).toBe(f.dbPath)
    const secondRead = await second.issue(['artifact.read'], readScope())
    expect(okValue<{ items: Array<{ artifactId: string }> }>(await second.invoke(secondRead, { action: 'list' })).items).toEqual([])
    expectDenied(await second.invoke(secondRead, { action: 'get', artifactId: receipt.artifactId, revision: 'r1' }))
    expectDenied(await second.invoke(secondRead, { action: 'verify', artifactId: receipt.artifactId, revision: 'r1' }))
    const secondExport = await second.issue(
      ['artifact.read', 'artifact.export'],
      readScope({ export: { artifactId: receipt.artifactId, revision: 'r1', digest: receipt.digest, format: 'json' } }),
    )
    expectDenied(await second.invoke(secondExport, { action: 'export', artifactId: receipt.artifactId, revision: 'r1', expectedDigest: receipt.digest, format: 'json' }))
    const secondExisting = await second.issue(
      ['artifact.read', 'artifact.append'],
      readScope({
        objects: [{ artifactId: receipt.artifactId, revision: 'r1', digest: receipt.digest }],
        append: { kind: 'existing', artifactId: receipt.artifactId, revision: 'r1', digest: receipt.digest },
      }),
    )
    expectDenied(
      await second.invoke(secondExisting, {
        action: 'previewAppend',
        draft: {
          artifactId: receipt.artifactId,
          revision: 'r2',
          content: { next: true },
          source: 'manual',
          tool: 'workbench',
          environment: 'local',
          classification: 'internal',
        },
      }),
    )
    expectDenied(await second.invoke(secondExisting, { action: 'appendStatus', opId: 'op-instance-1' }))

    // A fresh session with the original instance id still sees and operates on its old artifacts.
    second.host.close()
    second.grants.close()
    const fresh = setup({ root: f.root, projectId: f.projectId, projectPath: f.projectPath, session: 'session-3', instanceId: 'instance-1', generation: 3 })
    const freshRead = await fresh.issue(['artifact.read'], readScope())
    expect(okValue<{ items: Array<{ artifactId: string }> }>(await fresh.invoke(freshRead, { action: 'list' })).items.map((item) => item.artifactId)).toEqual([receipt.artifactId])
    expect(okValue(await fresh.invoke(freshRead, { action: 'get', artifactId: receipt.artifactId, revision: 'r1' })).content).toEqual({ title: 'Instance one' })
    expect(okValue(await fresh.invoke(freshRead, { action: 'verify', artifactId: receipt.artifactId, revision: 'r1' })).valid).toBe(true)
    const freshStatus = await fresh.issue(['artifact.append'], readScope({ append: { kind: 'new' } }))
    expect(okValue(await fresh.invoke(freshStatus, { action: 'appendStatus', opId: 'op-instance-1' }))).toEqual(receipt)
    const freshExport = await fresh.issue(
      ['artifact.read', 'artifact.export'],
      readScope({ export: { artifactId: receipt.artifactId, revision: 'r1', digest: receipt.digest, format: 'json' } }),
    )
    const exported = okValue(await fresh.invoke(freshExport, { action: 'export', artifactId: receipt.artifactId, revision: 'r1', expectedDigest: receipt.digest, format: 'json' }))
    expect(exported.content).toBe(canonicalJson({ title: 'Instance one' }))
    expect(exported.digest).toBe(receipt.digest)
  })

  it('projects G2 verify signoffs to validity only while preserving P6 signoff details', async () => {
    const f = setup()
    const [artifact] = seed(f, [{ artifactId: 'signed-1', revision: 'r1', content: { title: 'Signed' } }])
    withStore(f, (store) => {
      store.signoff({ projectId: f.projectId, artifactId: 'signed-1', revision: 'r1', signer: 'alice', statement: 'approved' })
      store.signoff({ projectId: f.projectId, artifactId: 'signed-1', revision: 'r1', signer: 'bob', statement: 'reviewed' })
    })
    const grantId = await f.issue(['artifact.read'], readScope())
    const verification = okValue<Record<string, any>>(await f.invoke(grantId, { action: 'verify', artifactId: 'signed-1', revision: 'r1' }))
    expect(verification.valid).toBe(true)
    expect(verification.storedDigest).toBe(artifact.digest)
    expect(verification.computedDigest).toBe(artifact.digest)
    expect(verification.signoffs).toEqual([{ valid: true }, { valid: true }])
    for (const signoff of verification.signoffs) {
      expect(Object.keys(signoff)).toEqual(['valid'])
      for (const field of ['signer', 'signedAt', 'statement', 'digest', 'artifactId', 'revision']) {
        expect(signoff).not.toHaveProperty(field)
      }
    }

    const legacy = withStore(f, (store) => store.verify({ projectId: f.projectId, artifactId: 'signed-1', revision: 'r1' }))
    expect(legacy.valid).toBe(true)
    expect(legacy.signoffs).toHaveLength(2)
    expect(legacy.signoffs[0]).toMatchObject({
      artifactId: 'signed-1',
      revision: 'r1',
      digest: artifact.digest,
      signer: 'alice',
      statement: 'approved',
      valid: true,
    })
    expect(legacy.signoffs[0].signedAt).toBeTypeOf('string')
    expect(legacy.signoffs[1].signer).toBe('bob')
  })

  it('returns too_large when a stored G2 get or export response exceeds 16 MiB', async () => {
    const f = setup()
    const contentJson = `{"blob":"${'x'.repeat(17 * 1024 * 1024)}"}`
    const digest = sha(contentJson)
    const createdAt = new Date(f.clock).toISOString()
    const db = new DatabaseSync(f.dbPath)
    try {
      db.prepare('INSERT INTO artifacts(artifact_id, project_id, created_at) VALUES(?, ?, ?)').run('huge-1', f.projectId, createdAt)
      db.prepare(`
        INSERT INTO artifact_revisions
        (artifact_id, revision, digest, content_json, export_formats, source, author, tool, environment, inputs_json, classification, created_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run('huge-1', 'r1', digest, contentJson, '["json"]', 'manual', 'alice', 'workbench', 'local', 'null', 'internal', createdAt)
      db.prepare('INSERT INTO artifact_project_instances(project_id, instance_id, artifact_id) VALUES(?, ?, ?)')
        .run(f.projectId, f.state.instanceId, 'huge-1')
    } finally {
      db.close()
    }
    f.state.maxBytes = 20 * 1024 * 1024

    const readGrant = await f.issue(['artifact.read'], readScope())
    expectError(await f.invoke(readGrant, { action: 'get', artifactId: 'huge-1', revision: 'r1' }), 'too_large')

    const exportGrant = await f.issue(
      ['artifact.read', 'artifact.export'],
      readScope({ export: { artifactId: 'huge-1', revision: 'r1', digest, format: 'json' } }),
    )
    expectError(await f.invoke(exportGrant, { action: 'export', artifactId: 'huge-1', revision: 'r1', expectedDigest: digest, format: 'json' }), 'too_large')
  }, 30_000)
})
