import type { DatabaseSync } from 'node:sqlite'
import {
  type AddWorkflowNodeInput,
  type CreateWorkflowRunInput,
  canonicalJson,
  parseAddWorkflowNodeInput,
  parseCreateWorkflowRunInput,
  parseWorkflowNodeRef,
  parseWorkflowReconcileInput,
  parseWorkflowReleaseExpiredInput,
  parseWorkflowRunRef,
  parseWorkflowUpgradeInput,
  type WorkflowEvent,
  type WorkflowEventKind,
  type WorkflowNodeRef,
  type WorkflowNodeState,
  type WorkflowNodeView,
  type WorkflowReconcileInput,
  type WorkflowReleaseExpiredInput,
  type WorkflowRunRef,
  type WorkflowRunState,
  type WorkflowRunView,
  type WorkflowUpgradePluginVersionInput,
} from '../../contracts/plugins/platform-workflows'
import { evaluateNodeExecution } from './workflow-dag'
import type { PluginVersionPin } from './plugin-version-resolution'

const schema = `
  CREATE TABLE IF NOT EXISTS workflow_runs(
    run_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, name TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('active','paused','cancelled','failed','completed')),
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS workflow_run_project ON workflow_runs(project_id, run_id);
  CREATE TABLE IF NOT EXISTS workflow_nodes(
    run_id TEXT NOT NULL REFERENCES workflow_runs(run_id), node_id TEXT NOT NULL,
    plugin_version TEXT NOT NULL, agent TEXT NOT NULL, model TEXT NOT NULL,
    inputs_json TEXT NOT NULL, output_artifact TEXT, connector_account_ref TEXT,
    permissions_json TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('waiting','executing','pending_approval','pending_reconcile','succeeded','failed','cancelled','missing_dependency')),
    attempt INTEGER NOT NULL DEFAULT 0, attempt_lease TEXT,
    PRIMARY KEY(run_id, node_id)
  );
  CREATE TABLE IF NOT EXISTS workflow_edges(
    run_id TEXT NOT NULL, from_node TEXT NOT NULL, to_node TEXT NOT NULL,
    PRIMARY KEY(run_id, from_node, to_node),
    FOREIGN KEY(run_id, from_node) REFERENCES workflow_nodes(run_id, node_id),
    FOREIGN KEY(run_id, to_node) REFERENCES workflow_nodes(run_id, node_id)
  );
  CREATE TABLE IF NOT EXISTS workflow_events(
    run_id TEXT NOT NULL REFERENCES workflow_runs(run_id), seq INTEGER NOT NULL,
    at TEXT NOT NULL, kind TEXT NOT NULL, node_id TEXT, detail_json TEXT NOT NULL,
    PRIMARY KEY(run_id, seq)
  );
  CREATE TABLE IF NOT EXISTS workflow_snapshots(
    run_id TEXT PRIMARY KEY REFERENCES workflow_runs(run_id),
    snapshot_json TEXT NOT NULL, updated_at TEXT NOT NULL
  );
`

type Row = Record<string, unknown>
interface SnapshotNode {
  state: WorkflowNodeState
  attempt: number
  attemptLease: string | null
}
interface WorkflowSnapshot {
  lastSeq: number
  runState: WorkflowRunState
  nodes: Record<string, SnapshotNode>
  pluginVersions: Record<string, string>
}

function parseJson(value: unknown, message: string): unknown {
  try {
    return JSON.parse(String(value))
  } catch {
    throw Error(message)
  }
}

function asState(value: unknown): WorkflowNodeState {
  return String(value) as WorkflowNodeState
}

export interface WorkflowStoreOptions {
  now?: () => string
  leaseMs?: number
  pluginVersionAvailable?: (version: string) => boolean
  production?: { schedulerEnabled(input: { projectId: string }): boolean }
}

export interface WorkflowAttemptRef extends WorkflowNodeRef {
  attempt: number
}

