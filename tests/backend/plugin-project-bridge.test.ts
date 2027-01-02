import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, onTestFinished } from 'vitest'
import type { HeadlessService } from '../../research/tauri-spike/headless/headless-service'
import { RootBudget } from '../../research/tauri-spike/headless/root-budget'
import { createWorkbenchPluginHosts } from '../../research/tauri-spike/platform/plugins/workbench-production'

type LooseReply = { ok: true; value: unknown } | { ok: false; code: string; requestId: string }
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function expectValue<T>(reply: LooseReply): T {
  if (!reply.ok) throw Error(`Expected success but got ${reply.code}`)
  return reply.value as T
}

function expectDenied(reply: LooseReply, code: string): string {
  expect(reply.ok).toBe(false)
  if (reply.ok) throw Error('Expected denial but got success')
  expect(reply.code).toBe(code)
  expect(reply.requestId).toMatch(UUID_PATTERN)
  return reply.requestId
}

const readOps = ['artifact.read']
const readScope = { classifications: ['internal'], objects: '*' }

function setup(options: { policy?: boolean; systemRoot?: 'missing' | 'invalid' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'aio-project-bridge-'))
  const session = randomUUID()
  const roots = new Map<string, string>()
  const events: Array<{ event: string; payload: Record<string, unknown> }> = []
  const diagnostics: string[] = []
  const previousPolicyDirectory = process.env.AIO_STATIC_POLICY_DIRECTORY
  const previousSystemRoot = process.env.AIO_SYSTEM_ROOT
  const policyDirectory = join(root, options.policy ? 'policy' : 'missing-policy')
  if (options.policy) {
    mkdirSync(policyDirectory, { recursive: true })
    const now = Date.now()
    writeFileSync(join(policyDirectory, 'static-packages.json'), JSON.stringify({
      version: 1,
      publishedAt: now - 1000,
      expiresAt: now + 3_600_000,
      approvals: [{
        sourceId: 'aio', publisher: 'aio', id: 'demo.pack', version: '1.0.0',
        sha256: '0'.repeat(64), validFrom: now - 2000, expiresAt: now + 3_600_000, revoked: false,
      }],
    }))
  }
  process.env.AIO_STATIC_POLICY_DIRECTORY = policyDirectory
  if (options.systemRoot === 'missing') delete process.env.AIO_SYSTEM_ROOT
  else if (options.systemRoot === 'invalid') process.env.AIO_SYSTEM_ROOT = join(root, 'missing-system-root')
  function addProject(id: string) {
    const path = join(root, id)
    mkdirSync(path, { recursive: true })
    roots.set(id, path)
    return path
  }
  const canonical = (id: string, path: string) => {
    const stored = roots.get(id)
    if (!stored || stored !== path) return undefined
    try {
      return realpathSync.native(stored)
    } catch {
      return undefined
    }
  }
  const env = {
    root,
    session,
    authorize: async (id: string, path: string) => {
      if (roots.get(id) !== path) throw Error('wrong project')
    },
    current: (id: string, path: string) => roots.get(id) === path,
    canonicalRoot: (id: string, path: string) => canonical(id, path),
    projectRoots: () => [...roots.values()],
    emit: (event: string, payload: Record<string, unknown>) => events.push({ event, payload }),
    diagnostic: (message: string) => diagnostics.push(message),
    headless: {
      get: () => undefined,
      start: async () => {
        throw Error('unavailable')
      },
    } as unknown as Pick<HeadlessService, 'start' | 'get'>,
    budget: new RootBudget(new DatabaseSync(':memory:')),
  }
  const hosts = createWorkbenchPluginHosts(env)
  const projectHost = hosts.projectHost
  if (!projectHost) throw Error('bridge unavailable: ' + diagnostics.join('|'))
  const caller = (extra: Record<string, unknown> = {}) => ({
    windowId: 'main',
    subject: 'tauri:main',
    source: 'tauri-workbench',
    deadline: Date.now() + 4000,
    ...extra,
  })
  const request = (projectId: string, extra: Record<string, unknown> = {}) => ({
    v: 1,
    projectId,
    projectPath: roots.get(projectId),
    action: 'request',
    operations: readOps,
    artifactScope: readScope,
    ...extra,
  })
  onTestFinished(() => {
    hosts.projectHost?.close()
    hosts.platformHost.close()
    if (previousPolicyDirectory === undefined) delete process.env.AIO_STATIC_POLICY_DIRECTORY
    else process.env.AIO_STATIC_POLICY_DIRECTORY = previousPolicyDirectory
    if (previousSystemRoot === undefined) delete process.env.AIO_SYSTEM_ROOT
    else process.env.AIO_SYSTEM_ROOT = previousSystemRoot
    rmSync(root, { recursive: true, force: true })
  })
  return { root, projectHost, caller, request, roots, events, diagnostics, addProject }
}

