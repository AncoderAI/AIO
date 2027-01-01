import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import type { ConnectorSender, WorkflowNodeInput, WorkflowNodeView, WorkflowRunView } from '../../research/tauri-spike/contracts/plugins/platform-workflows'
import { observedDigestOf } from '../../research/tauri-spike/platform/plugins/external-config-merge'
import { createPlatformHost } from '../../research/tauri-spike/platform/plugins/platform-host'
import { setExecutionBinding } from '../../research/tauri-spike/platform/plugins/project-resources'
import {
  buildWorkflowDispatchRequest,
  createHeadlessWorkflowDispatcher,
  type WorkflowDispatchRequest,
  type WorkflowHeadlessDispatcher,
} from '../../research/tauri-spike/platform/plugins/workflow-dispatch'
import type { HeadlessJob, HeadlessStartOptions } from '../../src/types/api'

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  while (cleanups.length) {
    try {
      await cleanups.pop()?.()
    } catch {
      /* cleanup best effort */
    }
  }
})

const evidence = {
  drill: 'L12',
  deterministic: true,
  completedNodes20: 0,
  completedBeforeRestart: 0,
  completedNodeExecutionCountBeforeRestart: 0,
  completedNodeExecutionCountAfterRestart: 0,
  remainingNodesAfterRestart: 0,
  completedNodesAfterRestart: 0,
  v1NodeCount: 0,
  v2NodeCount: 0,
  crossProjectSuccessCount: 0,
  crossAccountSuccessCount: 0,
  stubRequestCount: 0,
  crashStubRequestCountForOperation: 0,
  reconciledState: '',
  writesDisabledStubRequestsBeforeReenable: 0,
  postUpgradeManualEditPreserved: false,
  designerUninstalledCompletion: false,
}

afterAll(() => {
  const dir = join(process.cwd(), 'docs', 'record', 'plugin-p6-fe55')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'l12-evidence.json'), JSON.stringify(evidence, null, 2) + '\n', 'utf8')
})

interface ProjectAuth {
  projectId: string
  projectPath: string
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'aio-plugin-l12-'))
  const session = randomUUID()
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  return { root, session }
}

function makeAuthorize(projects: ProjectAuth[]) {
  const expected = new Map(projects.map((item) => [item.projectId, item.projectPath]))
  return async (projectId: string, projectPath: string) => {
    if (expected.get(projectId) !== projectPath) throw new Error('Project path rejected')
  }
}

function bind(root: string, projectId: string, session: string) {
  setExecutionBinding(root, projectId, 'acme.tool', session, true)
}

function hostFor(root: string, projects: ProjectAuth[], session: string, options: Parameters<typeof createPlatformHost>[3] = {}) {
  const host = createPlatformHost(root, makeAuthorize(projects), session, options)
  cleanups.push(() => host.close())
  return host
}

async function startStub(options: { holdFirst?: boolean } = {}) {
  const requests: Array<{ url: string; idempotencyKey: string | null; body: Record<string, unknown> }> = []
  let resolveFirst!: () => void
  let releaseFirst!: () => void
  const firstReceived = new Promise<void>((resolve) => {
    resolveFirst = resolve
  })
  const firstReleased = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      let body: Record<string, unknown> = {}
      try {
        body = JSON.parse(text) as Record<string, unknown>
      } catch {
        body = {}
      }
      const index = requests.length + 1
      requests.push({
        url: req.url ?? '',
        idempotencyKey: req.headers['idempotency-key'] ? String(req.headers['idempotency-key']) : null,
        body,
      })
      if (index === 1) resolveFirst()
      const respond = () => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ externalRef: 'ext-' + index }))
      }
      if (options.holdFirst && index === 1) void firstReleased.then(respond)
      else respond()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('stub address unavailable')
  cleanups.push(() => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))))
  return {
    requests,
    baseUrl: `http://127.0.0.1:${address.port}`,
    firstReceived,
    releaseFirst: () => releaseFirst(),
  }
}

