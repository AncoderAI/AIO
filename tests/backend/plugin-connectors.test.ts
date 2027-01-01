import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { type ConnectorSender, parseBindConnectorAccountInput, parseStartConnectorWriteInput } from '../../research/tauri-spike/contracts/plugins/platform-workflows'
import { openConnectorLedger } from '../../research/tauri-spike/platform/plugins/connector-ledger'
import { applyMerge, observedDigestOf, planMerge, validateTargetPath } from '../../research/tauri-spike/platform/plugins/external-config-merge'

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.()
})

type StubRequest = { url: string; idempotencyKey: string | null; authorization: string | null }
async function startStub(handler?: (body: Record<string, unknown>) => { statusCode: number; body: unknown }) {
  const requests: StubRequest[] = []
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
      requests.push({
        url: req.url ?? '',
        idempotencyKey: req.headers['idempotency-key'] ? String(req.headers['idempotency-key']) : null,
        authorization: req.headers.authorization ? String(req.headers.authorization) : null,
      })
      const result = handler ? handler(body) : { statusCode: 200, body: { externalRef: 'ext-1' } }
      res.writeHead(result.statusCode, { 'content-type': 'application/json' })
      res.end(JSON.stringify(result.body))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('stub address unavailable')
  const baseUrl = `http://127.0.0.1:${address.port}`
  const close = () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  cleanups.push(close)
  return { requests, baseUrl }
}

function requestJson(url: string, payload: unknown, headers: Record<string, string>) {
  return fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(payload) }).then(async (response) => ({
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  }))
}

function memoryDb(file = ':memory:') {
  const db = new DatabaseSync(file)
  cleanups.push(() => {
    try {
      db.close()
    } catch {
      /* closed */
    }
  })
  return db
}

function senderFor(stub: Awaited<ReturnType<typeof startStub>>, secret: string, mode: 'normal' | 'pending' | 'throw' = 'normal') {
  return async (request: Record<string, unknown>) => {
    if (mode === 'throw') throw new Error('connection reset')
    const response = await requestJson(
      `${stub.baseUrl}/${String(request.accountId)}/${String(request.operationId)}`,
      {
        kind: request.kind,
        payload: request.payload,
        payloadDigest: request.payloadDigest,
      },
      { 'idempotency-key': String(request.idempotencyKey), authorization: 'Bearer ' + secret },
    )
    if (mode === 'pending') return { status: 'pending' as const }
    if (response.status >= 200 && response.status < 300) {
      return { status: 'confirmed' as const, externalRef: String(response.body.externalRef), result: response.body }
    }
    return { status: 'failed' as const, result: response.body }
  }
}

