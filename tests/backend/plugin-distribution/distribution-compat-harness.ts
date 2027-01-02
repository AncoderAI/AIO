import { generateKeyPairSync } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import {
  type Change, type DistributionPolicy, type Rollout, type Confirmation, type Ctx, type Intent, negotiate, type Plan, type Proof, type Result, type Stamp,
} from '../../../research/tauri-spike/contracts/plugins/distribution'
import { parsePackage } from '../../../research/tauri-spike/contracts/plugins/packages'
import {
  packRelease, parseTestSigningKey, sha256Hex, signDetached, validateReleaseGroup,
  type Interfaces, type PackReleaseOptions, type Policy, type Release, type ReleasePackResult,
  type SignatureDomain, type SdkResult, type TestSigningKey,
} from '../../../research/tauri-spike/plugin-sdk/index'
import {
  type DistributionHost, openDistributionStore, resolveDistribution,
} from '../../../research/tauri-spike/platform/plugins/distribution-store'
import {
  createDistributionPolicy, type PolicyWatermark, type ProtectedDistribution, verifyEd25519,
} from '../../../research/tauri-spike/platform/plugins/distribution-policy'
import { createDistributionHost, distributionChannel, type DistributionServices } from '../../../research/tauri-spike/platform/plugins/distribution-host'
import { createDistributionRollout, type RolloutHost } from '../../../research/tauri-spike/platform/plugins/distribution-rollout'
import vectors from './vectors/v1.json'
import { packageDigest } from '../../../research/tauri-spike/platform/plugins/packages'

export const NOW = 1_800_000_000_000
export const ISSUED = 1_799_999_995_000
export const EXPIRES = 1_800_172_800_000
export const VALID_FROM = 1_799_999_994_000
export const PUBLISHED = 1_799_999_998_000
export const HOST = {
  hostApiRange: { min: 1, max: 1 },
  methods: { openPanel: [1, 2], runCommand: [1], readSkill: [1] },
  events: { changed: [1] },
}
export const MIN_HOST = {
  hostApiRange: { min: 1, max: 1 },
  methods: { openPanel: [1], runCommand: [1], readSkill: [1] },
  events: { changed: [1] },
}
export const ANY_TARGET = { os: 'any' as const, arch: 'any' as const, abi: 'none' as const }

const sdkDir = fileURLToPath(new URL('../../../research/tauri-spike/plugin-sdk/', import.meta.url))
const p3Dir = fileURLToPath(new URL('../p3b/', import.meta.url))
export const tempRoots: string[] = []
export const databases: DatabaseSync[] = []

export function tempDir(prefix = 'aio-plugin-p8-compat-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

export function cleanupTemps(): void {
  for (const db of databases.splice(0)) db.close()
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
}

export function ok<T>(result: Result<T>): T {
  if (!result.ok) throw Error(result.code)
  return result.value
}

export function sdkOk<T>(result: SdkResult<T>): T {
  if (!result.ok) throw Error(`${result.code}: ${result.message}`)
  return result.value
}

export function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [items.slice()]
  return items.flatMap((item, index) =>
    permutations(items.filter((_, other) => other !== index)).map(rest => [item, ...rest]))
}

export const INSTALL_UNINSTALL_ORDERS = permutations(['a', 'b', 'c'] as const)
export const UNINSTALL_ORDERS = permutations(['provider', 'tools', 'view'] as const)

export function readP3Packages() {
  const index = readFileSync(join(p3Dir, 'index.json'), 'utf8')
  const tools = readFileSync(join(p3Dir, 'tools.json'), 'utf8')
  const view = readFileSync(join(p3Dir, 'view.json'), 'utf8')
  return { index, tools, view, all: [index, tools, view] as const }
}

function contribution(
  id: string, kind: 'skill' | 'command' | 'panel', entry: string,
  extra: Record<string, unknown> = {},
) {
  return {
    id, kind, entry, activation: 'manual', permissions: [],
    provides: [], requires: [], optional: [], ...extra,
  }
}

