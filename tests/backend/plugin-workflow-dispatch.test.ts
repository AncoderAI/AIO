import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WorkflowNodeInput } from '../../research/tauri-spike/contracts/plugins/platform-workflows'
import { HeadlessService, type HeadlessServiceDependencies } from '../../research/tauri-spike/headless/headless-service'
import { freshRoot, RootAdmission } from '../../research/tauri-spike/headless/root-admission'
import { RootBudget } from '../../research/tauri-spike/headless/root-budget'
import { createPlatformHost } from '../../research/tauri-spike/platform/plugins/platform-host'
import { setExecutionBinding } from '../../research/tauri-spike/platform/plugins/project-resources'
import {
  buildWorkflowDispatchRequest,
  createHeadlessWorkflowDispatcher,
  dispatchWorkflowNode,
  parseWorkflowDispatchAgent,
  parseWorkflowDispatchNode,
  toHeadlessStartOptions,
  type WorkflowDispatchRequest,
  type WorkflowHeadlessDispatcher,
} from '../../research/tauri-spike/platform/plugins/workflow-dispatch'
import { openWorkflowStore } from '../../research/tauri-spike/platform/plugins/workflow-store'
import type { HeadlessJob, HeadlessStartOptions } from '../../src/types/api'

const databases: DatabaseSync[] = []
const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  while (cleanups.length) {
    try {
      await cleanups.pop()?.()
    } catch {
      /* cleanup best effort */
    }
  }
  while (databases.length) {
    try {
      databases.pop()?.close()
    } catch {
      /* already closed */
    }
  }
})