it('negotiates project capabilities and fails closed while the static policy is unavailable', async () => {
  const h = setup()
  h.addProject('p1')
  const caps = await h.projectHost.handle('plugins:project-capabilities', [h.caller()])
  expect(caps).toEqual({
    v: 1,
    nativeConfirmation: true,
    projectGrants: true,
    staticPackages: false,
    projectArtifacts: true,
  })
  const staticReply = (await h.projectHost.handle('plugins:static-packages', [
    { v: 1, projectId: 'p1', projectPath: join(h.root, 'p1'), grantId: 'grant-x', action: 'preview', sourceId: 'aio', rawJson: '{}' },
    h.caller(),
  ])) as LooseReply
  expectDenied(staticReply, 'unavailable')
})

it('keeps confirmation, grant and caller deadlines separate', async () => {
  const h = setup()
  h.addProject('p1')
  const grantChannel = 'plugins:project-grants'
  const deadline = Date.now() + 2000
  const confirmed = (await h.projectHost!.handle('plugins:project-confirm', [
    h.request('p1'),
    h.caller({ deadline }),
    grantChannel,
  ])) as { challenge: string; expiresAt: number }
  const confirmedAt = Date.now()
  expect(confirmed.expiresAt).toBeGreaterThan(deadline)
  expect(confirmed.expiresAt).toBeGreaterThan(confirmedAt + 10_000)
  expect(confirmed.expiresAt).toBeLessThanOrEqual(confirmedAt + 60_000)
  const issued = (await h.projectHost!.handle(grantChannel, [
    h.request('p1'),
    h.caller({ deadline, confirmation: confirmed.challenge }),
  ])) as LooseReply
  const value = expectValue<{ grantId: string; expiresAt: number }>(issued)
  expect(value.expiresAt).toBeGreaterThan(deadline + 60_000)
  const listed = (await h.projectHost!.handle('plugins:project-artifacts', [
    { v: 1, projectId: 'p1', projectPath: join(h.root, 'p1'), grantId: value.grantId, action: 'list' },
    h.caller({ deadline: Date.now() + 2000 }),
  ])) as LooseReply
  expect(expectValue<{ items: unknown[] }>(listed).items).toEqual([])
  const expired = (await h.projectHost!.handle(grantChannel, [h.request('p1'), h.caller({ deadline: Date.now() - 1 })])) as LooseReply
  expectDenied(expired, 'timeout')
  await expect(h.projectHost!.handle('plugins:project-confirm', [
    h.request('p1'),
    h.caller({ deadline: Date.now() - 1 }),
    grantChannel,
  ])).rejects.toThrow('timeout')
})