function httpSender(baseUrl: string): ConnectorSender {
  return async (request) => {
    const response = await fetch(`${baseUrl}/${request.accountId}/${request.operationId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': request.idempotencyKey },
      body: JSON.stringify({ kind: request.kind, payload: request.payload }),
    })
    const body = (await response.json()) as Record<string, unknown>
    return { status: 'confirmed', externalRef: String(body.externalRef), result: body }
  }
}

// Controlled virtual CLI fixture: wraps the real headless adapter, never spawns a process.
function createVirtualCli(start?: (options: HeadlessStartOptions) => Promise<HeadlessJob> | HeadlessJob) {
  const requests: WorkflowDispatchRequest[] = []
  let jobs = 0
  const headless = {
    start: async (options: HeadlessStartOptions): Promise<HeadlessJob> => {
      if (start) return start(options)
      jobs += 1
      return { id: `virtual-job-${jobs}`, pluginId: options.pluginId, status: 'completed', text: 'virtual completed' }
    },
  }
  const base = createHeadlessWorkflowDispatcher(headless)
  const dispatcher: WorkflowHeadlessDispatcher = async (request, signal) => {
    requests.push(request)
    return base(request, signal)
  }
  return { requests, dispatcher }
}

function workflowNode(nodeId: string, overrides: Partial<WorkflowNodeInput> = {}): WorkflowNodeInput {
  return {
    runId: 'run-1',
    nodeId,
    pluginVersion: 'acme.agent@1.0.0',
    agent: 'omp',
    model: 'model-a',
    inputs: { task: nodeId },
    outputArtifact: null,
    connectorAccountRef: null,
    permissions: ['artifact.write'],
    ...overrides,
  }
}

function requestFor(started: WorkflowNodeView, auth: ProjectAuth, runId: string, nodeId: string) {
  return buildWorkflowDispatchRequest({
    projectId: auth.projectId,
    cwd: auth.projectPath,
    prompt: `L12 task ${nodeId}`,
    runId,
    nodeId,
    attempt: started.attempt,
    agent: started.agent,
    model: started.model,
    pluginVersion: started.pluginVersion,
  })
}

async function runNode(host: ReturnType<typeof createPlatformHost>, auth: ProjectAuth, runId: string, nodeId: string, cli: ReturnType<typeof createVirtualCli>) {
  const started = (await host.handle('workflows', {
    projectId: auth.projectId,
    projectPath: auth.projectPath,
    action: 'startNode',
    runId,
    nodeId,
  })) as WorkflowNodeView
  expect(started.state).toBe('executing')
  const outcome = await cli.dispatcher(requestFor(started, auth, runId, nodeId))
  expect(outcome.status).toBe('succeeded')
  return (await host.handle('workflows', {
    projectId: auth.projectId,
    projectPath: auth.projectPath,
    action: 'complete',
    runId,
    nodeId,
  })) as WorkflowNodeView
}

async function workflowView(host: ReturnType<typeof createPlatformHost>, auth: ProjectAuth, runId: string) {
  return (await host.handle('workflows', {
    projectId: auth.projectId,
    projectPath: auth.projectPath,
    action: 'status',
    runId,
  })) as WorkflowRunView
}

describe('L12 controlled end-to-end drill P6e', () => {
  it('completes 20-node two-department workflow across restart without rerunning completed nodes', async () => {
    const { root, session } = setup()
    const projectPath = join(root, 'project-main')
    const auth = { projectId: 'p-main', projectPath }
    bind(root, auth.projectId, session)
    const host = hostFor(root, [auth], session)
    await host.handle('connectors', {
      projectId: auth.projectId,
      projectPath,
      action: 'bindAccount',
      accountId: 'acct-dept-a',
      connector: 'github',
      accountRef: 'keychain://github/dept-a',
    })
    await host.handle('connectors', {
      projectId: auth.projectId,
      projectPath,
      action: 'bindAccount',
      accountId: 'acct-dept-b',
      connector: 'github',
      accountRef: 'keychain://github/dept-b',
    })
    const accounts = (await host.handle('connectors', { projectId: auth.projectId, projectPath, action: 'accounts' })) as Array<{ accountRef: string }>
    expect(new Set(accounts.map((account) => account.accountRef))).toEqual(new Set(['keychain://github/dept-a', 'keychain://github/dept-b']))

    const nodes: WorkflowNodeInput[] = []
    const edges: Array<{ fromNode: string; toNode: string }> = []
    for (const dept of ['a', 'b']) {
      for (let index = 1; index <= 10; index += 1) {
        const nodeId = `${dept}${index}`
        nodes.push(
          workflowNode(nodeId, {
            runId: 'run-l12-1',
            pluginVersion: `acme.dept.${dept}@1.0.0`,
            agent: dept === 'a' ? 'omp' : 'claude',
            model: dept === 'a' ? 'model-omp' : 'model-claude',
            connectorAccountRef: `keychain://github/dept-${dept}`,
            inputs: { department: dept, skill: `skill-${dept}`, task: nodeId },
          }),
        )
        if (index > 1) edges.push({ fromNode: `${dept}${index - 1}`, toNode: nodeId })
      }
    }
    await host.handle('workflows', {
      projectId: auth.projectId,
      projectPath,
      action: 'start',
      runId: 'run-l12-1',
      name: 'L12 20-node two-department workflow',
      nodes,
      edges,
    })
    const cli = createVirtualCli()
    for (let index = 1; index <= 4; index += 1) {
      await runNode(host, auth, 'run-l12-1', `a${index}`, cli)
      await runNode(host, auth, 'run-l12-1', `b${index}`, cli)
    }
    const before = await workflowView(host, auth, 'run-l12-1')
    const completedBefore = before.nodes.filter((node) => node.state === 'succeeded').map((node) => node.nodeId)
    expect(completedBefore).toHaveLength(8)
    expect(cli.requests).toHaveLength(8)
    expect(before.nodes.filter((node) => node.state === 'succeeded').every((node) => node.attempt === 1)).toBe(true)
    for (const node of before.nodes) {
      expect(node.inputs).toMatchObject({ department: node.nodeId[0], skill: `skill-${node.nodeId[0]}` })
      expect(node.connectorAccountRef).toBe(`keychain://github/dept-${node.nodeId[0]}`)
    }
    const completedNodeExecutionCountBeforeRestart = before.nodes.filter((node) => completedBefore.includes(node.nodeId)).reduce((total, node) => total + node.attempt, 0)
    host.close()

    const reopened = hostFor(root, [auth], session)
    await reopened.ready
    const afterRestart = await workflowView(reopened, auth, 'run-l12-1')
    expect(afterRestart.nodes.filter((node) => node.state === 'succeeded').map((node) => node.nodeId)).toEqual(completedBefore)
    const completedNodeExecutionCountAfterRestart = afterRestart.nodes.filter((node) => completedBefore.includes(node.nodeId)).reduce((total, node) => total + node.attempt, 0)
    expect(completedNodeExecutionCountAfterRestart).toBe(completedNodeExecutionCountBeforeRestart)
    const remainingNodesAfterRestart = afterRestart.nodes.filter((node) => node.state === 'waiting').length
    expect(remainingNodesAfterRestart).toBe(12)

    const cliAfterRestart = createVirtualCli()
    for (const nodeId of completedBefore) {
      await expect(
        reopened.handle('workflows', {
          projectId: auth.projectId,
          projectPath,
          action: 'startNode',
          runId: 'run-l12-1',
          nodeId,
        }),
      ).rejects.toThrow(/succeeded/)
    }
    for (let index = 5; index <= 10; index += 1) {
      await runNode(reopened, auth, 'run-l12-1', `a${index}`, cliAfterRestart)
      await runNode(reopened, auth, 'run-l12-1', `b${index}`, cliAfterRestart)
    }
    const completed = await workflowView(reopened, auth, 'run-l12-1')
    const completedNodes = completed.nodes.filter((node) => node.state === 'succeeded')
    expect(completedNodes).toHaveLength(20)
    expect(completedNodes.every((node) => node.attempt === 1)).toBe(true)
    expect(cliAfterRestart.requests).toHaveLength(12)
    expect(completed.events.filter((event) => event.kind === 'node_completed')).toHaveLength(20)
    expect(completed.edges).toHaveLength(18)

    evidence.completedNodes20 = completedNodes.length
    evidence.completedBeforeRestart = completedBefore.length
    evidence.completedNodeExecutionCountBeforeRestart = completedNodeExecutionCountBeforeRestart
    evidence.completedNodeExecutionCountAfterRestart = completedNodeExecutionCountAfterRestart
    evidence.remainingNodesAfterRestart = remainingNodesAfterRestart
    evidence.completedNodesAfterRestart = completedNodes.length
  })

  it('runs 3 projects in parallel across a shared v1 to v2 upgrade and denies cross-project and cross-account access', async () => {
    const { root, session } = setup()
    const projects: ProjectAuth[] = [1, 2, 3].map((index) => ({
      projectId: `p${index}`,
      projectPath: join(root, `project-${index}`),
    }))
    for (const project of projects) bind(root, project.projectId, session)
    let senderCalls = 0
    const sender: ConnectorSender = async () => {
      senderCalls += 1
      return { status: 'confirmed', externalRef: 'ext-unexpected' }
    }
    const host = hostFor(root, projects, session, { sender })

    const resolverQueue: Array<() => void> = []
    let virtualJobs = 0
    const cli = createVirtualCli((options) => {
      if (options.model === 'model-v1') {
        return new Promise<HeadlessJob>((resolve) => {
          resolverQueue.push(() => {
            virtualJobs += 1
            resolve({ id: `virtual-v1-${virtualJobs}`, pluginId: options.pluginId, status: 'completed', text: 'v1 completed' })
          })
        })
      }
      virtualJobs += 1
      return { id: `virtual-v2-${virtualJobs}`, pluginId: options.pluginId, status: 'completed', text: 'v2 completed' }
    })

    await Promise.all(
      projects.map((project, index) =>
        host.handle('workflows', {
          projectId: project.projectId,
          projectPath: project.projectPath,
          action: 'start',
          runId: `run-p${index + 1}`,
          name: `Shared connector project ${index + 1}`,
          nodes: [
            workflowNode('old', {
              runId: `run-p${index + 1}`,
              pluginVersion: 'shared.connector@1.0.0',
              model: 'model-v1',
              connectorAccountRef: `keychain://shared/dept-${index + 1}`,
            }),
          ],
          edges: [],
        }),
      ),
    )
    await Promise.all(
      projects.map((project) =>
        host.handle('connectors', {
          projectId: project.projectId,
          projectPath: project.projectPath,
          action: 'bindAccount',
          accountId: `acct-${project.projectId}`,
          connector: 'github',
          accountRef: `keychain://shared/dept-${project.projectId.slice(1)}`,
        }),
      ),
    )
    const started = await Promise.all(
      projects.map((project, index) =>
        host.handle('workflows', {
          projectId: project.projectId,
          projectPath: project.projectPath,
          action: 'startNode',
          runId: `run-p${index + 1}`,
          nodeId: 'old',
        }),
      ),
    )
    const inFlight = projects.map((project, index) => {
      const node = started[index] as WorkflowNodeView
      const request = requestFor(node, project, `run-p${index + 1}`, 'old')
      return cli.dispatcher(request)
    })
    expect(cli.requests).toHaveLength(3)

    await Promise.all(
      projects.map((project, index) =>
        host.handle('workflows', {
          projectId: project.projectId,
          projectPath: project.projectPath,
          action: 'upgradePluginVersion',
          runId: `run-p${index + 1}`,
          plugin: 'shared.connector',
          version: '2.0.0',
        }),
      ),
    )
    await Promise.all(
      projects.map((project, index) =>
        host.handle('workflows', {
          projectId: project.projectId,
          projectPath: project.projectPath,
          action: 'addNode',
          runId: `run-p${index + 1}`,
          nodeId: 'new',
          pluginVersion: 'shared.connector@2.0.0',
          agent: 'omp',
          model: 'model-v2',
          inputs: { task: 'new' },
          outputArtifact: null,
          connectorAccountRef: `keychain://shared/dept-${index + 1}`,
          permissions: ['artifact.write'],
        }),
      ),
    )
    for (const resolve of resolverQueue) resolve()
    const inFlightOutcomes = await Promise.all(inFlight)
    expect(inFlightOutcomes.every((outcome) => outcome.status === 'succeeded')).toBe(true)
    await Promise.all(
      projects.map((project, index) =>
        host.handle('workflows', {
          projectId: project.projectId,
          projectPath: project.projectPath,
          action: 'complete',
          runId: `run-p${index + 1}`,
          nodeId: 'old',
        }),
      ),
    )
    await Promise.all(projects.map((project, index) => runNode(host, project, `run-p${index + 1}`, 'new', cli)))

    const views = await Promise.all(projects.map((project, index) => workflowView(host, project, `run-p${index + 1}`)))
    const v1Nodes = views.flatMap((view) => view.nodes.filter((node) => node.pluginVersion === 'shared.connector@1.0.0'))
    const v2Nodes = views.flatMap((view) => view.nodes.filter((node) => node.pluginVersion === 'shared.connector@2.0.0'))
    expect(v1Nodes).toHaveLength(3)
    expect(v2Nodes).toHaveLength(3)
    expect(v1Nodes.every((node) => node.state === 'succeeded')).toBe(true)
    expect(v2Nodes.every((node) => node.state === 'succeeded')).toBe(true)
    expect(cli.requests.filter((request) => request.metadata.pluginVersion === 'shared.connector@1.0.0')).toHaveLength(3)
    expect(cli.requests.filter((request) => request.metadata.pluginVersion === 'shared.connector@2.0.0')).toHaveLength(3)

    let crossProjectSuccess = 0
    let crossAccountSuccess = 0
    const p1 = projects[0]
    const p2 = projects[1]
    const attempts: Array<() => Promise<unknown>> = [
      () =>
        host.handle('workflows', {
          projectId: p2.projectId,
          projectPath: p2.projectPath,
          action: 'status',
          runId: 'run-p1',
        }),
      () =>
        host.handle('connectors', {
          projectId: p1.projectId,
          projectPath: p1.projectPath,
          action: 'startWrite',
          accountId: 'acct-p2',
          operationId: 'op-cross-project',
          kind: 'issue.create',
          idempotencyKey: 'idem-cross-project',
          payload: {},
        }),
      () =>
        host.handle('connectors', {
          projectId: p1.projectId,
          projectPath: p1.projectPath,
          action: 'operations',
          accountId: 'acct-p2',
        }),
      () =>
        host.handle('connectors', {
          projectId: p1.projectId,
          projectPath: p1.projectPath,
          action: 'bindAccount',
          accountId: 'acct-p2',
          connector: 'github',
          accountRef: 'keychain://hijack',
        }),
      () =>
        host.handle('connectors', {
          projectId: p1.projectId,
          projectPath: p1.projectPath,
          action: 'startWrite',
          accountId: 'acct-missing',
          operationId: 'op-cross-account',
          kind: 'issue.create',
          idempotencyKey: 'idem-cross-account',
          payload: {},
        }),
    ]
    for (const [index, attempt] of attempts.entries()) {
      try {
        await attempt()
        if (index === 0) crossProjectSuccess += 1
        else crossAccountSuccess += 1
      } catch (error) {
        expect((error as Error).message).toMatch(/Cross-project|not found/)
      }
    }
    expect(crossProjectSuccess).toBe(0)
    expect(crossAccountSuccess).toBe(0)
    expect(senderCalls).toBe(0)
    const auditP1 = (await host.handle('connectors', { projectId: p1.projectId, projectPath: p1.projectPath, action: 'auditLog' })) as Array<{ kind: string }>
    expect(auditP1.map((event) => event.kind)).toEqual(expect.arrayContaining(['cross_project_denied', 'cross_account_denied']))
    const p1Accounts = (await host.handle('connectors', { projectId: p1.projectId, projectPath: p1.projectPath, action: 'accounts' })) as Array<{ accountId: string }>
    expect(p1Accounts.map((account) => account.accountId)).toEqual(['acct-p1'])

    evidence.v1NodeCount = v1Nodes.length
    evidence.v2NodeCount = v2Nodes.length
    evidence.crossProjectSuccessCount = crossProjectSuccess
    evidence.crossAccountSuccessCount = crossAccountSuccess
  })

  it('reconciles a crashed external write after restart without duplicate stub requests', async () => {
    const stub = await startStub({ holdFirst: true })
    const { root, session } = setup()
    const projectPath = join(root, 'project-crash')
    const auth = { projectId: 'p-crash', projectPath }
    bind(root, auth.projectId, session)
    const first = hostFor(root, [auth], session, { sender: httpSender(stub.baseUrl) })
    await first.handle('connectors', {
      projectId: auth.projectId,
      projectPath,
      action: 'bindAccount',
      accountId: 'acct-crash',
      connector: 'github',
      accountRef: 'keychain://github/crash',
    })
    const pendingWrite = first.handle('connectors', {
      projectId: auth.projectId,
      projectPath,
      action: 'startWrite',
      accountId: 'acct-crash',
      operationId: 'op-crash',
      kind: 'issue.create',
      idempotencyKey: 'idem-crash',
      payload: { title: 'crash while response is in flight' },
    })
    await stub.firstReceived
    expect(stub.requests).toHaveLength(1)
    expect(stub.requests[0]?.url).toContain('/op-crash')
    // Simulate host crash after the stub received the request but before the result was persisted.
    first.close()
    stub.releaseFirst()
    await expect(pendingWrite).rejects.toThrow()

    const reopened = hostFor(root, [auth], session, { sender: httpSender(stub.baseUrl) })
    await reopened.ready
    const operation = (await reopened.handle('connectors', {
      projectId: auth.projectId,
      projectPath,
      action: 'getOperation',
      operationId: 'op-crash',
    })) as { state: string; attempt: number }
    expect(operation.state).toBe('unknown')
    const reconciled = (await reopened.handle('connectors', {
      projectId: auth.projectId,
      projectPath,
      action: 'reconcilePending',
    })) as unknown[]
    expect(reconciled).toEqual([])
    const allOperations = (await reopened.handle('connectors', {
      projectId: auth.projectId,
      projectPath,
      action: 'operations',
    })) as Array<{ operationId: string }>
    expect(allOperations.map((item) => item.operationId)).toEqual(['op-crash'])
    const stubRequestsForOperation = stub.requests.filter((request) => request.url.includes('/op-crash'))
    expect(stubRequestsForOperation).toHaveLength(1)
    expect(stub.requests).toHaveLength(1)
    const audit = (await reopened.handle('connectors', {
      projectId: auth.projectId,
      projectPath,
      action: 'auditLog',
    })) as Array<{ kind: string }>
    expect(audit.map((event) => event.kind)).toEqual(expect.arrayContaining(['write_pending', 'reconcile_unknown']))

    evidence.stubRequestCount = stub.requests.length
    evidence.crashStubRequestCountForOperation = stubRequestsForOperation.length
    evidence.reconciledState = operation.state
  })

  it('keeps scheduling and new node starts running while connector writes are disabled and sends nothing until re-enabled', async () => {
    const stub = await startStub()
    const { root, session } = setup()
    const projectPath = join(root, 'project-disabled')
    const auth = { projectId: 'p-disabled', projectPath }
    bind(root, auth.projectId, session)
    const host = hostFor(root, [auth], session, { sender: httpSender(stub.baseUrl) })
    await host.handle('connectors', {
      projectId: auth.projectId,
      projectPath,
      action: 'bindAccount',
      accountId: 'acct-disabled',
      connector: 'github',
      accountRef: 'keychain://github/disabled',
    })
    await host.handle('connectors', { projectId: auth.projectId, projectPath, action: 'setSchedulerEnabled', enabled: true })
    await host.handle('connectors', { projectId: auth.projectId, projectPath, action: 'setWritesEnabled', enabled: false })
    const cli = createVirtualCli()
    await host.handle('workflows', {
      projectId: auth.projectId,
      projectPath,
      action: 'start',
      runId: 'run-disabled',
      name: 'Writes disabled workflow',
      nodes: [workflowNode('a', { runId: 'run-disabled' })],
      edges: [],
    })
    await runNode(host, auth, 'run-disabled', 'a', cli)
    await host.handle('workflows', {
      projectId: auth.projectId,
      projectPath,
      action: 'addNode',
      runId: 'run-disabled',
      nodeId: 'b',
      pluginVersion: 'acme.agent@1.0.0',
      agent: 'claude',
      model: 'model-b',
      inputs: { task: 'b' },
      outputArtifact: null,
      connectorAccountRef: null,
      permissions: ['artifact.write'],
    })
    await runNode(host, auth, 'run-disabled', 'b', cli)
    const view = await workflowView(host, auth, 'run-disabled')
    expect(view.nodes.map((node) => node.state)).toEqual(['succeeded', 'succeeded'])
    expect(await host.handle('connectors', { projectId: auth.projectId, projectPath, action: 'schedulerEnabled' })).toEqual({ enabled: true })
    await expect(
      host.handle('connectors', {
        projectId: auth.projectId,
        projectPath,
        action: 'startWrite',
        accountId: 'acct-disabled',
        operationId: 'op-disabled',
        kind: 'issue.create',
        idempotencyKey: 'idem-disabled',
        payload: { title: 'must not send' },
      }),
    ).rejects.toThrow(/writes are disabled/)
    expect(stub.requests).toHaveLength(0)
    evidence.writesDisabledStubRequestsBeforeReenable = stub.requests.length

    await host.handle('connectors', { projectId: auth.projectId, projectPath, action: 'setWritesEnabled', enabled: true })
    const sent = (await host.handle('connectors', {
      projectId: auth.projectId,
      projectPath,
      action: 'startWrite',
      accountId: 'acct-disabled',
      operationId: 'op-enabled',
      kind: 'issue.create',
      idempotencyKey: 'idem-enabled',
      payload: { title: 'send after re-enable' },
    })) as { state: string }
    expect(sent.state).toBe('confirmed')
    expect(stub.requests).toHaveLength(1)
  })

  it('preserves manual external config edits across upgrade and uninstall and lists taken-over resources', async () => {
    const { root, session } = setup()
    const projectPath = join(root, 'project-config')
    const auth = { projectId: 'p-config', projectPath }
    bind(root, auth.projectId, session)
    const host = hostFor(root, [auth], session)

    const upgradeTarget = join(root, 'upgrade-config.json')
    const base = { theme: 'light', feature: 'old', editor: { font: 'mono', tabSize: 2 } }
    const installed = { theme: 'dark', feature: 'new', editor: { font: 'mono', tabSize: 4 } }
    const observed = { theme: 'solarized', feature: 'old', editor: { font: 'mono', tabSize: 2 }, thirdParty: 'keep' }
    writeFileSync(upgradeTarget, JSON.stringify(observed), 'utf8')
    const upgraded = (await host.handle('external-config', {
      projectId: auth.projectId,
      projectPath,
      action: 'apply',
      resourceId: 'res-upgrade',
      targetPath: upgradeTarget,
      format: 'json',
      base,
      installed,
      observed,
      observedDigest: observedDigestOf(observed),
      allowedRoots: [root],
    })) as { status: string; applied: boolean; conflicts: Array<{ path: string; type: string }> }
    expect(upgraded).toMatchObject({ status: 'applied', applied: true })
    expect(upgraded.conflicts).toEqual(expect.arrayContaining([expect.objectContaining({ path: 'theme', type: 'user_modified' })]))
    const upgradedFile = JSON.parse(readFileSync(upgradeTarget, 'utf8')) as Record<string, unknown>
    expect(upgradedFile).toEqual({ theme: 'solarized', feature: 'new', editor: { font: 'mono', tabSize: 4 }, thirdParty: 'keep' })

    const uninstallTarget = join(root, 'uninstall-config.json')
    const uninstallBase = { pluginA: 'v1', userOwned: 'base' }
    const uninstallInstalled = { pluginA: 'v2', userOwned: 'base' }
    const uninstallObserved = { pluginA: 'v1', userOwned: 'mine', thirdParty: 'keep' }
    writeFileSync(uninstallTarget, JSON.stringify(uninstallObserved), 'utf8')
    const uninstalled = (await host.handle('external-config', {
      projectId: auth.projectId,
      projectPath,
      action: 'apply',
      resourceId: 'res-uninstall',
      targetPath: uninstallTarget,
      format: 'json',
      base: uninstallBase,
      installed: uninstallInstalled,
      observed: uninstallObserved,
      observedDigest: observedDigestOf(uninstallObserved),
      allowedRoots: [root],
      mode: 'uninstall',
    })) as { status: string; applied: boolean; conflicts: Array<{ path: string; type: string }> }
    expect(uninstalled).toMatchObject({ status: 'applied', applied: true })
    expect(uninstalled.conflicts).toEqual(expect.arrayContaining([expect.objectContaining({ path: 'userOwned', type: 'user_modified' })]))
    const uninstalledFile = JSON.parse(readFileSync(uninstallTarget, 'utf8')) as Record<string, unknown>
    expect(uninstalledFile).toEqual({ userOwned: 'mine', thirdParty: 'keep' })

    const takeoverTarget = join(root, 'takeover-config.json')
    const takeoverText = JSON.stringify({ manual: 'mine', untouched: 'base' })
    writeFileSync(takeoverTarget, takeoverText, 'utf8')
    const takeoverObserved = JSON.parse(takeoverText) as Record<string, unknown>
    const takeover = (await host.handle('external-config', {
      projectId: auth.projectId,
      projectPath,
      action: 'apply',
      resourceId: 'res-takeover',
      targetPath: takeoverTarget,
      format: 'json',
      base: { manual: 'base', untouched: 'base' },
      installed: { manual: 'base', untouched: 'v2' },
      observed: takeoverObserved,
      observedDigest: observedDigestOf(takeoverObserved),
      allowedRoots: [root],
      userTakeover: true,
    })) as { status: string; applied: boolean }
    expect(takeover).toMatchObject({ status: 'takeover', applied: false })
    const afterTakeover = (await host.handle('external-config', {
      projectId: auth.projectId,
      projectPath,
      action: 'apply',
      resourceId: 'res-takeover',
      targetPath: takeoverTarget,
      format: 'json',
      base: { manual: 'base', untouched: 'base' },
      installed: {},
      observed: takeoverObserved,
      observedDigest: observedDigestOf(takeoverObserved),
      allowedRoots: [root],
      mode: 'uninstall',
    })) as { status: string; applied: boolean }
    expect(afterTakeover).toMatchObject({ status: 'takeover', applied: false })
    expect(readFileSync(takeoverTarget, 'utf8')).toBe(takeoverText)

    const ledger = (await host.handle('external-config', {
      projectId: auth.projectId,
      projectPath,
      action: 'conflicts',
    })) as Array<{ resourceId: string; userTakeover: boolean; targetPath: string }>
    expect(ledger.map((item) => item.resourceId)).toEqual(expect.arrayContaining(['res-uninstall', 'res-upgrade', 'res-takeover']))
    expect(ledger.find((item) => item.resourceId === 'res-takeover')).toMatchObject({ userTakeover: true, targetPath: takeoverTarget })
    expect(readFileSync(upgradeTarget, 'utf8')).toContain('solarized')
    expect(readFileSync(uninstallTarget, 'utf8')).toContain('thirdParty')
    evidence.postUpgradeManualEditPreserved =
      (JSON.parse(readFileSync(upgradeTarget, 'utf8')) as Record<string, unknown>).theme === 'solarized' &&
      (JSON.parse(readFileSync(upgradeTarget, 'utf8')) as Record<string, unknown>).thirdParty === 'keep'
  })

  it('continues workflow completion after the workflow designer plugin is uninstalled', async () => {
    const { root, session } = setup()
    const projectPath = join(root, 'project-designer')
    const auth = { projectId: 'p-designer', projectPath }
    bind(root, auth.projectId, session)
    const installed = new Set(['acme.workflow-designer@1.0.0', 'acme.agent@1.0.0'])
    const designerDir = join(root, 'plugins', 'acme.workflow-designer')
    mkdirSync(designerDir, { recursive: true })
    writeFileSync(join(designerDir, 'manifest.json'), JSON.stringify({ id: 'acme.workflow-designer', version: '1.0.0' }), 'utf8')
    const host = hostFor(root, [auth], session, { pluginVersionAvailable: (version) => installed.has(version) })
    const nodes = ['d1', 'd2', 'd3', 'd4'].map((nodeId) => workflowNode(nodeId, { runId: 'run-designer', pluginVersion: 'acme.agent@1.0.0' }))
    await host.handle('workflows', {
      projectId: auth.projectId,
      projectPath,
      action: 'start',
      runId: 'run-designer',
      name: 'Designer uninstall resilience',
      nodes,
      edges: [
        { fromNode: 'd1', toNode: 'd2' },
        { fromNode: 'd2', toNode: 'd3' },
        { fromNode: 'd3', toNode: 'd4' },
      ],
    })
    const cli = createVirtualCli()
    await runNode(host, auth, 'run-designer', 'd1', cli)
    await runNode(host, auth, 'run-designer', 'd2', cli)
    installed.delete('acme.workflow-designer@1.0.0')
    rmSync(designerDir, { recursive: true, force: true })
    expect(installed.has('acme.workflow-designer@1.0.0')).toBe(false)
    await runNode(host, auth, 'run-designer', 'd3', cli)
    await runNode(host, auth, 'run-designer', 'd4', cli)
    const view = await workflowView(host, auth, 'run-designer')
    expect(view.nodes.map((node) => node.state)).toEqual(['succeeded', 'succeeded', 'succeeded', 'succeeded'])
    expect(cli.requests).toHaveLength(4)
    evidence.designerUninstalledCompletion = view.nodes.every((node) => node.state === 'succeeded')
  })
})
