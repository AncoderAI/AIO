import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ConnectorSender } from '../../research/tauri-spike/contracts/plugins/platform-workflows'
import { observedDigestOf } from '../../research/tauri-spike/platform/plugins/external-config-merge'
import { createPlatformHost } from '../../research/tauri-spike/platform/plugins/platform-host'
import { setExecutionBinding } from '../../research/tauri-spike/platform/plugins/project-resources'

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

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'aio-plugin-platform-'))
  const projectPath = join(root, 'project')
  const session = randomUUID()
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  return { root, projectPath, session }
}

function makeAuthorize(allowedPath: string, rejectPath?: string) {
  return async (_id: string, path: string) => {
    if (path === rejectPath) throw new Error('Project path rejected')
    if (path !== allowedPath) throw new Error('Project path rejected')
  }
}

function hostFor(root: string, projectPath: string, session: string, options: Parameters<typeof createPlatformHost>[3] = {}) {
  const host = createPlatformHost(root, makeAuthorize(projectPath), session, options)
  cleanups.push(() => host.close())
  return host
}

function bind(root: string, projectId: string, session: string, targetId = 'acme.tool') {
  setExecutionBinding(root, projectId, targetId, session, true)
}

async function startStub() {
  const requests: Array<{ idempotencyKey: string | null; body: Record<string, unknown> }> = []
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
      requests.push({ idempotencyKey: req.headers['idempotency-key'] ? String(req.headers['idempotency-key']) : null, body })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ externalRef: 'ext-' + requests.length }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('stub address unavailable')
  cleanups.push(() => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))))
  return { requests, baseUrl: `http://127.0.0.1:${address.port}` }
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

