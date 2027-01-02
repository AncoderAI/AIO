import { createHash, randomUUID } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { type PackageChange, type ProjectPackages, parsePackage } from '../../contracts/plugins/packages'
import {
  type GrantedScope, type ProjectOperation, type ProjectReply, type StaticPackageRequest, parseStaticPackageRequest,
} from '../../contracts/plugins/static-packages'
import { openStaticPackages, packageDigest } from './packages'
import type { DesktopCaller, GrantAccess, ProjectGrants } from './project-grants'
import { packageId } from './resolve'

type Approval = {
  sourceId: 'aio'
  publisher: 'aio'
  id: string
  version: string
  sha256: string
  validFrom: number
  expiresAt: number
  revoked: boolean
}

export interface StaticPolicy {
  version: number
  publishedAt: number
  expiresAt: number
  approvals: Approval[]
}

export interface StaticPackageOptions {
  grants: ProjectGrants
  policyDirectory: string
  // Host-only adapter. Return bytes only after verifying protected location, ACLs,
  // administrator provenance and freshness of the head. Refuse links and rollback.
  readProtected(file: string): Uint8Array
  consumeConfirmation(caller: DesktopCaller, projectId: string, planId: string, requestHash: string): boolean
  notify(event: { type: 'static.changed'; projectId: string; epoch: number } | { type: 'static.invalidated' }): void
  audit(event: { requestId: string; action: string; subjectHash: string; code: string; epoch?: number; digest?: string; generation?: number }): void
  now?: () => number
}

const reserved = new Set(['review-checklist', 'handoff-checklist', 'onboarding-guide', 'wiki-search', 'trace-summary'])
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const operations = {
  preview: 'manage', apply: 'manage', status: 'manage', list: 'discover',
  openPanel: 'openPanel', runCommand: 'runCommand', readSkill: 'readSkill',
} as const satisfies Record<StaticPackageRequest['action'], ProjectOperation>

function ensure(value: unknown, code = 'denied'): asserts value {
  if (!value) throw Error(code)
}

// JSON.parse checks grammar. Scan the original tokens as well, before using the
// resulting object, so escaped spellings of a duplicate member cannot disappear.
function strictJson(raw: string) {
  ensure(typeof raw === 'string' && raw.length <= 262144 && !raw.startsWith('\uFEFF') &&
    Buffer.from(raw).toString() === raw)
  const result = JSON.parse(raw)
  const stack: Set<string>[] = []
  const tokens = /"(?:[^"\\]|\\.)*"|[{}[\]]/g
  for (const match of raw.matchAll(tokens)) {
    const token = match[0]
    if (token === '{' || token === '[') {
      ensure(stack.length < 8)
      stack.push(new Set())
    } else if (token === '}' || token === ']') {
      stack.pop()
    } else {
      const decoded: string = JSON.parse(token)
      ensure(Buffer.from(decoded).toString() === decoded)
      let index = match.index! + token.length
      while (index < raw.length && /\s/.test(raw[index])) index++
      if (raw[index] === ':') {
        const fields = stack[stack.length - 1]
        ensure(fields && !fields.has(decoded) && !['__proto__', 'constructor', 'prototype'].includes(decoded))
        fields.add(decoded)
      }
    }
  }
  return result
}

export function decodeStaticJson(bytes: Uint8Array) {
  ensure(bytes instanceof Uint8Array && bytes.length <= 4 * 262144)
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  ensure(!text.startsWith('\uFEFF') && text.length <= 262144)
  return text
}

function exact(value: unknown, fields: string[]) {
  ensure(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field)))
}

function readPolicy(bytes: Uint8Array) {
  const raw = decodeStaticJson(bytes)
  const policy: StaticPolicy = strictJson(raw)
  exact(policy, ['version', 'publishedAt', 'expiresAt', 'approvals'])
  ensure(Number.isSafeInteger(policy.version) && policy.version > 0 && Number.isSafeInteger(policy.publishedAt) &&
    Number.isSafeInteger(policy.expiresAt) && policy.publishedAt < policy.expiresAt && Array.isArray(policy.approvals))
  const entries = new Map<string, Approval>()
  for (const row of policy.approvals) {
    exact(row, ['sourceId', 'publisher', 'id', 'version', 'sha256', 'validFrom', 'expiresAt', 'revoked'])
    ensure(row.sourceId === 'aio' && row.publisher === 'aio' && typeof row.id === 'string' &&
      /^[a-z][a-z0-9.-]{0,63}$/.test(row.id) && typeof row.version === 'string' &&
      /^(0|[1-9]\d{0,8})(\.(0|[1-9]\d{0,8})){2}$/.test(row.version) &&
      typeof row.sha256 === 'string' && /^[a-f0-9]{64}$/.test(row.sha256) && !entries.has(row.sha256) &&
      typeof row.revoked === 'boolean' && Number.isSafeInteger(row.validFrom) &&
      Number.isSafeInteger(row.expiresAt) && row.validFrom < row.expiresAt)
    entries.set(row.sha256, row)
  }
  return { ...policy, entries, digest: packageDigest(raw) }
}