export function openWorkflowStore(db: DatabaseSync, options: WorkflowStoreOptions = {}) {
  const clock = options.now ?? (() => new Date().toISOString())
  const leaseMs = options.leaseMs ?? 60_000

  function transaction<T>(write: boolean, fn: () => T): T {
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  }

  const ensureSchema = () => {
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workflow_runs'").get()) return
    transaction(true, () => {
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workflow_runs'").get()) return
      const hasAny = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get()
      const hasCatalog = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='catalog'").get()
      if (!hasAny) {
        db.exec('CREATE TABLE catalog(format INTEGER, min_writer INTEGER, committed INTEGER)')
        db.exec('INSERT INTO catalog VALUES(1, 1, 1)')
        db.exec(schema)
      } else if (hasCatalog && compatible()) {
        db.exec(schema)
      }
    })
  }
  ensureSchema()

  function compatible() {
    try {
      const rows = db.prepare('SELECT format, min_writer, committed FROM catalog').all()
      return rows.length === 1 && rows[0].format === 1 && rows[0].min_writer === 1 && rows[0].committed === 1
    } catch {
      return false
    }
  }

  function guard() {
    if (!compatible()) throw Error('Workflow catalog is read-only')
  }

  function write<T>(fn: () => T) {
    guard()
    return transaction(true, () => {
      guard()
      return fn()
    })
  }

  function getRunRow(projectId: string, runId: string): Row {
    const row = db.prepare('SELECT * FROM workflow_runs WHERE run_id=?').get(runId)
    if (!row) throw Error('Workflow run not found')
    if (String(row.project_id) !== projectId) throw Error('Cross-project workflow access denied')
    return row as Row
  }

  function getNodeRow(projectId: string, runId: string, nodeId: string): Row {
    getRunRow(projectId, runId)
    const row = db.prepare('SELECT * FROM workflow_nodes WHERE run_id=? AND node_id=?').get(runId, nodeId)
    if (!row) throw Error('Workflow node not found')
    return row as Row
  }

  function readSnapshot(runId: string): WorkflowSnapshot {
    const row = db.prepare('SELECT snapshot_json FROM workflow_snapshots WHERE run_id=?').get(runId)
    if (!row) throw Error('Workflow snapshot missing')
    const parsed = parseJson(row.snapshot_json, 'Corrupt workflow snapshot') as WorkflowSnapshot
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.lastSeq !== 'number' ||
      !parsed.nodes ||
      typeof parsed.nodes !== 'object' ||
      !parsed.pluginVersions ||
      typeof parsed.pluginVersions !== 'object'
    ) {
      throw Error('Corrupt workflow snapshot')
    }
    return parsed
  }

  function pluginVersions(runId: string) {
    return { ...readSnapshot(runId).pluginVersions }
  }

  function saveSnapshot(runId: string, lastSeq: number, versions: Record<string, string>, at: string) {
    const run = db.prepare('SELECT state FROM workflow_runs WHERE run_id=?').get(runId)
    if (!run) throw Error('Workflow run not found')
    const nodeRows = db.prepare('SELECT node_id, state, attempt, attempt_lease FROM workflow_nodes WHERE run_id=?').all(runId)
    const nodes: Record<string, SnapshotNode> = {}
    for (const item of nodeRows) {
      const row = item as Row
      nodes[String(row.node_id)] = {
        state: asState(row.state),
        attempt: Number(row.attempt),
        attemptLease: row.attempt_lease === null ? null : String(row.attempt_lease),
      }
    }
    const snapshot: WorkflowSnapshot = {
      lastSeq,
      runState: String(run.state) as WorkflowRunState,
      nodes,
      pluginVersions: versions,
    }
    db.prepare(`
      INSERT INTO workflow_snapshots(run_id, snapshot_json, updated_at) VALUES(?, ?, ?)
      ON CONFLICT(run_id) DO UPDATE SET snapshot_json=excluded.snapshot_json, updated_at=excluded.updated_at
    `).run(runId, JSON.stringify(snapshot), at)
  }

  function appendEvent(runId: string, kind: WorkflowEventKind, nodeId: string | null, detail: unknown, at: string) {
    const row = db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM workflow_events WHERE run_id=?').get(runId)
    const seq = Number(row?.seq ?? 0) + 1
    const detailJson = canonicalJson(detail)
    db.prepare('INSERT INTO workflow_events VALUES(?, ?, ?, ?, ?, ?)').run(runId, seq, at, kind, nodeId, detailJson)
    return { seq, at, kind, nodeId, detail }
  }

  function renderNode(row: Row, state: SnapshotNode, runId: string): WorkflowNodeView {
    return {
      runId,
      nodeId: String(row.node_id),
      pluginVersion: String(row.plugin_version),
      agent: String(row.agent),
      model: String(row.model),
      inputs: parseJson(row.inputs_json, 'Corrupt workflow node'),
      inputsJson: String(row.inputs_json),
      outputArtifact: row.output_artifact === null ? null : String(row.output_artifact),
      connectorAccountRef: row.connector_account_ref === null ? null : String(row.connector_account_ref),
      permissions: parseJson(row.permissions_json, 'Corrupt workflow node'),
      permissionsJson: String(row.permissions_json),
      state: state.state,
      attempt: state.attempt,
      attemptLease: state.attemptLease,
    }
  }

  function renderView(projectId: string, runId: string): WorkflowRunView {
    const run = getRunRow(projectId, runId)
    const snapshot = readSnapshot(runId)
    const nodeRows = db.prepare('SELECT * FROM workflow_nodes WHERE run_id=? ORDER BY node_id').all(runId) as Row[]
    const edgeRows = db.prepare('SELECT from_node, to_node FROM workflow_edges WHERE run_id=? ORDER BY from_node, to_node').all(runId) as Row[]
    const eventRows = db.prepare('SELECT seq, at, kind, node_id, detail_json FROM workflow_events WHERE run_id=? ORDER BY seq').all(runId) as Row[]
    const stateMap: Record<string, SnapshotNode> = {}
    for (const row of nodeRows) {
      const nodeId = String(row.node_id)
      const saved = snapshot.nodes[nodeId]
      stateMap[nodeId] = saved ? { ...saved } : { state: asState(row.state), attempt: Number(row.attempt), attemptLease: row.attempt_lease === null ? null : String(row.attempt_lease) }
    }
    let runState = snapshot.runState
    const versions = { ...snapshot.pluginVersions }
    const events: WorkflowEvent[] = []
    for (const row of eventRows) {
      const seq = Number(row.seq)
      const detail = parseJson(row.detail_json, 'Corrupt workflow event')
      const nodeId = row.node_id === null ? null : String(row.node_id)
      const kind = String(row.kind) as WorkflowEventKind
      events.push({ seq, at: String(row.at), kind, nodeId, detail })
      if (seq <= snapshot.lastSeq) continue
      const data = (detail && typeof detail === 'object' ? detail : {}) as Record<string, unknown>
      const current = nodeId ? stateMap[nodeId] : undefined
      switch (kind) {
        case 'node_added':
          if (nodeId)
            stateMap[nodeId] = {
              state: data.approvalRequired === true ? 'pending_approval' : 'waiting',
              attempt: 0,
              attemptLease: null,
            }
          break
        case 'node_started':
          if (nodeId && current)
            stateMap[nodeId] = {
              state: 'executing',
              attempt: Number(data.attempt),
              attemptLease: typeof data.attemptLease === 'string' ? data.attemptLease : null,
            }
          break
        case 'node_completed':
          if (nodeId && current) stateMap[nodeId] = { ...current, state: 'succeeded', attemptLease: null }
          break
        case 'node_failed':
          if (nodeId && current) stateMap[nodeId] = { ...current, state: 'failed', attemptLease: null }
          break
        case 'node_reconcile_required':
          if (nodeId && current) stateMap[nodeId] = { ...current, state: 'pending_reconcile', attemptLease: null }
          break
        case 'node_approved':
          if (nodeId && current) stateMap[nodeId] = { ...current, state: 'waiting', attemptLease: null }
          break
        case 'node_lease_expired':
          if (nodeId && current) stateMap[nodeId] = { ...current, state: 'pending_reconcile', attemptLease: null }
          break
        case 'node_reconciled':
          if (nodeId && current)
            stateMap[nodeId] = {
              ...current,
              state: data.state === 'failed' ? 'failed' : 'succeeded',
              attemptLease: null,
            }
          break
        case 'node_missing_dependency':
          if (nodeId && current) stateMap[nodeId] = { ...current, state: 'missing_dependency', attemptLease: null }
          break
        case 'plugin_upgraded':
          if (typeof data.plugin === 'string' && typeof data.version === 'string') versions[data.plugin] = data.version
          break
        case 'run_paused':
          runState = 'paused'
          break
        case 'run_resumed':
          runState = 'active'
          break
        case 'run_cancelled':
          runState = 'cancelled'
          break
        default:
          break
      }
    }
    return {
      runId,
      projectId: String(run.project_id),
      name: String(run.name),
      state: runState,
      createdAt: String(run.created_at),
      nodes: nodeRows.map((row) => {
        const nodeId = String(row.node_id)
        const state = stateMap[nodeId] ?? { state: asState(row.state), attempt: Number(row.attempt), attemptLease: null }
        return renderNode(row, state, runId)
      }),
      edges: edgeRows.map((row) => ({ fromNode: String(row.from_node), toNode: String(row.to_node) })),
      events,
      snapshotSeq: snapshot.lastSeq,
      pluginVersions: versions,
    }
  }

  function publicView(projectId: string, runId: string, nodeId?: string): WorkflowRunView | WorkflowNodeView {
    const view = renderView(projectId, runId)
    if (!nodeId) return view
    const node = view.nodes.find((item) => item.nodeId === nodeId)
    if (!node) throw Error('Workflow node not found')
    return node
  }

  function updateNodeState(runId: string, nodeId: string, state: WorkflowNodeState, attempt: number, lease: string | null) {
    db.prepare('UPDATE workflow_nodes SET state=?, attempt=?, attempt_lease=? WHERE run_id=? AND node_id=?').run(state, attempt, lease, runId, nodeId)
  }

  const production = options.production
  if (production && compatible()) {
    write(() => db.exec(`
      CREATE TABLE IF NOT EXISTS workflow_dispatches(
        run_id TEXT NOT NULL, node_id TEXT NOT NULL, attempt INTEGER NOT NULL,
        plugin_version TEXT NOT NULL, digest TEXT NOT NULL, input_digest TEXT NOT NULL,
        job_id TEXT UNIQUE, terminal TEXT CHECK(terminal IN ('succeeded','failed')),
        PRIMARY KEY(run_id,node_id,attempt),
        FOREIGN KEY(run_id,node_id) REFERENCES workflow_nodes(run_id,node_id)
      )
    `))
  }

  function requireScheduler(projectId: string) {
    if (production && production.schedulerEnabled({ projectId }) !== true) throw Error('Workflow scheduler disabled')
  }

  function stateOnly() {
    if (production) throw Error('Trusted workflow receipt required')
  }

  function receipt(ref: WorkflowAttemptRef) {
    return db.prepare('SELECT * FROM workflow_dispatches WHERE run_id=? AND node_id=? AND attempt=?').get(ref.runId, ref.nodeId, ref.attempt)
  }

  const store = {
    get readOnly() {
      return !compatible()
    },

    createRun(input: CreateWorkflowRunInput): WorkflowRunView {
      const value = parseCreateWorkflowRunInput(input)
      return write(() => {
        if (db.prepare('SELECT 1 FROM workflow_runs WHERE run_id=?').get(value.runId)) throw Error('Workflow run already exists')
        const at = String(clock())
        db.prepare('INSERT INTO workflow_runs VALUES(?, ?, ?, ?, ?)').run(value.runId, value.projectId, value.name, 'active', at)
        const initial: Array<{ nodeId: string; state: WorkflowNodeState }> = []
        for (const node of value.nodes) {
          const state: WorkflowNodeState = node.approvalRequired ? 'pending_approval' : 'waiting'
          db.prepare(`
            INSERT INTO workflow_nodes
            (run_id, node_id, plugin_version, agent, model, inputs_json, output_artifact, connector_account_ref, permissions_json, state, attempt, attempt_lease)
            VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL)
          `).run(value.runId, node.nodeId, node.pluginVersion, node.agent, node.model, node.inputsJson, node.outputArtifact, node.connectorAccountRef, node.permissionsJson, state)
          initial.push({ nodeId: node.nodeId, state })
        }
        for (const edge of value.edges) db.prepare('INSERT INTO workflow_edges VALUES(?, ?, ?)').run(value.runId, edge.fromNode, edge.toNode)
        const event = appendEvent(value.runId, 'run_created', null, { name: value.name, nodes: initial, edges: value.edges }, at)
        saveSnapshot(value.runId, event.seq, {}, at)
        return publicView(value.projectId, value.runId) as WorkflowRunView
      })
    },

    getView(input: WorkflowRunRef): WorkflowRunView {
      const value = parseWorkflowRunRef(input)
      return transaction(false, () => renderView(value.projectId, value.runId))
    },

    addNode(input: AddWorkflowNodeInput): WorkflowNodeView {
      const value = parseAddWorkflowNodeInput(input)
      return write(() => {
        const run = getRunRow(value.projectId, value.node.runId)
        if (run.state === 'cancelled' || run.state === 'completed' || run.state === 'failed') throw Error('Workflow run is not active')
        if (db.prepare('SELECT 1 FROM workflow_nodes WHERE run_id=? AND node_id=?').get(value.node.runId, value.node.nodeId)) throw Error('Workflow node already exists')
        const at = String(clock())
        const state: WorkflowNodeState = value.node.approvalRequired ? 'pending_approval' : 'waiting'
        db.prepare(`
          INSERT INTO workflow_nodes
          (run_id, node_id, plugin_version, agent, model, inputs_json, output_artifact, connector_account_ref, permissions_json, state, attempt, attempt_lease)
          VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL)
        `).run(
          value.node.runId,
          value.node.nodeId,
          value.node.pluginVersion,
          value.node.agent,
          value.node.model,
          value.node.inputsJson,
          value.node.outputArtifact,
          value.node.connectorAccountRef,
          value.node.permissionsJson,
          state,
        )
        const versions = pluginVersions(value.node.runId)
        const event = appendEvent(
          value.node.runId,
          'node_added',
          value.node.nodeId,
          {
            nodeId: value.node.nodeId,
            approvalRequired: value.node.approvalRequired,
            pluginVersion: value.node.pluginVersion,
          },
          at,
        )
        saveSnapshot(value.node.runId, event.seq, versions, at)
        return publicView(value.projectId, value.node.runId, value.node.nodeId) as WorkflowNodeView
      })
    },

    startNode(input: WorkflowNodeRef): WorkflowNodeView {
      stateOnly()
      return store.beginDispatch(input)
    },

    recoverProject(input: { projectId: string }): WorkflowNodeView[] {
      if (!production) throw Error('Production workflow store required')
      const expired = store.releaseExpiredLeases(input)
      requireScheduler(input.projectId)
      return expired
    },

    checkDispatch(ref: WorkflowAttemptRef): void {
      if (!production) throw Error('Production workflow store required')
      requireScheduler(ref.projectId)
      const run = getRunRow(ref.projectId, ref.runId)
      const node = getNodeRow(ref.projectId, ref.runId, ref.nodeId)
      const row = receipt(ref)
      if (run.state !== 'active' || node.state !== 'executing' || node.attempt !== ref.attempt ||
        !row || row.job_id !== null || !(Date.parse(String(node.attempt_lease)) > Date.parse(clock()))) {
        throw Error('Invalid workflow lease')
      }
    },

    // Host-only. Never route this method or recordJob through the state RPC.
    beginDispatch(input: WorkflowNodeRef, dispatch?: {
      attempt: number
      pin: PluginVersionPin
      inputDigest: string
      available: boolean
      manual: boolean
    }): WorkflowNodeView {
      const value = parseWorkflowNodeRef(input)
      if (!!production !== !!dispatch) throw Error('Workflow dispatch mode mismatch')
      requireScheduler(value.projectId)
      const outcome = write(() => {
        const run = getRunRow(value.projectId, value.runId)
        if (run.state !== 'active') throw Error('Workflow run is not active')
        const node = getNodeRow(value.projectId, value.runId, value.nodeId)
        const edgeRows = db.prepare('SELECT from_node FROM workflow_edges WHERE run_id=? AND to_node=?').all(value.runId, value.nodeId) as Row[]
        const dependencies = edgeRows.map((edge) => getNodeRow(value.projectId, value.runId, String(edge.from_node)))
        if (dispatch) {
          if (dispatch.attempt !== Number(node.attempt) + 1 || !['waiting', 'missing_dependency', 'pending_approval'].includes(String(node.state))) {
            throw Error('Workflow attempt unavailable')
          }
          if ((node.state === 'missing_dependency') !== dispatch.manual) throw Error('Manual continuation required')
          if (node.state !== 'missing_dependency' && dispatch.pin.version !== node.plugin_version) throw Error('Workflow version mismatch')
          for (const dep of dependencies) {
            const result = receipt({ ...value, nodeId: String(dep.node_id), attempt: Number(dep.attempt) })
            if (result?.terminal !== 'succeeded' || !result.job_id) throw Error('Unverified dependency')
          }
        }
        const available = dispatch ? dispatch.available : options.pluginVersionAvailable ? options.pluginVersionAvailable(String(node.plugin_version)) : true
        const decision = evaluateNodeExecution(
          { state: dispatch && dispatch.manual && node.state === 'missing_dependency' ? 'waiting' : asState(node.state), pluginVersion: String(node.plugin_version) },
          dependencies.map((dep) => ({ state: asState(dep.state) })),
          { pluginVersionAvailable: available, approved: !!dispatch },
        )
        if (!available && node.state !== 'succeeded' && node.state !== 'missing_dependency') {
          const at = String(clock())
          updateNodeState(value.runId, value.nodeId, 'missing_dependency', Number(node.attempt), null)
          const event = appendEvent(value.runId, 'node_missing_dependency', value.nodeId, {
            pluginVersion: String(node.plugin_version), ...(dispatch ? { digest: dispatch.pin.digest } : {}),
          }, at)
          saveSnapshot(value.runId, event.seq, pluginVersions(value.runId), at)
          return { missing: true as const, view: publicView(value.projectId, value.runId, value.nodeId) as WorkflowNodeView }
        }
        if (!decision.executable) throw Error('Workflow node cannot start: ' + decision.reason)
        const at = String(clock())
        const attempt = Number(node.attempt) + 1
        const lease = new Date(Date.parse(at) + leaseMs).toISOString()
        if (dispatch) {
          if (Date.parse(lease) <= Date.parse(at)) throw Error('Invalid dispatch lease')
          if (dispatch.pin.version !== node.plugin_version) {
            db.prepare('UPDATE workflow_nodes SET plugin_version=? WHERE run_id=? AND node_id=?').run(dispatch.pin.version, value.runId, value.nodeId)
          }
          db.prepare(`INSERT INTO workflow_dispatches(run_id,node_id,attempt,plugin_version,digest,input_digest)
            VALUES(?,?,?,?,?,?)`).run(value.runId, value.nodeId, attempt, dispatch.pin.version, dispatch.pin.digest, dispatch.inputDigest)
        }
        updateNodeState(value.runId, value.nodeId, 'executing', attempt, lease)
        const event = appendEvent(value.runId, 'node_started', value.nodeId, {
          attempt, attemptLease: lease, ...(dispatch ? { previousVersion: node.plugin_version, ...dispatch.pin, inputDigest: dispatch.inputDigest } : {}),
        }, at)
        saveSnapshot(value.runId, event.seq, pluginVersions(value.runId), at)
        return { missing: false as const, view: publicView(value.projectId, value.runId, value.nodeId) as WorkflowNodeView }
      })
      if (outcome.missing) throw Error('Workflow node cannot start: missing_dependency')
      return outcome.view
    },

    dispatchStatus(ref: WorkflowAttemptRef) {
      if (!production) throw Error('Production workflow store required')
      return transaction(false, () => {
        const node = publicView(ref.projectId, ref.runId, ref.nodeId) as WorkflowNodeView
        const row = receipt(ref)
        if (!row || node.attempt !== ref.attempt) throw Error('Workflow attempt not found')
        return { node, jobId: row.job_id === null ? null : String(row.job_id), digest: String(row.digest), inputDigest: String(row.input_digest) }
      })
    },

    recordJob(ref: WorkflowAttemptRef, jobId: string | null, status: 'running' | 'succeeded' | 'failed' | 'unknown', reconcile = false): WorkflowNodeView {
      if (!production) throw Error('Production workflow store required')
      return write(() => {
        const node = getNodeRow(ref.projectId, ref.runId, ref.nodeId)
        const row = receipt(ref)
        if (!row || node.attempt !== ref.attempt || (row.job_id !== null && row.job_id !== jobId)) throw Error('Workflow receipt mismatch')
        if (row.terminal) return publicView(ref.projectId, ref.runId, ref.nodeId) as WorkflowNodeView
        if (jobId) {
          db.prepare('UPDATE workflow_dispatches SET job_id=? WHERE run_id=? AND node_id=? AND attempt=?')
            .run(jobId, ref.runId, ref.nodeId, ref.attempt)
        }
        const at = String(clock())
        const expired = !(Date.parse(String(node.attempt_lease)) > Date.parse(at))
        const terminal = jobId && (status === 'succeeded' || status === 'failed') ? status : null
        const reconciled = reconcile && node.state === 'pending_reconcile' && row.job_id === jobId && !!terminal
        if (reconciled || (node.state === 'executing' && (expired || !jobId || status === 'unknown' || terminal))) {
          const state = expired && !reconciled ? 'pending_reconcile' : terminal ?? 'pending_reconcile'
          updateNodeState(ref.runId, ref.nodeId, state, ref.attempt, null)
          if (state !== 'pending_reconcile') {
            db.prepare('UPDATE workflow_dispatches SET terminal=? WHERE run_id=? AND node_id=? AND attempt=?')
              .run(state, ref.runId, ref.nodeId, ref.attempt)
          }
          const kind = state === 'succeeded' ? 'node_completed' : state === 'failed' ? 'node_failed' : 'node_reconcile_required'
          const event = appendEvent(ref.runId, reconciled ? 'node_reconciled' : kind, ref.nodeId, { attempt: ref.attempt, jobId, state }, at)
          saveSnapshot(ref.runId, event.seq, pluginVersions(ref.runId), at)
        }
        return publicView(ref.projectId, ref.runId, ref.nodeId) as WorkflowNodeView
      })
    },

    completeNode(input: WorkflowNodeRef): WorkflowNodeView {
      stateOnly()
      const value = parseWorkflowNodeRef(input)
      return write(() => {
        const node = getNodeRow(value.projectId, value.runId, value.nodeId)
        if (node.state === 'succeeded') throw Error('Succeeded workflow node cannot be changed')
        if (node.state !== 'executing') throw Error('Workflow node is not executing')
        const at = String(clock())
        updateNodeState(value.runId, value.nodeId, 'succeeded', Number(node.attempt), null)
        const event = appendEvent(value.runId, 'node_completed', value.nodeId, { attempt: Number(node.attempt) }, at)
        saveSnapshot(value.runId, event.seq, pluginVersions(value.runId), at)
        return publicView(value.projectId, value.runId, value.nodeId) as WorkflowNodeView
      })
    },

    failNode(input: WorkflowNodeRef, error?: string): WorkflowNodeView {
      stateOnly()
      const value = parseWorkflowNodeRef(input)
      return write(() => {
        const node = getNodeRow(value.projectId, value.runId, value.nodeId)
        if (node.state === 'succeeded') throw Error('Succeeded workflow node cannot be changed')
        if (node.state !== 'executing') throw Error('Workflow node is not executing')
        const at = String(clock())
        updateNodeState(value.runId, value.nodeId, 'failed', Number(node.attempt), null)
        const event = appendEvent(
          value.runId,
          'node_failed',
          value.nodeId,
          {
            attempt: Number(node.attempt),
            ...(error ? { error: error.slice(0, 1_024) } : {}),
          },
          at,
        )
        saveSnapshot(value.runId, event.seq, pluginVersions(value.runId), at)
        return publicView(value.projectId, value.runId, value.nodeId) as WorkflowNodeView
      })
    },

    markPendingReconcile(input: WorkflowNodeRef, reason?: string): WorkflowNodeView {
      stateOnly()
      const value = parseWorkflowNodeRef(input)
      return write(() => {
        const node = getNodeRow(value.projectId, value.runId, value.nodeId)
        if (node.state === 'succeeded') throw Error('Succeeded workflow node cannot be changed')
        if (node.state === 'pending_reconcile') return publicView(value.projectId, value.runId, value.nodeId) as WorkflowNodeView
        if (node.state !== 'executing') throw Error('Workflow node is not executing')
        const at = String(clock())
        updateNodeState(value.runId, value.nodeId, 'pending_reconcile', Number(node.attempt), null)
        const event = appendEvent(
          value.runId,
          'node_reconcile_required',
          value.nodeId,
          {
            attempt: Number(node.attempt),
            ...(reason ? { reason: reason.slice(0, 1_024) } : {}),
          },
          at,
        )
        saveSnapshot(value.runId, event.seq, pluginVersions(value.runId), at)
        return publicView(value.projectId, value.runId, value.nodeId) as WorkflowNodeView
      })
    },

    approveNode(input: WorkflowNodeRef): WorkflowNodeView {
      stateOnly()
      const value = parseWorkflowNodeRef(input)
      return write(() => {
        const node = getNodeRow(value.projectId, value.runId, value.nodeId)
        if (node.state !== 'pending_approval') throw Error('Workflow node is not pending approval')
        const at = String(clock())
        updateNodeState(value.runId, value.nodeId, 'waiting', Number(node.attempt), null)
        const event = appendEvent(value.runId, 'node_approved', value.nodeId, {}, at)
        saveSnapshot(value.runId, event.seq, pluginVersions(value.runId), at)
        return publicView(value.projectId, value.runId, value.nodeId) as WorkflowNodeView
      })
    },

    releaseExpiredLeases(input: WorkflowReleaseExpiredInput): WorkflowNodeView[] {
      const value = parseWorkflowReleaseExpiredInput(input)
      if (production && value.now !== undefined) throw Error('Host clock required')
      return write(() => {
        const now = value.now ?? String(clock())
        const nowMs = Date.parse(now)
        if (!Number.isFinite(nowMs)) throw Error('Invalid lease time')
        const rows = db
          .prepare(`
          SELECT n.* FROM workflow_nodes n JOIN workflow_runs r ON r.run_id = n.run_id
          WHERE r.project_id=? AND n.state='executing'
          ORDER BY n.run_id, n.node_id
        `)
          .all(value.projectId) as Row[]
        const changed: WorkflowNodeRef[] = []
        for (const node of rows) {
          const lease = String(node.attempt_lease)
          if (Date.parse(lease) > nowMs || (!production && !Number.isFinite(Date.parse(lease)))) continue
          const runId = String(node.run_id)
          const nodeId = String(node.node_id)
          const at = String(clock())
          updateNodeState(runId, nodeId, 'pending_reconcile', Number(node.attempt), null)
          const event = appendEvent(runId, 'node_lease_expired', nodeId, { attempt: Number(node.attempt), expiredLease: lease }, at)
          saveSnapshot(runId, event.seq, pluginVersions(runId), at)
          changed.push({ projectId: value.projectId, runId, nodeId })
        }
        return changed.map((item) => publicView(item.projectId, item.runId, item.nodeId) as WorkflowNodeView)
      })
    },

    reconcileNode(input: WorkflowReconcileInput): WorkflowNodeView {
      stateOnly()
      const value = parseWorkflowReconcileInput(input)
      return write(() => {
        const node = getNodeRow(value.projectId, value.runId, value.nodeId)
        if (node.state !== 'pending_reconcile') throw Error('Workflow node is not pending reconcile')
        const at = String(clock())
        updateNodeState(value.runId, value.nodeId, value.state, Number(node.attempt), null)
        const event = appendEvent(value.runId, 'node_reconciled', value.nodeId, { state: value.state }, at)
        saveSnapshot(value.runId, event.seq, pluginVersions(value.runId), at)
        return publicView(value.projectId, value.runId, value.nodeId) as WorkflowNodeView
      })
    },

    markMissingDependency(input: WorkflowNodeRef): WorkflowNodeView {
      stateOnly()
      const value = parseWorkflowNodeRef(input)
      return write(() => {
        const node = getNodeRow(value.projectId, value.runId, value.nodeId)
        if (node.state === 'succeeded') throw Error('Succeeded workflow node cannot be changed')
        if (node.state === 'missing_dependency') return publicView(value.projectId, value.runId, value.nodeId) as WorkflowNodeView
        const at = String(clock())
        updateNodeState(value.runId, value.nodeId, 'missing_dependency', Number(node.attempt), null)
        const event = appendEvent(value.runId, 'node_missing_dependency', value.nodeId, { previousState: String(node.state) }, at)
        saveSnapshot(value.runId, event.seq, pluginVersions(value.runId), at)
        return publicView(value.projectId, value.runId, value.nodeId) as WorkflowNodeView
      })
    },

    upgradePluginVersion(input: WorkflowUpgradePluginVersionInput): WorkflowRunView {
      const value = parseWorkflowUpgradeInput(input)
      return write(() => {
        getRunRow(value.projectId, value.runId)
        const versions = { ...pluginVersions(value.runId), [value.plugin]: value.version }
        const at = String(clock())
        const event = appendEvent(value.runId, 'plugin_upgraded', null, { plugin: value.plugin, version: value.version }, at)
        saveSnapshot(value.runId, event.seq, versions, at)
        return publicView(value.projectId, value.runId) as WorkflowRunView
      })
    },

    pauseRun(input: WorkflowRunRef): WorkflowRunView {
      const value = parseWorkflowRunRef(input)
      return write(() => {
        const run = getRunRow(value.projectId, value.runId)
        if (run.state !== 'active') throw Error('Workflow run is not active')
        const at = String(clock())
        db.prepare('UPDATE workflow_runs SET state=? WHERE run_id=?').run('paused', value.runId)
        const event = appendEvent(value.runId, 'run_paused', null, {}, at)
        saveSnapshot(value.runId, event.seq, pluginVersions(value.runId), at)
        return publicView(value.projectId, value.runId) as WorkflowRunView
      })
    },

    resumeRun(input: WorkflowRunRef): WorkflowRunView {
      const value = parseWorkflowRunRef(input)
      if (production) store.recoverProject({ projectId: value.projectId })
      return write(() => {
        const run = getRunRow(value.projectId, value.runId)
        if (run.state !== 'paused') throw Error('Workflow run is not paused')
        renderView(value.projectId, value.runId)
        const at = String(clock())
        db.prepare('UPDATE workflow_runs SET state=? WHERE run_id=?').run('active', value.runId)
        const event = appendEvent(value.runId, 'run_resumed', null, {}, at)
        saveSnapshot(value.runId, event.seq, pluginVersions(value.runId), at)
        return publicView(value.projectId, value.runId) as WorkflowRunView
      })
    },

    cancelRun(input: WorkflowRunRef): WorkflowRunView {
      const value = parseWorkflowRunRef(input)
      return write(() => {
        const run = getRunRow(value.projectId, value.runId)
        if (run.state !== 'active' && run.state !== 'paused') throw Error('Workflow run cannot be cancelled')
        const at = String(clock())
        db.prepare('UPDATE workflow_runs SET state=? WHERE run_id=?').run('cancelled', value.runId)
        const event = appendEvent(value.runId, 'run_cancelled', null, {}, at)
        saveSnapshot(value.runId, event.seq, pluginVersions(value.runId), at)
        return publicView(value.projectId, value.runId) as WorkflowRunView
      })
    },
  }
  return store
}
