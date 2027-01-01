import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, onTestFinished } from 'vitest'
import type { PackageChange } from '../../research/tauri-spike/contracts/plugins/packages'
import type { ProjectOperation } from '../../research/tauri-spike/contracts/plugins/static-packages'
import { openStaticPackages, packageDigest } from '../../research/tauri-spike/platform/plugins/packages'
import { createProjectGrants, type DesktopCaller, type ProjectAuthority, type ProjectGrants } from '../../research/tauri-spike/platform/plugins/project-grants'
import { createStaticPackageHost, decodeStaticJson, type StaticPolicy } from '../../research/tauri-spike/platform/plugins/static-package-host'

const T = 1_800_000_000_000
type Approval = StaticPolicy['approvals'][number]
type LooseReply = { ok: true; value: unknown } | { ok: false; code: string; requestId: string }
type PreviewValue = {
  planId: string
  epoch: number
  digest?: string
  publisher?: string
  id?: string
  version?: string
  permissions?: string[]
  sourceId?: string
  repair: boolean
  expiresAt: number
  diff: { bound: string[]; removed: string[]; retained: string[] }
  locks: unknown[]
  degraded: unknown[]
}
type ApplyValue = { epoch: number; bound: string[]; removed: string[]; retained: string[] }
type ListValue = {
  epoch: number
  next?: string
  items: Array<{ handle: string; key: string; kind: string; digest: string; contributionId: string }>
}
type ActionValue = { kind: string; key: string; digest: string; epoch: number; text: string; auditId?: string }
type StatusValue = { state: string; epoch?: number }

function expectValue<T>(reply: LooseReply): T {
  if (!reply.ok) throw Error(`Expected success but got ${reply.code}`)
  return reply.value as T
}

function expectDenied(reply: LooseReply, code: string) {
  expect(reply.ok).toBe(false)
  if (!reply.ok) {
    expect(reply.code).toBe(code)
    expect(typeof reply.requestId).toBe('string')
    expect(reply.requestId.length).toBeGreaterThan(0)
  }
}

function contribution(id: string, kind: string, entry: string, extra: Record<string, unknown> = {}) {
  return { id, kind, entry, activation: 'manual', permissions: [], provides: [], requires: [], optional: [], ...extra }
}

function packageJson(id: string, contributions: unknown[], extra: Record<string, unknown> = {}) {
  return JSON.stringify({ hostApi: 1, publisher: 'aio', id, version: '1.0.0', contributions, ...extra })
}

function approvalFor(raw: string, extra: Partial<Approval> = {}): Approval {
  const manifest = JSON.parse(raw) as { publisher: string; id: string; version: string }
  return {
    sourceId: 'aio',
    publisher: manifest.publisher as Approval['publisher'],
    id: manifest.id,
    version: manifest.version,
    sha256: packageDigest(raw),
    validFrom: T - 2000,
    expiresAt: T + 3_600_000,
    revoked: false,
    ...extra,
  }
}

function policyJson(version: number, approvals: Approval[], extra: Record<string, unknown> = {}) {
  return JSON.stringify({ version, publishedAt: T - 1000, expiresAt: T + 3_600_000, approvals, ...extra })
}