it('validates optional caller request IDs and uses supplied canonical UUIDs for replies and audits', async () => {
  const h = setup()
  h.addProject('p1')
  h.projectHost!.switchProject('p1')
  const grantChannel = 'plugins:project-grants'
  const staticChannel = 'plugins:static-packages'
  const artifactChannel = 'plugins:project-artifacts'
  const projectPath = join(h.root, 'p1')
  const staticRequest = { v: 1, projectId: 'p1', projectPath, grantId: 'grant-x', action: 'preview', sourceId: 'aio', rawJson: '{}' }
  const artifactRequest = { v: 1, projectId: 'p1', projectPath, grantId: 'missing-grant', action: 'list' }
  const auditEvents = () => h.diagnostics
    .filter((line) => line.startsWith('[plugin-project] '))
    .map((line) => JSON.parse(line.slice('[plugin-project] '.length)) as { requestId?: string; action?: string; code?: string })

  for (const requestId of ['not-a-uuid', '00000000-0000-0000-0000-00000000000', '12345678-1234-1234-1234-12345678901z', 42]) {
    const reply = (await h.projectHost!.handle(grantChannel, [h.request('p1'), h.caller({ requestId })])) as LooseReply
    expectDenied(reply, 'denied')
    if (!reply.ok && typeof requestId === 'string') expect(reply.requestId).not.toBe(requestId)
  }
  await expect(h.projectHost!.handle('plugins:project-confirm', [
    h.request('p1'), h.caller({ requestId: 'not-a-uuid' }), grantChannel,
  ])).rejects.toThrow('denied')

  const grantErrorId = randomUUID()
  const grantError = (await h.projectHost!.handle(grantChannel, [
    h.request('p1'), h.caller({ requestId: grantErrorId }),
  ])) as LooseReply
  expect(expectDenied(grantError, 'denied')).toBe(grantErrorId)
  expect(auditEvents()).toContainEqual(expect.objectContaining({ requestId: grantErrorId, action: 'request', code: 'denied' }))

  const staticErrorId = randomUUID()
  const staticError = (await h.projectHost!.handle(staticChannel, [
    staticRequest, h.caller({ requestId: staticErrorId }),
  ])) as LooseReply
  expect(expectDenied(staticError, 'unavailable')).toBe(staticErrorId)

  const artifactErrorId = randomUUID()
  const artifactError = (await h.projectHost!.handle(artifactChannel, [
    artifactRequest, h.caller({ requestId: artifactErrorId }),
  ])) as LooseReply
  expect(expectDenied(artifactError, 'denied')).toBe(artifactErrorId)
  expect(auditEvents()).toContainEqual(expect.objectContaining({ requestId: artifactErrorId, action: 'list', code: 'denied' }))

  const generatedId = expectDenied((await h.projectHost!.handle(artifactChannel, [
    artifactRequest, h.caller(),
  ])) as LooseReply, 'denied')
  expect(generatedId).toMatch(UUID_PATTERN)

  const confirmId = randomUUID()
  const confirmed = (await h.projectHost!.handle('plugins:project-confirm', [
    h.request('p1'), h.caller({ requestId: confirmId }), grantChannel,
  ])) as { challenge: string }
  const issuedId = randomUUID()
  const issued = (await h.projectHost!.handle(grantChannel, [
    h.request('p1'), h.caller({ requestId: issuedId, confirmation: confirmed.challenge }),
  ])) as LooseReply
  const { grantId } = expectValue<{ grantId: string }>(issued)
  expect(auditEvents()).toContainEqual(expect.objectContaining({ requestId: issuedId, action: 'request', code: 'ok' }))
  const listId = randomUUID()
  const listed = (await h.projectHost!.handle(artifactChannel, [
    { v: 1, projectId: 'p1', projectPath, grantId, action: 'list' },
    h.caller({ requestId: listId }),
  ])) as LooseReply
  expect(expectValue<{ items: unknown[] }>(listed).items).toEqual([])
  expect(auditEvents()).toContainEqual(expect.objectContaining({ requestId: listId, action: 'list', code: 'ok' }))
})