export function manifestJson(
  publisher: string, id: string, contributions: unknown[], version = '1.0.0',
): string {
  return JSON.stringify({ publisher, id, version, hostApi: 1, contributions })
}

export function g1SharedPackages() {
  const cap = { name: 'notes', version: 1 }
  const provider = manifestJson('aio', 'notes', [
    contribution('notes', 'skill', 'Shared notes provider', { provides: [cap] }),
  ])
  const tools = manifestJson('aio', 'tools', [
    contribution('guide', 'skill', 'Use shared notes', { requires: [cap] }),
    contribution('find', 'command', 'Find shared notes', { requires: [cap] }),
  ])
  const view = manifestJson('aio', 'view', [
    contribution('list', 'panel', 'Shared notes results', { requires: [cap] }),
  ])
  return { provider, tools, view, all: [provider, tools, view] as const }
}

export function p7PackageJson(id: string, skill: string, command: string, panel: string, extraSkills: string[] = []) {
  return manifestJson('aio', id, [
    contribution(skill, 'skill', `${id} handbook notes`),
    contribution(command, 'command', `${id} review notes`),
    contribution(panel, 'panel', `${id} readonly table`),
    ...extraSkills.map(name => contribution(name, 'skill', `${id} ${name} notes`)),
  ])
}

export const P7_PACKAGES = [
  p7PackageJson('eval', 'compare', 'review', 'scorecard'),
  p7PackageJson('auto-fix', 'propose', 'inspect', 'patch-preview'),
  p7PackageJson('rsi', 'hypothesize', 'inspect', 'candidate-card'),
  p7PackageJson('engineering-quality', 'traceability', 'inspect', 'gap-matrix'),
  p7PackageJson('office', 'draft', 'inspect', 'fidelity', ['word', 'excel', 'powerpoint']),
  p7PackageJson('research', 'reproduce', 'inspect', 'provenance'),
] as const

export function g1Validate(json: string): void {
  const manifest = parsePackage(json)
  if (manifest.publisher !== 'aio') throw Error('publisher')
  for (const part of manifest.contributions) {
    if (part.kind === 'query' || part.activation !== 'manual' || part.permissions.length) throw Error('subset')
  }
}

export function thirdPartyShared(version = '1.0.0') {
  const cap = { name: 'notes', version: 1 }
  return {
    provider: manifestJson('acme', 'notes', [
      contribution('notes', 'skill', 'Shared notes provider', { provides: [cap] }),
    ], version),
    tools: manifestJson('acme', 'tools', [
      contribution('guide', 'skill', 'Use shared notes', { requires: [cap] }),
      contribution('find', 'command', 'Find shared notes', { requires: [cap] }),
    ], version),
    view: manifestJson('acme', 'view', [
      contribution('list', 'panel', 'Shared notes results', { requires: [cap] }),
    ], version),
  }
}

export function releaseKey(): TestSigningKey {
  return sdkOk(parseTestSigningKey(readFileSync(join(sdkDir, 'sample/keys/TEST-ONLY-fixture-release-key.json'))))
}

export function interfacesFor(manifestRaw: string): Interfaces {
  const manifest = parsePackage(manifestRaw)
  const interfaces: Interfaces = {}
  for (const part of manifest.contributions) {
    const methods: Record<string, number[]> =
      part.kind === 'panel' ? { openPanel: [2, 1] }
        : part.kind === 'command' ? { runCommand: [1] }
          : { readSkill: [1] }
    interfaces[part.id] = {
      methods,
      events: { changed: [1] },
    }
  }
  return interfaces
}