function memoryStore(options: { pluginVersionAvailable?: (version: string) => boolean } = {}) {
  const db = new DatabaseSync(':memory:')
  databases.push(db)
  let tick = 0
  const store = openWorkflowStore(db, {
    now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString(),
    leaseMs: 60_000,
    ...options,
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

function createRun(store: ReturnType<typeof memoryStore>['store'], nodes: WorkflowNodeInput[], runId = 'run-1', projectId = 'project-a') {
  return store.createRun({ runId, projectId, name: 'Workflow', nodes, edges: [] })
}

const strictBudget: NonNullable<HeadlessStartOptions['budget']> = {
  mode: 'strict',
  steps: 4,
  durationMs: 60_000,
  tokens: 1_000,
}

function dispatchInput(overrides: Partial<Parameters<typeof dispatchWorkflowNode>[0]['input']> = {}) {
  return {
    projectId: 'project-a',
    runId: 'run-1',
    nodeId: 'a',
    cwd: 'D:/repo/project',
    prompt: 'Review the change',
    agent: 'omp',
    model: 'model-a',
    pluginVersion: 'acme.tool@1.0.0',
    ...overrides,
  }
}

describe('workflow dual CLI dispatch P6d', () => {
  it('rejects unknown or unsupported agents and empty model or plugin version before side effects', async () => {
    expect(() => parseWorkflowDispatchAgent('alien')).toThrow(/Unknown workflow agent/)
    expect(() => parseWorkflowDispatchAgent('codex')).toThrow(/Unsupported workflow agent/)
    expect(() => parseWorkflowDispatchNode({ agent: 'omp', model: ' ', pluginVersion: 'v1' })).toThrow(/model is required/)
    expect(() => parseWorkflowDispatchNode({ agent: 'omp', model: 'model-a', pluginVersion: '' })).toThrow(/plugin version is required/)
    expect(() =>
      buildWorkflowDispatchRequest({
        projectId: 'project-a',
        cwd: 'D:/repo/project',
        prompt: 'Review',
        runId: 'run-1',
        nodeId: 'a',
        attempt: 1,
        agent: 'codex',
        model: 'model-a',
        pluginVersion: 'acme.tool@1.0.0',
      }),
    ).toThrow(/Unsupported workflow agent/)

    const { store } = memoryStore()
    createRun(store, [nodeInput('a', { agent: 'alien' })])
    const dispatcher = vi.fn<WorkflowHeadlessDispatcher>(async () => ({ status: 'succeeded' }))
    await expect(dispatchWorkflowNode({ store, dispatcher, input: dispatchInput({ agent: 'alien' }) })).rejects.toThrow(/Unknown workflow agent/)
    expect(dispatcher).not.toHaveBeenCalled()
    const view = store.getView({ projectId: 'project-a', runId: 'run-1' })
    expect(view.nodes[0]).toMatchObject({ state: 'waiting', attempt: 0 })
    expect(view.events.map((event) => event.kind)).toEqual(['run_created'])
  })

  it('passes locked plugin version, node identity, prompt, model and budget through the request', async () => {
    const { store } = memoryStore()
    createRun(store, [nodeInput('a')])
    store.upgradePluginVersion({ projectId: 'project-a', runId: 'run-1', plugin: 'acme.tool', version: 'acme.tool@2.0.0' })
    let captured: WorkflowDispatchRequest | undefined
    const dispatcher = vi.fn<WorkflowHeadlessDispatcher>(async (request) => {
      captured = request
      return { status: 'succeeded', jobId: 'job-1', output: { ok: true } }
    })
    const budget = { mode: 'observe' as const, steps: 3, durationMs: 30_000, tokens: 500 }
    const node = await dispatchWorkflowNode({
      store,
      dispatcher,
      input: dispatchInput({ budget }),
    })
    expect(node).toMatchObject({ state: 'succeeded', attempt: 1 })
    expect(captured).toEqual({
      projectId: 'project-a',
      cwd: 'D:/repo/project',
      pluginId: 'omp',
      model: 'model-a',
      prompt: 'Review the change',
      metadata: { runId: 'run-1', nodeId: 'a', pluginVersion: 'acme.tool@1.0.0', attempt: 1 },
      budget,
    })
    expect(toHeadlessStartOptions(captured as WorkflowDispatchRequest)).toEqual({
      pluginId: 'omp',
      projectId: 'project-a',
      cwd: 'D:/repo/project',
      prompt: 'Review the change',
      model: 'model-a',
      budget,
    })
    expect(store.getView({ projectId: 'project-a', runId: 'run-1' }).events.map((event) => event.kind)).toEqual(['run_created', 'plugin_upgraded', 'node_started', 'node_completed'])
  })

  it('default headless adapter wraps HeadlessService.start', async () => {
    const { store } = memoryStore()
    createRun(store, [nodeInput('a', { agent: 'claude' })])
    const job: HeadlessJob = { id: 'job-9', pluginId: 'omp', status: 'completed', text: 'done' }
    const headless = { start: vi.fn(async () => job) }
    const dispatcher = createHeadlessWorkflowDispatcher(headless)
    const budget = { mode: 'observe' as const, steps: 2, durationMs: 30_000, tokens: 200 }
    const node = await dispatchWorkflowNode({
      store,
      dispatcher,
      input: dispatchInput({ agent: 'claude', budget }),
    })
    expect(node.state).toBe('succeeded')
    expect(headless.start).toHaveBeenCalledWith(
      {
        pluginId: 'claude',
        projectId: 'project-a',
        cwd: 'D:/repo/project',
        prompt: 'Review the change',
        model: 'model-a',
        budget,
      },
      undefined,
      undefined,
    )
  })

  it('strict budget rejects uncontrolled CLI without launching while a controlled virtual CLI succeeds', async () => {
    const db = new DatabaseSync(':memory:')
    databases.push(db)
    const budget = new RootBudget(db)
    const admission = new RootAdmission(db)
    let launches = 0
    let readiness = 0
    const dependencies: HeadlessServiceDependencies = {
      admission,
      budget,
      authorize: async (_projectId, cwd) => cwd,
      requireReady: async () => {
        readiness += 1
        return 'fake-cli'
      },
      startCoding: async () => {
        launches += 1
        throw Error('uncontrolled CLI must not launch')
      },
      cancelCoding: () => false,
      startOmp: async () => {
        launches += 1
        throw Error('uncontrolled CLI must not launch')
      },
      cancelOmp: async () => false,
      publish: () => {},
    }
    const service = new HeadlessService(dependencies)
    const { store } = memoryStore()
    createRun(store, [nodeInput('a')])
    const rejected = await dispatchWorkflowNode({
      store,
      dispatcher: createHeadlessWorkflowDispatcher(service),
      input: dispatchInput({ budget: strictBudget }),
    })
    expect(rejected.state).toBe('failed')
    expect(launches).toBe(0)
    expect(readiness).toBe(0)
    const rejectedView = store.getView({ projectId: 'project-a', runId: 'run-1' })
    const failed = rejectedView.events.at(-1)
    expect(failed).toMatchObject({ kind: 'node_failed', nodeId: 'a' })
    if (!failed) throw Error('Missing node_failed event')
    expect((failed.detail as { error?: string }).error).toMatch(/Uncontrolled CLI cannot enforce a strict budget/)

    const controlledDb = new DatabaseSync(':memory:')
    databases.push(controlledDb)
    const controlledBudget = new RootBudget(controlledDb)
    const controlledAdmission = new RootAdmission(controlledDb)
    let dispatchCalls = 0
    const fixture: WorkflowHeadlessDispatcher = async (request) => {
      dispatchCalls += 1
      const root = freshRoot(request.projectId)
      controlledAdmission.check(root)
      if (!request.budget) return { status: 'failed', error: 'Missing budget' }
      controlledBudget.open(root, request.budget)
      const charge = {
        id: `${request.metadata.runId}:${request.metadata.nodeId}:${request.metadata.attempt}`,
        kind: 'model' as const,
        payload: JSON.stringify({
          pluginId: request.pluginId,
          model: request.model,
          metadata: request.metadata,
        }),
        input: 12,
        output: 8,
        controlled: true,
      }
      const digest = controlledBudget.reserve(root, charge)
      const permit = controlledBudget.claim(root, charge)
      expect(permit.digest).toBe(digest)
      expect(permit.mode).toBe('strict')
      controlledBudget.settle(root, permit.id, permit.digest, 20)
      return { status: 'succeeded', jobId: 'virtual-job', output: 'ok' }
    }
    const { store: controlledStore } = memoryStore()
    createRun(controlledStore, [nodeInput('a')])
    const accepted = await dispatchWorkflowNode({
      store: controlledStore,
      dispatcher: fixture,
      input: dispatchInput({ budget: strictBudget }),
    })
    expect(accepted).toMatchObject({ state: 'succeeded', attempt: 1 })
    expect(dispatchCalls).toBe(1)
    expect(controlledStore.getView({ projectId: 'project-a', runId: 'run-1' }).events.map((event) => event.kind)).toEqual(['run_created', 'node_started', 'node_completed'])
  })

  it('rejects a strict request whose upper bound cannot be proven', async () => {
    const db = new DatabaseSync(':memory:')
    databases.push(db)
    const budget = new RootBudget(db)
    const admission = new RootAdmission(db)
    const { store } = memoryStore()
    createRun(store, [nodeInput('a')])
    const dispatcher: WorkflowHeadlessDispatcher = async (request) => {
      const root = freshRoot(request.projectId)
      admission.check(root)
      if (!request.budget) return { status: 'failed', error: 'Missing budget' }
      budget.open(root, request.budget)
      budget.reserve(root, {
        id: 'unproven',
        kind: 'model',
        payload: 'virtual',
        input: null,
        output: null,
        controlled: true,
      })
      return { status: 'succeeded', jobId: 'must-not-succeed' }
    }
    const node = await dispatchWorkflowNode({ store, dispatcher, input: dispatchInput({ budget: strictBudget }) })
    expect(node.state).toBe('failed')
    const view = store.getView({ projectId: 'project-a', runId: 'run-1' })
    const failed = view.events.at(-1)
    expect(failed).toMatchObject({ kind: 'node_failed', nodeId: 'a' })
    if (!failed) throw Error('Missing node_failed event')
    expect((failed.detail as { error?: string }).error).toMatch(/Uncontrolled request/)
  })

  it('maps dispatch failure to failed and leaves unknown results pending reconcile without resending', async () => {
    const { store } = memoryStore()
    createRun(store, [nodeInput('a'), nodeInput('b')])
    const failure = vi.fn<WorkflowHeadlessDispatcher>(async () => ({ status: 'failed', error: 'provider launch failed' }))
    const failedNode = await dispatchWorkflowNode({ store, dispatcher: failure, input: dispatchInput() })
    expect(failedNode).toMatchObject({ state: 'failed', attempt: 1 })
    expect(failure).toHaveBeenCalledTimes(1)
    const failedView = store.getView({ projectId: 'project-a', runId: 'run-1' })
    const failedEvent = failedView.events.at(-1)
    expect(failedEvent).toMatchObject({ kind: 'node_failed', nodeId: 'a' })
    if (!failedEvent) throw Error('Missing node_failed event')
    expect((failedEvent.detail as { error?: string }).error).toBe('provider launch failed')

    const unknown = vi.fn<WorkflowHeadlessDispatcher>(async () => ({
      status: 'unknown',
      jobId: 'op-unknown',
      reason: 'connection lost after send',
    }))
    const pending = await dispatchWorkflowNode({ store, dispatcher: unknown, input: dispatchInput({ nodeId: 'b' }) })
    expect(pending).toMatchObject({ state: 'pending_reconcile', attempt: 1 })
    expect(unknown).toHaveBeenCalledTimes(1)
    const pendingView = store.getView({ projectId: 'project-a', runId: 'run-1' })
    expect(pendingView.events.at(-1)).toMatchObject({
      kind: 'node_reconcile_required',
      nodeId: 'b',
      detail: { attempt: 1, reason: 'connection lost after send' },
    })
    await expect(dispatchWorkflowNode({ store, dispatcher: unknown, input: dispatchInput({ nodeId: 'b' }) })).rejects.toThrow(/pending_reconcile|needs_reconcile/)
    expect(unknown).toHaveBeenCalledTimes(1)
    expect(store.getView({ projectId: 'project-a', runId: 'run-1' }).nodes.find((node) => node.nodeId === 'b')).toMatchObject({
      state: 'pending_reconcile',
      attempt: 1,
    })
  })

  it('transitions unavailable plugin versions to missing_dependency through the platform host option', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aio-plugin-dispatch-'))
    const projectPath = join(root, 'project')
    const session = randomUUID()
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    setExecutionBinding(root, 'project-a', 'acme.tool', session, true)
    const host = createPlatformHost(root, async () => {}, session, {
      pluginVersionAvailable: (version) => version === 'acme.tool@1.0.0',
    })
    cleanups.push(() => host.close())
    await host.handle('workflows', {
      projectId: 'project-a',
      projectPath,
      action: 'start',
      runId: 'run-1',
      name: 'Workflow',
      nodes: [nodeInput('available', { pluginVersion: 'acme.tool@1.0.0' }), nodeInput('missing', { pluginVersion: 'acme.tool@2.0.0' })],
      edges: [],
    })
    await expect(host.handle('workflows', { projectId: 'project-a', projectPath, action: 'startNode', runId: 'run-1', nodeId: 'missing' })).rejects.toThrow(/missing_dependency/)
    const view = (await host.handle('workflows', { projectId: 'project-a', projectPath, action: 'status', runId: 'run-1' })) as {
      nodes: Array<{ nodeId: string; state: string }>
      events: Array<{ kind: string; nodeId: string | null }>
    }
    expect(view.nodes.find((node) => node.nodeId === 'missing')?.state).toBe('missing_dependency')
    expect(view.events.at(-1)).toMatchObject({ kind: 'node_missing_dependency', nodeId: 'missing' })
    const available = (await host.handle('workflows', {
      projectId: 'project-a',
      projectPath,
      action: 'startNode',
      runId: 'run-1',
      nodeId: 'available',
    })) as { state: string }
    expect(available.state).toBe('executing')
  })
})
