import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, fstatSync, lstatSync, openSync, readSync, realpathSync, renameSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { canonicalJson, type WorkflowNodeRef } from '../../contracts/plugins/platform-workflows'
import { parseProjectArtifactRequest, ProjectArtifactError, type ProjectArtifactRequest } from '../../contracts/plugins/project-artifacts'
import {
  parseProjectGrantRequest, parseStaticPackageRequest, type ArtifactScope, type ProjectGrantRequest,
  type ProjectOperation, type ProjectScope, type StaticPackageRequest,
} from '../../contracts/plugins/static-packages'
import type { RootBudget } from '../../headless/root-budget'
import type { RootTicket } from '../../headless/root-admission'
import type { HeadlessService } from '../../headless/headless-service'
import { createPlatformHost, type PlatformProduction } from './platform-host'
import { createPluginVersionResolver, type TrustedInstallation } from './plugin-version-resolution'
import { createProjectArtifactHost, type ProjectArtifactHostOptions } from './project-artifacts-host'
import { createProjectGrants, type DesktopCaller, type ProjectAuthority, ProjectGrantError } from './project-grants'
import type { Authorize } from './project-resources'
import { createStaticPackageHost, decodeStaticJson } from './static-package-host'
import { createDistributionHost, distributionChannel, type DistributionServices } from './distribution-host'
import { createDistributionPolicy, type DistributionPolicyOptions } from './distribution-policy'
import { createDistributionRollout, type RolloutHost } from './distribution-rollout'
import { openDistributionStore, type DistributionHost } from './distribution-store'
import { type ApprovalBinding, type TrustedIdentityService, verifyTrustedApproval } from './trusted-identity'
import type { WorkflowAuthorization, WorkflowNodeDispatchInput, WorkflowProductionHost } from './workflow-dispatch'

const capabilities = 'plugins:project-capabilities'
const confirm = 'plugins:project-confirm'
const grantChannel = 'plugins:project-grants'
const staticChannel = 'plugins:static-packages'
const artifactChannel = 'plugins:project-artifacts'
const GRANT_TTL_MS = 10 * 60_000
export const projectChannels = new Set([capabilities, confirm, grantChannel, staticChannel, artifactChannel, distributionChannel])

type DistributionBootstrap = (root: string) => {
  services: Omit<DistributionServices, 'policy' | 'store' | 'rollout'>
  policy: DistributionPolicyOptions
  database: DatabaseSync
  catalog: DistributionHost
  rollout: RolloutHost
}

// Only the linked, trusted desktop bootstrap can register a protected provider.
// Never load a provider from a project, renderer request or user configuration.
let distributionBootstrap: DistributionBootstrap | undefined
export function registerDistributionBootstrap(bootstrap: DistributionBootstrap) {
  requireAccess(!distributionBootstrap)
  distributionBootstrap = bootstrap
}

export function createProductionDistribution(root: string, diagnostic: (message: string) => void): DistributionServices | undefined {
  if (!distributionBootstrap) return
  try {
    const { services, policy: options, database, catalog, rollout } = distributionBootstrap(root)
    requireAccess(catalog.domain && catalog.domain === rollout.domain &&
      [catalog.grant, services.resolvePrincipal, services.checkGrant, services.onRevoked, services.reauthenticate,
        services.files, services.historicalProof, services.repairKeys, services.audit].every(fn => typeof fn === 'function'))
    const policy = createDistributionPolicy(options)
    const store = openDistributionStore(database, catalog)
    return Object.assign(services, { policy, store, rollout: createDistributionRollout(policy, store, rollout) })
  } catch {
    diagnostic('[plugin-distribution] unavailable')
    return undefined
  }
}

const digest = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex')

function requireAccess(ok: unknown, code: 'invalid' | 'denied' | 'timeout' | 'busy' | 'unavailable' = 'denied'): asserts ok {
  if (!ok) throw new ProjectArtifactError(code)
}

interface ProjectEnvironment {
  distribution?: DistributionServices
  root: string
  session: string
  authorize: Authorize
  current(id: string, path: string): boolean
  canonicalRoot(id: string, path: string): string | undefined
  projectRoots(): string[]
  emit(event: string, payload: Record<string, unknown>): void
  diagnostic(message: string): void
}

function local(path: string) {
  requireAccess(isAbsolute(path) && (process.platform !== 'win32' || /^[a-z]:[\\/][^:]*$/i.test(path)))
  return resolve(path)
}

function within(root: string, path: string) {
  const part = relative(root, path)
  return !isAbsolute(part) && part !== '..' && !part.startsWith('..' + sep)
}

