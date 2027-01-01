import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { type CreateWorkflowRunInput, parseCreateWorkflowRunInput, parseWorkflowNodeInput, type WorkflowNodeInput } from '../../research/tauri-spike/contracts/plugins/platform-workflows'
import { evaluateNodeExecution, validateWorkflowGraph } from '../../research/tauri-spike/platform/plugins/workflow-dag'
import { openWorkflowStore } from '../../research/tauri-spike/platform/plugins/workflow-store'

const databases: DatabaseSync[] = []
afterEach(() => {
  while (databases.length) {
    try {
      databases.pop()?.close()
    } catch {
      /* already closed */
    }
  }
})

function memoryStore() {
  const db = new DatabaseSync(':memory:')
  databases.push(db)
  let tick = 0
  const store = openWorkflowStore(db, {
    now: () => `2026-01-01T00:00:${String(tick++).padStart(2, '0')}Z`,
    leaseMs: 60_000,
  })
  return { db, store }
}

function nodeInput(nodeId: string, overrides: Partial<WorkflowNodeInput> = {}): WorkflowNodeInput {
  return {
    runId: 'run-1',
    nodeId,
    pluginVersion: 'acme.tool@1.0.0',
    agent: 'omp',
    model: 'model-a',
    inputs: { task: nodeId },
    outputArtifact: null,
    connectorAccountRef: null,
    permissions: ['artifact.write'],
    ...overrides,
  }
}

function runInput(nodes: WorkflowNodeInput[], edges: CreateWorkflowRunInput['edges'] = [], overrides: Partial<CreateWorkflowRunInput> = {}): CreateWorkflowRunInput {
  return { runId: 'run-1', projectId: 'project-a', name: 'Workflow', nodes, edges, ...overrides }
}

