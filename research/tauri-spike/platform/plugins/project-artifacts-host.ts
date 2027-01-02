import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { canonicalJson, requireText } from '../../contracts/plugins/platform-workflows'
import {
  parseProjectArtifactRequest, ProjectArtifactError, type ProjectArtifactErrorCode,
  type ProjectArtifactRequest, type ProjectArtifactResponse, type ProjectArtifactResults,
} from '../../contracts/plugins/project-artifacts'
import {
  type ArtifactAppendConfirmation, type ArtifactAppendGuard, type ArtifactAppendPlan, openArtifactStore,
} from './artifact-store'
import { type DesktopCaller, type GrantAccess, ProjectGrantError, type ProjectGrants } from './project-grants'

type Action = ProjectArtifactRequest['action']
type Preview = ProjectArtifactResults['previewAppend'] & ArtifactAppendConfirmation
type Lease = { grantId: string; expiresAt: number }
type Pending = Lease & { plan: ArtifactAppendPlan; preview: Preview; owner: string }
type Page = Lease & { generation: string; offset: number; binding: string }

export interface ProjectArtifactHostOptions {
  grants: ProjectGrants
  author(caller: DesktopCaller, projectId: string): string
  // Trusted UI only. Stage the detached draft for display outside the RPC.
  presentAppend(caller: DesktopCaller, plan: ArtifactAppendPlan, preview: Preview): void
  consumeAppendConfirmation(caller: DesktopCaller, confirmation: Preview & { projectId: string; opId: string }): boolean
  audit(event: {
    requestId: string; action: Action | 'invalid'; subjectHash: string; generation?: number
    digest?: string; code: ProjectArtifactErrorCode | 'ok'
  }): void
  now?: () => number
}

const operations = {
  list: 'artifact.read', get: 'artifact.read', verify: 'artifact.read', export: 'artifact.export',
  previewAppend: 'artifact.append', append: 'artifact.append', appendStatus: 'artifact.append',
} as const

function ensure(value: unknown, code: ProjectArtifactErrorCode = 'denied'): asserts value {
  if (!value) throw new ProjectArtifactError(code)
}