describe('platform host channel wiring P6d', () => {
  it('round-trips artifacts and rejects unknown fields', async () => {
    const { root, projectPath, session } = setup()
    bind(root, 'p1', session)
    const host = hostFor(root, projectPath, session)
    const input = {
      projectId: 'p1',
      projectPath,
      action: 'createRevision',
      artifactId: 'artifact-1',
      revision: '1',
      content: { title: 'Report', body: 'hello' },
      source: 'manual',
      author: 'alice',
      tool: 'workbench',
      environment: 'local',
      inputs: { seed: 1 },
      classification: 'internal',
    }
    const created = (await host.handle('artifacts', input)) as { digest: string; contentJson: string }
    expect(created.digest).toMatch(/^[a-f0-9]{64}$/)
    expect(created.contentJson).toBe('{"body":"hello","title":"Report"}')
    const got = (await host.handle('artifacts', { projectId: 'p1', projectPath, action: 'get', artifactId: 'artifact-1', revision: '1' })) as { digest: string }
    expect(got.digest).toBe(created.digest)
    const exported = (await host.handle('artifacts', { projectId: 'p1', projectPath, action: 'export', artifactId: 'artifact-1', revision: '1', format: 'json' })) as {
      format: string
      content: string
    }
    expect(exported.format).toBe('json')
    expect(exported.content).toContain('Report')
    const listed = (await host.handle('artifacts', { projectId: 'p1', projectPath, action: 'list' })) as unknown[]
    expect(listed).toHaveLength(1)
    await expect(host.handle('artifacts', { projectId: 'p1', projectPath, action: 'list', extra: true })).rejects.toThrow(/Invalid/)
  })

  it('round-trips workflow start/status and refuses duplicate completion', async () => {
    const { root, projectPath, session } = setup()
    bind(root, 'p1', session)
    const host = hostFor(root, projectPath, session)
    const node = {
      runId: 'run-1',
      nodeId: 'a',
      pluginVersion: 'acme.tool@1.0.0',
      agent: 'omp',
      model: 'model-a',
      inputs: { task: 'a' },
      outputArtifact: null,
      connectorAccountRef: null,
      permissions: ['artifact.write'],
    }
    const started = (await host.handle('workflows', {
      projectId: 'p1',
      projectPath,
      action: 'start',
      runId: 'run-1',
      name: 'Workflow',
      nodes: [node],
      edges: [],
    })) as { state: string; nodes: Array<{ state: string }> }
    expect(started.state).toBe('active')
    expect(started.nodes[0].state).toBe('waiting')
    const running = (await host.handle('workflows', { projectId: 'p1', projectPath, action: 'startNode', runId: 'run-1', nodeId: 'a' })) as { state: string }
    expect(running.state).toBe('executing')
    const done = (await host.handle('workflows', { projectId: 'p1', projectPath, action: 'complete', runId: 'run-1', nodeId: 'a' })) as { state: string }
    expect(done.state).toBe('succeeded')
    await expect(host.handle('workflows', { projectId: 'p1', projectPath, action: 'complete', runId: 'run-1', nodeId: 'a' })).rejects.toThrow(/Succeeded/)
    const view = (await host.handle('workflows', { projectId: 'p1', projectPath, action: 'status', runId: 'run-1' })) as { nodes: Array<{ state: string }> }
    expect(view.nodes[0].state).toBe('succeeded')
  })

  it('binds connector account, writes through local stub, and rejects writes while disabled without affecting scheduler', async () => {
    const stub = await startStub()
    const { root, projectPath, session } = setup()
    bind(root, 'p1', session)
    const host = hostFor(root, projectPath, session, { sender: httpSender(stub.baseUrl), now: () => '2026-01-01T00:00:00.000Z' })
    const account = (await host.handle('connectors', {
      projectId: 'p1',
      projectPath,
      action: 'bindAccount',
      accountId: 'acct-1',
      connector: 'github',
      accountRef: 'keychain://github/work',
    })) as { accountId: string; state: string }
    expect(account).toMatchObject({ accountId: 'acct-1', state: 'active' })
    const operation = (await host.handle('connectors', {
      projectId: 'p1',
      projectPath,
      action: 'startWrite',
      accountId: 'acct-1',
      operationId: 'op-1',
      kind: 'issue.create',
      idempotencyKey: 'idem-1',
      payload: { title: 'hello' },
    })) as { state: string; externalRef: string }
    expect(operation).toMatchObject({ state: 'confirmed', externalRef: 'ext-1' })
    expect(stub.requests).toHaveLength(1)
    await host.handle('connectors', { projectId: 'p1', projectPath, action: 'setSchedulerEnabled', enabled: true })
    await host.handle('connectors', { projectId: 'p1', projectPath, action: 'setWritesEnabled', enabled: false, connector: 'github' })
    expect(await host.handle('connectors', { projectId: 'p1', projectPath, action: 'schedulerEnabled' })).toEqual({ enabled: true })
    await expect(
      host.handle('connectors', {
        projectId: 'p1',
        projectPath,
        action: 'startWrite',
        accountId: 'acct-1',
        operationId: 'op-2',
        kind: 'issue.create',
        idempotencyKey: 'idem-2',
        payload: { title: 'blocked' },
      }),
    ).rejects.toThrow(/writes are disabled/)
    expect(stub.requests).toHaveLength(1)
    const operations = (await host.handle('connectors', { projectId: 'p1', projectPath, action: 'operations' })) as Array<{ operationId: string }>
    expect(operations.map((item) => item.operationId)).toEqual(['op-1'])
    const exported = (await host.handle('connectors', { projectId: 'p1', projectPath, action: 'exportLedger' })) as { settings: { schedulerEnabled: boolean } }
    expect(exported.settings.schedulerEnabled).toBe(true)
  })

  it('reconciles persisted pending operations to unknown on startup without replaying the stub', async () => {
    const stub = await startStub()
    const { root, projectPath, session } = setup()
    bind(root, 'p1', session)
    const first = hostFor(root, projectPath, session, { sender: async () => ({ status: 'pending' }) })
    await first.handle('connectors', {
      projectId: 'p1',
      projectPath,
      action: 'bindAccount',
      accountId: 'acct-1',
      connector: 'github',
      accountRef: 'keychain://github/work',
    })
    const pending = (await first.handle('connectors', {
      projectId: 'p1',
      projectPath,
      action: 'startWrite',
      accountId: 'acct-1',
      operationId: 'op-pending',
      kind: 'issue.create',
      idempotencyKey: 'idem-pending',
      payload: { title: 'p' },
    })) as { state: string }
    expect(pending.state).toBe('pending')
    first.close()

    const reopened = hostFor(root, projectPath, session, { sender: httpSender(stub.baseUrl) })
    await reopened.ready
    const operation = (await reopened.handle('connectors', { projectId: 'p1', projectPath, action: 'getOperation', operationId: 'op-pending' })) as { state: string }
    expect(operation.state).toBe('unknown')
    expect(stub.requests).toHaveLength(0)
    const again = (await reopened.handle('connectors', { projectId: 'p1', projectPath, action: 'reconcilePending' })) as unknown[]
    expect(again).toEqual([])
    expect(stub.requests).toHaveLength(0)
  })

  it('plans and applies external config preserving user edits and honoring stored takeover', async () => {
    const { root, projectPath, session } = setup()
    const targetPath = join(root, 'config.json')
    const base = { theme: 'light', editor: { font: 'mono', tabSize: 2 } }
    const installed = { theme: 'dark', editor: { font: 'mono', tabSize: 4 } }
    const observed = { theme: 'solarized', editor: { font: 'mono', tabSize: 2 }, thirdParty: 'keep' }
    writeFileSync(targetPath, JSON.stringify(observed), 'utf8')
    bind(root, 'p1', session)
    const host = hostFor(root, projectPath, session)
    const plan = (await host.handle('external-config', {
      projectId: 'p1',
      projectPath,
      action: 'plan',
      resourceId: 'res-1',
      targetPath,
      format: 'json',
      base,
      installed,
      observed,
    })) as { applicable: unknown[]; conflicts: Array<{ path: string }>; merged: Record<string, unknown> }
    expect(plan.conflicts.map((item) => item.path)).toContain('theme')
    expect(plan.merged).toMatchObject({ theme: 'solarized', thirdParty: 'keep', editor: { tabSize: 4 } })
    const applyInput = {
      projectId: 'p1',
      projectPath,
      action: 'apply',
      resourceId: 'res-1',
      targetPath,
      format: 'json',
      base,
      installed,
      observed,
      observedDigest: observedDigestOf(observed),
      allowedRoots: [root],
    }
    const applied = (await host.handle('external-config', applyInput)) as { status: string; applied: boolean }
    expect(applied).toMatchObject({ status: 'applied', applied: true })
    const written = JSON.parse(readFileSync(targetPath, 'utf8')) as Record<string, unknown>
    expect(written).toMatchObject({ theme: 'solarized', thirdParty: 'keep', editor: { tabSize: 4 } })

    await host.handle('external-config', { ...applyInput, action: 'apply', userTakeover: true })
    const userText = JSON.stringify({ theme: 'manual', thirdParty: 'keep', editor: { font: 'mono', tabSize: 9 } })
    writeFileSync(targetPath, userText, 'utf8')
    const manual = JSON.parse(userText) as Record<string, unknown>
    const afterTakeover = (await host.handle('external-config', {
      ...applyInput,
      action: 'restore',
      observed: manual,
      observedDigest: observedDigestOf(manual),
    })) as { status: string; applied: boolean }
    expect(afterTakeover).toMatchObject({ status: 'takeover', applied: false })
    expect(readFileSync(targetPath, 'utf8')).toBe(userText)
    const resources = (await host.handle('external-config', { projectId: 'p1', projectPath, action: 'conflicts' })) as Array<{ resourceId: string; userTakeover: boolean }>
    expect(resources[0]).toMatchObject({ resourceId: 'res-1', userTakeover: true })
  })

  it('enforces project authorization, path binding, session binding, and unbind revocation', async () => {
    const { root, projectPath, session } = setup()
    bind(root, 'p1', session)
    const host = hostFor(root, projectPath, session)
    const list = { action: 'list' }
    await expect(host.handle('artifacts', { projectId: 'p2', projectPath, ...list })).rejects.toThrow(/not bound/)
    await expect(host.handle('artifacts', { projectId: 'p1', projectPath: join(root, 'other'), ...list })).rejects.toThrow(/rejected/)
    const staleSession = randomUUID()
    const staleHost = hostFor(root, projectPath, staleSession)
    await expect(staleHost.handle('artifacts', { projectId: 'p1', projectPath, ...list })).rejects.toThrow(/not bound/)
    setExecutionBinding(root, 'p1', 'acme.tool', session, false)
    await expect(host.handle('artifacts', { projectId: 'p1', projectPath, ...list })).rejects.toThrow(/not bound/)
  })
})