describe('platform workflows P6b', () => {
  it('validates DAG input, rejects cycles, self-loops, duplicate ids, unknown fields and node limit', () => {
    expect(parseWorkflowNodeInput(nodeInput('a')).inputsJson).toBe('{"task":"a"}')
    expect(() => parseWorkflowNodeInput({ ...nodeInput('a'), extra: true } as never)).toThrow()
    expect(validateWorkflowGraph(runInput([nodeInput('a'), nodeInput('b')], [{ fromNode: 'a', toNode: 'b' }])).nodes).toHaveLength(2)
    expect(() =>
      validateWorkflowGraph(
        runInput(
          [nodeInput('a'), nodeInput('b')],
          [
            { fromNode: 'a', toNode: 'b' },
            { fromNode: 'b', toNode: 'a' },
          ],
        ),
      ),
    ).toThrow(/cycle/)
    expect(() => validateWorkflowGraph(runInput([nodeInput('a')], [{ fromNode: 'a', toNode: 'a' }]))).toThrow(/self-loop/)
    expect(() => validateWorkflowGraph(runInput([nodeInput('a'), nodeInput('a')]))).toThrow(/nodeId/)
    expect(() => validateWorkflowGraph(runInput([nodeInput('a')], [{ fromNode: 'a', toNode: 'missing' }]))).toThrow(/endpoint/)
    expect(() => validateWorkflowGraph(runInput([{ ...nodeInput('a'), runId: 'run-2' }]))).toThrow(/runId/)
    const tooMany = Array.from({ length: 65 }, (_, index) => nodeInput('n' + index))
    expect(() => validateWorkflowGraph(runInput(tooMany))).toThrow()
    expect(parseCreateWorkflowRunInput(runInput([nodeInput('a')])).runId).toBe('run-1')
  })

  it('evaluates executable node gates purely', () => {
    const waiting = { state: 'waiting' as const, pluginVersion: 'acme.tool@1.0.0' }
    expect(evaluateNodeExecution(waiting, [{ state: 'waiting' }])).toMatchObject({ executable: false, reason: 'waiting_dependencies', effectiveState: 'waiting' })
    expect(evaluateNodeExecution(waiting, [{ state: 'succeeded' }])).toMatchObject({ executable: true, reason: 'ready', effectiveState: 'executing' })
    const approval = { state: 'pending_approval' as const, pluginVersion: 'acme.tool@1.0.0' }
    expect(evaluateNodeExecution(approval, [{ state: 'succeeded' }])).toMatchObject({ executable: false, reason: 'pending_approval' })
    expect(evaluateNodeExecution(approval, [{ state: 'succeeded' }], { approved: true })).toMatchObject({ executable: true, reason: 'ready' })
    expect(evaluateNodeExecution(waiting, [], { pluginVersionAvailable: false })).toMatchObject({ executable: false, effectiveState: 'missing_dependency', reason: 'missing_dependency' })
    expect(evaluateNodeExecution({ ...waiting, state: 'succeeded' }, [])).toMatchObject({ executable: false, reason: 'succeeded' })
    expect(evaluateNodeExecution({ ...waiting, state: 'pending_reconcile' }, [])).toMatchObject({ executable: false, reason: 'needs_reconcile' })
  })

  it('never reruns succeeded nodes and keeps events and snapshot view consistent', () => {
    const { db, store } = memoryStore()
    const view = store.createRun(runInput([nodeInput('a'), nodeInput('b')], [{ fromNode: 'a', toNode: 'b' }]))
    expect(view.state).toBe('active')
    expect(view.nodes.map((node) => node.state)).toEqual(['waiting', 'waiting'])
    expect(view.events.map((event) => event.kind)).toEqual(['run_created'])

    expect(() => store.startNode({ projectId: 'project-a', runId: 'run-1', nodeId: 'b' })).toThrow(/waiting_dependencies/)
    const firstRun = store.startNode({ projectId: 'project-a', runId: 'run-1', nodeId: 'a' })
    expect(firstRun).toMatchObject({ state: 'executing', attempt: 1 })
    expect(firstRun.attemptLease).toBe('2026-01-01T00:01:01.000Z')
    const complete = store.completeNode({ projectId: 'project-a', runId: 'run-1', nodeId: 'a' })
    expect(complete).toMatchObject({ state: 'succeeded', attempt: 1, attemptLease: null })
    expect(() => store.completeNode({ projectId: 'project-a', runId: 'run-1', nodeId: 'a' })).toThrow(/Succeeded/)
    expect(() => store.startNode({ projectId: 'project-a', runId: 'run-1', nodeId: 'a' })).toThrow(/succeeded/)
    const after = store.getView({ projectId: 'project-a', runId: 'run-1' })
    expect(after.nodes.find((node) => node.nodeId === 'a')).toMatchObject({ state: 'succeeded', attempt: 1 })
    expect(after.events.map((event) => event.kind)).toEqual(['run_created', 'node_started', 'node_completed'])
    expect(after.snapshotSeq).toBe(3)
    expect(after.events.at(-1)?.seq).toBe(after.snapshotSeq)
    const snapshot = db.prepare('SELECT snapshot_json FROM workflow_snapshots WHERE run_id=?').get('run-1') as { snapshot_json: string }
    const parsed = JSON.parse(snapshot.snapshot_json) as { lastSeq: number; nodes: Record<string, { state: string; attempt: number }> }
    expect(parsed.lastSeq).toBe(3)
    expect(parsed.nodes.a).toMatchObject({ state: 'succeeded', attempt: 1 })

    const secondRun = store.startNode({ projectId: 'project-a', runId: 'run-1', nodeId: 'b' })
    expect(secondRun.attempt).toBe(1)
    store.completeNode({ projectId: 'project-a', runId: 'run-1', nodeId: 'b' })
    expect(store.getView({ projectId: 'project-a', runId: 'run-1' }).nodes.every((node) => node.state === 'succeeded')).toBe(true)
  })

  it('releases expired leases to pending_reconcile without auto retry and reconciles manually', () => {
    const { store } = memoryStore()
    store.createRun(runInput([nodeInput('a'), nodeInput('b')]))
    const started = store.startNode({ projectId: 'project-a', runId: 'run-1', nodeId: 'a' })
    store.startNode({ projectId: 'project-a', runId: 'run-1', nodeId: 'b' })
    expect(started.attemptLease).toBe('2026-01-01T00:01:01.000Z')
    expect(store.releaseExpiredLeases({ projectId: 'project-a', now: '2026-01-01T00:00:59Z' })).toEqual([])
    const expired = store.releaseExpiredLeases({ projectId: 'project-a', now: '2026-01-01T00:02:00Z' })
    expect(expired).toHaveLength(2)
    expect(expired[0]).toMatchObject({ state: 'pending_reconcile', attempt: 1, attemptLease: null })
    expect(() => store.startNode({ projectId: 'project-a', runId: 'run-1', nodeId: 'a' })).toThrow(/pending_reconcile|needs_reconcile/)
    expect(store.getView({ projectId: 'project-a', runId: 'run-1' }).nodes.find((node) => node.nodeId === 'a')?.attempt).toBe(1)
    const reconciled = store.reconcileNode({ projectId: 'project-a', runId: 'run-1', nodeId: 'a', state: 'succeeded' })
    expect(reconciled).toMatchObject({ state: 'succeeded', attempt: 1, attemptLease: null })
    const failed = store.reconcileNode({ projectId: 'project-a', runId: 'run-1', nodeId: 'b', state: 'failed' })
    expect(failed.state).toBe('failed')
    expect(() => store.reconcileNode({ projectId: 'project-a', runId: 'run-1', nodeId: 'a', state: 'failed' })).toThrow(/pending reconcile/)
    const view = store.getView({ projectId: 'project-a', runId: 'run-1' })
    expect(view.events.filter((event) => event.kind === 'node_lease_expired')).toHaveLength(2)
    expect(view.events.filter((event) => event.kind === 'node_reconciled')).toHaveLength(2)
    expect(view.snapshotSeq).toBe(view.events.at(-1)?.seq)
  })

  it('locks node plugin versions across upgrades and applies new versions only to later nodes', () => {
    const { store } = memoryStore()
    store.createRun(runInput([nodeInput('a', { pluginVersion: 'acme.tool@1.0.0' })]))
    const upgraded = store.upgradePluginVersion({ projectId: 'project-a', runId: 'run-1', plugin: 'acme.tool', version: '2.0.0' })
    expect(upgraded.pluginVersions['acme.tool']).toBe('2.0.0')
    expect(upgraded.nodes.find((node) => node.nodeId === 'a')?.pluginVersion).toBe('acme.tool@1.0.0')
    const added = store.addNode({
      ...nodeInput('b', { pluginVersion: 'acme.tool@2.0.0' }),
      projectId: 'project-a',
    })
    expect(added.pluginVersion).toBe('acme.tool@2.0.0')
    expect(() => store.addNode({ ...nodeInput('c'), projectId: 'project-a', unknown: true } as never)).toThrow()
    const view = store.getView({ projectId: 'project-a', runId: 'run-1' })
    expect(view.nodes.find((node) => node.nodeId === 'a')?.pluginVersion).toBe('acme.tool@1.0.0')
    expect(view.nodes.find((node) => node.nodeId === 'b')?.pluginVersion).toBe('acme.tool@2.0.0')
    expect(view.events.map((event) => event.kind)).toContain('plugin_upgraded')
    expect(view.events.map((event) => event.kind)).toContain('node_added')
  })

  it('requires approval for pending_approval nodes and makes missing dependencies visible but non-executable', () => {
    const { store } = memoryStore()
    store.createRun(runInput([nodeInput('a', { approvalRequired: true }), nodeInput('b')]))
    expect(store.getView({ projectId: 'project-a', runId: 'run-1' }).nodes.find((node) => node.nodeId === 'a')?.state).toBe('pending_approval')
    expect(() => store.startNode({ projectId: 'project-a', runId: 'run-1', nodeId: 'a' })).toThrow(/pending_approval/)
    expect(store.approveNode({ projectId: 'project-a', runId: 'run-1', nodeId: 'a' }).state).toBe('waiting')
    expect(store.startNode({ projectId: 'project-a', runId: 'run-1', nodeId: 'a' }).state).toBe('executing')
    expect(() => store.approveNode({ projectId: 'project-a', runId: 'run-1', nodeId: 'a' })).toThrow(/pending approval/)
    const missing = store.markMissingDependency({ projectId: 'project-a', runId: 'run-1', nodeId: 'b' })
    expect(missing.state).toBe('missing_dependency')
    expect(store.getView({ projectId: 'project-a', runId: 'run-1' }).nodes.find((node) => node.nodeId === 'b')?.state).toBe('missing_dependency')
    expect(() => store.startNode({ projectId: 'project-a', runId: 'run-1', nodeId: 'b' })).toThrow(/missing_dependency/)
    store.completeNode({ projectId: 'project-a', runId: 'run-1', nodeId: 'a' })
    expect(() => store.markMissingDependency({ projectId: 'project-a', runId: 'run-1', nodeId: 'a' })).toThrow(/Succeeded/)
  })

  it('enforces project isolation, pause/resume/cancel and catalog read-only guard', () => {
    const { db, store } = memoryStore()
    store.createRun(runInput([nodeInput('a')]))
    expect(() => store.getView({ projectId: 'project-b', runId: 'run-1' })).toThrow(/Cross-project/)
    expect(() => store.startNode({ projectId: 'project-b', runId: 'run-1', nodeId: 'a' })).toThrow(/Cross-project/)
    expect(() => store.addNode({ ...nodeInput('b'), projectId: 'project-b' })).toThrow(/Cross-project/)
    expect(() => store.upgradePluginVersion({ projectId: 'project-b', runId: 'run-1', plugin: 'acme.tool', version: '2.0.0' })).toThrow(/Cross-project/)
    expect(store.releaseExpiredLeases({ projectId: 'project-b' })).toEqual([])
    expect(store.pauseRun({ projectId: 'project-a', runId: 'run-1' }).state).toBe('paused')
    expect(() => store.startNode({ projectId: 'project-a', runId: 'run-1', nodeId: 'a' })).toThrow(/not active/)
    expect(store.resumeRun({ projectId: 'project-a', runId: 'run-1' }).state).toBe('active')
    expect(store.cancelRun({ projectId: 'project-a', runId: 'run-1' }).state).toBe('cancelled')
    expect(() => store.startNode({ projectId: 'project-a', runId: 'run-1', nodeId: 'a' })).toThrow(/not active/)
    expect(store.getView({ projectId: 'project-a', runId: 'run-1' }).events.map((event) => event.kind)).toEqual(expect.arrayContaining(['run_paused', 'run_resumed', 'run_cancelled']))

    db.exec('UPDATE catalog SET format=2')
    expect(store.readOnly).toBe(true)
    const guarded = openWorkflowStore(db)
    expect(guarded.readOnly).toBe(true)
    expect(() => guarded.createRun(runInput([nodeInput('x', { runId: 'run-2' })], [], { runId: 'run-2' }))).toThrow(/read-only/)
    expect(() => guarded.pauseRun({ projectId: 'project-a', runId: 'run-1' })).toThrow(/read-only/)
    expect(() => guarded.markMissingDependency({ projectId: 'project-a', runId: 'run-1', nodeId: 'a' })).toThrow(/read-only/)

    const second = memoryStore()
    second.store.createRun(runInput([nodeInput('a')]))
    second.db.exec('DROP TABLE catalog')
    expect(openWorkflowStore(second.db).readOnly).toBe(true)
    expect(() => openWorkflowStore(second.db).createRun(runInput([nodeInput('b', { runId: 'run-2' })], [], { runId: 'run-2' }))).toThrow(/read-only/)
  })
})