function hash(value: unknown) {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

function failure(error: unknown): ProjectArtifactErrorCode {
  if (error instanceof ProjectArtifactError || error instanceof ProjectGrantError) return error.code
  if (error instanceof Error && 'errcode' in error && typeof error.errcode === 'number') {
    switch (error.errcode & 255) {
      case 5:
      case 6: return 'busy'
      case 8: return 'read_only'
      case 11:
      case 26: return 'integrity'
      case 19: return 'conflict'
      default: return 'unavailable'
    }
  }
  if (error instanceof Error && 'code' in error && error.code === 'ERR_INVALID_STATE') return 'unavailable'
  return 'denied'
}

export function createProjectArtifactHost(root: string | DatabaseSync, options: ProjectArtifactHostOptions) {
  const { grants } = options
  const now = options.now ?? Date.now
  let closed = false
  let db: DatabaseSync | undefined
  let store: ReturnType<typeof openArtifactStore> | undefined
  let startup: ProjectArtifactErrorCode = 'unavailable'
  try {
    db = typeof root === 'string' ? new DatabaseSync(join(root, 'plugin-platform.db')) : root
    store = openArtifactStore(db, { strictCatalog: true, now: () => new Date(now()).toISOString() })
  } catch (error) {
    startup = failure(error)
    if (startup === 'denied') startup = 'unavailable'
  }

  const plans = new Map<string, Pending>()
  const pages = new Map<string, Page>()
  // Keep only replay identities, never completed drafts or response bodies.
  const completed = new Map<string, Lease & { binding: string; opId: string }>()
  function discard(match: (lease: Lease) => boolean) {
    for (const cache of [plans, pages, completed]) {
      for (const [id, item] of cache) if (match(item)) cache.delete(id)
    }
  }
  const unsubscribe = grants.onRevoked(id => discard(item => item.grantId === id))

  function execute(request: ProjectArtifactRequest, caller: DesktopCaller, access: GrantAccess, deadline: number) {
    ensure(!closed, 'unavailable')
    ensure(store, startup)
    const scope = access.artifactScope
    ensure(scope)
    const { projectId, projectKey, instanceId, session, windowId, subject, generation, policyEpoch, expiresAt, maxBytes } = access
    ensure(instanceId)
    const subjectId = hash([projectKey, subject])
    const binding = hash({ projectKey, subject, windowId, session, generation, policyEpoch, expiresAt, maxBytes,
      grantId: request.grantId, operations: access.operations, scope })
    const reauthorize = () => {
      ensure(!closed, 'unavailable')
      access.check()
      ensure(now() < deadline, 'timeout')
      return true
    }
    const guard: ArtifactAppendGuard = {
      instanceId,
      reauthorize,
      canRead: ref => access.operations.includes('artifact.read') && ref.projectId === projectId &&
        scope.classifications.includes(ref.classification) && (scope.objects === '*' || scope.objects.some(item =>
          item.artifactId === ref.artifactId && item.revision === ref.revision && item.digest === ref.digest)),
    }
    const timestamp = now()
    discard(item => item.expiresAt <= timestamp)
    const { grantId } = request
    const ttl = Math.min(timestamp + 60_000, expiresAt)
    switch (request.action) {
      case 'list': {
        const query = hash([binding, request.artifactId ?? null])
        const page = request.cursor ? pages.get(request.cursor) : undefined
        if (request.cursor) {
          ensure(page, 'stale')
          ensure(page.binding === query)
          pages.delete(request.cursor)
        }
        const offset = page?.offset ?? 0
        const result = store.listScoped({ projectId, ...(request.artifactId ? { artifactId: request.artifactId } : {}) },
          guard, offset, 50, page?.generation)
        const { items } = result
        if (!result.more) return { items }
        ensure(pages.size < 1024, 'busy')
        const cursor = randomUUID()
        pages.set(cursor, { grantId, binding: query, generation: result.generation, offset: offset + items.length, expiresAt: ttl })
        return { items, cursor }
      }
      case 'get':
      case 'verify': {
        const key = { projectId, artifactId: request.artifactId, revision: request.revision }
        if (request.action === 'verify') {
          const verification = store.verify(key, guard)
          return {
            projectId: verification.projectId,
            artifactId: verification.artifactId,
            revision: verification.revision,
            storedDigest: verification.storedDigest,
            computedDigest: verification.computedDigest,
            valid: verification.valid,
            signoffs: verification.signoffs.map(item => ({ valid: item.valid })),
          } satisfies ProjectArtifactResults['verify']
        }
        const item = store.getScoped(key, guard)
        ensure(Buffer.byteLength(item.contentJson) <= maxBytes && Buffer.byteLength(item.inputsJson) <= maxBytes, 'too_large')
        return item
      }
      case 'export': {
        const { artifactId, revision, expectedDigest, format } = request
        grants.consumeExport(caller, request, { artifactId, revision, digest: expectedDigest, format })
        const result = store.exportVerified({ projectId, artifactId, revision, expectedDigest, format }, guard)
        ensure(Buffer.byteLength(result.content) <= maxBytes, 'too_large')
        return result
      }
      case 'previewAppend': {
        const { draft } = request
        const destination = scope.append
        ensure(destination && scope.classifications.includes(draft.classification))
        ensure(destination.kind === 'new' || destination.artifactId === draft.artifactId)
        ensure(Buffer.byteLength(canonicalJson(draft.content)) <= maxBytes &&
          Buffer.byteLength(canonicalJson(draft.inputs ?? null)) <= maxBytes, 'too_large')
        ensure(plans.size < 64, 'busy')
        const plan: ArtifactAppendPlan = {
          projectId, subjectId, planId: randomUUID(), scopeDigest: binding, draft,
          author: requireText(options.author(caller, projectId), 'author', 128),
          target: destination.kind === 'new' ? { kind: 'new', artifactId: randomUUID() }
            : { kind: 'existing', revision: destination.revision, digest: destination.digest },
        }
        const preview = store.previewAppend(plan, guard)
        options.presentAppend(caller, structuredClone(plan), structuredClone(preview))
        reauthorize()
        plans.set(plan.planId, { grantId, owner: hash([windowId, subject]), plan, preview, expiresAt: ttl })
        const { planId, digest, summary } = preview
        return { planId, digest, summary: { ...summary } }
      }
      case 'append':
      case 'appendStatus': {
        const { opId } = request
        const status = () => store!.appendStatus({ projectId, subjectId, opId }, reauthorize,
          ref => scope.classifications.includes(ref.classification) &&
            (scope.append?.kind === 'new' || scope.append?.artifactId === ref.artifactId), guard.instanceId)
        if (request.action === 'appendStatus') return status()
        const { planId } = request
        const previous = completed.get(planId)
        if (previous) {
          ensure(previous.binding === binding)
          ensure(previous.opId === opId, 'conflict')
          return status()
        }
        const pending = plans.get(planId)
        ensure(pending, 'stale')
        const { plan, preview } = pending
        ensure(plan.scopeDigest === binding)
        plans.delete(planId)
        ensure(completed.size < 4096, 'busy')
        ensure(options.author(caller, projectId) === plan.author)
        ensure(options.consumeAppendConfirmation(caller, { ...structuredClone(preview), projectId, opId }) === true)
        reauthorize()
        ensure(now() < pending.expiresAt, 'stale')
        const receipt = store.appendGuarded(plan, preview, opId, {
          ...guard,
          reauthorize: () => {
            ensure(now() < pending.expiresAt, 'stale')
            ensure(options.author(caller, projectId) === plan.author)
            return reauthorize()
          },
        })
        completed.set(planId, { grantId, binding, opId, expiresAt })
        return receipt
      }
    }
  }

  async function handleProjectArtifacts(input: unknown, caller: DesktopCaller, requestId: string = randomUUID()): Promise<ProjectArtifactResponse> {
    let parsedProjectId: string | undefined
    const event: Parameters<ProjectArtifactHostOptions['audit']>[0] = {
      requestId, action: 'invalid', subjectHash: hash(caller?.subject ?? ''), code: 'denied',
    }
    try {
      ensure(!closed, 'unavailable')
      ensure(caller?.subject && caller.windowId && Number.isFinite(caller.deadline))
      const deadline = Math.min(caller.deadline, now() + 5000)
      const parsed = parseProjectArtifactRequest(input)
      parsedProjectId = parsed.projectId
      event.action = parsed.action
      ensure(now() < deadline, 'timeout')
      const operation = operations[parsed.action]
      const result = await grants.withGrant(caller, parsed, operation, access => {
        event.generation = access.generation
        return execute(parsed, caller, access, deadline)
      })
      let serialized: string | undefined
      try {
        serialized = JSON.stringify(result)
      } catch {
        throw new ProjectArtifactError('unavailable')
      }
      ensure(serialized !== undefined, 'unavailable')
      ensure(Buffer.byteLength(serialized, 'utf8') <= 16 * 1024 * 1024, 'too_large')
      if ('digest' in result) event.digest = result.digest
      event.code = 'ok'
      options.audit({ ...event })
      ensure(!closed, 'unavailable')
      grants.verify(caller, parsed, operation)
      ensure(now() < deadline, 'timeout')
      return { ok: true, value: result }
    } catch (error) {
      const code = failure(error)
      if (parsedProjectId !== undefined && caller?.windowId && caller.subject) {
        const owner = hash([caller.windowId, caller.subject])
        for (const [id, pending] of plans) {
          if (pending.owner === owner && pending.plan.projectId === parsedProjectId) plans.delete(id)
        }
      }
      try { options.audit({ ...event, code }) } catch { /* no raw error logging */ }
      return { ok: false, code, requestId }
    }
  }

  function close() {
    if (closed) return
    closed = true
    unsubscribe()
    discard(() => true)
    if (typeof root === 'string' && db?.isOpen) db.close()
  }

  return {
    handle: handleProjectArtifacts, handleProjectArtifacts, close,
    get ready() { return !closed && !!store && !store.readOnly },
    clearPreviews() { plans.clear() },
    describeAppend(request: Extract<ProjectArtifactRequest, { action: 'append' }>, caller: DesktopCaller) {
      return grants.withGrant(caller, request, 'artifact.append', access => {
        const pending = plans.get(request.planId)
        ensure(!closed && pending && pending.grantId === request.grantId && now() < pending.expiresAt &&
          pending.owner === hash([caller.windowId, caller.subject]) && pending.plan.projectId === access.projectId &&
          pending.plan.author === options.author(caller, access.projectId) &&
          access.artifactScope?.classifications.includes(pending.preview.summary.classification))
        const { draft, target } = pending.plan
        return structuredClone({ preview: pending.preview, expiresAt: pending.expiresAt, draft, target })
      })
    },
  }
}
