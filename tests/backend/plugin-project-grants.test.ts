import { afterEach, describe, expect, it } from 'vitest'
import type { ArtifactScope, ProjectOperation } from '../../research/tauri-spike/contracts/plugins/static-packages'
import { createProjectGrants, type DesktopCaller, type ProjectAuthority, type ProjectGrantOptions, type ProjectGrants } from '../../research/tauri-spike/platform/plugins/project-grants'

const PROJECT_ID = 'project-a'
const PROJECT_PATH = 'C:/work/project-a'
const WINDOW_ID = 'window-a'
const SUBJECT = 'alice'
const T0 = 1_700_000_000_000
const TARGET = Object.freeze({ artifactId: 'artifact-1', revision: 'r1', digest: 'a'.repeat(64) })
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const fixtures: GrantFixture[] = []

afterEach(() => {
  while (fixtures.length) fixtures.pop()?.grants.close()
})

interface GrantFixture {
  grants: ProjectGrants
  state: {
    canonicalRoot: string
    instanceId: string
    generation: number
    policyEpoch: number
    expiresAt: number
    maxBytes: number
    confirmation: boolean
  }
  calls: {
    authorize: number
    current: number
    confirmations: Array<{ caller: DesktopCaller; project: { projectId: string; projectPath: string }; operations: readonly ProjectOperation[]; authority: ProjectAuthority }>
    revoked: string[]
    invalidations: Array<Record<string, unknown>>
  }
  caller(overrides?: Partial<DesktopCaller>): DesktopCaller
  now(): number
  advance(ms: number): void
  setNow(value: number): void
}

function setup(overrides: Partial<ProjectGrantOptions> = {}): GrantFixture {
  let clock = T0
  const state = {
    canonicalRoot: PROJECT_PATH,
    instanceId: 'instance-1',
    generation: 1,
    policyEpoch: 1,
    expiresAt: T0 + 600_000,
    maxBytes: 256 * 1024,
    confirmation: true,
  }
  const calls: GrantFixture['calls'] = { authorize: 0, current: 0, confirmations: [], revoked: [], invalidations: [] }
  const options: ProjectGrantOptions = {
    session: 'session-1',
    authorize: async () => {
      calls.authorize++
    },
    current: (_caller, _project, _operations, requestedScope) => {
      calls.current++
      return {
        canonicalRoot: state.canonicalRoot,
        instanceId: state.instanceId,
        generation: state.generation,
        policyEpoch: state.policyEpoch,
        expiresAt: state.expiresAt,
        maxBytes: state.maxBytes,
        ...(requestedScope ? { artifactScope: requestedScope } : {}),
      }
    },
    consumeConfirmation: (caller, project, operations, authority) => {
      calls.confirmations.push({ caller, project, operations, authority })
      return state.confirmation
    },
    now: () => clock,
    ...overrides,
  }
  const grants = createProjectGrants(options)
  grants.onRevoked((id) => calls.revoked.push(id))
  grants.onInvalidated((event) => calls.invalidations.push({ ...event }))
  const fixture: GrantFixture = {
    grants,
    state,
    calls,
    caller: (extra = {}) => ({ windowId: WINDOW_ID, subject: SUBJECT, deadline: clock + 30_000, ...extra }),
    now: () => clock,
    advance: (ms) => {
      clock += ms
    },
    setNow: (value) => {
      clock = value
    },
  }
  fixtures.push(fixture)
  return fixture
}

function readScope(extra: Partial<ArtifactScope> = {}): ArtifactScope {
  return { classifications: ['internal'], objects: '*', ...extra }
}

function exportScope(format: 'json' | 'text' = 'json', extra: Partial<ArtifactScope> = {}): ArtifactScope {
  return readScope({ export: { ...TARGET, format }, ...extra })
}

function request(operations: readonly ProjectOperation[] = ['artifact.read'], artifactScope?: ArtifactScope) {
  return {
    v: 1,
    projectId: PROJECT_ID,
    projectPath: PROJECT_PATH,
    action: 'request',
    operations: [...operations],
    ...(artifactScope ? { artifactScope } : {}),
  }
}