const panel = contribution('panel-one', 'panel', 'Panel marker ALPHA')
const command = contribution('command-one', 'command', 'Command marker BRAVO')
const skill = contribution('skill-one', 'skill', 'Skill marker CHARLIE')
const tripleJson = packageJson('demo.pack', [panel, command, skill])

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'aio-static-packages-'))
  const policyDirectory = join(root, 'policy')
  const files = new Map<string, Uint8Array>()
  const audits: Array<{ requestId: string; action: string; code: string; epoch?: number; digest?: string }> = []
  const events: Array<Record<string, unknown>> = []
  const confirm = { allow: true, calls: [] as Array<{ projectId: string; planId: string; requestHash: string }> }
  let time = T
  const projects = new Map<string, { root: string; instanceId: string; generation: number; expiresAt: number; maxBytes: number }>()
  let host: ReturnType<typeof createStaticPackageHost>
  let grants: ProjectGrants

  function addProject(id: string) {
    const path = join(root, id)
    projects.set(id, { root: path, instanceId: `inst-${id}`, generation: 0, expiresAt: T + 10_000_000, maxBytes: 262144 })
    return path
  }

  function setPolicy(version: number | undefined, text: string) {
    const name = version === undefined ? 'static-packages.json' : `static-packages.${version}.json`
    files.set(join(policyDirectory, name), Buffer.from(text, 'utf8'))
  }

  function boot() {
    try {
      host?.close()
    } catch {
      /* already closed */
    }
    try {
      grants?.close()
    } catch {
      /* already closed */
    }
    grants = createProjectGrants({
      session: 'session-1',
      authorize: async () => {},
      current(_caller, project, _operations, scope): ProjectAuthority | undefined {
        const entry = projects.get(project.projectId)
        if (!entry || entry.root !== project.projectPath) return undefined
        const policyEpoch = host.policyEpoch()
        return {
          canonicalRoot: entry.root,
          instanceId: entry.instanceId,
          generation: entry.generation,
          policyEpoch,
          expiresAt: entry.expiresAt,
          maxBytes: entry.maxBytes,
          ...(scope ? { artifactScope: scope } : {}),
        }
      },
      consumeConfirmation: () => true,
    })
    host = createStaticPackageHost(root, {
      grants,
      policyDirectory,
      readProtected(file) {
        const bytes = files.get(file)
        if (!bytes) throw Error('missing policy')
        return bytes
      },
      consumeConfirmation(_caller, projectId, planId, requestHash) {
        confirm.calls.push({ projectId, planId, requestHash })
        return confirm.allow
      },
      notify: (event) => events.push(event as unknown as Record<string, unknown>),
      audit: (event) => audits.push(event),
      now: () => time,
    })
    return host
  }

  const caller = (extra: Partial<DesktopCaller> = {}): DesktopCaller => ({
    windowId: 'main',
    subject: 'tauri:main',
    deadline: time + 10_000,
    ...extra,
  })

  async function grant(projectId: string, operations: ProjectOperation[]): Promise<string> {
    const path = projects.get(projectId)?.root
    if (!path) throw Error('unknown project')
    const reply = await grants.handle({ v: 1, projectId, projectPath: path, action: 'request', operations }, caller())
    if (!reply.ok) throw Error(`grant denied: ${reply.code}`)
    const value = reply.value
    if (!('grantId' in value)) throw Error('unexpected revoke reply')
    return value.grantId
  }

  const envelope = (projectId: string, grantId: string, body: Record<string, unknown>) => ({
    v: 1,
    projectId,
    projectPath: projects.get(projectId)?.root,
    grantId,
    ...body,
  })

  const api = {
    root,
    files,
    audits,
    events,
    confirm,
    projects,
    addProject,
    setPolicy,
    boot,
    caller,
    grant,
    envelope,
    host: () => host,
    grants: () => grants,
    now: () => time,
    advance(ms: number) {
      time += ms
    },
    async invoke(input: unknown, c: DesktopCaller = caller()) {
      return host.handle(input, c)
    },
  }
  boot()
  onTestFinished(() => {
    try {
      host?.close()
    } catch {
      /* ignore */
    }
    try {
      grants?.close()
    } catch {
      /* ignore */
    }
    rmSync(root, { recursive: true, force: true })
  })
  return api
}

const fullOperations: ProjectOperation[] = ['manage', 'discover', 'openPanel', 'runCommand', 'readSkill']

it('decodes only strict UTF-8 JSON text and rejects BOM, invalid bytes and oversize input', () => {
  const raw = '{"a":1}'
  expect(decodeStaticJson(Buffer.from(raw, 'utf8'))).toBe(raw)
  expect(() => decodeStaticJson(Buffer.from(`\uFEFF${raw}`, 'utf8'))).toThrow()
  expect(() => decodeStaticJson(new Uint8Array([0x7b, 0xff, 0x7d]))).toThrow()
  expect(() => decodeStaticJson(new Uint8Array([0xc3, 0x28]))).toThrow()
  expect(() => decodeStaticJson(Buffer.from(`"${'a'.repeat(262144)}"`, 'utf8'))).toThrow()
  expect(() => decodeStaticJson(new Uint8Array(4 * 262144 + 1))).toThrow()
  expect(() => packageDigest(`${raw}\uD800`)).toThrow()
})