// Only host-selected paths enter this probe. No manifest data, command text or
// project path is interpolated into the administrator ACL check.
function protectedReader(directory: string, roots: () => string[]) {
  const cache = new Map<string, string>()
  function inspect(file: string) {
    const chain: string[] = []
    for (let path = file; ; path = dirname(path)) {
      chain.push(path)
      if (path === dirname(path)) break
    }
    const signature = chain.reverse().map(path => {
      const stat = lstatSync(path, { bigint: true })
      requireAccess(!stat.isSymbolicLink() && (path === file ? stat.isFile() && stat.nlink === 1n : stat.isDirectory()))
      if (process.platform !== 'win32') requireAccess(stat.uid === 0n && !(stat.mode & 0o022n))
      return [stat.dev, stat.ino, stat.ctimeNs, stat.size].join(':')
    }).join('/')
    requireAccess(relative(realpathSync.native(file), file) === '')
    if (process.platform === 'win32' && cache.get(file) !== signature) {
      const systemRoot = local(process.env.AIO_SYSTEM_ROOT ?? '')
      requireAccess(systemRoot === process.env.AIO_SYSTEM_ROOT && realpathSync.native(systemRoot) === systemRoot)
      const exe = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      requireAccess(within(systemRoot, exe) && realpathSync.native(exe) === exe)
      for (let path = exe; ; path = dirname(path)) {
        const stat = lstatSync(path)
        requireAccess(!stat.isSymbolicLink() && (path === exe ? stat.isFile() : stat.isDirectory()))
        if (path === systemRoot) break
        requireAccess(path !== dirname(path))
      }
      const script = String.raw`
$ErrorActionPreference='Stop'
foreach ($path in @($env:SystemRoot, [Diagnostics.Process]::GetCurrentProcess().MainModule.FileName)) {
  $entry=Get-Item -Force -LiteralPath $path
  if ($null -eq $entry -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) {exit 1}
}
$trusted=@('S-1-5-18','S-1-5-32-544','S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
$item=Get-Item -Force -LiteralPath $env:AIO_ACL_INPUT
if ($null -eq $item) {exit 1}
$depth=0
while ($null -ne $item) {
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {exit 1}
  $acl=Get-Acl -LiteralPath $item.FullName
  if ($null -eq $acl -or $null -eq $acl.Access -or $acl.Access.Count -eq 0) {exit 1}
  if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trusted) {exit 1}
  $mask=if ($depth -le 1) {0xD0156} else {0xD0040}
  try { $rules=$acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) } catch {exit 1}
  if ($null -eq $rules -or $rules.Count -eq 0) {exit 1}
  foreach ($rule in $rules) {
    if ($rule.AccessControlType -eq 'Allow' -and !($rule.PropagationFlags -band 2) -and
      ($rule.FileSystemRights.value__ -band $mask) -and $rule.IdentityReference.Value -notin $trusted) {exit 1}
  }
  $item=if ($depth -eq 0) {$item.Directory} else {$item.Parent}
  $depth++
}
'protected'`
      const result = execFileSync(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
        windowsHide: true, timeout: 1500, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
        env: { SystemRoot: systemRoot, AIO_ACL_INPUT: file },
      })
      requireAccess(result.trim() === 'protected')
      if (cache.size >= 128) cache.clear()
      cache.set(file, signature)
    }
    return signature
  }
  return (file: string) => {
    requireAccess(local(file) === file && dirname(file) === directory && /^static-packages(?:\.[1-9]\d*)?\.json$/.test(basename(file)))
    requireAccess(!roots().some(root => within(local(root), directory)))
    const before = inspect(file)
    requireAccess(!roots().some(root => {
      try { return within(realpathSync.native(root), directory) } catch { return true }
    }))
    const fd = openSync(file, 'r')
    try {
      const info = fstatSync(fd, { bigint: true })
      requireAccess(info.isFile() && info.size > 0n && info.size <= 1048576n)
      const bytes = Buffer.alloc(Number(info.size))
      let offset = 0
      while (offset < bytes.length) {
        const size = readSync(fd, bytes, offset, bytes.length - offset, offset)
        requireAccess(size > 0)
        offset += size
      }
      const after = lstatSync(file, { bigint: true })
      requireAccess(after.dev === info.dev && after.ino === info.ino && after.ctimeNs === info.ctimeNs && inspect(file) === before)
      decodeStaticJson(bytes)
      return bytes
    } finally {
      closeSync(fd)
    }
  }
}