describe('connector ledger P6c', () => {
  it('commits pending intent before sending, unique idempotency key, records result, and never exports the secret', async () => {
    const stub = await startStub()
    const db = memoryDb()
    let sawPendingInsideRequest = false
    const secret = 'TOP-SECRET-CONNECTOR-KEY-123'
    const sender: ConnectorSender = async (request) => {
      const row = db.prepare('SELECT state FROM external_operations WHERE operation_id=?').get(String(request.operationId)) as { state: string }
      sawPendingInsideRequest = row?.state === 'pending'
      const response = await requestJson(
        `${stub.baseUrl}/${String(request.accountId)}/${String(request.operationId)}`,
        { kind: request.kind, payload: request.payload },
        {
          'idempotency-key': String(request.idempotencyKey),
          authorization: 'Bearer ' + secret,
        },
      )
      return { status: 'confirmed' as const, externalRef: String(response.body.externalRef), result: response.body }
    }
    const store = openConnectorLedger(db, { sender, now: () => '2026-01-01T00:00:00.000Z' })
    expect(() => parseBindConnectorAccountInput({ projectId: 'p1', accountId: 'acct-1', connector: 'github', accountRef: 'keychain://github/work', extra: 'nope' } as never)).toThrow()
    const account = store.bindAccount({ projectId: 'p1', accountId: 'acct-1', connector: 'github', accountRef: 'keychain://github/work' })
    expect(account).toMatchObject({ projectId: 'p1', state: 'active', writesEnabled: true })
    const operation = await store.startWrite({
      projectId: 'p1',
      accountId: 'acct-1',
      operationId: 'op-1',
      kind: 'issue.create',
      idempotencyKey: 'idem-1',
      payload: { title: 'hello' },
    })
    expect(sawPendingInsideRequest).toBe(true)
    expect(stub.requests).toHaveLength(1)
    expect(stub.requests[0].idempotencyKey).toBe('idem-1')
    expect(operation).toMatchObject({ operationId: 'op-1', state: 'confirmed', externalRef: 'ext-1', attempt: 1 })
    expect(operation.resultJson).toContain('externalRef')
    await expect(
      store.startWrite({
        projectId: 'p1',
        accountId: 'acct-1',
        operationId: 'op-2',
        kind: 'issue.create',
        idempotencyKey: 'idem-1',
        payload: { title: 'again' },
      }),
    ).rejects.toThrow(/Idempotency key already exists/)
    expect(stub.requests).toHaveLength(1)
    const exported = JSON.stringify(store.exportLedger({ projectId: 'p1' }))
    expect(exported).not.toContain(secret)
    expect(store.exportLedger({ projectId: 'p1' }).accounts[0].accountRef).toBe('keychain://github/work')
    expect(() => parseStartConnectorWriteInput({ projectId: 'p1', accountId: 'a', operationId: 'o', kind: 'k', idempotencyKey: 'i', payload: {}, secret: 'x' } as never)).toThrow()
  })

  it('leaves a crashed/timed-out send pending, reconciles to unknown without replay, and manual retry uses a new operation id', async () => {
    const stub = await startStub()
    const db = memoryDb()
    const secret = 'retry-secret'
    const first = openConnectorLedger(db, { sender: senderFor(stub, secret, 'pending') as never })
    first.bindAccount({ projectId: 'p1', accountId: 'acct-1', connector: 'github', accountRef: 'keychain://github/work' })
    const pending = await first.startWrite({
      projectId: 'p1',
      accountId: 'acct-1',
      operationId: 'op-crash',
      kind: 'issue.create',
      idempotencyKey: 'idem-crash',
      payload: { title: 'early' },
    })
    expect(pending.state).toBe('pending')
    expect(stub.requests).toHaveLength(1)

    const reopened = openConnectorLedger(db, { sender: senderFor(stub, secret, 'normal') as never, now: () => '2026-01-01T00:02:00.000Z' })
    const reconciled = await reopened.reconcilePending({ projectId: 'p1' })
    expect(reconciled).toHaveLength(1)
    expect(reconciled[0]).toMatchObject({ operationId: 'op-crash', state: 'unknown', externalRef: null })
    expect(stub.requests).toHaveLength(1)
    expect(await reopened.reconcilePending({ projectId: 'p1' })).toEqual([])
    expect(stub.requests).toHaveLength(1)
    await expect(reopened.manualRetry({ projectId: 'p1', operationId: 'op-crash', newOperationId: 'op-retry-1' })).resolves.toMatchObject({
      operationId: 'op-retry-1',
      state: 'confirmed',
      externalRef: 'ext-1',
    })
    expect(stub.requests).toHaveLength(2)
    const operations = reopened.operations({ projectId: 'p1' })
    expect(operations.map((item) => item.operationId)).toEqual(expect.arrayContaining(['op-crash', 'op-retry-1']))
    expect(operations.find((item) => item.operationId === 'op-crash')?.state).toBe('unknown')
    expect(reopened.auditLog({ projectId: 'p1' }).map((event) => event.kind)).toEqual(expect.arrayContaining(['write_pending', 'reconcile_unknown', 'manual_retry', 'write_confirmed']))
  })

  it('maps thrown send errors to unknown and requires externalRef to reconcile to confirmed', async () => {
    const stub = await startStub()
    const db = memoryDb()
    const store = openConnectorLedger(db, { sender: senderFor(stub, 's', 'throw') as never })
    store.bindAccount({ projectId: 'p1', accountId: 'acct-1', connector: 'github', accountRef: 'keychain://github/work' })
    const failedSend = await store.startWrite({
      projectId: 'p1',
      accountId: 'acct-1',
      operationId: 'op-timeout',
      kind: 'issue.create',
      idempotencyKey: 'idem-timeout',
      payload: { title: 'late' },
    })
    expect(failedSend.state).toBe('unknown')
    const confirmed = await store.reconcilePending({ projectId: 'p1' }, () => ({ status: 'confirmed', externalRef: null }))
    expect(confirmed).toEqual([])
    const pendingStore = openConnectorLedger(db, { sender: senderFor(stub, 's', 'pending') as never })
    await pendingStore.startWrite({
      projectId: 'p1',
      accountId: 'acct-1',
      operationId: 'op-pending-2',
      kind: 'issue.create',
      idempotencyKey: 'idem-2',
      payload: { title: 'p' },
    })
    const noRef = await pendingStore.reconcilePending({ projectId: 'p1' }, () => ({ status: 'confirmed', externalRef: null }))
    expect(noRef[0].state).toBe('unknown')
    await pendingStore.startWrite({
      projectId: 'p1',
      accountId: 'acct-1',
      operationId: 'op-pending-3',
      kind: 'issue.create',
      idempotencyKey: 'idem-3',
      payload: { title: 'p3' },
    })
    await expect(store.manualRetry({ projectId: 'p1', operationId: 'op-pending-3' })).rejects.toThrow(/reconciled/)
  })

  it('keeps scheduler state independent from external writes and rejects disabled writes with zero requests', async () => {
    const stub = await startStub()
    const db = memoryDb()
    const store = openConnectorLedger(db, { sender: senderFor(stub, 's', 'normal') as never })
    store.bindAccount({ projectId: 'p1', accountId: 'acct-1', connector: 'github', accountRef: 'keychain://github/work' })
    store.setSchedulerEnabled({ projectId: 'p1', enabled: true })
    store.setWritesEnabled({ projectId: 'p1', enabled: false, connector: 'github' })
    expect(store.schedulerEnabled({ projectId: 'p1' })).toBe(true)
    await expect(
      store.startWrite({
        projectId: 'p1',
        accountId: 'acct-1',
        operationId: 'op-blocked',
        kind: 'issue.create',
        idempotencyKey: 'idem-blocked',
        payload: { title: 'no' },
      }),
    ).rejects.toThrow(/writes are disabled/)
    expect(stub.requests).toHaveLength(0)
    expect(store.auditLog({ projectId: 'p1' }).some((event) => event.kind === 'write_denied_disabled')).toBe(true)
    store.setWritesEnabled({ projectId: 'p1', enabled: true, connector: 'github' })
    store.setWritesEnabled({ projectId: 'p1', enabled: false, connector: 'github', accountId: 'acct-1' })
    await expect(
      store.startWrite({
        projectId: 'p1',
        accountId: 'acct-1',
        operationId: 'op-blocked-2',
        kind: 'issue.create',
        idempotencyKey: 'idem-blocked-2',
        payload: {},
      }),
    ).rejects.toThrow(/writes are disabled/)
    expect(stub.requests).toHaveLength(0)
    const exportData = store.exportLedger({ projectId: 'p1' })
    expect(exportData.settings.schedulerEnabled).toBe(true)
    expect(exportData.settings.accountScoped['acct-1']).toBe(false)
  })

  it('rejects cross-project and cross-account access and writes audit events', async () => {
    const stub = await startStub()
    const db = memoryDb()
    const store = openConnectorLedger(db, { sender: senderFor(stub, 's', 'normal') as never })
    store.bindAccount({ projectId: 'pA', accountId: 'acct-a', connector: 'github', accountRef: 'keychain://github/a' })
    store.bindAccount({ projectId: 'pB', accountId: 'acct-b', connector: 'github', accountRef: 'keychain://github/b' })
    await expect(
      store.startWrite({
        projectId: 'pB',
        accountId: 'acct-a',
        operationId: 'op-cross',
        kind: 'issue.create',
        idempotencyKey: 'idem-cross',
        payload: {},
      }),
    ).rejects.toThrow(/Cross-project/)
    await expect(
      store.startWrite({
        projectId: 'pA',
        accountId: 'missing-account',
        operationId: 'op-missing',
        kind: 'issue.create',
        idempotencyKey: 'idem-missing',
        payload: {},
      }),
    ).rejects.toThrow(/not found/)
    expect(() => store.operations({ projectId: 'pB', accountId: 'acct-a' })).toThrow(/Cross-project/)
    expect(() => store.bindAccount({ projectId: 'pB', accountId: 'acct-a', connector: 'github', accountRef: 'keychain://github/x' })).toThrow(/Cross-project/)
    expect(store.operations({ projectId: 'pB' }).find((item) => item.accountId === 'acct-a')).toBeUndefined()
    expect(stub.requests).toHaveLength(0)
    expect(store.auditLog({ projectId: 'pB' }).map((event) => event.kind)).toEqual(expect.arrayContaining(['cross_project_denied']))
    expect(store.auditLog({ projectId: 'pA' }).map((event) => event.kind)).toEqual(expect.arrayContaining(['cross_account_denied']))
  })

  it('guards connector ledger catalog read-only', () => {
    const db = memoryDb()
    const store = openConnectorLedger(db)
    store.bindAccount({ projectId: 'p1', accountId: 'acct-1', connector: 'github', accountRef: 'keychain://github/work' })
    db.exec('UPDATE catalog SET format=2')
    expect(store.readOnly).toBe(true)
    expect(() => store.setSchedulerEnabled({ projectId: 'p1', enabled: false })).toThrow(/read-only/)
  })
})