it('fails closed on malformed, duplicated, deeply nested, unknown-field and stale policy documents', () => {
  const h = setup()
  const approved = approvalFor(tripleJson)
  const valid = policyJson(1, [approved])
  const bad: Array<[string, string]> = [
    ['duplicate key', valid.replace('"version":1', '"version":1,"version":1')],
    ['non-object array', '[]'],
    ['non-object scalar', '"policy"'],
    ['deep nesting', '['.repeat(9) + ']'.repeat(9)],
    ['unknown policy field', policyJson(1, [approved], { extra: true })],
    ['approval unknown field', policyJson(1, [{ ...approved, note: 'x' } as unknown as Approval])],
    ['approval non-aio publisher', policyJson(1, [{ ...approved, publisher: 'acme' } as unknown as Approval])],
    ['approval duplicate digest', policyJson(1, [approved, approved])],
    ['approval bad version', policyJson(1, [{ ...approved, version: '1.0' } as unknown as Approval])],
    ['approval bad digest', policyJson(1, [{ ...approved, sha256: 'A'.repeat(64) } as unknown as Approval])],
    ['published in future', policyJson(1, [approved], { publishedAt: T + 5000 })],
    ['policy expired', policyJson(1, [approved], { expiresAt: T - 1 })],
  ]
  for (const [name, text] of bad) {
    h.setPolicy(undefined, text)
    expect(() => h.host().refreshPolicy(), name).toThrow()
    expect(h.events.at(-1), name).toEqual({ type: 'static.invalidated' })
    expect(() => h.host().policyEpoch(), name).toThrow()
  }
  h.setPolicy(undefined, valid)
  expect(h.host().refreshPolicy()).toMatchObject({ version: 1 })
  expect(h.host().policyEpoch()).toBe(1)
  expect(() => h.host().refreshPolicy()).not.toThrow()
})

it('accepts the strict aio panel/command/skill subset with empty permissions and rejects unsafe variants', async () => {
  const h = setup()
  h.addProject('p1')
  const badRaws: Array<[string, string, Approval]> = []
  const add = (name: string, raw: string, id = 'bad.pack', version = '1.0.0', publisher: Approval['publisher'] = 'aio') => {
    badRaws.push([name, raw, approvalFor(raw, { id, version, publisher })])
  }
  add('non-manual activation', packageJson('bad.pack', [contribution('p', 'panel', 'Panel marker A', { activation: 'auto' })]))
  add('non-empty permissions', packageJson('bad.pack', [contribution('s', 'skill', 'Skill marker B', { permissions: ['symbols.read'] })]))
  add('query contribution', packageJson('bad.pack', [contribution('q', 'query', 'symbols.lookup', { permissions: ['symbols.read'] })]))
  add('symbols.read capability', packageJson('bad.pack', [contribution('p', 'panel', 'Panel marker C', { provides: [{ name: 'symbols.read', version: 1 }] })]))
  add('symbols.lookup requirement', packageJson('bad.pack', [contribution('p', 'panel', 'Panel marker D', { requires: [{ name: 'symbols.lookup', version: 1 }] })]))
  add('path entry', packageJson('bad.pack', [contribution('p', 'panel', 'usr/bin/env node')]))
  add('script path entry', packageJson('bad.pack', [contribution('p', 'panel', 'scripts/run.js')]))
  add('protocol link', packageJson('bad.pack', [contribution('p', 'panel', 'https://example.test payload')]))
  add('template braces', packageJson('bad.pack', [contribution('p', 'panel', 'Hello {{name}}')]))
  add('variable expansion', packageJson('bad.pack', [contribution('p', 'panel', 'Value $HOME')]))
  add('html tag', packageJson('bad.pack', [contribution('p', 'panel', '<script>alert</script>')]))
  add('shell command', packageJson('bad.pack', [contribution('p', 'command', 'rm -rf everything')]))
  add('markdown link', packageJson('bad.pack', [contribution('p', 'panel', 'Click [here](target)')]))
  add('unknown package field', packageJson('bad.pack', [panel], { extra: 1 }))
  add('unknown contribution field', packageJson('bad.pack', [contribution('p', 'panel', 'Panel marker E', { script: 'x' })]))
  add('unknown contribution kind', packageJson('bad.pack', [contribution('p', 'workflow', 'Workflow marker F')]))
  add('wrong publisher', packageJson('bad.pack', [panel], { publisher: 'acme' }))
  add('wrong version', packageJson('bad.pack', [panel], { version: '1.0.1' }))
  add('wrong id', packageJson('other.pack', [panel]))
  add('reserved builtin id', packageJson('wiki-search', [panel]), 'wiki-search')
  const rows = [...badRaws.map((item) => item[2]), approvalFor(tripleJson)]
  h.setPolicy(undefined, policyJson(1, rows))
  h.host().refreshPolicy()
  const grantId = await h.grant('p1', fullOperations)
  const preview = await h.invoke(h.envelope('p1', grantId, { action: 'preview', sourceId: 'aio', rawJson: tripleJson }))
  const good = expectValue<PreviewValue>(preview)
  expect(good).toMatchObject({
    epoch: 0,
    repair: false,
    sourceId: 'aio',
    publisher: 'aio',
    id: 'demo.pack',
    version: '1.0.0',
    permissions: [],
    digest: packageDigest(tripleJson),
    diff: { bound: [packageDigest(tripleJson)], removed: [], retained: [] },
  })
  for (const [name, raw] of badRaws) {
    const reply = await h.invoke(h.envelope('p1', grantId, { action: 'preview', sourceId: 'aio', rawJson: raw }))
    expect(reply.ok, name).toBe(false)
    if (!reply.ok) expect(reply.code, name).toBe('denied')
  }
  const nonAio = await h.invoke(h.envelope('p1', grantId, { action: 'preview', sourceId: 'registry', rawJson: tripleJson }))
  expectDenied(nonAio, 'denied')
})