type Instance = { instanceId: string; generation: number; canonicalRoot: string }
function registry(root: string) {
  const db = new DatabaseSync(join(root, 'plugin-project-instances.db'))
  try {
    db.exec('CREATE TABLE IF NOT EXISTS instances(id TEXT PRIMARY KEY, instance TEXT UNIQUE, generation INTEGER NOT NULL, root TEXT, identity TEXT) STRICT')
    if (!db.prepare('PRAGMA table_info(instances)').all().some(column => column.name === 'identity')) {
      db.exec('ALTER TABLE instances ADD COLUMN identity TEXT')
    }
  } catch (error) {
    db.close()
    throw error
  }
  const staged = new Map<string, Instance & { identity: string }>()
  function lookup(id: string, canonicalRoot: string): Instance {
    const info = lstatSync(canonicalRoot, { bigint: true })
    requireAccess(info.isDirectory() && !info.isSymbolicLink())
    const identity = [info.dev, info.ino, info.birthtimeNs].join(':')
    const row = db.prepare('SELECT * FROM instances WHERE id=?').get(id)
    let generation = Number(row?.generation ?? 1)
    requireAccess(Number.isSafeInteger(generation) && generation > 0)
    if (row && row.instance !== null) {
      requireAccess(row.root === canonicalRoot && typeof row.instance === 'string' && /^[a-f0-9-]{36}$/.test(row.instance))
      staged.delete(id)
      if (row.identity === identity) return { instanceId: row.instance, generation, canonicalRoot }
      requireAccess(Number.isSafeInteger(generation + 1))
      const discarded = db.prepare(`UPDATE instances SET generation=generation+1, instance=NULL, root=NULL, identity=NULL
        WHERE id=? AND instance=? AND generation=? AND root=? AND identity IS ?`)
        .run(id, row.instance, generation, canonicalRoot, row.identity)
      requireAccess(discarded.changes === 1)
      generation++
    }
    let pending = staged.get(id)
    if (!pending || pending.generation !== generation || pending.canonicalRoot !== canonicalRoot || pending.identity !== identity) {
      pending = { instanceId: randomUUID(), generation, canonicalRoot, identity }
      staged.set(id, pending)
    }
    return pending
  }
  return {
    lookup,
    commit(id: string, value: Instance) {
      const { instanceId, canonicalRoot, generation } = value
      const current = lookup(id, canonicalRoot)
      requireAccess(current.instanceId === instanceId && current.generation === generation)
      const pending = staged.get(id)
      if (!pending) return
      requireAccess(pending === current && pending.canonicalRoot === canonicalRoot)
      const result = db.prepare(`INSERT INTO instances(id, instance, generation, root, identity) VALUES(?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET instance=excluded.instance, root=excluded.root, identity=excluded.identity
        WHERE instances.instance IS NULL AND instances.generation=excluded.generation`)
        .run(id, instanceId, generation, canonicalRoot, pending.identity)
      requireAccess(result.changes === 1)
      staged.delete(id)
    },
    remove(id: string) {
      staged.delete(id)
      db.prepare(`INSERT INTO instances(id, generation) VALUES(?,2)
        ON CONFLICT(id) DO UPDATE SET generation=generation+1, instance=NULL, root=NULL, identity=NULL`).run(id)
    },
    clear() { staged.clear() },
    close() { db.close() },
  }
}

function parseCaller(input: unknown, signal: AbortSignal, acceptsIdentity: boolean) {
  requireAccess(input && typeof input === 'object' && !Array.isArray(input) &&
    [null, Object.prototype].includes(Object.getPrototypeOf(input)))
  const data: Record<string, unknown> = Object.create(null)
  for (const name of Reflect.ownKeys(input)) {
    requireAccess(typeof name === 'string' && ((acceptsIdentity && name === 'nativePrincipal') ||
      ['windowId', 'subject', 'source', 'deadline', 'confirmation', 'requestId'].includes(name)))
    const field = Object.getOwnPropertyDescriptor(input, name)
    requireAccess(field?.enumerable && Object.hasOwn(field, 'value') && field.value !== undefined)
    data[name] = field.value
  }
  const { windowId, subject, deadline, confirmation, requestId } = data
  const now = Date.now()
  requireAccess(windowId === 'main' && subject === 'tauri:main' && data.source === 'tauri-workbench' &&
    typeof deadline === 'number' && Number.isSafeInteger(deadline) && deadline <= now + 5050)
  requireAccess(now < deadline, 'timeout')
  requireAccess(confirmation === undefined || (typeof confirmation === 'string' && /^[a-zA-Z0-9_-]{32,128}$/.test(confirmation)))
  requireAccess(requestId === undefined || (typeof requestId === 'string' && requestId.length === 36 &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId)))
  return { caller: Object.freeze({ windowId, subject, deadline: Math.min(deadline, now + 5000), signal,
    ...(data.nativePrincipal === undefined ? {} : { nativePrincipal: data.nativePrincipal }),
    ...(requestId === undefined ? {} : { requestId }) }), confirmation }
}

function parseRequest(target: unknown, value: unknown) {
  try {
    switch (target) {
      case grantChannel: return parseProjectGrantRequest(value)
      case staticChannel: return parseStaticPackageRequest(value)
      case artifactChannel: return parseProjectArtifactRequest(value)
      default: throw new ProjectArtifactError('invalid')
    }
  } catch (error) {
    if (error instanceof ProjectArtifactError) throw error
    throw new ProjectArtifactError('invalid')
  }
}

type Request = ProjectGrantRequest | StaticPackageRequest | ProjectArtifactRequest
type Approval = { binding: string; evidence: string; expiresAt: number; projectId: string; revocation: number }

function projectErrorCode(error: unknown) {
  if (error instanceof ProjectGrantError || error instanceof ProjectArtifactError) return error.code
  if (!(error instanceof Error)) return 'denied'
  if (error.message === 'Artifact held') return 'busy'
  return ['invalid', 'busy', 'denied', 'timeout', 'too_large', 'stale', 'conflict', 'integrity', 'incompatible',
    'read_only', 'unavailable', 'isolated'].includes(error.message) ? error.message : 'denied'
}

function authorityKey(value: ProjectAuthority) {
  const { canonicalRoot, instanceId, generation, policyEpoch, maxBytes, artifactScope } = value
  return { canonicalRoot, instanceId, generation, policyEpoch, maxBytes, artifactScope: artifactScope ?? null }
}

function prompt(lines: string[]) {
  requireAccess(lines.length <= 16 && lines.every(line => !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(line)), 'invalid')
  const text = lines.join('\n')
  requireAccess(text.length <= 768, 'invalid')
  return text
}