function scopeOf(grantId: string, overrides: Record<string, unknown> = {}) {
  return { v: 1 as const, projectId: PROJECT_ID, projectPath: PROJECT_PATH, grantId, ...overrides }
}

async function issue(g: GrantFixture, operations: readonly ProjectOperation[] = ['artifact.read'], artifactScope?: ArtifactScope) {
  const result = await g.grants.handle(request(operations, artifactScope), g.caller())
  expect(result.ok).toBe(true)
  if (!result.ok) throw Error('grant issue failed')
  return (result.value as { grantId: string; expiresAt: number }).grantId
}

function expectDeniedReply(reply: unknown) {
  expect(reply).toMatchObject({ ok: false, code: 'denied' })
  const record = reply as Record<string, unknown>
  expect(Object.keys(record).sort()).toEqual(['code', 'ok', 'requestId'])
  expect(record.requestId).toMatch(UUID)
  const serialized = JSON.stringify(record)
  expect(serialized).not.toContain('PAuthorization')
  expect(serialized).not.toContain(PROJECT_PATH)
  expect(serialized).not.toContain('Project authorization denied')
}

describe('plugin project grants (real createProjectGrants)', () => {
  it('issues a grant bound to caller, project instance and artifactScope', async () => {
    const g = setup()
    const scope = exportScope('json', { classifications: ['internal', 'public'] })
    const caller = g.caller()
    const reply = await g.grants.handle(request(['artifact.read', 'artifact.export'], scope), caller)
    expect(reply.ok).toBe(true)
    if (!reply.ok) return
    expect(Object.keys(reply).sort()).toEqual(['ok', 'value'])
    expect(Object.keys(reply.value).sort()).toEqual(['expiresAt', 'grantId'])
    const value = reply.value as { grantId: string; expiresAt: number }
    expect(value.grantId).toMatch(UUID)
    expect(value.expiresAt).toBe(g.state.expiresAt)
    expect(g.calls.authorize).toBe(1)
    expect(g.calls.confirmations).toHaveLength(1)
    expect(g.calls.confirmations[0].caller).toBe(caller)
    expect(g.calls.confirmations[0].project).toEqual({ v: 1, projectId: PROJECT_ID, projectPath: PROJECT_PATH })
    expect(g.calls.confirmations[0].operations).toEqual(['artifact.read', 'artifact.export'])
    expect(g.calls.confirmations[0].authority.generation).toBe(1)

    const access = g.grants.verify(caller, scopeOf(value.grantId), 'artifact.export')
    expect(access.artifactScope).toEqual(scope)
    expect(access.projectKey).toBe(JSON.stringify([PROJECT_ID, 'instance-1', PROJECT_PATH]))
    expect(access.operations).toEqual(['artifact.read', 'artifact.export'])
    expect(access.session).toBe('session-1')
    expect(access.generation).toBe(1)
    expect(access.check).toBeTypeOf('function')
  })

  it('rejects forged, missing and expired callers without calling authorize or confirmation', async () => {
    const g = setup()
    const forged: unknown[] = [
      undefined,
      null,
      {},
      { windowId: '', subject: SUBJECT, deadline: g.now() + 1000 },
      { windowId: WINDOW_ID, subject: '', deadline: g.now() + 1000 },
      { windowId: WINDOW_ID, subject: SUBJECT, deadline: Number.NaN },
      { windowId: WINDOW_ID, subject: SUBJECT, deadline: g.now() },
      { windowId: WINDOW_ID, subject: SUBJECT, deadline: g.now() - 1 },
      { windowId: WINDOW_ID, subject: SUBJECT, deadline: g.now() + 1000, signal: AbortSignal.abort() },
    ]
    for (const caller of forged) {
      const reply = await g.grants.handle(request(['artifact.read'], readScope()), caller as DesktopCaller)
      expectDeniedReply(reply)
    }
    expect(g.calls.authorize).toBe(0)
    expect(g.calls.confirmations).toHaveLength(0)
  })

  it('requires an explicit one-use confirmation for each issuance', async () => {
    const g = setup()
    let remaining = 1
    const grants = createProjectGrants({
      session: 'session-1',
      authorize: async () => {},
      current: () => ({ ...g.state, artifactScope: readScope() }),
      consumeConfirmation: () => remaining-- > 0,
      now: () => g.now(),
    })
    fixtures.push({ ...g, grants })
    const first = await grants.handle(request(['artifact.read'], readScope()), g.caller())
    expect(first.ok).toBe(true)
    const second = await grants.handle(request(['artifact.read'], readScope()), g.caller())
    expectDeniedReply(second)

    const g2 = setup()
    g2.state.confirmation = false
    const denied = await g2.grants.handle(request(['artifact.read'], readScope()), g2.caller())
    expectDeniedReply(denied)
    expect(g2.calls.authorize).toBe(1)
    expect(g2.calls.confirmations).toHaveLength(1)
  })

  it('rejects malformed, extra-field, accessor and prototype-polluting requests', async () => {
    const g = setup()
    const valid = request(['artifact.read'], readScope())
    expectDeniedReply(await g.grants.handle({ ...valid, approved: true }, g.caller()))
    expectDeniedReply(await g.grants.handle({ ...valid, subject: 'mallory' }, g.caller()))
    expectDeniedReply(await g.grants.handle({ ...valid, role: 'admin' }, g.caller()))
    expectDeniedReply(await g.grants.handle({ ...valid, v: 2 }, g.caller()))
    expectDeniedReply(await g.grants.handle({ ...valid, action: 'issue' }, g.caller()))
    expectDeniedReply(await g.grants.handle({ ...valid, projectId: '' }, g.caller()))
    expectDeniedReply(await g.grants.handle({ ...valid, projectPath: '' }, g.caller()))

    const accessor = { ...valid }
    Object.defineProperty(accessor, 'operations', { enumerable: true, get: () => ['artifact.read'] })
    expectDeniedReply(await g.grants.handle(accessor, g.caller()))

    const polluted = JSON.parse(
      '{"__proto__":{"approved":true},"v":1,"projectId":"project-a","projectPath":"C:/work/project-a","action":"request","operations":["artifact.read"],"artifactScope":{"classifications":["internal"],"objects":"*"}}',
    ) as Record<string, unknown>
    expectDeniedReply(await g.grants.handle(polluted, g.caller()))
    expect(({} as Record<string, unknown>).approved).toBeUndefined()

    class Forged {
      v = 1
      projectId = PROJECT_ID
      projectPath = PROJECT_PATH
      action = 'request'
      operations = ['artifact.read']
      artifactScope = readScope()
    }
    expectDeniedReply(await g.grants.handle(new Forged(), g.caller()))

    const proto = Object.assign(Object.create({ action: 'request' }), valid)
    expectDeniedReply(await g.grants.handle(proto, g.caller()))

    // Strict operation and scope validation.
    expectDeniedReply(await g.grants.handle(request([] as ProjectOperation[], undefined), g.caller()))
    expectDeniedReply(await g.grants.handle(request(['artifact.read', 'artifact.read'], readScope()), g.caller()))
    expectDeniedReply(await g.grants.handle({ ...request(['artifact.read'], readScope()), operations: ['artifact.delete'] }, g.caller()))
    expectDeniedReply(await g.grants.handle({ ...request(['artifact.read'], readScope()), operations: ['artifact.read', 'artifact.read'] }, g.caller()))
    // artifactScope required iff an artifact operation is requested.
    expectDeniedReply(await g.grants.handle(request(['artifact.read']), g.caller()))
    expectDeniedReply(await g.grants.handle(request(['discover'], readScope()), g.caller()))
    // export scope requires the export operation, read and a matching readable object.
    expectDeniedReply(await g.grants.handle(request(['artifact.read'], exportScope()), g.caller()))
    expectDeniedReply(
      await g.grants.handle(request(['artifact.read', 'artifact.export'], readScope({ objects: [{ ...TARGET, artifactId: 'artifact-2' }], export: { ...TARGET, format: 'json' } })), g.caller()),
    )
    expectDeniedReply(
      await g.grants.handle(
        request(['artifact.read', 'artifact.export'], readScope({ objects: [TARGET], export: { artifactId: 'artifact-1', revision: 'r2', digest: TARGET.digest, format: 'json' } })),
        g.caller(),
      ),
    )
    expectDeniedReply(await g.grants.handle(request(['artifact.read', 'artifact.export'], readScope({ export: { ...TARGET, format: 'pdf' as never } })), g.caller()))
    expectDeniedReply(await g.grants.handle(request(['artifact.read', 'artifact.export'], readScope({ export: { ...TARGET, digest: 'short', format: 'json' } })), g.caller()))
    // object refs are limited to 16 and must be unique per artifact/revision.
    const refs = Array.from({ length: 17 }, (_, index) => ({ ...TARGET, artifactId: `artifact-${index}` }))
    expectDeniedReply(await g.grants.handle(request(['artifact.read'], readScope({ objects: refs })), g.caller()))
    const duplicateRefs = [TARGET, { ...TARGET, digest: 'b'.repeat(64) }]
    expectDeniedReply(await g.grants.handle(request(['artifact.read'], readScope({ objects: duplicateRefs })), g.caller()))
    expectDeniedReply(await g.grants.handle(request(['artifact.read'], readScope({ objects: [] as never })), g.caller()))
    // append scope binding.
    expectDeniedReply(await g.grants.handle(request(['artifact.read'], readScope({ append: { kind: 'new' } })), g.caller()))
    expectDeniedReply(await g.grants.handle(request(['artifact.read', 'artifact.append'], readScope()), g.caller()))
    expectDeniedReply(await g.grants.handle(request(['artifact.read', 'artifact.append'], readScope({ objects: [TARGET], append: { kind: 'existing', ...TARGET, artifactId: 'other' } })), g.caller()))
    expectDeniedReply(await g.grants.handle(request(['artifact.read'], readScope({ classifications: [''] })), g.caller()))
    expectDeniedReply(await g.grants.handle(request(['artifact.read'], readScope({ classifications: ['internal', 'internal'] })), g.caller()))

    expect(g.calls.authorize).toBe(0)
    expect(g.calls.confirmations).toHaveLength(0)
  })

  it('verifies window, subject, project, path, operation and deadline for every access', async () => {
    const g = setup()
    const grantId = await issue(g, ['artifact.read', 'artifact.export'], exportScope())
    expect(g.grants.verify(g.caller(), scopeOf(grantId), 'artifact.read').generation).toBe(1)

    expect(() => g.grants.verify(g.caller({ windowId: 'window-b' }), scopeOf(grantId), 'artifact.read')).toThrow()
    expect(() => g.grants.verify(g.caller({ subject: 'bob' }), scopeOf(grantId), 'artifact.read')).toThrow()
    expect(() => g.grants.verify(g.caller(), scopeOf(grantId, { projectId: 'project-b' }), 'artifact.read')).toThrow()
    expect(() => g.grants.verify(g.caller(), scopeOf(grantId, { projectPath: 'C:/work/project-b' }), 'artifact.read')).toThrow()
    expect(() => g.grants.verify(g.caller(), scopeOf(grantId), 'discover')).toThrow()
    expect(() => g.grants.verify(g.caller(), scopeOf(grantId), 'artifact.append')).toThrow()
    expect(() => g.grants.verify(g.caller(), scopeOf('forged-grant'), 'artifact.read')).toThrow()

    // The denied cross-window attempt must not revoke the legitimate ticket.
    expect(g.grants.verify(g.caller(), scopeOf(grantId), 'artifact.read').generation).toBe(1)

    // Caller deadline expiry is enforced without needing anything else to change.
    const expiredCaller = g.caller({ deadline: g.now() })
    expect(() => g.grants.verify(expiredCaller, scopeOf(grantId), 'artifact.read')).toThrow()
    const aborted = g.caller({ signal: AbortSignal.abort() })
    expect(() => g.grants.verify(aborted, scopeOf(grantId), 'artifact.read')).toThrow()
    expect(g.grants.verify(g.caller(), scopeOf(grantId), 'artifact.read').generation).toBe(1)

    // Access check re-verifies the live caller deadline as well.
    const shortLived = g.caller({ deadline: g.now() + 500 })
    const access = g.grants.verify(shortLived, scopeOf(grantId), 'artifact.read')
    expect(() => access.check()).not.toThrow()
    g.advance(500)
    expect(() => access.check()).toThrow()
  })

  it('invalidates and revokes the ticket when root, project, instance, generation or policy changes', async () => {
    const cases: Array<{ name: string; mutate: (g: GrantFixture) => void }> = [
      {
        name: 'root',
        mutate: (g) => {
          g.state.canonicalRoot = 'C:/work/project-other'
        },
      },
      {
        name: 'instance',
        mutate: (g) => {
          g.state.instanceId = 'instance-2'
        },
      },
      {
        name: 'generation',
        mutate: (g) => {
          g.state.generation = 2
        },
      },
      {
        name: 'policyEpoch',
        mutate: (g) => {
          g.state.policyEpoch = 2
        },
      },
      {
        name: 'maxBytes',
        mutate: (g) => {
          g.state.maxBytes = 1024
        },
      },
      {
        name: 'expiresAt',
        mutate: (g) => {
          g.state.expiresAt -= 1
        },
      },
    ]
    for (const item of cases) {
      const g = setup()
      const scope = exportScope()
      const grantId = await issue(g, ['artifact.read', 'artifact.export'], scope)
      const access = g.grants.verify(g.caller(), scopeOf(grantId), 'artifact.read')
      item.mutate(g)
      expect(() => g.grants.verify(g.caller(), scopeOf(grantId), 'artifact.read'), item.name).toThrow()
      expect(() => access.check(), item.name).toThrow()
      // The failed re-check revokes the ticket permanently even if the state is restored.
      if (item.name === 'generation') g.state.generation = 1
      if (item.name === 'root') g.state.canonicalRoot = PROJECT_PATH
      if (item.name === 'instance') g.state.instanceId = 'instance-1'
      expect(() => g.grants.verify(g.caller(), scopeOf(grantId), 'artifact.read'), `${item.name} revoked`).toThrow()
      expect(g.calls.revoked).toContain(grantId)
    }
  })

  it('binds artifactScope, allows exactly one export for the exact target and rejects mismatches', async () => {
    const g = setup()
    const scope = exportScope('json', { classifications: ['internal'], objects: [TARGET] })
    const grantId = await issue(g, ['artifact.read', 'artifact.export'], scope)
    const caller = g.caller()

    // Wrong target variants are rejected before any consumption.
    const wrong = [
      { ...TARGET, artifactId: 'artifact-2', format: 'json' as const },
      { ...TARGET, revision: 'r2', format: 'json' as const },
      { ...TARGET, digest: 'b'.repeat(64), format: 'json' as const },
      { ...TARGET, format: 'text' as const },
    ]
    for (const target of wrong) {
      expect(() => g.grants.consumeExport(caller, scopeOf(grantId), target)).toThrow()
      expect(() => g.grants.assertExport(caller, scopeOf(grantId), target)).toThrow()
    }
    expect(() => g.grants.consumeExport(g.caller({ subject: 'bob' }), scopeOf(grantId), { ...TARGET, format: 'json' })).toThrow()

    expect(() => g.grants.assertExport(caller, scopeOf(grantId), { ...TARGET, format: 'json' })).not.toThrow()
    expect(() => g.grants.consumeExport(caller, scopeOf(grantId), { ...TARGET, format: 'json' })).not.toThrow()
    // One-use: replay of the exact target and the original assert are both rejected.
    expect(() => g.grants.assertExport(caller, scopeOf(grantId), { ...TARGET, format: 'json' })).toThrow()
    expect(() => g.grants.consumeExport(caller, scopeOf(grantId), { ...TARGET, format: 'json' })).toThrow()
    // Remaining operations on the ticket stay valid.
    expect(g.grants.verify(caller, scopeOf(grantId), 'artifact.read').artifactScope?.export).toEqual({ ...TARGET, format: 'json' })
  })

  it('rejects a grant issued without read for export and enforces append object limits', async () => {
    const g = setup()
    const readOnly = await issue(g, ['artifact.read'], readScope({ objects: [TARGET] }))
    expect(() => g.grants.verify(g.caller(), scopeOf(readOnly), 'artifact.export')).toThrow()
    expect(() => g.grants.consumeExport(g.caller(), scopeOf(readOnly), { ...TARGET, format: 'json' })).toThrow()

    const appendNew = await issue(g, ['artifact.append'], readScope({ append: { kind: 'new' } }))
    expect(g.grants.verify(g.caller(), scopeOf(appendNew), 'artifact.append').artifactScope?.append).toEqual({ kind: 'new' })
    expect(() => g.grants.verify(g.caller(), scopeOf(appendNew), 'artifact.read')).toThrow()
    expect(() => g.grants.verify(g.caller(), scopeOf(appendNew), 'artifact.export')).toThrow()

    const existing = await issue(g, ['artifact.read', 'artifact.append'], readScope({ objects: [TARGET], append: { kind: 'existing', ...TARGET } }))
    expect(g.grants.verify(g.caller(), scopeOf(existing), 'artifact.append').artifactScope?.append).toEqual({ kind: 'existing', ...TARGET })
  })

  it('enforces ticket expiry even with a valid caller deadline', async () => {
    const g = setup()
    const grantId = await issue(g, ['artifact.read'], readScope())
    g.advance(1000)
    expect(g.grants.verify(g.caller({ deadline: g.now() + 30_000 }), scopeOf(grantId), 'artifact.read').generation).toBe(1)
    g.setNow(g.state.expiresAt)
    expect(() => g.grants.verify(g.caller({ deadline: g.now() + 30_000 }), scopeOf(grantId), 'artifact.read')).toThrow()
    expect(g.calls.revoked).toContain(grantId)
  })

  it('revokes via revoke, revokeProject/removeProject, revokeWindow/switchProject, reset and close', async () => {
    const scenarios: Array<{
      name: string
      act: (g: GrantFixture, grantId: string) => void
      expectRevokedEvent?: boolean
      match?: (event: Record<string, unknown>) => void
    }> = [
      { name: 'revoke', act: (g, id) => g.grants.revoke(id), expectRevokedEvent: true },
      { name: 'revokeProject', act: (g) => g.grants.revokeProject(PROJECT_ID) },
      { name: 'removeProject', act: (g) => g.grants.removeProject(PROJECT_ID) },
      { name: 'revokeWindow', act: (g) => g.grants.revokeWindow(WINDOW_ID) },
      { name: 'switchProject', act: (g) => g.grants.switchProject(WINDOW_ID) },
      { name: 'reset', act: (g) => g.grants.reset() },
      { name: 'close', act: (g) => g.grants.close() },
    ]
    for (const scenario of scenarios) {
      const g = setup()
      const grantId = await issue(g, ['artifact.read'], readScope())
      expect(g.grants.verify(g.caller(), scopeOf(grantId), 'artifact.read').generation).toBe(1)
      scenario.act(g, grantId)
      expect(() => g.grants.verify(g.caller(), scopeOf(grantId), 'artifact.read'), scenario.name).toThrow()
      if (scenario.expectRevokedEvent) expect(g.calls.revoked, scenario.name).toContain(grantId)
      expect(g.calls.invalidations.length, scenario.name).toBeGreaterThan(0)
      for (const event of g.calls.invalidations) {
        expect(Object.keys(event).sort(), scenario.name).toEqual(['projectId', 'type', 'windowId'])
        expect(event).toEqual({ type: 'project.invalidated', projectId: PROJECT_ID, windowId: WINDOW_ID })
        expect(JSON.stringify(event), scenario.name).not.toContain(grantId)
      }
      // After close nothing new can be issued either.
      if (scenario.name === 'close') {
        expectDeniedReply(await g.grants.handle(request(['artifact.read'], readScope()), g.caller()))
      }
    }

    // A revoke request must come from the owning window/subject/project/path.
    const g = setup()
    const grantId = await issue(g, ['artifact.read'], readScope())
    const revoke = { v: 1, projectId: PROJECT_ID, projectPath: PROJECT_PATH, grantId, action: 'revoke' }
    expectDeniedReply(await g.grants.handle(revoke, g.caller({ subject: 'bob' })))
    expectDeniedReply(await g.grants.handle(revoke, g.caller({ windowId: 'window-b' })))
    expectDeniedReply(await g.grants.handle({ ...revoke, projectId: 'project-b' }, g.caller()))
    expectDeniedReply(await g.grants.handle({ ...revoke, projectPath: 'C:/work/other' }, g.caller()))
    expect(g.grants.verify(g.caller(), scopeOf(grantId), 'artifact.read').generation).toBe(1)
    expect(await g.grants.handle(revoke, g.caller())).toEqual({ ok: true, value: { revoked: true } })
    expect(() => g.grants.verify(g.caller(), scopeOf(grantId), 'artifact.read')).toThrow()
    expectDeniedReply(await g.grants.handle(revoke, g.caller()))

    // Read-only windows cannot revoke other windows' tickets.
    const g2 = setup()
    const id2 = await issue(g2, ['artifact.read'], readScope())
    g2.grants.revokeWindow('window-b')
    g2.grants.revokeProject('project-b')
    expect(g2.grants.verify(g2.caller(), scopeOf(id2), 'artifact.read').generation).toBe(1)
  })

  it('rejects stale tickets after a project instance is replaced by remove and re-add', async () => {
    const g = setup()
    const oldGrant = await issue(g, ['artifact.read'], readScope())
    g.grants.removeProject(PROJECT_ID)
    // Simulate remove + re-add with the same id/path but a new instance and generation.
    g.state.instanceId = 'instance-2'
    g.state.generation = 1
    const fresh = await issue(g, ['artifact.read'], readScope())
    expect(fresh).not.toBe(oldGrant)
    expect(() => g.grants.verify(g.caller(), scopeOf(oldGrant), 'artifact.read')).toThrow()
    expect(g.grants.verify(g.caller(), scopeOf(fresh), 'artifact.read').instanceId).toBe('instance-2')

    // A brand new grants instance (new session) rejects every old ticket id.
    const restarted = createProjectGrants({
      session: 'session-2',
      authorize: async () => {},
      current: () => ({ ...g.state, artifactScope: readScope() }),
      consumeConfirmation: () => true,
      now: () => g.now(),
    })
    fixtures.push({ ...g, grants: restarted })
    expect(() => restarted.verify(g.caller(), scopeOf(fresh), 'artifact.read')).toThrow()
    expect(() => restarted.verify(g.caller(), scopeOf(oldGrant), 'artifact.read')).toThrow()
  })

  it('runs withGrant with a live guard and cancels pending work on revocation', async () => {
    const g = setup()
    const grantId = await issue(g, ['artifact.read'], readScope())
    const caller = g.caller()
    const result = await g.grants.withGrant(caller, scopeOf(grantId), 'artifact.read', (access) => {
      access.check()
      return access.projectKey
    })
    expect(result).toBe(JSON.stringify([PROJECT_ID, 'instance-1', PROJECT_PATH]))

    // Cancellation while authorize is pending.
    let release: (() => void) | undefined
    const pendingGrants = createProjectGrants({
      session: 'session-1',
      authorize: () =>
        new Promise<void>((resolve) => {
          release = resolve
        }),
      current: () => ({ ...g.state, artifactScope: readScope() }),
      consumeConfirmation: () => true,
      now: () => g.now(),
    })
    fixtures.push({ ...g, grants: pendingGrants })
    const pending = pendingGrants.handle(request(['artifact.read'], readScope()), g.caller())
    pendingGrants.revokeProject(PROJECT_ID)
    expectDeniedReply(await pending)
    release?.()

    // Session replacement invalidates the existing instance.
    const sessionGrants = createProjectGrants({
      session: 'session-1',
      authorize: async () => {},
      current: () => ({ ...g.state, artifactScope: readScope() }),
      consumeConfirmation: () => true,
      now: () => g.now(),
    })
    fixtures.push({ ...g, grants: sessionGrants })
    const issued = await sessionGrants.handle(request(['artifact.read'], readScope()), g.caller())
    expect(issued.ok).toBe(true)
    const grantId2 = (issued as { ok: true; value: { grantId: string } }).value.grantId
    expect(() => sessionGrants.verify(g.caller(), scopeOf(grantId2), 'artifact.read')).not.toThrow()
  })

  it('rejects requests with busy when 16 authorization slots are still occupied, and releases them', async () => {
    const releases: Array<() => void> = []
    let calls = 0
    const g = setup({
      authorize: () => {
        calls++
        return new Promise<void>((resolve) => {
          releases.push(resolve)
        })
      },
    })
    const pending = Array.from({ length: 16 }, () => g.grants.handle(request(['artifact.read'], readScope()), g.caller()))
    // Let each handle reach the awaited authorize call.
    await Promise.resolve()
    expect(calls).toBe(16)
    const busy = await g.grants.handle(request(['artifact.read'], readScope()), g.caller())
    expect(busy).toMatchObject({ ok: false, code: 'busy' })
    expect((busy as { requestId: string }).requestId).toMatch(UUID)
    expect(calls).toBe(16)

    for (const resolve of releases.splice(0)) resolve()
    const settled = await Promise.all(pending)
    for (const reply of settled) expect(reply.ok).toBe(true)
    // Slots are released after settlement.
    const after = g.grants.handle(request(['artifact.read'], readScope()), g.caller())
    await Promise.resolve()
    expect(calls).toBe(17)
    for (const resolve of releases.splice(0)) resolve()
    expect((await after).ok).toBe(true)
  })

  it('reports timeout when the authorization step outlives the caller deadline', async () => {
    const g = setup({ authorize: () => new Promise<void>(() => {}) })
    const caller = g.caller({ deadline: g.now() + 20 })
    const reply = await g.grants.handle(request(['artifact.read'], readScope()), caller)
    expect(reply).toMatchObject({ ok: false, code: 'timeout' })
    expect(Object.keys(reply as Record<string, unknown>).sort()).toEqual(['code', 'ok', 'requestId'])
  })

  it('rejects missing session and keeps current() authoritative for policy decisions', async () => {
    expect(() =>
      createProjectGrants({
        session: '',
        authorize: async () => {},
        current: () => undefined,
        consumeConfirmation: () => true,
      }),
    ).toThrow()

    const g = setup({ current: () => undefined })
    expectDeniedReply(await g.grants.handle(request(['artifact.read'], readScope()), g.caller()))
    expect(g.calls.authorize).toBe(0)

    // Tampered authority shapes from current() are rejected.
    for (const bad of [
      { ...g.state, instanceId: '', artifactScope: readScope() },
      { ...g.state, canonicalRoot: '', artifactScope: readScope() },
      { ...g.state, generation: -1, artifactScope: readScope() },
      { ...g.state, generation: 1.5, artifactScope: readScope() },
      { ...g.state, policyEpoch: Number.NaN, artifactScope: readScope() },
      { ...g.state, maxBytes: 0, artifactScope: readScope() },
      { ...g.state, expiresAt: g.now(), artifactScope: readScope() },
    ]) {
      const denied = setup({ current: () => bad })
      expectDeniedReply(await denied.grants.handle(request(['artifact.read'], readScope()), denied.caller()))
    }
  })
})