export function packManifest(
  manifestRaw: string,
  overrides: Partial<PackReleaseOptions> = {},
): ReleasePackResult {
  const root = tempDir()
  const input = join(root, 'input')
  const output = join(root, 'output')
  mkdirSync(input)
  writeFileSync(join(input, 'manifest.json'), manifestRaw)
  const options: PackReleaseOptions = {
    inputDirectory: input,
    outputDirectory: output,
    sourceId: 'lab',
    channel: 'trial',
    target: ANY_TARGET,
    signingKey: releaseKey(),
    issuedAt: ISSUED,
    expiresAt: EXPIRES,
    hostApiRange: { min: 1, max: 2 },
    interfaces: interfacesFor(manifestRaw),
    extensions: { color: 'blue' },
    critical: [],
    sdkVersion: '1.0.0',
  }
  return sdkOk(packRelease(Object.assign(options, overrides)))
}

export function fileBytes(result: ReleasePackResult, suffix: string): Buffer {
  const file = result.files.find(entry => entry.name.endsWith(suffix))
  if (!file) throw Error(`missing ${suffix}`)
  return Buffer.from(file.bytes)
}

export function policyFor(packed: ReleasePackResult, extraApprovals: Policy['approvals'] = []): Policy {
  const key = releaseKey()
  return {
    format: 1,
    domain: 'lab',
    rootRevision: 1,
    delegationDigest: 'a'.repeat(64),
    keyId: key.keyId,
    sequence: 1,
    previousDigest: '0'.repeat(64),
    publishedAt: PUBLISHED,
    expiresAt: EXPIRES,
    publishers: [{
      sourceId: packed.release.sourceId, publisher: packed.release.publisher, channel: 'trial',
      keyId: key.keyId, publicKey: key.publicKey, validFrom: VALID_FROM, expiresAt: EXPIRES,
    }],
    approvals: [{
      sourceId: packed.release.sourceId, publisher: packed.release.publisher, id: packed.release.id,
      version: packed.release.version, target: packed.release.target, sha256: packed.release.sha256,
      releaseDigest: packed.releaseDigest, keyId: key.keyId, channel: 'trial',
      validFrom: VALID_FROM, expiresAt: EXPIRES,
    }, ...extraApprovals],
    revocations: [],
    rollouts: [],
  }
}

export function packedFiles(packed: ReleasePackResult) {
  return {
    manifest: fileBytes(packed, '.manifest.json'),
    release: fileBytes(packed, '.release.json'),
    signature: fileBytes(packed, '.sig.json'),
  }
}