function createProjectBridge(env: ProjectEnvironment) {
  const instances = registry(env.root)
  const approvals = new Map<string, Approval>()
  const proofs = new WeakMap<AbortSignal, Approval>()
  const previews = new Map<string, { projectId: string; digest: string }>()
  const requestPreviews = new WeakMap<AbortSignal, string>()
  const requests = new Map<AbortController, string>()
  const revocations = new Map<string, number>()
  const counter = (id: string) => revocations.get(id) ?? 0
  const grantExpiries = new WeakMap<AbortSignal, number>()
  const removing = new Set<string>()
  let packages: ReturnType<typeof createStaticPackageHost> | undefined
  let artifacts: ReturnType<typeof createProjectArtifactHost> | undefined
  let closed = false
  let selected: string | undefined
  let policyReady = false
  let staticWindowActive = false
  let revision = 0
  let nextRefresh = 0
  let policyDigest: string | undefined
  const audit = (event: object) => env.diagnostic('[plugin-project] ' + JSON.stringify(event))
  const distributionEnvironment: Parameters<typeof createDistributionHost>[1] = {
    current({ projectId, projectPath }) {
      requireAccess(!closed && !removing.has(projectId) && (selected === undefined || selected === projectId) &&
        env.current(projectId, projectPath))
      const root = env.canonicalRoot(projectId, projectPath)
      requireAccess(root && root === realpathSync.native(local(projectPath)))
      return { root, projectInstance: instances.lookup(projectId, root).instanceId }
    },
    persist(request, id) {
      const root = env.canonicalRoot(request.projectId, request.projectPath)
      requireAccess(root)
      const instance = instances.lookup(request.projectId, root)
      requireAccess(instance.instanceId === id)
      instances.commit(request.projectId, instance)
    },
    invalidate: () => env.emit('plugins:distribution-invalidated', {}),
    changed: (projectId, epoch) => env.emit('plugins:distribution-changed', { projectId, epoch }),
  }
  let distribution: ReturnType<typeof createDistributionHost> | undefined
  try {
    if (env.distribution) distribution = createDistributionHost(env.distribution, distributionEnvironment)
  } catch { env.diagnostic('[plugin-distribution] unavailable') }

  function current(caller: DesktopCaller, project: ProjectScope, operations: readonly ProjectOperation[], scope?: ArtifactScope) {
    const { projectId, projectPath } = project
    requireAccess(!closed && caller.windowId === 'main' && caller.subject === 'tauri:main' && caller.signal &&
      !caller.signal.aborted && Number.isFinite(caller.deadline) && caller.deadline > Date.now() &&
      (selected === undefined || selected === projectId) && !removing.has(projectId) && env.current(projectId, projectPath))
    const canonicalRoot = env.canonicalRoot(projectId, projectPath)
    requireAccess(canonicalRoot && canonicalRoot === realpathSync.native(local(projectPath)))
    const hasStatic = operations.some(operation => !operation.startsWith('artifact.'))
    const hasArtifacts = operations.some(operation => operation.startsWith('artifact.'))
    requireAccess(hasArtifacts === !!scope && (!hasArtifacts || artifacts?.ready))
    // Local manual evidence only. Higher classifications need an organization policy provider.
    if (scope) requireAccess(scope.classifications.every(item => item === 'internal' || item === 'public'))
    const policyEpoch = hasStatic ? packages?.policyEpoch() : 0
    requireAccess(policyEpoch !== undefined && (!hasStatic || policyReady))
    // Grant issuance compares repeated authority snapshots within one RPC byte for byte.
    const expiresAt = grantExpiries.get(caller.signal) ?? Date.now() + GRANT_TTL_MS
    grantExpiries.set(caller.signal, expiresAt)
    return { ...instances.lookup(projectId, canonicalRoot), policyEpoch, expiresAt,
      maxBytes: 256 * 1024, ...(scope ? { artifactScope: scope } : {}) }
  }

  function consume(caller: DesktopCaller, projectId: string, evidence: string) {
    if (!caller.signal) return false
    const proof = proofs.get(caller.signal)
    proofs.delete(caller.signal)
    return !!proof && !closed && !caller.signal.aborted && proof.expiresAt > Date.now() &&
      proof.projectId === projectId && proof.revocation === counter(projectId) && proof.evidence === evidence
  }

  const grants = createProjectGrants({
    session: env.session, authorize: env.authorize, current,
    consumeConfirmation(caller, project, operations, authority) {
      if (!consume(caller, project.projectId, digest([operations, authorityKey(authority)]))) return false
      instances.commit(project.projectId, authority)
      return true
    },
  })

  function clearPreviews() {
    previews.clear()
    artifacts?.clearPreviews()
  }

  let invalidated: Set<string> | undefined
  function invalidate(projectId: string, windowId = 'main') {
    distribution?.reset()
    if (invalidated?.has(projectId)) return
    invalidated?.add(projectId)
    revocations.set(projectId, counter(projectId) + 1)
    for (const [controller, id] of requests) if (id === projectId) controller.abort()
    for (const [key, entry] of approvals) if (entry.projectId === projectId) approvals.delete(key)
    for (const [key, entry] of previews) if (entry.projectId === projectId) previews.delete(key)
    env.emit('plugins:project-grants-invalidated', { projectId, windowId })
    env.emit('plugins:project-artifacts-invalidated', { projectId })
  }
  grants.onInvalidated(({ projectId, windowId }) => invalidate(projectId, windowId))

  // The grant host notifies synchronously once per ticket, including zero times.
  function revoke(ids: Set<string>, run: () => void) {
    const previous = invalidated
    invalidated = new Set()
    try {
      run()
      for (const id of ids) if (!invalidated.has(id)) invalidate(id)
    } finally {
      invalidated = previous
    }
  }

  function revokeProject(id: string) {
    revoke(new Set([id]), () => grants.revokeProject(id))
  }

  function reset(windowOnly = false, policyInvalidated = false) {
    distribution?.reset()
    revision++
    const notifyStatic = staticWindowActive || policyInvalidated
    staticWindowActive = false
    const ids = new Set(requests.values())
    if (selected !== undefined) ids.add(selected)
    for (const entry of approvals.values()) ids.add(entry.projectId)
    for (const controller of requests.keys()) controller.abort()
    approvals.clear()
    clearPreviews()
    instances.clear()
    revoke(ids, () => windowOnly ? grants.revokeWindow('main') : grants.reset())
    packages?.clearWindow('main')
    selected = undefined
    if (notifyStatic) env.emit('plugins:static-packages-invalidated', {})
  }

  const artifactOptions: ProjectArtifactHostOptions = {
    grants, audit,
    author(caller, id) {
      requireAccess(caller.signal)
      const path = activePaths.get(caller.signal)
      requireAccess(path && env.current(id, path))
      return digest([caller.subject, id, instances.lookup(id, realpathSync.native(path)).instanceId])
    },
    presentAppend(caller, plan, preview) {
      requireAccess(caller.signal && !caller.signal.aborted && plan.planId === preview.planId && previews.size < 64)
      previews.set(plan.planId, { projectId: plan.projectId, digest: digest([caller.windowId, caller.subject, plan.projectId, preview]) })
      requestPreviews.set(caller.signal, plan.planId)
    },
    consumeAppendConfirmation(caller, value) {
      return consume(caller, value.projectId, digest(value))
    },
  }
  const activePaths = new WeakMap<AbortSignal, string>()
  artifacts = createProjectArtifactHost(env.root, artifactOptions)
  try {
    const policyDirectory = local(process.env.AIO_STATIC_POLICY_DIRECTORY ?? join(env.root, 'plugin-policy'))
    packages = createStaticPackageHost(env.root, {
      policyDirectory, grants, audit, readProtected: protectedReader(policyDirectory, env.projectRoots),
      consumeConfirmation(caller, id, planId, requestHash) {
        return consume(caller, id, digest([planId, requestHash]))
      },
      notify(event) {
        if (event.type === 'static.changed') {
          env.emit('plugins:static-packages-changed', { projectId: event.projectId, epoch: event.epoch })
        } else if (policyReady) {
          policyReady = false
          reset(false, true)
        }
      },
    })
  } catch { env.diagnostic('[plugin-project] static host unavailable') }

  function refresh() {
    if (!packages || closed || Date.now() < nextRefresh) return
    try {
      if (policyReady) {
        try { packages.policyEpoch(); return } catch { /* reconcile protected history */ }
      }
      const policy = packages.refreshPolicy()
      policyReady = true
      audit({ action: 'policy', epoch: policy.version, code: 'ok', previousDigest: policyDigest, digest: policy.digest })
      policyDigest = policy.digest
    } catch {
      policyReady = false
      nextRefresh = Date.now() + 10_000
    }
  }
  refresh()
  const timer = setInterval(() => {
    refresh()
    for (const [key, entry] of approvals) if (entry.expiresAt <= Date.now()) approvals.delete(key)
  }, 1000)
  timer.unref()

  async function describe(request: Request, caller: DesktopCaller, requestId: string) {
    const { projectId, action } = request
    const lines = ['操作 ' + action, '项目 ' + projectId]
    let authority: ProjectAuthority
    let evidence: string
    let plan = ''
    let planExpiry = Infinity
    let replayAppend = false
    switch (request.action) {
      case 'request': {
        const { operations, artifactScope } = request
        authority = await grants.describeRequest(caller, request)
        lines.push('授权 ' + operations.join(', '))
        if (artifactScope) lines.push('成果范围 ' + canonicalJson(artifactScope))
        evidence = digest([operations, authorityKey(authority)])
        break
      }
      case 'apply': {
        requireAccess(packages && policyReady, 'unavailable')
        let summary
        try {
          summary = await packages.describeApply(request, caller)
        } catch (error) {
          const { projectPath, grantId, opId, planId, expectedEpoch } = request
          const status = await packages.handle({ v: 1, projectId, projectPath, grantId, action: 'status', opId }, caller, requestId)
          if (!status.ok || !('state' in status.value) || status.value.state !== 'committed') throw error
          authority = grants.verify(caller, request, 'manage')
          evidence = digest(['replay-apply', planId, opId, expectedEpoch])
          plan = 'replay:' + opId
          lines.push('操作号 ' + opId + ' 已提交', '仅返回历史回执，不会再次执行')
          break
        }
        authority = grants.verify(caller, request, 'manage')
        planExpiry = summary.expiresAt
        evidence = digest([request.planId, summary.requestHash])
        plan = summary.fingerprint
        lines.push('计划 ' + request.planId, '操作号 ' + request.opId, '代次 ' + request.expectedEpoch,
          '来源 aio 权限 [] 修复 ' + summary.repair, '包 ' + canonicalJson(summary.packages),
          '变更 ' + canonicalJson(summary.diff), '依赖锁 ' + canonicalJson(summary.locks),
          '降级 ' + canonicalJson(summary.degraded), '计划摘要 ' + plan)
        break
      }
      case 'export': {
        const { artifactId, revision, expectedDigest, format } = request
        const target = { artifactId, revision, digest: expectedDigest, format }
        await grants.withGrant(caller, request, 'artifact.export', () => grants.assertExport(caller, request, target))
        authority = grants.verify(caller, request, 'artifact.read')
        evidence = digest(target)
        lines.push('导出 ' + canonicalJson(target))
        break
      }
      case 'append': {
        requireAccess(artifacts?.ready, 'unavailable')
        let summary
        try {
          summary = await artifacts.describeAppend(request, caller)
        } catch (error) {
          const { projectPath, grantId, opId, planId } = request
          const status = await artifacts.handleProjectArtifacts({ v: 1, projectId, projectPath, grantId, action: 'appendStatus', opId }, caller, requestId)
          if (!status.ok || !('createdAt' in status.value) || !('digest' in status.value)) throw error
          authority = grants.verify(caller, request, 'artifact.append')
          const { artifactId, revision, digest: receiptDigest } = status.value
          evidence = digest(['replay-append', planId, opId, artifactId, revision, receiptDigest])
          plan = 'replay:' + opId
          replayAppend = true
          lines.push('操作号 ' + opId + ' 已提交', '仅返回历史回执，不会再次执行')
          break
        }
        const { preview, draft, target, expiresAt: limit } = summary
        authority = grants.verify(caller, request, 'artifact.append')
        const entry = previews.get(request.planId)
        requireAccess(entry?.projectId === projectId && entry.digest === digest([caller.windowId, caller.subject, projectId, preview]))
        planExpiry = limit
        evidence = digest({ ...preview, projectId, opId: request.opId })
        plan = preview.requestDigest
        lines.push('计划 ' + request.planId, '操作号 ' + request.opId,
          '目标 ' + canonicalJson(target), '摘要 ' + canonicalJson(preview.summary),
          '内容 ' + canonicalJson(draft.content), '输入 ' + canonicalJson(draft.inputs ?? null),
          '工具 ' + canonicalJson(draft.tool), '环境 ' + canonicalJson(draft.environment),
          '导出格式 ' + canonicalJson(draft.exportFormats ?? null),
          '内容 SHA-256 ' + preview.digest, '计划 SHA-256 ' + plan)
        break
      }
      default: throw new ProjectArtifactError('invalid')
    }
    const expiresAt = Math.min(authority.expiresAt, planExpiry, Date.now() + 55_000)
    requireAccess(expiresAt > Date.now())
    return { prompt: prompt(lines), evidence, expiresAt, replayAppend,
      context: [authorityKey(authority), plan] }
  }

  async function handle(channel: string, args: unknown[]) {
    const controller = new AbortController()
    // Burn even a mismatched or malformed attempt, before asynchronous authorization.
    const raw = args[channel === capabilities ? 0 : 1]
    const offered: unknown = raw && typeof raw === 'object' ? Object.getOwnPropertyDescriptor(raw, 'confirmation')?.value : undefined
    const proof = typeof offered === 'string' ? approvals.get(offered) : undefined
    if (typeof offered === 'string') approvals.delete(offered)
    let timer: ReturnType<typeof setTimeout> | undefined
    let deadline = Infinity
    let action = 'invalid'
    let replayAppend = false
    let requestId: string = randomUUID()
    try {
      requireAccess(!closed, 'unavailable')
      const negotiate = channel === capabilities
      const prepare = channel === confirm
      requireAccess(args.length === (negotiate ? 1 : prepare ? 3 : 2), 'invalid')
      const distributing = channel === distributionChannel || (prepare && args[2] === distributionChannel)
      const { caller, confirmation } = parseCaller(args[negotiate ? 0 : 1], controller.signal, negotiate || distributing)
      requestId = caller.requestId ?? requestId
      deadline = caller.deadline
      if (distributing) {
        requireAccess(distribution && caller.nativePrincipal && caller.requestId && (!prepare || !confirmation))
        const id = args[0] && Object.getOwnPropertyDescriptor(args[0], 'projectId')?.value
        requireAccess(typeof id === 'string' && requests.size < 16)
        requests.set(controller, id)
        timer = setTimeout(() => controller.abort(), Math.max(0, caller.deadline - Date.now()))
        const reply = await distribution.handle(distributionChannel, args[0], caller, prepare, confirmation)
        if (!prepare) return reply
        if (!reply.ok) throw Error(reply.code)
        return reply.value
      }
      requireAccess(!confirmation || (!negotiate && !prepare && proof && proof.expiresAt > Date.now()))
      if (negotiate) {
        reset(true)
        return { v: 1, nativeConfirmation: true, projectGrants: true,
          ...(caller.nativePrincipal && distribution?.available(caller) ? { distributionV1: true } : {}),
          staticPackages: !!packages && policyReady, projectArtifacts: !!artifacts?.ready }
      }
      const target = prepare ? args[2] : channel
      const request = parseRequest(target, args[0])
      action = request.action
      const needsProof = ['request', 'apply', 'export', 'append'].includes(action)
      requireAccess(needsProof === (prepare || !!proof))
      requireAccess(requests.size < 16, 'busy')
      requests.set(controller, request.projectId)
      const epoch = revision
      const revocation = counter(request.projectId)
      activePaths.set(controller.signal, request.projectPath)
      const live = (committedRevoke = false) => {
        requireAccess(Date.now() < caller.deadline, 'timeout')
        requireAccess(!closed && epoch === revision && !removing.has(request.projectId) &&
          (selected === undefined || selected === request.projectId))
        // Revoking this ticket synchronously invalidates the project and aborts this controller too.
        requireAccess(counter(request.projectId) === revocation + (committedRevoke ? 1 : 0) &&
          controller.signal.aborted === committedRevoke)
      }
      timer = setTimeout(() => controller.abort(), Math.max(0, caller.deadline - Date.now()))
      live()
      if (request.action === 'append' && previews.get(request.planId)?.projectId === request.projectId) {
        requestPreviews.set(controller.signal, request.planId)
      }
      if (needsProof) {
        const summary = await describe(request, caller, requestId)
        live()
        replayAppend = request.action === 'append' && summary.replayAppend
        const binding = digest([target, request, caller.windowId, caller.subject, env.session, epoch, revocation,
          summary.context, summary.evidence])
        requireAccess(summary.expiresAt > Date.now())
        if (prepare) {
          const challenge = randomUUID()
          approvals.clear()
          approvals.set(challenge, { binding, revocation, evidence: summary.evidence, expiresAt: summary.expiresAt, projectId: request.projectId })
          return { prompt: summary.prompt, challenge, expiresAt: summary.expiresAt }
        }
        requireAccess(proof && proof.binding === binding && proof.revocation === revocation && proof.expiresAt > Date.now())
        proofs.set(controller.signal, proof)
        if (request.action === 'append' && requestPreviews.has(controller.signal)) previews.delete(request.planId)
      }
      let reply
      if (target === grantChannel) {
        reply = await grants.handle(request, caller, requestId)
        audit({ requestId, action, code: reply.ok ? 'ok' : reply.code,
          subjectHash: digest(caller.subject) })
      } else if (target === staticChannel) {
        requireAccess(packages && policyReady, 'unavailable')
        if (action !== 'status') staticWindowActive = true
        reply = await packages.handle(request, caller, requestId)
      } else {
        requireAccess(artifacts?.ready, 'unavailable')
        const artifactRequest = request.action === 'append' && replayAppend
          ? { v: 1, projectId: request.projectId, projectPath: request.projectPath, grantId: request.grantId, action: 'appendStatus', opId: request.opId }
          : request
        reply = await artifacts.handleProjectArtifacts(artifactRequest, caller, requestId)
        live()
        const planId = requestPreviews.get(controller.signal)
        if (!reply.ok && planId) previews.delete(planId)
        if (reply.ok && (action === 'append' || action === 'export')) {
          env.emit('plugins:project-artifacts-changed', { projectId: request.projectId })
        }
      }
      if (reply.ok) requireAccess(env.current(request.projectId, request.projectPath))
      live(target === grantChannel && request.action === 'revoke' && reply.ok)
      if (reply.ok && action === 'request' && selected === undefined) selected = request.projectId
      return reply
    } catch (error) {
      const planId = requestPreviews.get(controller.signal)
      if (planId) previews.delete(planId)
      const code = Date.now() >= deadline ? 'timeout' : controller.signal.aborted ? 'denied' : projectErrorCode(error)
      audit({ requestId, action, code, subjectHash: digest('tauri:main') })
      if (channel === confirm || channel === capabilities) throw Error(code)
      return { ok: false, code, requestId }
    } finally {
      clearTimeout(timer)
      requests.delete(controller)
      proofs.delete(controller.signal)
    }
  }

  return {
    handle, reset,
    switchProject(id: string) {
      if (selected !== id) reset(true)
      selected = id
    },
    revokeProject,
    removing(id: string) {
      removing.add(id)
      revokeProject(id)
    },
    remove(id: string) {
      removing.add(id)
      if (selected === id) selected = undefined
      revokeProject(id)
      try { instances.remove(id) } catch { throw Error('unavailable') }
    },
    added(id: string) { removing.delete(id) },
    close() {
      if (closed) return
      closed = true
      clearInterval(timer)
      reset()
      distribution?.close()
      grants.close()
      try { packages?.close() } finally {
        try { artifacts?.close() } finally { instances.close() }
      }
    },
  }
}