it('requires a host confirmation challenge for grant requests and rejects replay, missing, spoofed or cross-request use', async () => {
  const h = setup()
  h.addProject('p1')
  h.addProject('p2')
  const grantChannel = 'plugins:project-grants'
  const confirm = async (request: unknown, caller: Record<string, unknown>) =>
    (await h.projectHost!.handle('plugins:project-confirm', [request, caller, grantChannel])) as {
      prompt: string
      challenge: string
      expiresAt: number
    }
  expectDenied((await h.projectHost!.handle(grantChannel, [h.request('p1'), h.caller()])) as LooseReply, 'denied')
  await expect(h.projectHost!.handle('plugins:project-confirm', [h.request('p1'), h.caller({ windowId: 'other' }), grantChannel])).rejects.toThrow('denied')
  await expect(h.projectHost!.handle('plugins:project-confirm', [h.request('p1'), h.caller({ source: 'renderer' }), grantChannel])).rejects.toThrow('denied')
  await expect(h.projectHost!.handle('plugins:project-confirm', [h.request('p1'), h.caller({ deadline: Date.now() + 60_000 }), grantChannel])).rejects.toThrow('denied')
  await expect(h.projectHost!.handle('plugins:project-confirm', [h.request('p1'), h.caller({ deadline: Date.now() - 1 }), grantChannel])).rejects.toThrow('timeout')
  const issued = await confirm(h.request('p1'), h.caller())
  expect(issued.prompt).toContain('artifact.read')
  const crossGrant = { ...h.request('p1'), operations: ['artifact.read', 'artifact.export'], artifactScope: { classifications: ['internal'], objects: '*' } }
  const cross = (await h.projectHost!.handle(grantChannel, [
    {
      ...crossGrant,
      artifactScope: { ...readScope, objects: [{ artifactId: 'a', revision: 'r', digest: '0'.repeat(64) }], export: { artifactId: 'a', revision: 'r', digest: '0'.repeat(64), format: 'json' } },
    },
    h.caller({ confirmation: issued.challenge }),
  ])) as LooseReply
  expectDenied(cross, 'denied')
  const fresh = await confirm(h.request('p1'), h.caller())
  const ok = (await h.projectHost!.handle(grantChannel, [h.request('p1'), h.caller({ confirmation: fresh.challenge })])) as LooseReply
  const value = expectValue<{ grantId: string; expiresAt: number }>(ok)
  const replay = (await h.projectHost!.handle(grantChannel, [h.request('p1'), h.caller({ confirmation: fresh.challenge })])) as LooseReply
  expectDenied(replay, 'denied')
  const artifactChannel = 'plugins:project-artifacts'
  const listed = (await h.projectHost!.handle(artifactChannel, [{ v: 1, projectId: 'p1', projectPath: join(h.root, 'p1'), grantId: value.grantId, action: 'list' }, h.caller()])) as LooseReply
  expect(expectValue<{ items: unknown[] }>(listed).items).toEqual([])
  const wrongProject = (await h.projectHost!.handle(artifactChannel, [{ v: 1, projectId: 'p1', projectPath: join(h.root, 'p2'), grantId: value.grantId, action: 'list' }, h.caller()])) as LooseReply
  expectDenied(wrongProject, 'denied')
  const revokeRequest = { v: 1, projectId: 'p1', projectPath: join(h.root, 'p1'), grantId: value.grantId, action: 'revoke' }
  const staleRevoke = (await h.projectHost!.handle(grantChannel, [
    { ...revokeRequest, grantId: '00000000-0000-4000-8000-000000000000' }, h.caller(),
  ])) as LooseReply
  expectDenied(staleRevoke, 'denied')
  const otherProjectRevoke = (await h.projectHost!.handle(grantChannel, [
    { v: 1, projectId: 'p2', projectPath: join(h.root, 'p2'), grantId: value.grantId, action: 'revoke' }, h.caller(),
  ])) as LooseReply
  expectDenied(otherProjectRevoke, 'denied')
  expect(expectValue<{ items: unknown[] }>((await h.projectHost!.handle(artifactChannel, [
    { v: 1, projectId: 'p1', projectPath: join(h.root, 'p1'), grantId: value.grantId, action: 'list' }, h.caller(),
  ])) as LooseReply).items).toEqual([])
  const revoke = (await h.projectHost!.handle(grantChannel, [revokeRequest, h.caller()])) as LooseReply
  expect(revoke).toEqual({ ok: true, value: { revoked: true } })
  const replayRevoke = (await h.projectHost!.handle(grantChannel, [revokeRequest, h.caller()])) as LooseReply
  expectDenied(replayRevoke, 'denied')
  const afterRevoke = (await h.projectHost!.handle(artifactChannel, [{ v: 1, projectId: 'p1', projectPath: join(h.root, 'p1'), grantId: value.grantId, action: 'list' }, h.caller()])) as LooseReply
  expectDenied(afterRevoke, 'denied')
})