it('requires an exact non-revoked approval digest inside its validity window', async () => {
  const h = setup()
  h.addProject('p1')
  const revokedRaw = packageJson('rev.pack', [panel])
  const futureRaw = packageJson('future.pack', [panel])
  const expiredRaw = packageJson('expired.pack', [panel])
  const unapprovedRaw = packageJson('unapproved.pack', [panel])
  h.setPolicy(
    undefined,
    policyJson(1, [
      approvalFor(revokedRaw, { revoked: true }),
      approvalFor(futureRaw, { validFrom: T + 1 }),
      approvalFor(expiredRaw, { validFrom: T - 10, expiresAt: T - 1 }),
      approvalFor(tripleJson),
    ]),
  )
  h.host().refreshPolicy()
  const grantId = await h.grant('p1', fullOperations)
  for (const raw of [revokedRaw, futureRaw, expiredRaw]) {
    expectDenied(await h.invoke(h.envelope('p1', grantId, { action: 'preview', sourceId: 'aio', rawJson: raw })), 'denied')
  }
  expectDenied(await h.invoke(h.envelope('p1', grantId, { action: 'preview', sourceId: 'aio', rawJson: unapprovedRaw })), 'denied')
  const accepted = await h.invoke(h.envelope('p1', grantId, { action: 'preview', sourceId: 'aio', rawJson: tripleJson }))
  expect(expectValue<PreviewValue>(accepted).digest).toBe(packageDigest(tripleJson))
})

