import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import {
  type BindConnectorAccountInput,
  type ConnectorAccount,
  type ConnectorAuditEvent,
  type ConnectorAuditInput,
  type ConnectorAuditKind,
  type ConnectorLedgerExport,
  type ConnectorOperation,
  type ConnectorOperationRef,
  type ConnectorOperationState,
  type ConnectorOperationsInput,
  type ConnectorSender,
  type ConnectorSendRequest,
  type ConnectorSendResult,
  canonicalJson,
  type ManualRetryConnectorInput,
  parseBindConnectorAccountInput,
  parseConnectorAccountListInput,
  parseConnectorAuditInput,
  parseConnectorExportInput,
  parseConnectorOperationRef,
  parseConnectorOperationsInput,
  parseManualRetryConnectorInput,
  parseReconcileConnectorInput,
  parseSetConnectorWritesInput,
  parseSetSchedulerEnabledInput,
  parseStartConnectorWriteInput,
  parseUnbindConnectorAccountInput,
  type ReconcileConnectorInput,
  type SetConnectorWritesInput,
  type SetSchedulerEnabledInput,
  type UnbindConnectorAccountInput,
  type ValidatedConnectorWriteInput,
} from '../../contracts/plugins/platform-workflows'

const schema = `
  CREATE TABLE IF NOT EXISTS connector_accounts(
    account_id TEXT PRIMARY KEY,
    connector TEXT NOT NULL,
    project_id TEXT NOT NULL,
    account_ref TEXT NOT NULL,
    writes_enabled INTEGER NOT NULL CHECK(writes_enabled IN (0, 1)),
    state TEXT NOT NULL CHECK(state IN ('active','revoked')),
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS connector_account_project ON connector_accounts(project_id, account_id);
  CREATE TABLE IF NOT EXISTS external_operations(
    operation_id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES connector_accounts(account_id),
    connector TEXT NOT NULL,
    kind TEXT NOT NULL,
    idempotency_key TEXT NOT NULL UNIQUE,
    payload_digest TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    intent_at TEXT NOT NULL,
    attempt INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL CHECK(state IN ('pending','confirmed','failed','unknown')),
    external_ref TEXT,
    result_json TEXT,
    reconciled_at TEXT
  );
  CREATE INDEX IF NOT EXISTS external_operation_account ON external_operations(account_id, state);
  CREATE TABLE IF NOT EXISTS connector_audit(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL,
    account_id TEXT,
    kind TEXT NOT NULL,
    at TEXT NOT NULL,
    detail_json TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS connector_write_settings(
    project_id TEXT NOT NULL,
    scope TEXT NOT NULL CHECK(scope IN ('global','connector','account')),
    scope_id TEXT NOT NULL,
    enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)),
    updated_at TEXT NOT NULL,
    PRIMARY KEY(project_id, scope, scope_id)
  );
  CREATE TABLE IF NOT EXISTS scheduler_settings(
    project_id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)),
    updated_at TEXT NOT NULL
  );
`

type Row = Record<string, unknown>

function digestOf(canonical: string) {
  return createHash('sha256').update(canonical, 'utf8').digest('hex')
}

function parseStoredJson(value: unknown): unknown {
  if (value === null || value === undefined) return null
  try {
    return JSON.parse(String(value))
  } catch {
    throw Error('Corrupt connector ledger')
  }
}

export interface ConnectorProductionHost {
  ownsAccount(account: BindConnectorAccountInput): boolean
  authorizeSetting(change: SetConnectorWritesInput): boolean
  authorizeScheduler(change: SetSchedulerEnabledInput): boolean
  hasWriteApproval(account: ConnectorAccount): boolean
  // Validate current project/session, payload policy and operation-specific approval.
  // Only the host supplies the vault handle and approved destination.
  resolveTarget(request: ConnectorSendRequest & { projectId: string }): { secretRef: string; targetId: string } | null
  verifyManualRetry(previous: ConnectorOperation, newOperationId: string): boolean
  send(request: Omit<ConnectorSendRequest, 'accountRef'> & { projectId: string; secretRef: string; targetId: string }): Promise<ConnectorSendResult>
  // Read-only lookup by idempotency key, never a write fallback.
  lookup?(request: Pick<ConnectorOperation, 'projectId' | 'accountId' | 'connector' | 'operationId' | 'idempotencyKey' | 'payloadDigest'>): Promise<ConnectorSendResult>
}