it('surfaces denied for an authorized append plan that does not exist', async () => {
  const h = setup()
  h.addProject('p1')
  const grantChannel = 'plugins:project-grants'
  const grantRequest = h.request('p1', {
    operations: ['artifact.read', 'artifact.append'],
    artifactScope: { classifications: ['internal'], objects: '*', append: { kind: 'new' } },
  })
  const confirmed = (await h.projectHost!.handle('plugins:project-confirm', [grantRequest, h.caller(), grantChannel])) as { challenge: string }
  const issued = (await h.projectHost!.handle(grantChannel, [
    grantRequest,
    h.caller({ confirmation: confirmed.challenge }),
  ])) as LooseReply
  const { grantId } = expectValue<{ grantId: string }>(issued)
  const append = { v: 1, projectId: 'p1', projectPath: join(h.root, 'p1'), grantId, action: 'append', planId: 'missing-plan', opId: 'op-append' }
  await expect(h.projectHost!.handle('plugins:project-confirm', [
    append,
    h.caller(),
    'plugins:project-artifacts',
  ])).rejects.toThrow('denied')
  const direct = (await h.projectHost!.handle('plugins:project-artifacts', [append, h.caller()])) as LooseReply
  expectDenied(direct, 'denied')
})

it('discloses actual append content and metadata in native confirmation and rejects oversized prompts fail-closed', async () => {
  const h = setup()
  h.addProject('p1')
  const grantChannel = 'plugins:project-grants'
  const artifactChannel = 'plugins:project-artifacts'
  const grantRequest = h.request('p1', {
    operations: ['artifact.read', 'artifact.append'],
    artifactScope: { classifications: ['internal'], objects: '*', append: { kind: 'new' } },
  })
  const confirmed = (await h.projectHost!.handle('plugins:project-confirm', [grantRequest, h.caller(), grantChannel])) as { challenge: string }
  const issued = (await h.projectHost!.handle(grantChannel, [grantRequest, h.caller({ confirmation: confirmed.challenge })])) as LooseReply
  const { grantId } = expectValue<{ grantId: string }>(issued)
  const base = { v: 1, projectId: 'p1', projectPath: join(h.root, 'p1'), grantId }
  const confirmAppend = async (request: Record<string, unknown>) =>
    (await h.projectHost!.handle('plugins:project-confirm', [request, h.caller(), artifactChannel])) as {
      prompt: string; challenge: string; expiresAt: number
    }
  const seedDraft = {
    artifactId: 'seed-claim', revision: 'v1', content: { seed: 'INPUT-SEED-MARKER' },
    source: 'manual', tool: 'AIO', environment: 'desktop', exportFormats: ['json'],
    classification: 'internal', inputs: [],
  }
  const seedPreviewReply = (await h.projectHost!.handle(artifactChannel, [
    { ...base, action: 'previewAppend', draft: seedDraft }, h.caller(),
  ])) as LooseReply
  const seedPreview = expectValue<{ planId: string }>(seedPreviewReply)
  const seedAppendRequest = { ...base, action: 'append', planId: seedPreview.planId, opId: 'op-seed' }
  const seedConfirm = await confirmAppend(seedAppendRequest)
  const seedReply = (await h.projectHost!.handle(artifactChannel, [
    seedAppendRequest, h.caller({ confirmation: seedConfirm.challenge }),
  ])) as LooseReply
  const seedReceipt = expectValue<{ artifactId: string; revision: string; digest: string }>(seedReply)

  const draft = {
    artifactId: 'claim-1', revision: 'v1',
    content: { note: 'VISIBLE-APPEND-CONTENT-123' },
    source: 'SOURCE-MARKER-456', tool: 'TOOL-MARKER-789', environment: 'ENV-MARKER-321',
    exportFormats: ['json'], classification: 'internal',
    inputs: [{ artifactId: seedReceipt.artifactId, revision: seedReceipt.revision, digest: seedReceipt.digest }],
  }
  const previewReply = (await h.projectHost!.handle(artifactChannel, [
    { ...base, action: 'previewAppend', draft }, h.caller(),
  ])) as LooseReply
  const preview = expectValue<{ planId: string; digest: string; summary: { artifactId: string } }>(previewReply)
  const serializedPreview = JSON.stringify(previewReply)
  expect(serializedPreview).not.toContain('VISIBLE-APPEND-CONTENT-123')
  expect(serializedPreview).not.toContain('TOOL-MARKER-789')
  expect(serializedPreview).not.toContain('ENV-MARKER-321')
  expect(serializedPreview).not.toContain(seedReceipt.digest)

  const appendRequest = { ...base, action: 'append', planId: preview.planId, opId: 'op-append-disclosure' }
  const confirmation = await confirmAppend(appendRequest)
  expect(confirmation.prompt).toContain('VISIBLE-APPEND-CONTENT-123')
  expect(confirmation.prompt).toContain('SOURCE-MARKER-456')
  expect(confirmation.prompt).toContain('TOOL-MARKER-789')
  expect(confirmation.prompt).toContain('ENV-MARKER-321')
  expect(confirmation.prompt).toContain('目标 ')
  expect(confirmation.prompt).toContain(`"artifactId":"${preview.summary.artifactId}"`)
  expect(confirmation.prompt).toContain('"kind":"new"')
  expect(confirmation.prompt).toContain('"classification":"internal"')
  expect(confirmation.prompt).toContain('"source":"SOURCE-MARKER-456"')
  expect(confirmation.prompt).toContain('输入 ')
  expect(confirmation.prompt).toContain(seedReceipt.artifactId)
  expect(confirmation.prompt).toContain(seedReceipt.digest)
  expect(confirmation.prompt).toContain('"revision":"v1"')

  const appendReply = (await h.projectHost!.handle(artifactChannel, [
    appendRequest, h.caller({ confirmation: confirmation.challenge }),
  ])) as LooseReply
  const receipt = expectValue<{ artifactId: string; digest: string }>(appendReply)
  expect(receipt.artifactId).toBe(preview.summary.artifactId)
  expect(receipt.digest).toBe(preview.digest)
  const replayWithUsedChallenge = (await h.projectHost!.handle(artifactChannel, [
    appendRequest, h.caller({ confirmation: confirmation.challenge }),
  ])) as LooseReply
  expectDenied(replayWithUsedChallenge, 'denied')
  const replayConfirmation = await confirmAppend(appendRequest)
  expect(replayConfirmation.prompt).toContain('op-append-disclosure')
  expect(replayConfirmation.prompt).toContain('已提交')
  const replayed = (await h.projectHost!.handle(artifactChannel, [
    appendRequest, h.caller({ confirmation: replayConfirmation.challenge }),
  ])) as LooseReply
  expect(expectValue<{ artifactId: string; digest: string }>(replayed)).toEqual(receipt)

  const oversizedDraft = {
    ...draft, artifactId: 'oversize-claim', content: 'x'.repeat(800),
    inputs: [],
  }
  const oversizedPreviewReply = (await h.projectHost!.handle(artifactChannel, [
    { ...base, action: 'previewAppend', draft: oversizedDraft }, h.caller(),
  ])) as LooseReply
  const oversizedPreview = expectValue<{ planId: string }>(oversizedPreviewReply)
  expect(JSON.stringify(oversizedPreviewReply)).not.toContain('x'.repeat(80))
  const oversizedAppendRequest = { ...base, action: 'append', planId: oversizedPreview.planId, opId: 'op-oversized' }
  await expect(h.projectHost!.handle('plugins:project-confirm', [
    oversizedAppendRequest, h.caller(), artifactChannel,
  ])).rejects.toThrow('invalid')
  await expect(h.projectHost!.handle('plugins:project-confirm', [
    oversizedAppendRequest, h.caller(), artifactChannel,
  ])).rejects.toThrow('denied')
  const directOversized = (await h.projectHost!.handle(artifactChannel, [
    oversizedAppendRequest, h.caller(),
  ])) as LooseReply
  expectDenied(directOversized, 'denied')
  const oversizedStatus = (await h.projectHost!.handle(artifactChannel, [
    { ...base, action: 'appendStatus', opId: 'op-oversized' }, h.caller(),
  ])) as LooseReply
  expectDenied(oversizedStatus, 'denied')
  const listed = (await h.projectHost!.handle(artifactChannel, [
    { ...base, action: 'list' }, h.caller(),
  ])) as LooseReply
  expect(expectValue<{ items: unknown[] }>(listed).items).toHaveLength(2)
})

