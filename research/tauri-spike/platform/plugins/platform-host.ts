import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  type ConnectorSendResult,
  type ExternalConfigResource,
  parseConnectorAccountListInput,
  parseExternalConfigApplyInput,
  parseExternalConfigPlanInput,
  parseExternalConfigRestoreInput,
  requireKey,
  parseWorkflowNodeRef, parseWorkflowReleaseExpiredInput, parseWorkflowRunRef, type WorkflowNodeRef,
} from '../../contracts/plugins/platform-workflows'
import { openArtifactStore } from './artifact-store'
import { type ConnectorProductionHost, openConnectorLedger } from './connector-ledger'
import { applyMerge, planMerge } from './external-config-merge'
import { type Authorize, executionBindingsFor } from './project-resources'
import { openWorkflowStore } from './workflow-store'
import {
  dispatchWorkflowNode, refreshWorkflowAttempt, type WorkflowProductionHost, type WorkflowNodeDispatchInput,
} from './workflow-dispatch'

export interface PlatformProduction {
  connectors: ConnectorProductionHost
  workflow: WorkflowProductionHost
  // Neither the executable inputs nor the decision to reconcile are renderer claims.
  input(ref: WorkflowNodeRef): WorkflowNodeDispatchInput | undefined
  canRefresh(ref: WorkflowNodeRef, attempt: number, reconcile: boolean): boolean
  current(projectId: string, projectPath: string): boolean
  dispatchHost?(): WorkflowProductionHost
}

type PlainInput = Record<string, unknown>

export type PlatformChannel = 'artifacts' | 'workflows' | 'connectors' | 'external-config'

export interface PlatformHostOptions {
  production?: PlatformProduction
  sender?: Parameters<typeof openConnectorLedger>[1] extends infer Options ? (Options extends { sender?: infer Sender } ? Sender : never) : never
  reconciler?: (request: Record<string, unknown>) => ConnectorSendResult | Promise<ConnectorSendResult>
  now?: () => string
  pluginVersionAvailable?: (version: string) => boolean
}

interface ExternalConfigRow {
  project_id: unknown
  resource_id: unknown
  target_path: unknown
  format: unknown
  base_digest: unknown
  base_json: unknown
  installed_digest: unknown
  installed_json: unknown
  last_written_digest: unknown
  user_takeover: unknown
}

function invalid(): never {
  throw new TypeError('Invalid platform request')
}

function parseEnvelope(input: unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid()
  const prototype = Object.getPrototypeOf(input)
  if (prototype !== null && prototype !== Object.prototype) invalid()
  if (Reflect.ownKeys(input).some((key) => typeof key !== 'string')) invalid()
  const field = (key: string) => Object.getOwnPropertyDescriptor(input, key)?.value as unknown
  const projectId = field('projectId')
  const projectPath = field('projectPath')
  const action = field('action')
  if (
    typeof projectId !== 'string' ||
    !projectId.trim() ||
    projectId.length > 256 ||
    typeof projectPath !== 'string' ||
    !projectPath.trim() ||
    projectPath.length > 4_096 ||
    typeof action !== 'string' ||
    !action
  )
    invalid()
  const rest: PlainInput = {}
  for (const key of Object.getOwnPropertyNames(input)) {
    const descriptor = Object.getOwnPropertyDescriptor(input, key)
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value') ||
      ['__proto__', 'constructor', 'prototype'].includes(key)) invalid()
    if (key === 'projectId' || key === 'projectPath' || key === 'action') continue
    rest[key] = field(key)
  }
  return { projectId, projectPath, action, rest }
}

function assertResourceInput(rest: PlainInput, required: string[], optional: string[] = []) {
  const allowed = new Set([...required, ...optional])
  for (const key of Object.keys(rest)) if (!allowed.has(key)) invalid()
  for (const key of required) if (!Object.hasOwn(rest, key)) invalid()
}

function toExternalResource(row: ExternalConfigRow): ExternalConfigResource {
  return {
    resourceId: String(row.resource_id),
    targetPath: String(row.target_path),
    format: String(row.format) as ExternalConfigResource['format'],
    baseDigest: String(row.base_digest),
    baseJson: String(row.base_json),
    installedDigest: String(row.installed_digest),
    installedJson: String(row.installed_json),
    lastWrittenDigest: row.last_written_digest === null ? null : String(row.last_written_digest),
    userTakeover: Number(row.user_takeover) === 1,
  }
}

export function createPlatformHost(root: string, authorize: Authorize, session: string, options: PlatformHostOptions = {}) {
  if (typeof session !== 'string' || !session) throw Error('Platform session is required')
  const db = new DatabaseSync(join(root, 'plugin-platform.db'))
  try {
    return openPlatform(db, root, authorize, session, options)
  } catch (error) {
    db.close()
    throw error
  }
}