async function boundedResult(call: () => Promise<ConnectorSendResult>): Promise<ConnectorSendResult> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const result = await Promise.race([
      call(),
      new Promise<ConnectorSendResult>((resolve) => {
        timer = setTimeout(() => resolve({ status: 'unknown' }), 5_000)
      }),
    ])
    // Do not persist raw proxy responses, diagnostics or credentials.
    if (result.status === 'confirmed' && typeof result.externalRef === 'string' && /^[\w.:-]{1,256}$/.test(result.externalRef)) {
      return { status: 'confirmed', externalRef: result.externalRef }
    }
    return { status: result.status === 'pending' || result.status === 'failed' ? result.status : 'unknown' }
  } catch {
    return { status: 'unknown' }
  } finally {
    clearTimeout(timer)
  }
}

export function openConnectorLedger(
  db: DatabaseSync,
  options: {
    now?: () => string
    sender?: ConnectorSender
    reconcile?: (request: Record<string, unknown>) => Promise<ConnectorSendResult> | ConnectorSendResult
    id?: () => string
    production?: ConnectorProductionHost
  } = {},
) {
  const host = options.production
  let ready = !host
  const sending = new Set<string>()
  const clock = options.now ?? (() => new Date().toISOString())
  const newId = options.id ?? (() => randomUUID())
  const sender = options.sender
  const reconciler = options.reconcile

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
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='connector_accounts'").get()) return
    transaction(true, () => {
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='connector_accounts'").get()) return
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
    if (!compatible()) throw Error('Connector catalog is read-only')
  }

  function write<T>(fn: () => T) {
    guard()
    return transaction(true, () => {
      guard()
      return fn()
    })
  }

  function audit(projectId: string, accountId: string | null, kind: ConnectorAuditKind, detail: unknown) {
    const detailJson = canonicalJson(detail)
    if (utf8BytesSafe(detailJson) > 8 * 1024) throw Error('Connector audit detail is too large')
    db.prepare('INSERT INTO connector_audit(project_id, account_id, kind, at, detail_json) VALUES(?, ?, ?, ?, ?)').run(projectId, accountId, kind, String(clock()), detailJson)
  }

  function utf8BytesSafe(value: string) {
    return Buffer.byteLength(value, 'utf8')
  }

  function deny(projectId: string, accountId: string | null, kind: ConnectorAuditKind, message: string, detail: unknown): never {
    write(() => audit(projectId, accountId, kind, detail))
    throw Error(message)
  }

  function accountRow(accountId: string): Row | null {
    return (db.prepare('SELECT * FROM connector_accounts WHERE account_id=?').get(accountId) as Row | undefined) ?? null
  }

  function storedAccount(row: Row): ConnectorAccount {
    return {
      accountId: String(row.account_id),
      connector: String(row.connector),
      projectId: String(row.project_id),
      accountRef: String(row.account_ref),
      writesEnabled: Number(row.writes_enabled) === 1,
      state: String(row.state) as ConnectorAccount['state'],
      createdAt: String(row.created_at),
    }
  }

  function toAccount(row: Row): ConnectorAccount {
    const account = storedAccount(row)
    if (host && account.writesEnabled) {
      account.writesEnabled = account.state === 'active' && host.ownsAccount({ ...account }) === true && host.hasWriteApproval({ ...account }) === true
    }
    return account
  }

  function toOperation(row: Row, projectId: string): ConnectorOperation {
    return {
      operationId: String(row.operation_id),
      accountId: String(row.account_id),
      connector: String(row.connector),
      projectId,
      kind: String(row.kind),
      idempotencyKey: String(row.idempotency_key),
      payloadDigest: String(row.payload_digest),
      intentAt: String(row.intent_at),
      attempt: Number(row.attempt),
      state: String(row.state) as ConnectorOperationState,
      externalRef: row.external_ref === null ? null : String(row.external_ref),
      result: parseStoredJson(row.result_json),
      resultJson: row.result_json === null ? null : String(row.result_json),
      reconciledAt: row.reconciled_at === null ? null : String(row.reconciled_at),
    }
  }

  function operationRow(operationId: string): Row | null {
    return (
      (db
        .prepare(`
      SELECT o.*, a.project_id AS project_id, a.account_ref AS account_ref
      FROM external_operations o JOIN connector_accounts a ON a.account_id = o.account_id
      WHERE o.operation_id=?
    `)
        .get(operationId) as Row | undefined) ?? null
    )
  }

  function requireOwnedOperation(projectId: string, operationId: string): Row {
    const row = operationRow(operationId)
    if (!row) throw Error('Connector operation not found')
    if (String(row.project_id) !== projectId) {
      deny(projectId, String(row.account_id), 'cross_project_denied', 'Cross-project connector access denied', { operationId })
    }
    return row
  }

  function writesAllowed(projectId: string, account: Row): boolean {
    if (account.project_id !== projectId || !toAccount(account).writesEnabled) return false
    const setting = (scope: string, scopeId: string) => {
      const row = db.prepare('SELECT enabled FROM connector_write_settings WHERE project_id=? AND scope=? AND scope_id=?').get(projectId, scope, scopeId)
      return row ? Number(row.enabled) === 1 : null
    }
    const accountSetting = setting('account', String(account.account_id))
    if (accountSetting === false) return false
    const connectorSetting = setting('connector', String(account.connector))
    if (connectorSetting === false) return false
    const globalSetting = setting('global', '')
    if (globalSetting === false) return false
    return true
  }

  function makeRequest(row: Row, payload: unknown, payloadJson: string, attempt: number) {
    return {
      operationId: String(row.operation_id),
      accountId: String(row.account_id),
      connector: String(row.connector),
      accountRef: String(row.account_ref),
      kind: String(row.kind),
      idempotencyKey: String(row.idempotency_key),
      payload,
      payloadJson,
      payloadDigest: String(row.payload_digest),
      attempt,
    }
  }

  function approvedTarget(request: ConnectorSendRequest, projectId: string) {
    if (!host) throw Error('Connector host unavailable')
    const target = host.resolveTarget({ ...request, projectId })
    if (!target || typeof target.secretRef !== 'string' || typeof target.targetId !== 'string' ||
      !target.secretRef.trim() || !target.targetId.trim()) throw Error('Connector write denied')
    return { secretRef: target.secretRef, targetId: target.targetId }
  }

  async function sendAndRecord(row: Row, payload: unknown, payloadJson: string, approved?: { secretRef: string; targetId: string }): Promise<ConnectorOperation> {
    const operationId = String(row.operation_id)
    const projectId = String(row.project_id)
    if (!host && !sender) throw Error('Connector sender is not configured')
    let outcome: ConnectorSendResult
    sending.add(operationId)
    try {
      if (host) {
        const current = accountRow(String(row.account_id))
        if (!current || current.connector !== row.connector || current.account_ref !== row.account_ref ||
          current.state !== 'active' || !writesAllowed(projectId, current) || digestOf(payloadJson) !== row.payload_digest) {
          throw Error('Connector write denied')
        }
        const request = makeRequest(row, parseStoredJson(payloadJson), payloadJson, 1)
        const target = approvedTarget(request, projectId)
        if (!approved || target.secretRef !== approved.secretRef || target.targetId !== approved.targetId) throw Error('Connector target changed')
        const { accountRef: _accountRef, ...message } = request
        outcome = await boundedResult(() => host.send({
          ...message, payload: parseStoredJson(payloadJson), projectId, secretRef: target.secretRef, targetId: target.targetId,
        }))
      } else {
        outcome = await sender!(makeRequest(row, payload, payloadJson, 1))
      }
    } catch {
      outcome = { status: 'unknown', result: null }
    } finally {
      sending.delete(operationId)
    }
    if (outcome && outcome.status === 'pending') {
      return toOperation(operationRow(operationId) ?? row, projectId)
    }
    const status: ConnectorOperationState = outcome?.status === 'confirmed' ? 'confirmed' : outcome?.status === 'failed' ? 'failed' : 'unknown'
    if (status === 'confirmed' && (!outcome.externalRef || typeof outcome.externalRef !== 'string')) {
      // A confirmed result needs a reversible external reference.
      return finalize(row, 'unknown', null, outcome?.result ?? null, 'write_unknown')
    }
    return finalize(row, status, outcome?.externalRef ?? null, outcome?.result ?? null, status === 'confirmed' ? 'write_confirmed' : status === 'failed' ? 'write_failed' : 'write_unknown')
  }

  function finalize(row: Row, state: ConnectorOperationState, externalRef: string | null, result: unknown, auditKind: ConnectorAuditKind): ConnectorOperation {
    const operationId = String(row.operation_id)
    const projectId = String(row.project_id)
    let resultJson: string | null = null
    if (result !== null && result !== undefined) {
      try {
        resultJson = canonicalJson(result)
      } catch {
        resultJson = null
      }
    }
    return write(() => {
      const at = String(clock())
      db.prepare(`
        UPDATE external_operations SET state=?, attempt=?, external_ref=?, result_json=?, reconciled_at=?
        WHERE operation_id=?
      `).run(state, Math.max(1, Number(row.attempt)), externalRef, resultJson, state === 'confirmed' || state === 'failed' || state === 'unknown' ? at : null, operationId)
      audit(projectId, String(row.account_id), auditKind, { operationId })
      return toOperation(operationRow(operationId) ?? row, projectId)
    })
  }

  const ledger = {
    get readOnly() {
      return !compatible()
    },

    bindAccount(input: BindConnectorAccountInput): ConnectorAccount {
      const value = parseBindConnectorAccountInput(input)
      if (host && (value.writesEnabled === true || host.ownsAccount({ ...value, writesEnabled: false }) !== true)) {
        throw Error('Connector binding denied')
      }
      const existing = transaction(false, () => accountRow(value.accountId))
      if (existing) {
        if (String(existing.project_id) !== value.projectId) {
          deny(value.projectId, value.accountId, 'cross_project_denied', 'Cross-project connector account access denied', { accountId: value.accountId })
        }
        throw Error('Connector account already exists')
      }
      return write(() => {
        const at = String(clock())
        db.prepare('INSERT INTO connector_accounts VALUES(?, ?, ?, ?, ?, ?, ?)').run(
          value.accountId,
          value.connector,
          value.projectId,
          value.accountRef,
          host || value.writesEnabled === false ? 0 : 1,
          'active',
          at,
        )
        audit(value.projectId, value.accountId, 'account_bound', { connector: value.connector })
        return toAccount(accountRow(value.accountId) as Row)
      })
    },

    unbindAccount(input: UnbindConnectorAccountInput): ConnectorAccount {
      const value = parseUnbindConnectorAccountInput(input)
      const row = transaction(false, () => accountRow(value.accountId))
      if (!row) throw Error('Connector account not found')
      if (String(row.project_id) !== value.projectId) {
        deny(value.projectId, value.accountId, 'cross_project_denied', 'Cross-project connector account access denied', { accountId: value.accountId })
      }
      return write(() => {
        db.prepare('UPDATE connector_accounts SET state=?, writes_enabled=0 WHERE account_id=?').run('revoked', value.accountId)
        audit(value.projectId, value.accountId, 'account_unbound', { accountId: value.accountId })
        return toAccount(accountRow(value.accountId) as Row)
      })
    },

    accounts(input: { projectId: string }): ConnectorAccount[] {
      const value = parseConnectorAccountListInput(input)
      return transaction(false, () => (db.prepare('SELECT * FROM connector_accounts WHERE project_id=? ORDER BY account_id').all(value.projectId) as Row[]).map(toAccount))
    },

    setWritesEnabled(input: SetConnectorWritesInput): void {
      const value = parseSetConnectorWritesInput(input)
      if (value.accountId) {
        const row = transaction(false, () => accountRow(value.accountId as string))
        if (!row) deny(value.projectId, value.accountId, 'cross_account_denied', 'Connector account not found', { accountId: value.accountId })
        if (String(row.project_id) !== value.projectId) {
          deny(value.projectId, value.accountId, 'cross_project_denied', 'Cross-project connector account access denied', { accountId: value.accountId })
        }
      }
      write(() => {
        const scope = value.accountId ? 'account' : value.connector ? 'connector' : 'global'
        const scopeId = value.accountId ?? value.connector ?? ''
        if (host) {
          if (host.authorizeSetting({ ...value }) !== true) throw Error('Connector setting denied')
          if (value.accountId) {
            const account = accountRow(value.accountId)
            if (!account || account.project_id !== value.projectId || account.connector !== value.connector || account.state !== 'active') {
              throw Error('Connector account mismatch')
            }
            db.prepare('UPDATE connector_accounts SET writes_enabled=? WHERE account_id=?').run(value.enabled ? 1 : 0, value.accountId)
          }
        }
        db.prepare(`
          INSERT INTO connector_write_settings(project_id, scope, scope_id, enabled, updated_at) VALUES(?, ?, ?, ?, ?)
          ON CONFLICT(project_id, scope, scope_id) DO UPDATE SET enabled=excluded.enabled, updated_at=excluded.updated_at
        `).run(value.projectId, scope, scopeId, value.enabled ? 1 : 0, String(clock()))
        audit(value.projectId, value.accountId ?? null, 'writes_setting_changed', { scope, scopeId, enabled: value.enabled })
      })
    },

    setSchedulerEnabled(input: SetSchedulerEnabledInput): void {
      const value = parseSetSchedulerEnabledInput(input)
      if (host && host.authorizeScheduler({ ...value }) !== true) throw Error('Scheduler setting denied')
      write(() => {
        db.prepare(`
          INSERT INTO scheduler_settings(project_id, enabled, updated_at) VALUES(?, ?, ?)
          ON CONFLICT(project_id) DO UPDATE SET enabled=excluded.enabled, updated_at=excluded.updated_at
        `).run(value.projectId, value.enabled ? 1 : 0, String(clock()))
        audit(value.projectId, null, 'writes_setting_changed', { setting: 'scheduler_enabled', enabled: value.enabled })
      })
    },

    schedulerEnabled(input: { projectId: string }): boolean {
      const value = parseConnectorAccountListInput(input)
      return transaction(false, () => {
        const row = db.prepare('SELECT enabled FROM scheduler_settings WHERE project_id=?').get(value.projectId)
        return row ? Number(row.enabled) === 1 : true
      })
    },

    async startWrite(input: ValidatedConnectorWriteInput | Record<string, unknown>): Promise<ConnectorOperation> {
      const value = parseStartConnectorWriteInput(input)
      if (!ready) throw Error('Connector startup reconciliation required')
      if (!sender && !host) throw Error('Connector sender is not configured')
      const account = transaction(false, () => accountRow(value.accountId))
      if (!account) deny(value.projectId, value.accountId, 'cross_account_denied', 'Connector account not found', { accountId: value.accountId })
      if (String(account.project_id) !== value.projectId) {
        deny(value.projectId, value.accountId, 'cross_project_denied', 'Cross-project connector account access denied', { accountId: value.accountId })
      }
      if (String(account.state) !== 'active' || !writesAllowed(value.projectId, account)) {
        deny(value.projectId, value.accountId, 'write_denied_disabled', 'Connector writes are disabled', { operationId: value.operationId })
      }
      const payloadDigest = digestOf(value.payloadJson)
      const target = host ? approvedTarget({
        operationId: value.operationId, accountId: value.accountId, accountRef: String(account.account_ref),
        connector: String(account.connector), kind: value.kind, idempotencyKey: value.idempotencyKey,
        payload: parseStoredJson(value.payloadJson), payloadJson: value.payloadJson, payloadDigest, attempt: 1,
      }, value.projectId) : undefined
      const row = write(() => {
        if (host) {
          if (db.prepare("SELECT 1 FROM external_operations WHERE account_id=? AND state IN ('pending','unknown') AND payload_digest=?")
            .get(value.accountId, payloadDigest)) throw Error('Connector operation requires manual verification')
        }
        if (operationRow(value.operationId)) throw Error('Connector operation already exists')
        if (db.prepare('SELECT 1 FROM external_operations WHERE idempotency_key=?').get(value.idempotencyKey)) throw Error('Idempotency key already exists')
        const at = String(clock())
        db.prepare(`
          INSERT INTO external_operations
          (operation_id, account_id, connector, kind, idempotency_key, payload_digest, payload_json, intent_at, attempt, state, external_ref, result_json, reconciled_at)
          VALUES(?, ?, ?, ?, ?, ?, ?, ?, 0, 'pending', NULL, NULL, NULL)
        `).run(value.operationId, value.accountId, String(account.connector), value.kind, value.idempotencyKey, payloadDigest, value.payloadJson, at)
        audit(value.projectId, value.accountId, 'write_pending', { operationId: value.operationId, idempotencyKey: value.idempotencyKey })
        return operationRow(value.operationId) as Row
      })
      return sendAndRecord(row, value.payload, value.payloadJson, target)
    },

    async reconcilePending(input: ReconcileConnectorInput, query?: (request: Record<string, unknown>) => Promise<ConnectorSendResult> | ConnectorSendResult): Promise<ConnectorOperation[]> {
      const value = parseReconcileConnectorInput(input)
      if (value.accountId) {
        const account = transaction(false, () => accountRow(value.accountId as string))
        if (!account) deny(value.projectId, value.accountId, 'cross_account_denied', 'Connector account not found', { accountId: value.accountId })
        if (String(account.project_id) !== value.projectId) {
          deny(value.projectId, value.accountId, 'cross_project_denied', 'Cross-project connector account access denied', { accountId: value.accountId })
        }
      }
      const rows = transaction(false, () => {
        const params: SQLInputValue[] = [value.projectId]
        let sql = `SELECT o.*, a.project_id AS project_id, a.account_ref AS account_ref
          FROM external_operations o JOIN connector_accounts a ON a.account_id=o.account_id
          WHERE a.project_id=? AND o.state='pending'`
        if (value.accountId) {
          sql += ' AND o.account_id=?'
          params.push(value.accountId)
        }
        sql += ' ORDER BY o.intent_at, o.operation_id'
        return db.prepare(sql).all(...params) as Row[]
      })
      const updated: ConnectorOperation[] = []
      for (const row of rows) {
        const operationId = String(row.operation_id)
        const projectId = String(row.project_id)
        const request = makeRequest(row, parseStoredJson(row.payload_json), String(row.payload_json), Math.max(1, Number(row.attempt)))
        let outcome: ConnectorSendResult = { status: 'unknown' }
        if (sending.has(operationId)) continue
        const check = query ?? reconciler
        if (host) {
          const lookup = host.lookup
          const account = accountRow(request.accountId)
          if (lookup && account?.state === 'active' && account.connector === request.connector && host.ownsAccount(storedAccount(account)) === true) {
            outcome = await boundedResult(() => lookup.call(host, {
              projectId, operationId, accountId: request.accountId, connector: request.connector,
              idempotencyKey: request.idempotencyKey, payloadDigest: request.payloadDigest,
            }))
          }
        } else if (check) {
          try {
            const candidate = await check(request)
            if (candidate && (candidate.status === 'confirmed' || candidate.status === 'failed')) outcome = candidate
          } catch {
            outcome = { status: 'unknown' }
          }
        }
        if (outcome.status === 'confirmed' && (!outcome.externalRef || typeof outcome.externalRef !== 'string')) outcome = { status: 'unknown' }
        const state: ConnectorOperationState = outcome.status === 'confirmed' ? 'confirmed' : outcome.status === 'failed' ? 'failed' : 'unknown'
        let resultJson: string | null = null
        if (outcome.result !== undefined && outcome.result !== null) {
          try {
            resultJson = canonicalJson(outcome.result)
          } catch {
            resultJson = null
          }
        }
        const next = write(() => {
          const current = requireOwnedOperation(projectId, operationId)
          if (current.state !== 'pending') return toOperation(current, projectId)
          const at = String(clock())
          db.prepare('UPDATE external_operations SET state=?, external_ref=?, result_json=?, reconciled_at=? WHERE operation_id=?').run(
            state,
            state === 'confirmed' ? (outcome.externalRef ?? null) : null,
            resultJson,
            at,
            operationId,
          )
          audit(projectId, String(row.account_id), state === 'confirmed' ? 'reconcile_confirmed' : state === 'failed' ? 'reconcile_failed' : 'reconcile_unknown', { operationId })
          return toOperation(operationRow(operationId) as Row, projectId)
        })
        updated.push(next)
      }
      return updated
    },

    async manualRetry(input: ManualRetryConnectorInput): Promise<ConnectorOperation> {
      const value = parseManualRetryConnectorInput(input)
      if (!ready) throw Error('Connector startup reconciliation required')
      const old = requireOwnedOperation(value.projectId, value.operationId)
      if (String(old.state) === 'pending') throw Error('Pending connector operation must be reconciled before retry')
      if (String(old.state) === 'confirmed') throw Error('Confirmed connector operation cannot be retried')
      const newOperationId = value.newOperationId ?? newId()
      const account = accountRow(String(old.account_id))
      if (!account) throw Error('Connector account not found')
      if (!sender && !host) throw Error('Connector sender is not configured')
      if (String(account.state) !== 'active' || !writesAllowed(value.projectId, account)) {
        deny(value.projectId, String(old.account_id), 'write_denied_disabled', 'Connector writes are disabled', { operationId: value.operationId })
      }
      const at = String(clock())
      const idempotencyKey = 'retry.' + newOperationId
      const target = host ? approvedTarget(makeRequest(
        { ...old, operation_id: newOperationId, idempotency_key: idempotencyKey },
        parseStoredJson(old.payload_json), String(old.payload_json), 1,
      ), value.projectId) : undefined
      write(() => {
        if (operationRow(newOperationId)) throw Error('Connector operation already exists')
        if (host && (account.connector !== old.connector || digestOf(String(old.payload_json)) !== old.payload_digest ||
          host.verifyManualRetry(toOperation(old, value.projectId), newOperationId) !== true)) throw Error('Manual retry denied')
        db.prepare(`
          INSERT INTO external_operations
          (operation_id, account_id, connector, kind, idempotency_key, payload_digest, payload_json, intent_at, attempt, state, external_ref, result_json, reconciled_at)
          VALUES(?, ?, ?, ?, ?, ?, ?, ?, 0, 'pending', NULL, NULL, NULL)
        `).run(newOperationId, String(old.account_id), String(old.connector), String(old.kind), idempotencyKey, String(old.payload_digest), String(old.payload_json), at)
        audit(value.projectId, String(old.account_id), 'manual_retry', { operationId: newOperationId, previousOperationId: value.operationId })
      })
      const row = operationRow(newOperationId) as Row
      return sendAndRecord(row, parseStoredJson(old.payload_json), String(old.payload_json), target)
    },

    operations(input: ConnectorOperationsInput): ConnectorOperation[] {
      const value = parseConnectorOperationsInput(input)
      if (value.accountId) {
        const account = transaction(false, () => accountRow(value.accountId as string))
        if (!account) throw Error('Connector account not found')
        if (String(account.project_id) !== value.projectId) {
          deny(value.projectId, value.accountId, 'cross_project_denied', 'Cross-project connector account access denied', { accountId: value.accountId })
        }
      }
      return transaction(false, () => {
        const params: SQLInputValue[] = [value.projectId]
        let sql = `SELECT o.*, a.project_id AS project_id FROM external_operations o JOIN connector_accounts a ON a.account_id=o.account_id WHERE a.project_id=?`
        if (value.accountId) {
          sql += ' AND o.account_id=?'
          params.push(value.accountId)
        }
        if (value.state) {
          sql += ' AND o.state=?'
          params.push(value.state)
        }
        sql += ' ORDER BY o.intent_at, o.operation_id'
        return (db.prepare(sql).all(...params) as Row[]).map((row) => toOperation(row, value.projectId))
      })
    },

    getOperation(input: ConnectorOperationRef): ConnectorOperation {
      const value = parseConnectorOperationRef(input)
      const row = requireOwnedOperation(value.projectId, value.operationId)
      return toOperation(row, value.projectId)
    },

    auditLog(input: ConnectorAuditInput): ConnectorAuditEvent[] {
      const value = parseConnectorAuditInput(input)
      return transaction(false, () => {
        const params: SQLInputValue[] = [value.projectId]
        let sql = 'SELECT * FROM connector_audit WHERE project_id=?'
        if (value.accountId) {
          sql += ' AND account_id=?'
          params.push(value.accountId)
        }
        sql += ' ORDER BY id'
        return (db.prepare(sql).all(...params) as Row[]).map((row) => ({
          projectId: String(row.project_id),
          accountId: row.account_id === null ? null : String(row.account_id),
          kind: String(row.kind) as ConnectorAuditKind,
          at: String(row.at),
          detail: parseStoredJson(row.detail_json),
        }))
      })
    },

    exportLedger(input: { projectId: string }): ConnectorLedgerExport {
      const value = parseConnectorExportInput(input)
      return transaction(false, () => {
        const accounts = (db.prepare('SELECT * FROM connector_accounts WHERE project_id=? ORDER BY account_id').all(value.projectId) as Row[]).map(toAccount)
        const operations = (
          db
            .prepare(`
          SELECT o.*, a.project_id AS project_id FROM external_operations o JOIN connector_accounts a ON a.account_id=o.account_id
          WHERE a.project_id=? ORDER BY o.intent_at, o.operation_id
        `)
            .all(value.projectId) as Row[]
        ).map((row) => toOperation(row, value.projectId))
        const auditEvents = (db.prepare('SELECT * FROM connector_audit WHERE project_id=? ORDER BY id').all(value.projectId) as Row[]).map((row) => ({
          projectId: String(row.project_id),
          accountId: row.account_id === null ? null : String(row.account_id),
          kind: String(row.kind) as ConnectorAuditKind,
          at: String(row.at),
          detail: parseStoredJson(row.detail_json),
        }))
        const settingsRows = db.prepare('SELECT scope, scope_id, enabled FROM connector_write_settings WHERE project_id=?').all(value.projectId) as Row[]
        const connectorScoped: Record<string, boolean> = {}
        const accountScoped: Record<string, boolean> = {}
        let globalEnabled = true
        for (const row of settingsRows) {
          const enabled = Number(row.enabled) === 1
          if (String(row.scope) === 'global') globalEnabled = enabled
          else if (String(row.scope) === 'connector') connectorScoped[String(row.scope_id)] = enabled
          else if (String(row.scope) === 'account') accountScoped[String(row.scope_id)] = enabled
        }
        const schedulerRow = db.prepare('SELECT enabled FROM scheduler_settings WHERE project_id=?').get(value.projectId)
        return {
          projectId: value.projectId,
          exportedAt: String(clock()),
          accounts,
          operations,
          audit: auditEvents,
          settings: {
            schedulerEnabled: schedulerRow ? Number(schedulerRow.enabled) === 1 : true,
            connectorWritesEnabled: globalEnabled,
            connectorScoped,
            accountScoped,
          },
        }
      })
    },
  }
  async function reconcileStartup(): Promise<boolean> {
    if (!host) return true
    if (!compatible()) return false
    try {
      const projects = db.prepare(`SELECT DISTINCT a.project_id FROM external_operations o
        JOIN connector_accounts a ON a.account_id=o.account_id WHERE o.state='pending'`).all()
      for (const project of projects) await ledger.reconcilePending({ projectId: String(project.project_id) })
      ready = !db.prepare("SELECT 1 FROM external_operations WHERE state='pending' LIMIT 1").get()
      return ready
    } catch {
      return false
    }
  }

  return Object.assign(ledger, { startup: reconcileStartup() })
}