describe('external config three-way merge P6c', () => {
  function tempRoot() {
    const root = mkdtempSync(join(tmpdir(), 'aio-plugin-cfg-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    return root
  }

  it('plans field-level changes, preserves user edits and third-party fields, and reports conflicts', () => {
    const base = { theme: 'light', editor: { font: 'mono', tabSize: 2 }, owner: 'plugin', removed: 'x' }
    const installed = { theme: 'dark', editor: { font: 'mono', tabSize: 4 }, owner: 'plugin' }
    const observed = { theme: 'solarized', editor: { font: 'mono', tabSize: 2 }, owner: 'user', thirdParty: 'keep', removed: 'x' }
    const plan = planMerge(base, installed, observed)
    expect(plan.applicable).toEqual([
      { path: 'editor.tabSize', action: 'set', value: 4 },
      { path: 'removed', action: 'delete' },
    ])
    expect(plan.conflicts.map((item) => item.path)).toEqual(expect.arrayContaining(['theme', 'owner']))
    expect(plan.conflicts.find((item) => item.path === 'theme')).toMatchObject({ type: 'user_modified', observed: 'solarized' })
    expect(plan.merged).toMatchObject({ theme: 'solarized', owner: 'user', thirdParty: 'keep', editor: { font: 'mono', tabSize: 4 } })
    const removed = planMerge({ a: 1, extra: 'old' }, { a: 2 }, { a: 1, extra: 'old', thirdParty: true })
    expect(removed.applicable).toEqual([
      { path: 'a', action: 'set', value: 2 },
      { path: 'extra', action: 'delete' },
    ])
    expect(removed.merged).toMatchObject({ a: 2, thirdParty: true })
    expect(removed.merged).not.toHaveProperty('extra')
  })

  it('applies atomically after digest check, aborts on concurrent change, and respects path allowlist', () => {
    const root = tempRoot()
    const target = join(root, 'config.json')
    const base = { a: 1, b: 1, c: 'old' }
    const installed = { a: 2, b: 1, c: 'new' }
    const observed = { a: 1, b: 9, c: 'old', thirdParty: 'keep' }
    writeFileSync(target, JSON.stringify(observed), 'utf8')
    const digest = observedDigestOf(observed)
    const result = applyMerge({
      projectId: 'p1',
      resourceId: 'res-1',
      targetPath: target,
      format: 'json',
      base,
      installed,
      observed,
      observedDigest: digest,
      allowedRoots: [root],
    })
    expect(result.status).toBe('applied')
    expect(result.applied).toBe(true)
    expect(result.conflicts.map((item) => item.path)).toEqual(expect.arrayContaining(['b']))
    expect(result.resource.userTakeover).toBe(true)
    const written = JSON.parse(readFileSync(target, 'utf8')) as Record<string, unknown>
    expect(written).toEqual({ a: 2, b: 9, c: 'new', thirdParty: 'keep' })
    expect(readdirSync(root)).toEqual(['config.json'])
    expect(() => validateTargetPath(join(root, '..', 'outside.json'), [root])).toThrow(/not allowed/)
    writeFileSync(target, JSON.stringify({ ...observed, b: 10 }), 'utf8')
    const concurrent = applyMerge({
      projectId: 'p1',
      resourceId: 'res-1',
      targetPath: target,
      format: 'json',
      base,
      installed,
      observed,
      observedDigest: digest,
      allowedRoots: [root],
    })
    expect(concurrent.status).toBe('conflict')
    expect(concurrent.applied).toBe(false)
    expect(concurrent.resource.userTakeover).toBe(true)
    expect(concurrent.conflicts.some((item) => item.type === 'concurrent_modification')).toBe(true)
    expect(JSON.parse(readFileSync(target, 'utf8')).b).toBe(10)
  })

  it('never overwrites or deletes content while user_takeover is set during upgrade, uninstall, or restore', () => {
    const root = tempRoot()
    const target = join(root, 'config.json')
    const base = { a: 1 }
    const installed = { a: 2 }
    const observed = { a: 1, userEdit: 'mine' }
    writeFileSync(target, JSON.stringify(observed), 'utf8')
    const original = readFileSync(target, 'utf8')
    const digest = observedDigestOf(observed)
    for (const mode of ['upgrade', 'uninstall', 'restore'] as const) {
      const result = applyMerge({
        projectId: 'p1',
        resourceId: 'res-1',
        targetPath: target,
        format: 'json',
        base,
        installed,
        observed,
        observedDigest: digest,
        allowedRoots: [root],
        userTakeover: true,
        mode,
      })
      expect(result.status).toBe('takeover')
      expect(result.applied).toBe(false)
      expect(result.resource.userTakeover).toBe(true)
      expect(result.conflicts.some((item) => item.type === 'user_takeover')).toBe(true)
      expect(readFileSync(target, 'utf8')).toBe(original)
    }
    const uninstall = applyMerge({
      projectId: 'p1',
      resourceId: 'res-1',
      targetPath: target,
      format: 'json',
      base,
      installed,
      observed,
      observedDigest: digest,
      allowedRoots: [root],
      mode: 'uninstall',
    })
    expect(uninstall.status).toBe('applied')
    const after = JSON.parse(readFileSync(target, 'utf8')) as Record<string, unknown>
    expect(after).toEqual({ userEdit: 'mine' })
  })
})