// A future credential provider must supply live host records. None of these
// values can be supplied by a platform RPC, a static manifest or a P6 signoff.
interface WorkflowAuthority {
  installationRoot: string
  lookup(version: string): TrustedInstallation | null
  identity: TrustedIdentityService
  pinnedVersion: WorkflowProductionHost['pinnedVersion']
  manualContinuation: WorkflowProductionHost['manualContinuation']
  input(ref: WorkflowNodeRef): WorkflowNodeDispatchInput | undefined
  budgetRoot(request: WorkflowAuthorization['request']): RootTicket | undefined
  canRefresh: PlatformProduction['canRefresh']
  decision(context: WorkflowAuthorization, session: string): {
    binding: ApprovalBinding
    reference: string
    root: RootTicket
    instanceId: string
  } | undefined
  currentInstance(projectId: string, path: string): string | undefined
}

interface ProductionEnvironment extends ProjectEnvironment {
  headless: Pick<HeadlessService, 'start' | 'get'>
  budget: RootBudget
  workflowAuthority?: WorkflowAuthority
  connectors?: PlatformProduction['connectors']
}

function productionOptions(env: ProductionEnvironment): PlatformProduction {
  const authority = env.workflowAuthority
  const resolver = authority && createPluginVersionResolver(local(authority.installationRoot), version => authority.lookup(version))
  function dispatchHost(): WorkflowProductionHost {
    let admitted: RootTicket | undefined
    return {
      headless: {
        get: id => env.headless.get(id),
        async start(options, owner, signal, warning) {
          const ticket = admitted
          admitted = undefined
          requireAccess(ticket)
          return env.headless.start(options, owner, signal, warning, ticket)
        },
      },
      pinnedVersion: ref => authority?.pinnedVersion(ref) ?? null,
      manualContinuation: (ref, previous) => authority?.manualContinuation(ref, previous) ?? null,
      resolveVersion: pin => resolver?.(pin) ?? null,
      proveBudget(request) {
        // RootBudget.admitCli refuses strict budgets for both opaque CLIs.
        const root = authority?.budgetRoot(request)
        if (!root || !request.budget) return false
        try {
          env.budget.admitCli(root, request.budget)
          return true
        } catch { return false }
      },
      authorize(context) {
        const { request, node, pin, inputDigest } = context
        if (!authority || !env.current(request.projectId, request.cwd) || request.pluginId !== node.agent ||
          request.model !== node.model || !request.budget || request.budget.mode !== 'observe') return false
        const decision = authority.decision(context, env.session)
        if (!decision || !decision.instanceId || decision.instanceId !== authority.currentInstance(request.projectId, request.cwd)) return false
        const { binding, reference, root, instanceId } = decision
        if (binding.projectId !== request.projectId || binding.action !== 'workflow.dispatch' ||
          binding.inputDigest !== digest({ inputDigest, request, pin, instanceId, session: env.session,
            account: node.connectorAccountRef, permissions: node.permissions }) ||
          binding.budgetDigest !== digest(request.budget)) return false
        verifyTrustedApproval(authority.identity, reference, binding)
        env.budget.admitCli(root, request.budget)
        admitted = root
        return true
      },
    }
  }

  return {
    current: env.current,
    connectors: env.connectors ?? {
      // There is no desktop credential vault or independently approved sender.
      ownsAccount: () => false,
      authorizeSetting: () => false,
      authorizeScheduler: () => false,
      hasWriteApproval: () => false,
      resolveTarget: () => null,
      verifyManualRetry: () => false,
      async send(): Promise<never> { throw Error('unavailable') },
    },
    input: ref => authority?.input(ref),
    canRefresh: (ref, attempt, reconcile) => authority?.canRefresh(ref, attempt, reconcile) === true,
    workflow: dispatchHost(),
    dispatchHost,
  }
}