it('binds atomically, lists descriptors without bodies, and routes the three static actions by kind and operation', async () => {
  const h = setup()
  h.addProject('p1')
  h.addProject('p2')
  const digest = packageDigest(tripleJson)
  h.setPolicy(undefined, policyJson(1, [approvalFor(tripleJson)]))
  h.host().refreshPolicy()
  const grant1 = await h.grant('p1', fullOperations)
  const plan = expectValue<PreviewValue>(await h.invoke(h.envelope('p1', grant1, { action: 'preview', sourceId: 'aio', rawJson: tripleJson })))
  expect(expectValue<StatusValue>(await h.invoke(h.envelope('p1', grant1, { action: 'status', opId: 'op-bind' })))).toEqual({ state: 'unknown' })
  const applyBody = { action: 'apply', planId: plan.planId, expectedEpoch: 0, opId: 'op-bind' }
  const applied = expectValue<ApplyValue>(await h.invoke(h.envelope('p1', grant1, applyBody)))
  expect(applied).toEqual({ epoch: 1, bound: [digest], removed: [], retained: [] })
  expect(h.events.at(-1)).toEqual({ type: 'static.changed', projectId: 'p1', epoch: 1 })
  expect(expectValue<ApplyValue>(await h.invoke(h.envelope('p1', grant1, applyBody)))).toEqual(applied)
  expect(h.confirm.calls).toHaveLength(1)
  expectDenied(await h.invoke(h.envelope('p1', grant1, { ...applyBody, planId: 'other-plan' })), 'conflict')
  expect(expectValue<StatusValue>(await h.invoke(h.envelope('p1', grant1, { action: 'status', opId: 'op-bind' })))).toEqual({ state: 'committed', epoch: 1 })
  expect(expectValue<StatusValue>(await h.invoke(h.envelope('p1', grant1, { action: 'status', opId: 'unknown-op' })))).toEqual({ state: 'unknown' })
  const listed = expectValue<ListValue>(await h.invoke(h.envelope('p1', grant1, { action: 'list' })))
  expect(listed.epoch).toBe(1)
  expect(listed.next).toBeUndefined()
  expect(listed.items.map((item) => item.kind).sort()).toEqual(['command', 'panel', 'skill'])
  expect(listed.items.map((item) => item.key).sort()).toEqual(['aio/demo.pack#command-one', 'aio/demo.pack#panel-one', 'aio/demo.pack#skill-one'])
  for (const item of listed.items) {
    expect(item).toMatchObject({ digest, contributionId: item.key.split('#')[1], sourceId: 'aio', publisher: 'aio', id: 'demo.pack', version: '1.0.0' })
    expect(item).not.toHaveProperty('text')
    expect(item).not.toHaveProperty('entry')
  }
  const item = (kind: string) => listed.items.find((entry) => entry.kind === kind)!
  const panelReply = expectValue<ActionValue>(await h.invoke(h.envelope('p1', grant1, { action: 'openPanel', handle: item('panel').handle })))
  expect(panelReply).toEqual({ kind: 'panel', key: 'aio/demo.pack#panel-one', digest, epoch: 1, text: 'Panel marker ALPHA' })
  const cmdReply = expectValue<ActionValue>(await h.invoke(h.envelope('p1', grant1, { action: 'runCommand', handle: item('command').handle })))
  expect(cmdReply).toMatchObject({ kind: 'command', key: 'aio/demo.pack#command-one', digest, epoch: 1, text: 'Command marker BRAVO' })
  expect(h.audits.find((entry) => entry.requestId === cmdReply.auditId)).toMatchObject({ action: 'runCommand', code: 'ok', epoch: 1, digest })
  const skillReply = expectValue<ActionValue>(await h.invoke(h.envelope('p1', grant1, { action: 'readSkill', handle: item('skill').handle })))
  expect(skillReply).toEqual({ kind: 'skill', key: 'aio/demo.pack#skill-one', digest, epoch: 1, text: 'Skill marker CHARLIE' })
  expectDenied(await h.invoke(h.envelope('p1', grant1, { action: 'openPanel', handle: item('command').handle })), 'denied')
  expectDenied(await h.invoke(h.envelope('p1', grant1, { action: 'runCommand', handle: item('skill').handle })), 'denied')
  expectDenied(await h.invoke(h.envelope('p1', grant1, { action: 'readSkill', handle: item('panel').handle })), 'denied')
  expect(JSON.stringify(h.audits)).not.toContain('marker')
  expect(JSON.stringify(h.audits)).not.toContain(h.projects.get('p1')!.root)
  const reader = await h.grant('p1', ['discover', 'openPanel'])
  expect(expectValue<ListValue>(await h.invoke(h.envelope('p1', reader, { action: 'list' }))).items).toHaveLength(3)
  expectDenied(await h.invoke(h.envelope('p1', reader, { action: 'runCommand', handle: item('command').handle })), 'denied')
  expectDenied(await h.invoke(h.envelope('p1', reader, { action: 'readSkill', handle: item('skill').handle })), 'denied')
  expectDenied(await h.invoke(h.envelope('p1', reader, { action: 'preview', sourceId: 'aio', unbind: [digest] })), 'denied')
  expectDenied(await h.invoke(h.envelope('p1', reader, { action: 'apply', planId: plan.planId, expectedEpoch: 1, opId: 'op-x' })), 'denied')
  expectDenied(await h.invoke(h.envelope('p1', reader, { action: 'status', opId: 'op-bind' })), 'denied')
  const grant2 = await h.grant('p2', fullOperations)
  expect(expectValue<ListValue>(await h.invoke(h.envelope('p2', grant2, { action: 'list' })))).toEqual({ epoch: 0, items: [] })
  expectDenied(await h.invoke(h.envelope('p2', grant2, { action: 'openPanel', handle: item('panel').handle })), 'stale')
  expect(expectValue<StatusValue>(await h.invoke(h.envelope('p2', grant2, { action: 'status', opId: 'op-bind' })))).toEqual({ state: 'unknown' })
})

