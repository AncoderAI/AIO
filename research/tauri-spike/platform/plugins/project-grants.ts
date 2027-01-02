import { randomUUID } from 'node:crypto'
import type { ArtifactExportFormat } from '../../contracts/plugins/platform-workflows'
import {
  type ArtifactScope, type ArtifactVersion, parseArtifactScope, type GrantedScope, type ProjectOperation, type ProjectReply, type ProjectScope, parseProjectGrantRequest,
} from '../../contracts/plugins/static-packages'
import type { Authorize } from './project-resources'

/** Passed out of band by the desktop bridge, never decoded from request fields. */
export interface DesktopCaller {
  windowId: string
  subject: string
  deadline: number // absolute milliseconds, including time spent in the bridge
  signal?: AbortSignal
}

export type { ArtifactScope } from '../../contracts/plugins/static-packages'

export interface ProjectAuthority {
  artifactScope?: ArtifactScope
  canonicalRoot: string
  instanceId: string // persisted by the project registry, replaced on removal/re-add
  generation: number
  policyEpoch: number
  expiresAt: number
  maxBytes: number
}

export interface ProjectGrantOptions {
  session: string
  authorize: Authorize
  // Authenticate this live window, check the current root and organization policy for ALL operations.
  current(caller: DesktopCaller, project: ProjectScope, operations: readonly ProjectOperation[], requestedScope?: ArtifactScope): ProjectAuthority | undefined
  // Consume a separate, one-use native confirmation. Never wait for a dialog inside the RPC.
  consumeConfirmation(caller: DesktopCaller, project: ProjectScope, operations: readonly ProjectOperation[], authority: ProjectAuthority): boolean
  now?: () => number
}

export interface GrantInvalidation {
  type: 'project.invalidated'
  projectId: string
  windowId: string
}

export interface GrantAccess extends ProjectAuthority {
  operations: readonly ProjectOperation[]
  session: string
  subject: string
  windowId: string
  projectId: string
  projectKey: string
  check(): void
}