function signer() {
  const pair = generateKeyPairSync('ed25519')
  const der = pair.publicKey.export({ format: 'der', type: 'spki' })
  const key = { keyId: sha256Hex(der), publicKey: der.toString('base64') }
  function sign(domain: SignatureDomain, body: object) {
    const raw = Buffer.from(JSON.stringify(body))
    const signature = sdkOk(signDetached(domain, raw, { ...key, alg: 'Ed25519', testOnly: true,
      privateKey: pair.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64') }))
    return { raw, sig: Buffer.from(JSON.stringify(signature)) }
  }
  return { key, sign }
}

export function signedRolloutPolicy(rollout: Policy['rollouts'][number], packs: ReleasePackResult[],
  epoch: (ctx: Ctx) => number = () => rollout.expectedEpoch) {
  const root = signer()
  const zero = '0'.repeat(64)
  const history: ProtectedDistribution['history'] = []
  const delegations: ProtectedDistribution['delegations'] = []
  const local: ProtectedDistribution['local'] = []
  const base = policyFor(packs[0], packs.slice(1).flatMap(pack => policyFor(pack).approvals))
  // Each delegation covers one page. Only explicit publication signs a changed rollout.
  function publish() {
    const authority = signer()
    const sequence = history.length + 1
    const previousDigest = history.length ? sha256Hex(history[history.length - 1].raw) : zero
    const delegation = root.sign('delegation', {
      ...JSON.parse(vectors.delegations[0].raw), ...authority.key, rootRevision: sequence,
      minSequence: sequence, maxSequence: sequence, checkpoint: previousDigest,
      previousDigest: delegations.length ? sha256Hex(delegations[delegations.length - 1].raw) : zero,
    })
    delegations.push(delegation)
    const page = authority.sign('policy', { ...base, keyId: authority.key.keyId,
      delegationDigest: sha256Hex(delegation.raw), sequence, rootRevision: sequence, previousDigest, rollouts: [rollout] })
    history.push({ ...page, receivedAt: NOW })
  }
  publish()
  let saved: PolicyWatermark = { device: 'pc', domain: 'lab', rootId: root.key.keyId, rootRevision: 0,
    rootDigest: zero, sequence: 0, policyDigest: zero, denyGeneration: 0, denyDigest: zero,
    lowerBound: NOW, lastSync: NOW, catalogGeneration: 0, auditTail: zero }
  const policy = createDistributionPolicy({
    now: () => NOW, verify: verifyEd25519, audit() {},
    read: ctx => ({
      domain: 'lab', device: 'pc', sourceId: 'lab', channel: 'trial', root: root.key,
      host: HOST, sdkKeyIds: [], epoch: epoch(ctx), delegations, history, head: history[history.length - 1],
      local, pending: false, catalogGeneration: 0, auditTail: zero, reapproved: () => false,
    }),
    store: { read: () => saved, publish(_previous, next) { saved = next }, close() {} },
  })
  return { policy, publish, local }
}

export function verifyPacked(packed: ReleasePackResult, policy = policyFor(packed)) {
  return validateReleaseGroup(packedFiles(packed), { now: NOW, policy, expected: { sourceId: 'lab', channel: 'trial', target: packed.release.target } })
}

export function proofFromPacked(packed: ReleasePackResult, host = HOST): Proof {
  const verified = sdkOk(verifyPacked(packed))
  const release = verified.release
  return {
    domain: 'lab', sourceId: release.sourceId, publisher: release.publisher, id: release.id,
    target: release.target, sha256: release.sha256, version: release.version, keyId: release.keyId,
    releaseDigest: verified.releaseDigest, sequence: 1, policyDigest: 'b'.repeat(64),
    originalRef: 'protected', manifest: verified.manifest, compatibility: ok(negotiate(release, host)),
  }
}

export function makeProof(manifestRaw: string, host = HOST, version?: string): Proof {
  const packed = packManifest(manifestRaw, version ? {} : {})
  void version
  return proofFromPacked(packed, host)
}

type StoreApi = ReturnType<typeof openDistributionStore>

export function openLabStore(path = ':memory:') {
  const db = new DatabaseSync(path)
  databases.push(db)
  let head: ReturnType<DistributionHost['checkpoint']> = { sealed: { seq: 0, digest: '0'.repeat(64) } }
  let fenced = false
  let online = true
  const host: DistributionHost = {
    domain: 'lab', now: () => NOW, assertCurrent() {}, assertIsolation() {},
    authorize() { if (fenced || !online) throw Error('denied') },
    fence() { fenced = true },
    isolated() { fenced = false },
    verify() {}, verifyPlan() {},
    checkpoint: () => head,
    prepare(sealed, pending) { head = { sealed, pending } },
    finish(sealed) { head = { sealed } },
  }
  const open = () => openDistributionStore(db, host)
  return {
    db, host, open,
    setOnline(value: boolean) { online = value },
    ticket(digest: string) {
      return {
        digest,
        generation: String(db.prepare('SELECT generation FROM distribution_artifacts WHERE digest=?').get(digest)?.generation),
      }
    },
    refs(digest: string) {
      return Number(db.prepare('SELECT count(*) n FROM distribution_refs WHERE digest=?').get(digest)?.n ?? 0)
    },
    artifactLive(digest: string) {
      return db.prepare('SELECT proof FROM distribution_artifacts WHERE digest=?').get(digest)?.proof != null
    },
  }
}

export function ctxFor(projectInstance: string, action: Ctx['action'], subjectId = 'alice'): Ctx {
  return {
    principal: {
      identityDomain: 'corp', subjectId, session: 's', window: 'w', strength: 'mfa',
      authEpoch: 1, expiresAt: NOW + 60_000,
    },
    projectInstance, root: `/${projectInstance}`, action, grantId: 'grant', requestId: `q-${projectInstance}-${action}`,
    deadline: NOW + 60_000,
  }
}

export function stampFor(epoch: number, proof: Proof): Stamp {
  return {
    domain: 'lab', rootRevision: 1, sequence: 1, policyDigest: proof.policyDigest,
    denyGeneration: 0, authEpoch: 1, epoch, expiresAt: NOW + 60_000,
  }
}

export async function commitProofs(
  store: StoreApi,
  projectInstance: string,
  proofs: Proof[],
  epoch: number,
  opId: string,
  action: Intent['action'] = 'apply',
  subjectId = 'alice',
) {
  const ctx = ctxFor(projectInstance, action, subjectId)
  const lead = proofs[0] ?? { sourceId: 'lab', publisher: 'acme', target: ANY_TARGET, policyDigest: 'b'.repeat(64) } as Proof
  const stamp = stampFor(epoch, lead)
  const intent: Intent = {
    v: 1, identityDomain: 'corp', projectInstance, subjectId, binding: opId, action, opId,
    requestKey: opId, parameterDigest: opId, target: ANY_TARGET, expectedEpoch: epoch,
    sourceId: 'lab', publisher: 'acme',
  }
  const previous = epoch === 0 ? { epoch: 0, proofs: [], locks: [] } : ok(await store.snapshot(ctxFor(projectInstance, 'preview', subjectId), stamp))
  const locks = resolveDistribution(proofs, previous)
  const before = previous.proofs.map(item => item.sha256)
  const after = proofs.map(item => item.sha256)
  const bound = after.filter(digest => !before.includes(digest))
  const removed = before.filter(digest => !after.includes(digest))
  const retained = after.filter(digest => !bound.includes(digest))
  const plan: Plan = {
    stamp, epoch, locks, proofs, planId: opId, digest: opId, expiresAt: NOW + 60_000,
    diff: { bound, removed, retained },
  }
  const confirmation: Confirmation = {
    principal: ctx.principal, projectInstance, root: ctx.root, action, planDigest: opId,
    nonce: opId, expiresAt: NOW + 60_000,
  }
  const op = ok(await store.beginIntent(ctx, intent))
  return ok(await store.commit(ctx, op, plan, stamp, confirmation))
}

export function digestOf(raw: string) {
  return packageDigest(raw)
}

export function sha256Of(raw: string | Uint8Array) {
  return sha256Hex(raw)
}

export type IsolatedReceiptHost = {
  online: boolean
  staticPackageWriteGranted: boolean
  writes: { opId: string; status: string }[]
  submit(opId: string): { status: 'confirmed' | 'unknown'; externalRef?: string }
  grantStaticPackageWrite(): void
}

export function isolatedReceiptHost(): IsolatedReceiptHost {
  const host: IsolatedReceiptHost = {
    online: true,
    staticPackageWriteGranted: false,
    writes: [],
    submit(opId) {
      if (host.staticPackageWriteGranted) throw Error('static package write must stay closed')
      if (!host.online) {
        host.writes.push({ opId, status: 'unknown' })
        return { status: 'unknown' }
      }
      if (host.writes.some(item => item.opId === opId && item.status === 'confirmed')) {
        return { status: 'confirmed', externalRef: `ext:${opId}` }
      }
      host.writes.push({ opId, status: 'confirmed' })
      return { status: 'confirmed', externalRef: `ext:${opId}` }
    },
    grantStaticPackageWrite() {
      host.staticPackageWriteGranted = true
    },
  }
  return host
}

// Drive the same request parser, native challenges and post-commit reads as the desktop bridge.
export function compatibilityHost(
  policy: DistributionPolicy,
  store: StoreApi,
  files: DistributionServices['files'],
  evidence: RolloutHost,
) {
  const principal = { ...ctxFor('alpha', 'preview').principal, window: 'main' }
  const audits: string[] = []
  const writes: string[] = []
  let mode: Intent['action'] = 'apply'
  let serial = 0
  const host = createDistributionHost({
    policy, store, files, rollout: createDistributionRollout(policy, store, evidence),
    resolvePrincipal: () => principal,
    checkGrant: (_, ctx) => ctx.grantId === 'grant'
      ? { domain: 'lab', sourceId: 'lab', publisher: 'acme', mode, expiresAt: principal.expiresAt }
      : undefined,
    onRevoked: () => () => {},
    async reauthenticate() { return undefined },
    historicalProof: () => undefined, repairKeys: () => [],
    audit(id, action, result) { audits.push([id, action, result].join('/')) },
  }, {
    current: r => ({ projectInstance: r.projectId, root: r.projectPath }),
    invalidate() {},
    changed(project, epoch) { writes.push(project + '/' + epoch) },
  })
  async function call(project: string, request: { action: string } & Record<string, unknown>, native = false) {
    const caller = { windowId: 'main', subject: 'tauri:main', nativePrincipal: principal,
      requestId: 'request-' + ++serial, deadline: NOW + 50_000 }
    const body = { v: 1, grantId: 'grant', projectId: project, projectPath: '/' + project, ...request }
    async function send(prepare: boolean, challenge?: string) {
      const count = audits.length
      const result = await host.handle(distributionChannel, body, caller, prepare, challenge)
      const expected = [caller.requestId, request.action, result.ok ? 'allow' : 'denied'].join('/')
      if (audits.length !== count + 1 || audits[count] !== expected) throw Error('missing host audit ' + expected)
      return result
    }
    if (!native) return send(false)
    const prepared = await send(true)
    if (!prepared.ok) return prepared
    const { challenge } = prepared.value as { challenge: string }
    if (!challenge) throw Error('missing native challenge')
    return send(false, challenge)
  }
  function preview(project: string, change: Change, action: Intent['action'] = 'apply') {
    mode = action
    return call(project, { action: 'preview', ...change })
  }
  return { preview, call, writes, audits, close: host.close }
}

export function rolloutEvidence(files: DistributionServices['files'], rollout?: Rollout) {
  const config = {
    base: { x: 1, y: 1, z: 1, removed: 1 },
    installed: { x: 2, y: 2, z: 2, added: 1 },
    observed: { x: 2, y: 3, z: 2, added: 1, custom: 4 }, manual: ['z'],
  }
  const consumed: string[] = []
  const staged: Record<string, unknown>[] = []
  const frozen: string[] = []
  const evidence: RolloutHost = {
    domain: 'lab', now: () => NOW, files: (ctx, change) => files(ctx, change.releaseDigest),
    read: () => {
      if (!rollout) throw Error('denied')
      return {
        rollout, stage: 'pilot', previous: 'rehearsal', members: rollout.allowed,
        affectedSubjects: ['alice'], channel: 'trial', observed: true, pinned: false, healthy: true,
        dataCompatible: true, recoveryRef: 'hold', config,
      }
    },
    authorize(ctx) {
      if (!rollout?.allowed.some(m => m.projectInstance === ctx.projectInstance &&
        m.subjectId === ctx.principal.subjectId)) throw Error('denied')
    },
    consume(_, confirmation) {
      if (consumed.includes(confirmation.nonce)) throw Error('conflict')
      consumed.push(confirmation.nonce)
    },
    freeze(_, reason) { frozen.push(reason) },
    stageConfig(_, _intent, _ref, value) { staged.push(value) },
  }
  return { evidence, config, consumed, staged, frozen }
}