it('unbinds with an epoch bump, invalidates old handles and keeps an identity tombstone', async () => {
  const h = setup()
  h.addProject('p1')
  const digest = packageDigest(tripleJson)
  const variantRaw = packageJson('demo.pack', [contribution('panel-one', 'panel', 'Panel marker REBIND')])
  const variantDigest = packageDigest(variantRaw)
  h.setPolicy(undefined, policyJson(1, [approvalFor(tripleJson), approvalFor(variantRaw)]))
  h.host().refreshPolicy()
  const grantId = await h.grant('p1', fullOperations)
  const first = expectValue<PreviewValue>(await h.invoke(h.envelope('p1', grantId, { action: 'preview', sourceId: 'aio', rawJson: tripleJson })))
  await h.invoke(h.envelope('p1', grantId, { action: 'apply', planId: first.planId, expectedEpoch: 0, opId: 'op-bind' }))
  const handle = expectValue<ListValue>(await h.invoke(h.envelope('p1', grantId, { action: 'list' }))).items[0].handle
  expectDenied(await h.invoke(h.envelope('p1', grantId, { action: 'preview', sourceId: 'aio' })), 'denied')
  expectDenied(await h.invoke(h.envelope('p1', grantId, { action: 'preview', sourceId: 'aio', rawJson: tripleJson })), 'denied')
  expectDenied(await h.invoke(h.envelope('p1', grantId, { action: 'preview', sourceId: 'aio', unbind: [variantDigest] })), 'denied')
  const plan = expectValue<PreviewValue>(await h.invoke(h.envelope('p1', grantId, { action: 'preview', sourceId: 'aio', unbind: [digest] })))
  expect(plan.diff).toEqual({ bound: [], removed: [digest], retained: [] })
  expect(expectValue<ApplyValue>(await h.invoke(h.envelope('p1', grantId, { action: 'apply', planId: plan.planId, expectedEpoch: 1, opId: 'op-unbind' })))).toEqual({
    epoch: 2,
    bound: [],
    removed: [digest],
    retained: [],
  })
  expectDenied(await h.invoke(h.envelope('p1', grantId, { action: 'openPanel', handle })), 'stale')
  expect(expectValue<ListValue>(await h.invoke(h.envelope('p1', grantId, { action: 'list' })))).toEqual({ epoch: 2, items: [] })
  expect(expectValue<StatusValue>(await h.invoke(h.envelope('p1', grantId, { action: 'status', opId: 'op-unbind' })))).toEqual({ state: 'committed', epoch: 2 })
  const db = new DatabaseSync(join(h.root, 'plugin-static.db'))
  try {
    expect(db.prepare('SELECT json, identity FROM artifacts WHERE digest=?').get(digest)).toEqual({ json: null, identity: 'aio/demo.pack@1.0.0' })
  } finally {
    db.close()
  }
  expectDenied(await h.invoke(h.envelope('p1', grantId, { action: 'preview', sourceId: 'aio', rawJson: variantRaw })), 'denied')
  const rebind = expectValue<PreviewValue>(await h.invoke(h.envelope('p1', grantId, { action: 'preview', sourceId: 'aio', rawJson: tripleJson })))
  expect(expectValue<ApplyValue>(await h.invoke(h.envelope('p1', grantId, { action: 'apply', planId: rebind.planId, expectedEpoch: 2, opId: 'op-rebind' })))).toEqual({
    epoch: 3,
    bound: [digest],
    removed: [],
    retained: [],
  })
})

it('enforces manage grants, plan binding, confirmation, expiry and epoch conflicts on apply', async () => {
  const h = setup()
  h.addProject('p1')
  const variantRaw = packageJson('demo.pack', [contribution('panel-one', 'panel', 'Panel marker SECOND')])
  h.setPolicy(undefined, policyJson(1, [approvalFor(tripleJson), approvalFor(variantRaw)]))
  h.host().refreshPolicy()
  const grant1 = await h.grant('p1', fullOperations)
  const grant2 = await h.grant('p1', fullOperations)
  const preview = (grantId: string, rawJson: string) => h.invoke(h.envelope('p1', grantId, { action: 'preview', sourceId: 'aio', rawJson }))
  const plan = expectValue<PreviewValue>(await preview(grant1, tripleJson))
  expectDenied(await h.invoke(h.envelope('p1', grant1, { action: 'apply', planId: plan.planId, expectedEpoch: 1, opId: 'op-a' })), 'stale')
  expectDenied(await h.invoke(h.envelope('p1', grant1, { action: 'apply', planId: 'missing-plan', expectedEpoch: 0, opId: 'op-a' })), 'stale')
  expectDenied(await h.invoke(h.envelope('p1', grant1, { action: 'apply', planId: plan.planId, expectedEpoch: 0 })), 'denied')
  expectDenied(await h.invoke(h.envelope('p1', grant2, { action: 'apply', planId: plan.planId, expectedEpoch: 0, opId: 'op-a' })), 'denied')
  h.confirm.allow = false
  expectDenied(await h.invoke(h.envelope('p1', grant1, { action: 'apply', planId: plan.planId, expectedEpoch: 0, opId: 'op-a' })), 'denied')
  expect(h.confirm.calls.at(-1)).toMatchObject({ projectId: 'p1', planId: plan.planId })
  expect(expectValue<StatusValue>(await h.invoke(h.envelope('p1', grant1, { action: 'status', opId: 'op-a' })))).toEqual({ state: 'unknown' })
  h.confirm.allow = true
  const parallel = expectValue<PreviewValue>(await preview(grant1, variantRaw))
  expect(expectValue<ApplyValue>(await h.invoke(h.envelope('p1', grant1, { action: 'apply', planId: plan.planId, expectedEpoch: 0, opId: 'op-a' })))).toMatchObject({ epoch: 1 })
  // Any commit clears outstanding plans and handles of the project, so a stale epoch plan is rejected.
  expectDenied(await h.invoke(h.envelope('p1', grant1, { action: 'apply', planId: parallel.planId, expectedEpoch: 0, opId: 'op-b' })), 'stale')
  const expiring = expectValue<PreviewValue>(
    await h.invoke(
      h.envelope('p1', grant1, {
        action: 'preview',
        sourceId: 'aio',
        unbind: [packageDigest(tripleJson)],
      }),
    ),
  )
  h.advance(60_001)
  expectDenied(await h.invoke(h.envelope('p1', grant1, { action: 'apply', planId: expiring.planId, expectedEpoch: 1, opId: 'op-c' })), 'stale')
})