type Policy = ReturnType<typeof readPolicy>

function approved(policy: Policy, digest: string, time: number) {
  const row = policy.entries.get(digest)
  return row && !row.revoked && row.validFrom <= time && time < row.expiresAt ? row : undefined
}

function inspect(raw: string, policy: Policy, time: number) {
  const digest = packageDigest(raw)
  const row = approved(policy, digest, time)
  ensure(row && time >= policy.publishedAt && time < policy.expiresAt)
  strictJson(raw)
  const manifest = parsePackage(raw)
  ensure(manifest.publisher === row.publisher && manifest.id === row.id && manifest.version === row.version &&
    !reserved.has(manifest.id))
  for (const part of manifest.contributions) {
    ensure(part.kind !== 'query' && part.activation === 'manual' && !part.permissions.length)
    const names = [part.id, ...[...part.provides, ...part.requires, ...part.optional].map(cap => cap.name)]
    ensure(names.every(name => !/^symbols\.(lookup|read)$/i.test(name)))
    const text = part.entry.normalize('NFKC')
    // Deliberately narrow prose subset. The desktop must render only a text node.
    ensure(!/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\uFEFF<>~{}$%|&^=;\\/\x60]/u.test(text.replace(/\r\n/g, '\n')))
    ensure(!/(?:symbols\.(lookup|read)|[a-z][a-z0-9+.-]*:(?=\S)|[a-z0-9_-]+\.[a-z]{2,}\b|#!|!\[|\]\(|\w\s*\(|\b(?:eval|exec|import|require|function|javascript|vbscript|powershell|cmd|bash|sh|curl|wget|python|node|wscript|cscript|rundll32|start-process)\b)/i.test(text))
    ensure(!/^\s*(?:rm|del|echo|shutdown|sudo|chmod|start|reg|copy|move|mkdir|rmdir|net|ping|git|npm|pip|Invoke-\w+)\s/im.test(text))
  }
  return { digest, manifest }
}

function degraded(project: ProjectPackages) {
  const locked = new Set(project.locks.map(lock => lock.consumer + ':' + lock.name))
  return project.packages.flatMap(item => item.manifest.contributions.flatMap(part => {
    const consumer = packageId(item) + '#' + part.id
    return part.optional.filter(cap => !locked.has(consumer + ':' + cap.name)).map(cap => ({ consumer, ...cap }))
  }))
}

interface Lease {
  owner: string
  project: string
  policy: string
  epoch: number
  expiresAt: number
}
interface Plan extends Lease {
  delta: PackageChange
  fingerprint: string
  grantId: string
}
interface Handle extends Lease {
  digest: string
  generation: string
  key: string
  kind: string
}

export function createStaticPackageHost(root: string, options: StaticPackageOptions) {
  const now = options.now ?? Date.now
  const directory = options.policyDirectory
  ensure(isAbsolute(directory))
  const trusted = new Set<string>()
  const plans = new Map<string, Plan>()
  const handles = new Map<string, Handle>()
  const cursors = new Map<string, Lease & { offset: number }>()
  let closed = false
  let active: Policy | undefined
  let revision = 0
  const db = new DatabaseSync(join(root, 'plugin-static.db'))
  function validate(raw: string) {
    ensure(active)
    inspect(raw, active, now())
  }
  function open() {
    try {
      const store = openStaticPackages(db, trusted, validate)
      store.collectUnused()
      return store
    } catch (error) {
      db.close()
      throw error
    }
  }
  const store = open()
  const unsubscribe = options.grants.onInvalidated(({ projectId, windowId }) => {
    clear(lease => {
      const [id] = JSON.parse(lease.project)
      return id === projectId && JSON.parse(lease.owner)[1] === windowId
    })
  })

  function clear(matches: (lease: Lease) => boolean) {
    for (const cache of [plans, handles, cursors]) {
      for (const [key, lease] of cache) if (matches(lease)) cache.delete(key)
    }
  }

  function invalidate() {
    revision++
    active = undefined
    trusted.clear()
    clear(() => true)
    options.notify({ type: 'static.invalidated' })
  }

  function read(version?: number) {
    const name = version === undefined ? 'static-packages.json' : 'static-packages.' + version + '.json'
    return readPolicy(options.readProtected(join(directory, name)))
  }

  function refreshPolicy(check: () => void = () => {}) {
    ensure(!closed)
    try {
      const head = read()
      check()
      const time = now()
      ensure(head.publishedAt <= time && time < head.expiresAt)
      const allowed = new Set([...head.entries.keys()].filter(digest => approved(head, digest, time)))
      if (active && (active.digest !== head.digest || trusted.size !== allowed.size ||
        [...trusted].some(digest => !allowed.has(digest)))) invalidate()
      store.write(() => {
        const last = db.prepare('SELECT version,digest FROM static_policy ORDER BY version DESC LIMIT 1').get()
        const previous = Number(last?.version ?? 0)
        ensure(Number.isSafeInteger(previous) && previous >= 0 && previous <= head.version)
        if (previous === head.version) ensure(last?.digest === head.digest)
        const bindings = db.prepare('SELECT DISTINCT digest FROM bindings').all()
        ensure(previous || !bindings.length)
        const isolate = db.prepare('INSERT OR IGNORE INTO static_isolation SELECT project,digest FROM bindings WHERE digest=?')
        // Reconcile each missed full snapshot, including a revoke followed by reapproval.
        if (previous < head.version) {
          let prior = previous && bindings.length ? read(previous) : undefined
          if (prior) ensure(prior.digest === last?.digest && prior.version === previous)
          for (let i = previous && bindings.length ? previous + 1 : head.version; i <= head.version; i++) {
            check()
            const policy = i === head.version ? head : read(i)
            ensure(policy.version === i && policy.publishedAt <= head.publishedAt &&
              (!prior || prior.publishedAt <= policy.publishedAt))
            for (const row of bindings) {
              const digest = String(row.digest)
              if (!approved(policy, digest, policy.publishedAt) ||
                (prior && !approved(prior, digest, policy.publishedAt - 1))) isolate.run(digest)
            }
            db.prepare('INSERT INTO static_policy VALUES(?,?)').run(i, policy.digest)
            prior = policy
          }
        }
        for (const row of bindings) if (!allowed.has(String(row.digest))) isolate.run(row.digest)
        check()
      })
      active = head
      trusted.clear()
      for (const digest of allowed) trusted.add(digest)
      return head
    } catch (error) {
      invalidate()
      throw error
    }
  }

  function perform(request: StaticPackageRequest, caller: DesktopCaller, access: GrantAccess, requestId: string) {
    const { projectKey: project, projectId } = access
    const owner = JSON.stringify([access.subject, access.windowId, access.session, access.generation, access.policyEpoch])
    ensure(!closed)
    ensure(Buffer.byteLength(JSON.stringify(request)) <= access.maxBytes, 'too_large')
    if (request.action === 'status') {
      const result = store.receipt(project, request.opId)
      return result ? { state: 'committed', epoch: result.epoch } : { state: 'unknown' }
    }
    const policy = refreshPolicy(access.check)
    const version = revision
    const check = () => {
      ensure(!closed && version === revision && active === policy && now() < policy.expiresAt)
      const latest = read()
      ensure(latest.digest === policy.digest && [...trusted].every(digest => approved(policy, digest, now())))
      access.check()
    }
    check()
    clear(lease => lease.expiresAt <= now())
    const lease = (epoch: number): Lease => ({
      owner, project, epoch, policy: policy.digest, expiresAt: Math.min(access.expiresAt, policy.expiresAt, now() + 60_000),
    })
    function match<T extends Lease>(item: T | undefined, epoch: number): asserts item is T {
      ensure(item && item.owner === owner && item.project === project && item.policy === policy.digest &&
        item.epoch === epoch && now() < item.expiresAt, 'stale')
    }
    if (request.action === 'preview') {
      ensure(plans.size < 64, 'busy')
      const delta: PackageChange = {}
      if (request.unbind) delta.unbind = request.unbind
      if (request.select) delta.select = request.select
      let addition: ReturnType<typeof inspect> | undefined
      if (request.rawJson !== undefined) {
        addition = inspect(request.rawJson, policy, now())
        delta.bind = [request.rawJson]
      }
      const result = store.preview(project, delta)
      const { epoch, diff, repair, next } = result
      const planId = randomUUID()
      const plan = { ...lease(epoch), fingerprint: hash(result), delta, grantId: request.grantId }
      const value = {
        planId, epoch, diff, repair, locks: next.locks, degraded: degraded(next), expiresAt: plan.expiresAt,
        ...(addition ? { digest: addition.digest, publisher: addition.manifest.publisher, id: addition.manifest.id,
          version: addition.manifest.version, permissions: [], sourceId: request.sourceId } : {}),
      }
      ensure(Buffer.byteLength(JSON.stringify(value)) <= access.maxBytes)
      check()
      plans.set(planId, plan)
      return value
    }
    if (request.action === 'apply') {
      const { expectedEpoch, planId, opId } = request
      const requestHash = hash([access.subject, project, planId, expectedEpoch, opId])
      let expiresAt = Infinity
      const outcome = store.apply(project, {
        expectedEpoch, opId, requestHash,
        check() {
          check()
          ensure(now() < expiresAt, 'stale')
        },
      }, () => {
        const plan = plans.get(planId)
        match(plan, expectedEpoch)
        ensure(plan.grantId === request.grantId)
        expiresAt = plan.expiresAt
        // Freeze before checking dependent locks and holds. Keep the plan on busy.
        if (plan.delta.unbind?.length) clear(item => item.project === project && !('delta' in item))
        return {
          delta: plan.delta,
          compare(result) {
            ensure(plan.fingerprint === hash(result) && plans.get(planId) === plan, 'conflict')
            ensure(options.consumeConfirmation(caller, projectId, planId, requestHash) === true)
            plans.delete(planId)
            // No await or external dispatch between freeze and commit. Late reads
            // re-enter through the epoch/handle checks after their authorization.
            clear(item => item.project === project)
          },
        }
      })
      if (outcome.committed) {
        options.notify({ type: 'static.changed', projectId, epoch: outcome.result.epoch })
        try { store.collectUnused() } catch { /* retry unreferenced tickets on reopen */ }
      }
      check()
      return outcome.result
    }
    const state = store.project(project)
    const { epoch } = state
    const generation = (digest: string) => {
      const value = state.rows.find(item => item.digest === digest)?.generation
      ensure(typeof value === 'string' && value)
      return value
    }
    if (request.action === 'list') {
      let offset = 0
      if (request.cursor) {
        const cursor = cursors.get(request.cursor)
        match(cursor, epoch)
        offset = cursor.offset
        cursors.delete(request.cursor)
      }
      const missing = degraded(state)
      const parts = state.packages.flatMap(binding => binding.manifest.contributions.map(part => ({ binding, part })))
      ensure(handles.size + 32 <= 8192 && cursors.size < 512, 'busy')
      const items = parts.slice(offset, offset + 32).map(({ binding, part }) => {
        const key = packageId(binding) + '#' + part.id
        const handle = randomUUID()
        const { digest, manifest } = binding
        handles.set(handle, { ...lease(epoch), key, kind: part.kind, digest, generation: generation(digest) })
        return {
          handle, key, kind: part.kind, digest, contributionId: part.id, sourceId: 'aio',
          publisher: manifest.publisher, id: manifest.id, version: manifest.version,
          degraded: missing.filter(cap => cap.consumer === key),
        }
      })
      check()
      if (offset + items.length >= parts.length) return { epoch, items }
      const next = randomUUID()
      cursors.set(next, { ...lease(epoch), offset: offset + items.length })
      return { epoch, items, next }
    }
    const handle = handles.get(request.handle)
    match(handle, epoch)
    const { key, digest, kind } = handle
    const required = { openPanel: 'panel', runCommand: 'command', readSkill: 'skill' }[request.action]
    ensure(kind === required && generation(digest) === handle.generation)
    const binding = state.packages.find(item => item.digest === digest)
    ensure(binding)
    const part = binding.manifest.contributions.find(item => packageId(binding) + '#' + item.id === key)
    ensure(part && part.kind === required && part.activation === 'manual' && !part.permissions.length)
    check()
    ensure(handles.get(request.handle) === handle && now() < handle.expiresAt)
    return { kind, key, digest, epoch, text: part.entry, ...(kind === 'command' ? { auditId: requestId } : {}) }
  }

  async function handle(input: unknown, caller: DesktopCaller, requestId: string = randomUUID()): Promise<ProjectReply<ReturnType<typeof perform>>> {
    let action = 'invalid'
    const subjectHash = hash(caller?.subject ?? '')
    try {
      ensure(caller && caller.subject && caller.windowId)
      caller = { ...caller, deadline: Math.min(caller.deadline, now() + 5000) }
      const request = parseStaticPackageRequest(input)
      action = request.action
      const op = operations[request.action]
      let servedRevision = -1
      const value = await options.grants.withGrant(caller, request, op, access => {
        const result = perform(request, caller, access, requestId)
        servedRevision = revision
        return result
      })
      const access = options.grants.verify(caller, request, op)
      ensure(!closed)
      ensure(Buffer.byteLength(JSON.stringify(value)) <= access.maxBytes, 'too_large')
      if (request.action !== 'status') {
        ensure(revision === servedRevision && active && active.digest === read().digest && now() < active.expiresAt &&
          [...trusted].every(digest => approved(active!, digest, now())))
        if (request.action !== 'apply') {
          const row = db.prepare('SELECT epoch FROM static_epochs WHERE project=?').get(access.projectKey)
          ensure('epoch' in value && Number(row?.epoch ?? 0) === value.epoch, 'stale')
        }
      }
      options.audit({ requestId, action, subjectHash, code: 'ok', generation: access.generation,
        ...('epoch' in value && typeof value.epoch === 'number' ? { epoch: value.epoch } : {}),
        ...('digest' in value && typeof value.digest === 'string' ? { digest: value.digest } : {}) })
      access.check()
      return { ok: true, value }
    } catch (error) {
      const reason = error instanceof Error ? error.message : ''
      const code = reason === 'Artifact held' ? 'busy' :
        ['busy', 'conflict', 'stale', 'timeout', 'too_large'].includes(reason) ? reason :
        ['Repair required', 'Isolated snapshot'].includes(reason) ? 'isolated' : 'denied'
      try { options.audit({ requestId, action, subjectHash, code }) } catch { /* fail closed */ }
      return { ok: false, code, requestId }
    }
  }

  return {
    handle,
    describeApply(request: Extract<StaticPackageRequest, { action: 'apply' }>, caller: DesktopCaller) {
      return options.grants.withGrant(caller, request, 'manage', access => {
        ensure(!closed)
        const policy = read()
        const plan = plans.get(request.planId)
        const owner = JSON.stringify([access.subject, access.windowId, access.session, access.generation, access.policyEpoch])
        ensure(plan && plan.owner === owner && plan.project === access.projectKey && plan.grantId === request.grantId &&
          plan.epoch === request.expectedEpoch && now() < plan.expiresAt && plan.policy === policy.digest &&
          active?.digest === policy.digest && policy.publishedAt <= now() && now() < policy.expiresAt &&
          [...trusted].every(digest => approved(policy, digest, now())), 'stale')
        const result = store.preview(plan.project, plan.delta)
        ensure(hash(result) === plan.fingerprint && result.epoch === plan.epoch, 'stale')
        const packages = result.next.packages.filter(item => result.diff.bound.includes(item.digest))
          .map(({ manifest }) => manifest.publisher + '/' + manifest.id + '@' + manifest.version)
        return { fingerprint: plan.fingerprint, expiresAt: plan.expiresAt, packages,
          diff: result.diff, repair: result.repair, locks: result.next.locks, degraded: degraded(result.next),
          requestHash: hash([access.subject, plan.project, request.planId, plan.epoch, request.opId]) }
      })
    },
    clearWindow(windowId: string) { clear(lease => JSON.parse(lease.owner)[1] === windowId) },
    // Native management UI only. Submit the displayed exact set via preview/unbind.
    // No extra RPC action and no access to quarantined manifests.
    async repairKeys(scope: GrantedScope, caller: DesktopCaller) {
      const keys = await options.grants.withGrant(caller, scope, 'manage', access => {
        refreshPolicy(access.check)
        return store.repairKeys(access.projectKey)
      })
      options.grants.verify(caller, scope, 'manage')
      ensure(!closed)
      return keys
    },
    // Invoke on protected policy publication/expiry, even with no active window.
    refreshPolicy() {
      const { version, digest } = refreshPolicy()
      return { version, digest }
    },
    policyEpoch() {
      const head = read()
      ensure(!closed && active?.digest === head.digest && head.publishedAt <= now() && now() < head.expiresAt)
      ensure([...trusted].every(digest => approved(head, digest, now())))
      return head.version
    },
    close() {
      if (closed) return
      closed = true
      unsubscribe()
      try { invalidate() } finally { db.close() }
    },
  }
}