function openPlatform(db: DatabaseSync, root: string, authorize: Authorize, session: string, options: PlatformHostOptions) {
  const now = options.now ?? (() => new Date().toISOString())
  const production = options.production
  const artifacts = openArtifactStore(db, { now, strictCatalog: !!production })
  const workflows = openWorkflowStore(db, { now, ...(options.pluginVersionAvailable ? { pluginVersionAvailable: options.pluginVersionAvailable } : {}) })
  const connectors = openConnectorLedger(db, production ? { production: production.connectors, now }
    : { sender: options.sender, reconcile: options.reconciler, now })
  const scheduler = production ? openWorkflowStore(db, { now, production: connectors }) : undefined
  db.exec(`
    CREATE TABLE IF NOT EXISTS external_config_resources(
      project_id TEXT NOT NULL,
      resource_id TEXT NOT NULL,
      target_path TEXT NOT NULL,
      format TEXT NOT NULL,
      base_digest TEXT NOT NULL,
      base_json TEXT NOT NULL,
      installed_digest TEXT NOT NULL,
      installed_json TEXT NOT NULL,
      last_written_digest TEXT,
      user_takeover INTEGER NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(project_id, resource_id)
    )
  `)
  let closed = false
  let startupError: unknown

  function storedTakeover(projectId: string, resourceId: string): boolean {
    const row = db.prepare('SELECT user_takeover FROM external_config_resources WHERE project_id=? AND resource_id=?').get(projectId, resourceId) as { user_takeover: unknown } | undefined
    return !!row && Number(row.user_takeover) === 1
  }

  function saveResource(projectId: string, resource: ExternalConfigResource) {
    db.prepare(`
      INSERT INTO external_config_resources
      (project_id, resource_id, target_path, format, base_digest, base_json, installed_digest, installed_json, last_written_digest, user_takeover, updated_at)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_id, resource_id) DO UPDATE SET
        target_path=excluded.target_path,
        format=excluded.format,
        base_digest=excluded.base_digest,
        base_json=excluded.base_json,
        installed_digest=excluded.installed_digest,
        installed_json=excluded.installed_json,
        last_written_digest=excluded.last_written_digest,
        user_takeover=excluded.user_takeover,
        updated_at=excluded.updated_at
    `).run(
      projectId,
      resource.resourceId,
      resource.targetPath,
      resource.format,
      resource.baseDigest,
      resource.baseJson,
      resource.installedDigest,
      resource.installedJson,
      resource.lastWrittenDigest,
      resource.userTakeover ? 1 : 0,
      String(now()),
    )
  }

  function listResources(projectId: string, resourceId?: string) {
    const rows = (resourceId
      ? db.prepare('SELECT * FROM external_config_resources WHERE project_id=? AND resource_id=? ORDER BY resource_id').all(projectId, resourceId)
      : db.prepare('SELECT * FROM external_config_resources WHERE project_id=? ORDER BY resource_id').all(projectId)) as unknown as ExternalConfigRow[]
    return rows.map((row) => ({ projectId: String(row.project_id), ...toExternalResource(row) }))
  }

  const pendingProjects = production ? [] : (
    db
      .prepare(`
      SELECT DISTINCT a.project_id AS project_id
      FROM external_operations o JOIN connector_accounts a ON a.account_id=o.account_id
      WHERE o.state='pending'
      ORDER BY a.project_id
    `)
      .all() as Array<{ project_id: unknown }>
  ).map((row) => String(row.project_id))

  // Reconcile persisted pending intents before serving any request. Never replays a send.
  const ready = (async () => {
    if (production && !await connectors.startup) throw Error('unavailable')
    for (const projectId of pendingProjects) await connectors.reconcilePending({ projectId })
  })().catch((error) => {
    startupError = error
  })

  async function authorizeRequest(projectId: string, projectPath: string) {
    await authorize(projectId, projectPath)
    if (executionBindingsFor(root, projectId, session).size === 0) {
      throw Error('Platform session is not bound to this project')
    }
  }

  function signoffSummary(projectId: string, artifactId: string, revision: string) {
    const verification = artifacts.verify({ projectId, artifactId, revision })
    const signoffs = verification.signoffs
    const validCount = signoffs.filter((item) => item.valid).length
    return {
      state: !signoffs.length ? 'unsigned' : verification.valid && validCount === signoffs.length ? 'valid' : 'invalid',
      count: signoffs.length,
      validCount,
    }
  }

  async function handleArtifacts(action: string, rest: PlainInput) {
    switch (action) {
      case 'list': {
        const items = artifacts.list(rest as never)
        return items.map((item) => ({
          artifactId: item.artifactId,
          revision: item.revision,
          digest: item.digest,
          createdAt: item.createdAt,
          signoff: signoffSummary(item.projectId, item.artifactId, item.revision),
        }))
      }
      case 'get': {
        const item = artifacts.get(rest as never)
        return {
          ...item,
          signoff: signoffSummary(item.projectId, item.artifactId, item.revision),
        }
      }
      case 'createRevision':
        return artifacts.createRevision(rest as never)
      case 'addRelation':
        return artifacts.addRelation(rest as never)
      case 'signoff':
        return artifacts.signoff(rest as never)
      case 'verify':
        return artifacts.verify(rest as never)
      case 'export':
        return artifacts.export(rest as never)
      default:
        invalid()
    }
  }

  async function handleWorkflows(action: string, rest: PlainInput, projectPath: string) {
    if (action === 'dispatchNode' || action === 'refreshAttempt') {
      if (!production || !scheduler) throw Error('unavailable')
      assertResourceInput(rest, ['projectId', 'runId', 'nodeId'], action === 'dispatchNode' ? ['resumeMissing'] : ['attempt', 'reconcile'])
      const ref = parseWorkflowNodeRef({ projectId: rest.projectId, runId: rest.runId, nodeId: rest.nodeId })
      const live = () => !closed && production.current(ref.projectId, projectPath) &&
        executionBindingsFor(root, ref.projectId, session).size > 0 && connectors.schedulerEnabled({ projectId: ref.projectId })
      if (!live()) throw Error('denied')
      const host = production.dispatchHost?.() ?? production.workflow
      if (action === 'refreshAttempt') {
        const { attempt, reconcile = false } = rest
        if (typeof attempt !== 'number' || !Number.isSafeInteger(attempt) || attempt < 1 || typeof reconcile !== 'boolean') invalid()
        if (!production.canRefresh(ref, attempt, reconcile)) throw Error('denied')
        return refreshWorkflowAttempt(scheduler, host, { ...ref, attempt }, reconcile)
      }
      if (rest.resumeMissing !== undefined && typeof rest.resumeMissing !== 'boolean') invalid()
      const unverified = db.prepare(`
        SELECT 1 FROM workflow_nodes n LEFT JOIN workflow_dispatches d
          ON d.run_id=n.run_id AND d.node_id=n.node_id AND d.attempt=n.attempt
        WHERE n.run_id=? AND ((n.attempt>0 AND d.attempt IS NULL)
          OR (n.state='succeeded' AND (d.terminal IS NULL OR d.terminal!='succeeded'))) LIMIT 1
      `).get(ref.runId)
      if (unverified) throw Error('denied')
      const input = production.input(ref)
      if (!input || input.projectId !== ref.projectId || input.runId !== ref.runId || input.nodeId !== ref.nodeId ||
        input.cwd !== projectPath) throw Error('denied')
      let attempt: number | undefined
      return dispatchWorkflowNode({ store: scheduler, input, resumeMissing: rest.resumeMissing === true,
        production: {
          headless: {
            get: id => host.headless.get(id),
            async start(...args) {
              if (!live()) throw Error('denied')
              const job = await host.headless.start(...args)
              if (!live() && attempt !== undefined) {
                if (job.projectId === ref.projectId && job.pluginId === input.agent) {
                  scheduler.recordJob({ ...ref, attempt }, job.id, 'unknown')
                }
                throw Error('denied')
              }
              return job
            },
          },
          pinnedVersion: key => host.pinnedVersion(key),
          resolveVersion: pin => host.resolveVersion(pin),
          manualContinuation: (key, previous) => live() ? host.manualContinuation(key, previous) : null,
          proveBudget: request => host.proveBudget(request),
          authorize(context) {
            if (!live() || !host.authorize(context)) return false
            attempt = context.request.metadata.attempt
            return true
          },
        } })
    }
    // Protect locked or dispatched runs from direct state changes.
    if (production && scheduler && typeof rest.runId === 'string' && typeof rest.projectId === 'string' &&
      !['start', 'status', 'getView', 'pause', 'resume', 'cancel'].includes(action)) {
      const { projectId, runId } = rest
      if (db.prepare('SELECT 1 FROM workflow_dispatches WHERE run_id=? LIMIT 1').get(runId) ||
        workflows.getView({ projectId, runId }).nodes.some(({ nodeId }) =>
          production.workflow.pinnedVersion({ projectId, runId, nodeId }))) throw Error('denied')
    }
    if (scheduler && action === 'releaseExpired') return scheduler.releaseExpiredLeases(parseWorkflowReleaseExpiredInput(rest))
    if (scheduler && action === 'resume') return scheduler.resumeRun(parseWorkflowRunRef(rest))
    // Missing pins or dispatch receipts must never enable production simulation.
    if (production && scheduler && !['status', 'getView', 'pause', 'cancel'].includes(action)) {
      throw Error('denied')
    }
    switch (action) {
      case 'start':
        return workflows.createRun(rest as never)
      case 'status':
      case 'getView':
        return workflows.getView(rest as never)
      case 'pause':
        return workflows.pauseRun(rest as never)
      case 'resume':
        return workflows.resumeRun(rest as never)
      case 'cancel':
        return workflows.cancelRun(rest as never)
      case 'addNode':
        return workflows.addNode(rest as never)
      case 'startNode':
        return workflows.startNode(rest as never)
      case 'complete':
      case 'completeNode':
        return workflows.completeNode(rest as never)
      case 'approve':
      case 'approveNode':
        return workflows.approveNode(rest as never)
      case 'releaseExpired':
        return workflows.releaseExpiredLeases(rest as never)
      case 'reconcileNode':
        return workflows.reconcileNode(rest as never)
      case 'markMissingDependency':
        return workflows.markMissingDependency(rest as never)
      case 'upgradePluginVersion':
        return workflows.upgradePluginVersion(rest as never)
      default:
        invalid()
    }
  }

  async function handleConnectors(action: string, rest: PlainInput) {
    switch (action) {
      case 'accounts':
        return connectors.accounts(rest as never)
      case 'bindAccount':
        return connectors.bindAccount(rest as never)
      case 'unbindAccount':
        return connectors.unbindAccount(rest as never)
      case 'setWritesEnabled':
        connectors.setWritesEnabled(rest as never)
        return { ok: true }
      case 'setSchedulerEnabled':
        connectors.setSchedulerEnabled(rest as never)
        return { ok: true }
      case 'schedulerEnabled':
        return { enabled: connectors.schedulerEnabled(parseConnectorAccountListInput(rest)) }
      case 'startWrite':
        return connectors.startWrite(rest)
      case 'reconcile':
      case 'reconcilePending':
        return connectors.reconcilePending(rest as never)
      case 'manualRetry':
        return connectors.manualRetry(rest as never)
      case 'operations':
        return connectors.operations(rest as never)
      case 'getOperation':
        return connectors.getOperation(rest as never)
      case 'auditLog':
        return connectors.auditLog(rest as never)
      case 'exportLedger':
        return connectors.exportLedger(parseConnectorAccountListInput(rest))
      default:
        invalid()
    }
  }

  async function handleExternalConfig(action: string, rest: PlainInput) {
    switch (action) {
      case 'plan': {
        const input = parseExternalConfigPlanInput(rest)
        return planMerge(input.base, input.installed, input.observed)
      }
      case 'apply': {
        const input = parseExternalConfigApplyInput(rest)
        if (storedTakeover(input.projectId, input.resourceId)) input.userTakeover = true
        const result = applyMerge(input)
        saveResource(input.projectId, result.resource)
        return result
      }
      case 'restore': {
        const input = parseExternalConfigRestoreInput(rest)
        if (storedTakeover(input.projectId, input.resourceId)) input.userTakeover = true
        const result = applyMerge(input)
        saveResource(input.projectId, result.resource)
        return result
      }
      case 'conflicts': {
        assertResourceInput(rest, ['projectId'], ['resourceId'])
        const projectId = parseConnectorAccountListInput({ projectId: rest.projectId }).projectId
        const resourceId = rest.resourceId === undefined ? undefined : requireKey(rest.resourceId, 'resourceId', 128)
        return listResources(projectId, resourceId)
      }
      default:
        invalid()
    }
  }

  async function handle(channel: PlatformChannel, input: unknown) {
    const { projectId, projectPath, action, rest } = parseEnvelope(input)
    rest.projectId = projectId
    if (closed) throw Error('Platform host closed')
    await ready
    if (startupError || closed) throw Error('unavailable')
    await authorizeRequest(projectId, projectPath)
    if (closed || (production && !production.current(projectId, projectPath))) throw Error('denied')
    let result: unknown
    switch (channel) {
      case 'artifacts':
        result = await handleArtifacts(action, rest)
        break
      case 'workflows':
        result = await handleWorkflows(action, rest, projectPath)
        break
      case 'connectors':
        result = await handleConnectors(action, rest)
        break
      case 'external-config':
        result = await handleExternalConfig(action, rest)
        break
      default:
        invalid()
    }
    if (closed || (production && (!production.current(projectId, projectPath) ||
      !executionBindingsFor(root, projectId, session).size))) throw Error('denied')
    return result
  }

  function close() {
    if (closed) return
    closed = true
    try {
      db.close()
    } catch {
      /* already closed */
    }
  }

  return { handle, close, ready }
}