it('paginates list snapshots with opaque one-use cursors and no bodies', async () => {
  const h = setup()
  h.addProject('p1')
  const parts = Array.from({ length: 33 }, (_, index) => contribution(`part-${index}`, 'panel', `Panel marker P${index}`))
  const raw = packageJson('page.pack', parts)
  h.setPolicy(undefined, policyJson(1, [approvalFor(raw)]))
  h.host().refreshPolicy()
  const grantId = await h.grant('p1', fullOperations)
  const plan = expectValue<PreviewValue>(await h.invoke(h.envelope('p1', grantId, { action: 'preview', sourceId: 'aio', rawJson: raw })))
  await h.invoke(h.envelope('p1', grantId, { action: 'apply', planId: plan.planId, expectedEpoch: 0, opId: 'op-page' }))
  const first = expectValue<ListValue>(await h.invoke(h.envelope('p1', grantId, { action: 'list' })))
  expect(first.items).toHaveLength(32)
  expect(typeof first.next).toBe('string')
  const second = expectValue<ListValue>(await h.invoke(h.envelope('p1', grantId, { action: 'list', cursor: first.next })))
  expect(second.items).toHaveLength(1)
  expect(second.items[0].contributionId).toBe('part-32')
  expect(second.next).toBeUndefined()
  expectDenied(await h.invoke(h.envelope('p1', grantId, { action: 'list', cursor: first.next })), 'stale')
  expectDenied(await h.invoke(h.envelope('p1', grantId, { action: 'list', cursor: 'unknown-cursor' })), 'stale')
  expect(JSON.stringify([...first.items, ...second.items])).not.toContain('marker')
})

it('isolates revoked, rolled back and tampered policy states and repairs only after confirmation', async () => {
  const h = setup()
  h.addProject('p1')
  const digest = packageDigest(tripleJson)
  const v1 = policyJson(1, [approvalFor(tripleJson)])
  h.setPolicy(undefined, v1)
  h.setPolicy(1, v1)
  h.host().refreshPolicy()
  const grantId = await h.grant('p1', fullOperations)
  const plan = expectValue<PreviewValue>(await h.invoke(h.envelope('p1', grantId, { action: 'preview', sourceId: 'aio', rawJson: tripleJson })))
  await h.invoke(h.envelope('p1', grantId, { action: 'apply', planId: plan.planId, expectedEpoch: 0, opId: 'op-bind' }))
  const handle = expectValue<ListValue>(await h.invoke(h.envelope('p1', grantId, { action: 'list' }))).items[0].handle
  h.events.length = 0
  const v2 = policyJson(2, [{ ...approvalFor(tripleJson), revoked: true }], { publishedAt: T })
  h.setPolicy(undefined, v2)
  h.setPolicy(2, v2)
  expect(h.host().refreshPolicy()).toMatchObject({ version: 2 })
  expect(h.events).toContainEqual({ type: 'static.invalidated' })
  expectDenied(await h.invoke(h.envelope('p1', grantId, { action: 'list' })), 'denied')
  const fresh = await h.grant('p1', fullOperations)
  expectDenied(await h.invoke(h.envelope('p1', fresh, { action: 'openPanel', handle })), 'isolated')
  expectDenied(await h.invoke(h.envelope('p1', fresh, { action: 'list' })), 'isolated')
  expectDenied(await h.invoke(h.envelope('p1', fresh, { action: 'preview', sourceId: 'aio', rawJson: tripleJson })), 'denied')
  const scope = { v: 1 as const, projectId: 'p1', projectPath: h.projects.get('p1')!.root, grantId: fresh }
  const keys = await h.host().repairKeys(scope, h.caller())
  expect(keys).toEqual([digest])
  const repair = expectValue<PreviewValue>(await h.invoke(h.envelope('p1', fresh, { action: 'preview', sourceId: 'aio', unbind: keys })))
  expect(repair.repair).toBe(true)
  const repaired = expectValue<ApplyValue>(await h.invoke(h.envelope('p1', fresh, { action: 'apply', planId: repair.planId, expectedEpoch: 1, opId: 'op-repair' })))
  expect(repaired).toEqual({ epoch: 2, bound: [], removed: [digest], retained: [] })
  expect(expectValue<ListValue>(await h.invoke(h.envelope('p1', fresh, { action: 'list' })))).toEqual({ epoch: 2, items: [] })
  const rolledBack = policyJson(1, [approvalFor(tripleJson)])
  h.setPolicy(undefined, rolledBack)
  expect(() => h.host().refreshPolicy()).toThrow()
  const tampered = policyJson(2, [approvalFor(tripleJson)], { publishedAt: T + 500 })
  h.setPolicy(undefined, tampered)
  expect(() => h.host().refreshPolicy()).toThrow()
})