// Take a consistent local snapshot (including WAL contents) before the first
// schema extension. Never restore over a live database or replace an old backup.
function preservePlatform(root: string) {
  const path = join(root, 'plugin-platform.db')
  const backup = path + '.pre-p7'
  if (!existsSync(path) || existsSync(backup)) return
  const db = new DatabaseSync(path)
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='artifacts'").get()) return
    const temporary = backup + '.' + randomUUID()
    db.prepare('VACUUM INTO ?').run(temporary)
    renameSync(temporary, backup)
  } finally {
    db.close()
  }
}

export function createWorkbenchPluginHosts(env: ProductionEnvironment) {
  let projectHost: ReturnType<typeof createProjectBridge> | undefined
  let platform: ReturnType<typeof createPlatformHost> | undefined
  try {
    preservePlatform(env.root)
    try { projectHost = createProjectBridge(env) } catch { env.diagnostic('[plugin-project] unavailable') }
    platform = createPlatformHost(env.root, env.authorize, env.session, { production: productionOptions(env) })
  } catch { env.diagnostic('[plugin-platform] unavailable') }
  const platformHost = {
    async handle(channel: Parameters<ReturnType<typeof createPlatformHost>['handle']>[0], input: unknown) {
      if (!platform) throw Error('unavailable')
      try {
        return await platform.handle(channel, input)
      } catch (error) {
        const code = error instanceof TypeError ? 'invalid' : error instanceof Error &&
          ['busy', 'unavailable', 'timeout', 'too_large'].includes(error.message) ? error.message : 'denied'
        throw Error(code)
      }
    },
    close() { platform?.close() },
  }
  return { projectHost, platformHost }
}