it('replays a committed append after process-local plan and completion state is lost', async () => {
  const h = setup()
  h.addProject('p1')
  const grantChannel = 'plugins:project-grants'
  const artifactChannel = 'plugins:project-artifacts'
  const projectPath = join(h.root, 'p1')
  const grantRequest = h.request('p1', {
    operations: ['artifact.read', 'artifact.append'],
    artifactScope: { classifications: ['internal'], objects: '*', append: { kind: 'new' } },
  })
  const issueGrant = async () => {
    const confirmed = (await h.projectHost!.handle('plugins:project-confirm', [grantRequest, h.caller(), grantChannel])) as { challenge: string }
    const issued = (await h.projectHost!.handle(grantChannel, [
      grantRequest, h.caller({ confirmation: confirmed.challenge }),
    ])) as LooseReply
    return expectValue<{ grantId: string }>(issued).grantId
  }
  const grantId = await issueGrant()
  const base = { v: 1, projectId: 'p1', projectPath, grantId }
  const draft = {
    artifactId: 'claim-retry', revision: 'v1', content: { note: 'append-replay-marker' },
    source: 'manual', tool: 'AIO', environment: 'desktop', exportFormats: ['json'],
    classification: 'internal', inputs: [],
  }
  const preview = expectValue<{ planId: string; digest: string; summary: { artifactId: string } }>(
    (await h.projectHost!.handle(artifactChannel, [
      { ...base, action: 'previewAppend', draft }, h.caller(),
    ])) as LooseReply,
  )
  const appendRequest = { ...base, action: 'append', planId: preview.planId, opId: 'op-append-replay' }
  const confirmation = (await h.projectHost!.handle('plugins:project-confirm', [
    appendRequest, h.caller(), artifactChannel,
  ])) as { challenge: string }
  const receipt = expectValue<{ artifactId: string; revision: string; digest: string; createdAt: string }>(
    (await h.projectHost!.handle(artifactChannel, [
      appendRequest, h.caller({ confirmation: confirmation.challenge }),
    ])) as LooseReply,
  )
  expect(receipt.artifactId).toBe(preview.summary.artifactId)

  // Drop in-memory plans, previews and completed replay identities while keeping the SQLite receipt.
  h.projectHost!.reset()
  const freshGrantId = await issueGrant()
  const replayRequest = { ...base, grantId: freshGrantId, action: 'append', planId: randomUUID(), opId: 'op-append-replay' }
  const replayConfirmation = (await h.projectHost!.handle('plugins:project-confirm', [
    replayRequest, h.caller(), artifactChannel,
  ])) as { prompt: string; challenge: string }
  expect(replayConfirmation.prompt).toContain('op-append-replay')
  expect(replayConfirmation.prompt).toContain('已提交')
  expect(replayConfirmation.prompt).toContain('仅返回历史回执')
  const replayed = (await h.projectHost!.handle(artifactChannel, [
    replayRequest, h.caller({ confirmation: replayConfirmation.challenge }),
  ])) as LooseReply
  expect(expectValue(replayed)).toEqual(receipt)
  const used = (await h.projectHost!.handle(artifactChannel, [
    replayRequest, h.caller({ confirmation: replayConfirmation.challenge }),
  ])) as LooseReply
  expectDenied(used, 'denied')
  const listed = (await h.projectHost!.handle(artifactChannel, [
    { v: 1, projectId: 'p1', projectPath, grantId: freshGrantId, action: 'list' }, h.caller(),
  ])) as LooseReply
  expect(expectValue<{ items: unknown[] }>(listed).items).toEqual([receipt])
})