it('fails closed without resurrecting bindings when history or policy files are unavailable after restart', async () => {
  const h = setup()
  h.addProject('p1')
  const digest = packageDigest(tripleJson)
  const v1 = policyJson(1, [approvalFor(tripleJson)])
  h.setPolicy(undefined, v1)
  h.setPolicy(1, v1)
  h.host().refreshPolicy()
  const grantId = await h.grant('p1', fullOperations)
  const plan = expectValue<PreviewValue>(await h.invoke(h.envelope('p1', grantId, { action: 'preview', sourceId: 'aio', rawJson: tripleJson })))
  await h.invoke(h.envelope('p1', grantId, { action: 'apply', planId: plan.planId, expectedEpoch: 0, opId: 'op-bind' }))
  h.files.delete(join(h.root, 'policy', 'static-packages.1.json'))
  const v2 = policyJson(2, [approvalFor(tripleJson)], { publishedAt: T })
  h.setPolicy(undefined, v2)
  expect(() => h.host().refreshPolicy()).toThrow()
  h.files.clear()
  h.boot()
  expect(() => h.host().refreshPolicy()).toThrow()
  expect(() => h.host().policyEpoch()).toThrow()
  const retry = await h.grants().handle({ v: 1, projectId: 'p1', projectPath: h.projects.get('p1')!.root, action: 'request', operations: fullOperations }, h.caller())
  expectDenied(retry, 'denied')
  const db = new DatabaseSync(join(h.root, 'plugin-static.db'))
  try {
    expect(db.prepare('SELECT digest FROM bindings WHERE project LIKE ?').all('["p1"%')).toEqual([{ digest }])
  } finally {
    db.close()
  }
})

it('keeps holds busy and tombstones identities in the versioned package transaction layer', () => {
  const db = new DatabaseSync(':memory:')
  onTestFinished(() => db.close())
  const rawA = packageJson('tomb.pack', [contribution('panel-a', 'panel', 'Panel marker TOMB')])
  const rawB = packageJson('tomb.pack', [contribution('panel-a', 'panel', 'Panel marker OTHER')])
  const digestA = packageDigest(rawA)
  const digestB = packageDigest(rawB)
  const store = openStaticPackages(db, new Set([digestA, digestB]), () => {})
  const commit = (opId: string, expectedEpoch: number, delta: PackageChange, requestHash: string) => {
    const preview = store.preview('["p1"]', delta)
    const fingerprint = JSON.stringify([preview.epoch, preview.diff, preview.next.locks])
    return store.apply('["p1"]', { expectedEpoch, opId, requestHash, check() {} }, () => ({
      delta,
      compare(result) {
        if (JSON.stringify([result.epoch, result.diff, result.next.locks]) !== fingerprint) throw Error('conflict')
      },
    }))
  }
  expect(commit('op-1', 0, { bind: [rawA] }, 'h1')).toMatchObject({ committed: true, result: { epoch: 1 } })
  const ticket = store.project('["p1"]').rows[0]
  store.hold({ digest: String(ticket.digest), generation: String(ticket.generation) }, 'owner-1')
  expect(() => commit('op-2', 1, { unbind: [digestA] }, 'h2')).toThrow('Artifact held')
  store.release({ digest: digestA, generation: String(ticket.generation) }, 'owner-1')
  expect(commit('op-3', 1, { unbind: [digestA] }, 'h3')).toMatchObject({ committed: true, result: { epoch: 2 } })
  expect(store.collectUnused()).toBeUndefined()
  expect(db.prepare('SELECT json FROM artifacts WHERE digest=?').get(digestA)).toEqual({ json: null })
  expect(() => commit('op-4', 2, { bind: [rawB] }, 'h4')).toThrow('Conflicting digest')
  expect(commit('op-5', 2, { bind: [rawA] }, 'h5')).toMatchObject({ committed: true, result: { epoch: 3 } })
})