export function createProjectGrants(options: ProjectGrantOptions) {
  const now = options.now ?? Date.now
  const session = options.session
  if (!session) throw Error('Missing resource session')
  let closed = false
  const listeners = new Set<(event: GrantInvalidation) => void>()
  const revocations = new Set<(grantId: string) => void>()
  const pending = new Set<{ projectId: string; windowId: string; grantId?: string; cancel(): void }>()
  const tickets = new Map<string, {
    windowId: string; subject: string; projectId: string; projectPath: string
    operations: readonly ProjectOperation[]; authority: ProjectAuthority; timer: ReturnType<typeof setTimeout>
    exported?: boolean
  }>()

  function requireLive(ok: unknown): asserts ok {
    if (!ok || closed || options.session !== session) throw Error('Project authorization denied')
  }

  function identity(caller: DesktopCaller, scope: ProjectScope, operations: readonly ProjectOperation[], requestedScope?: ArtifactScope) {
    requireLive(caller.windowId && caller.subject && Number.isFinite(caller.deadline) &&
      now() < caller.deadline && !caller.signal?.aborted)
    const state = options.current(caller, scope, operations, requestedScope)
    requireLive(state && state.instanceId && state.canonicalRoot && Number.isSafeInteger(state.generation) &&
      state.generation >= 0 && Number.isSafeInteger(state.policyEpoch) && state.policyEpoch >= 0 &&
      Number.isSafeInteger(state.maxBytes) && state.maxBytes > 0 && Number.isSafeInteger(state.expiresAt) && now() < state.expiresAt)
    const { canonicalRoot, instanceId, generation, policyEpoch, expiresAt, maxBytes } = state
    const limits = operations.some(op => op.startsWith('artifact.'))
      ? { artifactScope: parseArtifactScope(state.artifactScope, operations) } : {}
    return Object.freeze({ canonicalRoot, instanceId, generation, policyEpoch, expiresAt, maxBytes, ...limits })
  }

  function revoke(grantId: string) {
    const ticket = tickets.get(grantId)
    if (!ticket) return
    tickets.delete(grantId)
    clearTimeout(ticket.timer)
    for (const discard of revocations) {
      try { discard(grantId) } catch { /* continue revocation */ }
    }
    for (const task of pending) if (task.grantId === grantId) task.cancel()
    const { projectId, windowId } = ticket
    for (const notify of listeners) {
      try { notify({ type: 'project.invalidated', projectId, windowId }) } catch { /* continue revocation */ }
    }
  }

  function invalidate(match: (entry: { projectId: string; windowId: string }) => boolean) {
    for (const task of pending) if (match(task)) task.cancel()
    for (const [id, ticket] of [...tickets]) if (match(ticket)) revoke(id)
  }

  function verify(caller: DesktopCaller, scope: GrantedScope, operation: ProjectOperation): GrantAccess {
    const { grantId, projectId, projectPath } = scope
    const ticket = tickets.get(grantId)
    requireLive(ticket && ticket.windowId === caller.windowId && ticket.subject === caller.subject &&
      ticket.projectId === projectId && ticket.projectPath === projectPath && ticket.operations.includes(operation))
    const { authority, operations, windowId, subject } = ticket
    function check() {
      requireLive(caller.windowId === windowId && caller.subject === subject && tickets.get(grantId) === ticket)
      requireLive(now() < caller.deadline && !caller.signal?.aborted)
      try {
        requireLive(now() < authority.expiresAt)
        const current = identity(caller, { v: 1, projectId, projectPath }, operations, authority.artifactScope)
        requireLive(tickets.get(grantId) === ticket && current.expiresAt >= authority.expiresAt &&
          JSON.stringify({ ...current, expiresAt: authority.expiresAt }) === JSON.stringify(authority))
      } catch (error) {
        revoke(grantId)
        throw error
      }
    }
    check()
    return {
      ...authority, session, windowId, subject, projectId, check, operations,
      projectKey: JSON.stringify([projectId, authority.instanceId, authority.canonicalRoot]),
    }
  }

  // Only the host authorization step is asynchronous. The callback, commit and final check
  // run in one event-loop turn. Timed-out native work still occupies its slot until settled.
  function authorized<T>(caller: DesktopCaller, scope: ProjectScope, check: () => void, run: (guard: () => void) => T): Promise<T> {
    if (pending.size >= 16) throw new ProjectGrantError('busy')
    const { projectId, projectPath } = scope
    const deadline = Math.min(caller.deadline, now() + 5000)
    return new Promise<T>((resolve, reject) => {
      let cancelled = false
      function cancel() {
        cancelled = true
        reject(Error('Project request cancelled'))
      }
      const task = { projectId, windowId: caller.windowId, ...('grantId' in scope ? { grantId: String(scope.grantId) } : {}), cancel }
      pending.add(task)
      const timer = setTimeout(() => {
        cancelled = true
        reject(new ProjectGrantError('timeout'))
      }, Math.max(0, deadline - now()))
      caller.signal?.addEventListener('abort', cancel, { once: true })
      const guard = () => {
        if (now() >= deadline) throw new ProjectGrantError('timeout')
        check()
        requireLive(!cancelled && now() < deadline && !caller.signal?.aborted)
      }
      void (async () => {
        try {
          guard()
          try {
            await options.authorize(projectId, projectPath)
          } catch (error) {
            if (task.grantId) revoke(task.grantId)
            throw error
          }
          guard()
          const value = run(guard)
          guard()
          resolve(value)
        } catch (error) {
          reject(error)
        } finally {
          pending.delete(task)
          clearTimeout(timer)
          caller.signal?.removeEventListener('abort', cancel)
        }
      })()
    })
  }

  function describeRequest(caller: DesktopCaller, request: Extract<ReturnType<typeof parseProjectGrantRequest>, { action: 'request' }>) {
    const { projectId, projectPath, operations, artifactScope } = request
    const project = { v: 1 as const, projectId, projectPath }
    const authority = identity(caller, project, operations, artifactScope)
    const check = () => requireLive(JSON.stringify(identity(caller, project, operations, artifactScope)) === JSON.stringify(authority))
    return authorized(caller, project, check, () => authority)
  }

  function withGrant<T>(caller: DesktopCaller, scope: GrantedScope, operation: ProjectOperation, run: (access: GrantAccess) => T) {
    const access = verify(caller, scope, operation)
    return authorized(caller, scope, access.check, check => run({ ...access, check }))
  }

  function checkExport(caller: DesktopCaller, scope: GrantedScope, target: ArtifactVersion & { format: ArtifactExportFormat }) {
    const access = verify(caller, scope, 'artifact.export')
    const allowed = access.artifactScope?.export
    const ticket = tickets.get(scope.grantId)
    requireLive(ticket && !ticket.exported && access.operations.includes('artifact.read') && allowed &&
      allowed.artifactId === target.artifactId && allowed.revision === target.revision &&
      allowed.digest === target.digest && allowed.format === target.format)
    return ticket
  }

  function consumeExport(caller: DesktopCaller, scope: GrantedScope, target: ArtifactVersion & { format: ArtifactExportFormat }) {
    checkExport(caller, scope, target).exported = true
  }

  async function handle(input: unknown, caller: DesktopCaller, requestId: string = randomUUID()): Promise<ProjectReply<{ grantId: string; expiresAt: number } | { revoked: true }>> {
    let issued: string | undefined
    try {
      const request = parseProjectGrantRequest(input)
      if (request.action === 'revoke') {
        const ticket = tickets.get(request.grantId)
        requireLive(ticket && ticket.windowId === caller.windowId && ticket.subject === caller.subject &&
          ticket.projectId === request.projectId && ticket.projectPath === request.projectPath)
        revoke(request.grantId)
        return { ok: true, value: { revoked: true } }
      }
      const { projectId, projectPath } = request
      const scope = Object.freeze({ v: 1 as const, projectId, projectPath })
      const operations = Object.freeze(request.operations)
      const authority = identity(caller, scope, operations, request.artifactScope)
      const { windowId, subject } = caller
      const check = () => requireLive(windowId === caller.windowId && subject === caller.subject &&
        JSON.stringify(identity(caller, scope, operations, request.artifactScope)) === JSON.stringify(authority))
      const value = await authorized(caller, scope, check, guard => {
        requireLive(tickets.size < 1024 && authority.expiresAt - now() <= 2_147_483_647 &&
          options.consumeConfirmation(caller, scope, operations, authority) === true)
        guard()
        const grantId = randomUUID()
        issued = grantId
        const timer = setTimeout(() => revoke(grantId), authority.expiresAt - now())
        timer.unref()
        tickets.set(grantId, { projectId, projectPath, windowId, subject, authority, operations, timer })
        return { grantId, expiresAt: authority.expiresAt }
      })
      check()
      requireLive(tickets.has(value.grantId))
      return { ok: true, value }
    } catch (error) {
      if (issued) revoke(issued)
      return { ok: false, code: error instanceof ProjectGrantError ? error.code : 'denied', requestId }
    }
  }

  const revokeProject = (id: string) => invalidate(entry => entry.projectId === id)
  const revokeWindow = (id: string) => invalidate(entry => entry.windowId === id)
  const reset = () => invalidate(() => true)
  return {
    handle, describeRequest, verify, withGrant, consumeExport,
    assertExport(...args: Parameters<typeof checkExport>) { checkExport(...args) }, revoke, revokeProject, revokeWindow, reset,
    switchProject: revokeWindow, removeProject: revokeProject,
    // Host-only cleanup. Never broadcast grant IDs with project.invalidated.
    onRevoked(discard: (grantId: string) => void) {
      revocations.add(discard)
      return () => revocations.delete(discard)
    },
    onInvalidated(listener: (event: GrantInvalidation) => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    close() {
      closed = true
      reset()
      revocations.clear()
      listeners.clear()
    },
  }
}

export type ProjectGrants = ReturnType<typeof createProjectGrants>

export class ProjectGrantError extends Error {
  constructor(readonly code: 'busy' | 'timeout') {
    super(code)
  }
}