it('revokes grants on project switch, removal and invalidation events', async () => {
  const h = setup()
  h.addProject('p1')
  h.addProject('p2')
  const grantChannel = 'plugins:project-grants'
  const issue = async (projectId: string) => {
    const caller = h.caller()
    const confirmed = (await h.projectHost!.handle('plugins:project-confirm', [h.request(projectId), caller, grantChannel])) as { challenge: string }
    const reply = await h.projectHost!.handle(grantChannel, [h.request(projectId), h.caller({ confirmation: confirmed.challenge })])
    return expectValue<{ grantId: string }>(reply as LooseReply).grantId
  }
  const list = (projectId: string, grantId: string) =>
    h.projectHost!.handle('plugins:project-artifacts', [{ v: 1, projectId, projectPath: join(h.root, projectId), grantId, action: 'list' }, h.caller()])
  const first = await issue('p1')
  expect(expectValue<{ items: unknown[] }>((await list('p1', first)) as LooseReply).items).toEqual([])
  h.projectHost!.switchProject('p2')
  expectDenied((await list('p1', first)) as LooseReply, 'denied')
  // Requests and confirmations for a non-selected project are denied and must not change selection.
  expectDenied((await h.projectHost!.handle(grantChannel, [h.request('p1'), h.caller()])) as LooseReply, 'denied')
  await expect(h.projectHost!.handle('plugins:project-confirm', [h.request('p1'), h.caller(), grantChannel])).rejects.toThrow('denied')
  expectDenied((await list('p1', first)) as LooseReply, 'denied')
  const other = await issue('p2')
  expect(expectValue<{ items: unknown[] }>((await list('p2', other)) as LooseReply).items).toEqual([])
  h.projectHost!.switchProject('p1')
  expectDenied((await list('p2', other)) as LooseReply, 'denied')
  const second = await issue('p1')
  expect(expectValue<{ items: unknown[] }>((await list('p1', second)) as LooseReply).items).toEqual([])
  const beforeRevoke = h.events.length
  h.projectHost!.revokeProject('p1')
  expectDenied((await list('p1', second)) as LooseReply, 'denied')
  const revokedEvents = h.events.slice(beforeRevoke)
  expect(revokedEvents.some((item) => item.event === 'plugins:project-grants-invalidated' && item.payload.projectId === 'p1')).toBe(true)
  expect(revokedEvents.some((item) => item.event === 'plugins:static-packages-invalidated')).toBe(false)
  for (const item of revokedEvents.filter((entry) => entry.event === 'plugins:project-artifacts-invalidated')) {
    expect(item.payload.projectId).toBe('p1')
  }
  expect(h.events.some((item) => item.event === 'plugins:project-grants-invalidated')).toBe(true)
  const third = await issue('p1')
  h.projectHost!.removing('p1')
  expectDenied((await list('p1', third)) as LooseReply, 'denied')
  h.projectHost!.added('p1')
  h.projectHost!.remove('p1')
  h.projectHost!.added('p1')
  expectDenied((await list('p1', third)) as LooseReply, 'denied')
  const replacement = await issue('p1')
  expect(expectValue<{ items: unknown[] }>((await list('p1', replacement)) as LooseReply).items).toEqual([])
})

async function expectStaticPolicyUnavailable(options: { systemRoot: 'missing' | 'invalid' }) {
  const h = setup({ policy: true, systemRoot: options.systemRoot })
  h.addProject('p1')
  const caps = await h.projectHost!.handle('plugins:project-capabilities', [h.caller()])
  expect(caps).toEqual({
    v: 1,
    nativeConfirmation: true,
    projectGrants: true,
    staticPackages: false,
    projectArtifacts: true,
  })
  const reply = (await h.projectHost!.handle('plugins:static-packages', [
    { v: 1, projectId: 'p1', projectPath: join(h.root, 'p1'), grantId: 'grant-x', action: 'preview', sourceId: 'aio', rawJson: '{}' },
    h.caller(),
  ])) as LooseReply
  expectDenied(reply, 'unavailable')
}

it('fails closed on static policy access when the Windows ACL system root is missing', async () => {
  await expectStaticPolicyUnavailable({ systemRoot: 'missing' })
})

it('fails closed on static policy access when the Windows ACL system root is invalid', async () => {
  await expectStaticPolicyUnavailable({ systemRoot: 'invalid' })
})
