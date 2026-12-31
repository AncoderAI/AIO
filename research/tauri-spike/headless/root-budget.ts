import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { RootAdmission, type RootTicket } from './root-admission'

export interface RootLimits {
  mode: 'strict' | 'observe'
  steps: number
  durationMs: number
  tokens: number
}

export interface BudgetRequest {
  id: string
  kind: 'model' | 'tool' | 'delegate'
  // Exact final wire string after all transformations, including destination and options.
  payload: string
  // Host evidence only. Include cached input and reasoning output once each.
  input: number | null
  output: number | null
  // Requires enforced output cap and mediation of every nested action. Opaque CLIs are false.
  controlled: boolean
}

function count(value: number) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid budget count')
  return value
}

function key({ scope, id, generation }: RootTicket): [string, string, number] {
  return [scope, id, generation]
}

function freeze(root: RootTicket, request: BudgetRequest) {
  const { id, kind, payload, input, output, controlled } = request
  if (!id || typeof id !== 'string' || typeof payload !== 'string' || typeof controlled !== 'boolean'
    || !['model', 'tool', 'delegate'].includes(kind)) throw new Error('Invalid budget request')
  if (input !== null) count(input)
  if (output !== null) count(output)
  const held = input === null || output === null ? null : count(input + output)
  const digest = createHash('sha256')
    .update(JSON.stringify([...key(root), id, kind, payload, input, output, controlled])).digest('hex')
  return Object.freeze({ id, kind, payload, input, output, controlled, digest, held })
}

// One synchronous workbench writer, same database as RootAdmission. Open before queueing.
// Reserve after transforms. Claim once immediately before synchronous send of permit.payload.
// Never replay an uncertain send. The host authenticates receipts and reports missing usage
// with settle(..., null). Process termination and CLI-internal operations are outside this gate.
export class RootBudget {
  private readonly db: DatabaseSync
  private readonly admission: RootAdmission
  private readonly now: () => number

  constructor(db: DatabaseSync, now: () => number = Date.now) {
    this.db = db
    this.now = now
    this.admission = new RootAdmission(db)
    db.exec(`
      CREATE TABLE IF NOT EXISTS root_budgets (
        scope TEXT, root TEXT, generation INTEGER, mode TEXT NOT NULL,
        steps INTEGER NOT NULL, duration INTEGER NOT NULL, tokens INTEGER NOT NULL,
        deadline INTEGER NOT NULL, PRIMARY KEY(scope, root, generation)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS root_charges (
        scope TEXT, root TEXT, generation INTEGER, request TEXT, digest TEXT NOT NULL,
        held INTEGER, claimed INTEGER NOT NULL DEFAULT 0, uncertain INTEGER NOT NULL DEFAULT 0,
        actual INTEGER, PRIMARY KEY(scope, root, generation, request)
      ) STRICT;
    `)
  }

  // Called once by the single host writer, before accepting requests or resuming work.
  recoverUnsettled() {
    this.write(() => {
      this.db.exec('UPDATE root_charges SET uncertain = 1 WHERE claimed = 1 AND actual IS NULL AND uncertain = 0')
    })
  }

  private write<T>(action: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = action()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    }
  }

  open(root: RootTicket, { mode, steps, durationMs, tokens }: RootLimits) {
    this.write(() => {
      this.admission.check(root)
      if (mode !== 'strict' && mode !== 'observe') throw new Error('Invalid budget mode')
      if (durationMs > 2147483647) throw new Error('Root duration exceeds host timer range')
      const deadline = count(count(this.now()) + count(durationMs))
      this.db.prepare('INSERT OR IGNORE INTO root_budgets VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(...key(root), mode, count(steps), durationMs, count(tokens), deadline)
      const row = this.policy(root)
      if (row.mode !== mode || row.steps !== steps || row.duration !== durationMs || row.tokens !== tokens) {
        throw new Error('Root budget already fixed')
      }
    })
  }

  // Recovery and child turns must consult the original policy even if the caller omits it.
  deadline(root: RootTicket): number | undefined {
    const row = this.db.prepare('SELECT deadline FROM root_budgets WHERE scope=? AND root=? AND generation=?')
      .get(...key(root))
    return row ? count(Number(row.deadline)) : undefined
  }

  admitCli(root: RootTicket, limits?: RootLimits) {
    if (limits !== undefined) {
      if (!limits || typeof limits !== 'object' || Object.keys(limits).some(k => !['mode', 'steps', 'tokens', 'durationMs'].includes(k))) {
        throw new TypeError('Invalid root limits')
      }
      if (limits.mode === 'strict') throw new Error('Uncontrolled CLI cannot enforce a strict budget')
      this.open(root, limits)
    }
    if (this.deadline(root) === undefined) return
    const policy = this.check(root)
    if (policy.mode === 'strict') throw new Error('Uncontrolled CLI cannot enforce a strict budget')
    if (policy.taken >= policy.steps) throw new Error('Root steps exhausted')
    return policy.deadline
  }

  private policy(root: RootTicket) {
    const row = this.db.prepare('SELECT * FROM root_budgets WHERE scope=? AND root=? AND generation=?')
      .get(...key(root))
    if (!row || (row.mode !== 'strict' && row.mode !== 'observe')) throw new Error('Missing root budget')
    return {
      mode: row.mode as RootLimits['mode'], steps: Number(row.steps), duration: Number(row.duration),
      tokens: Number(row.tokens), deadline: Number(row.deadline),
    }
  }

  private check(root: RootTicket) {
    this.admission.check(root)
    const policy = this.policy(root)
    if (count(this.now()) >= policy.deadline) throw new Error('Root deadline reached')
    const totals = this.db.prepare(`
      SELECT COUNT(*) AS steps, COALESCE(SUM(COALESCE(actual, held, 0)), 0) AS tokens,
        MAX(uncertain OR actual > held) AS blocked
      FROM root_charges WHERE scope=? AND root=? AND generation=?
    `).get(...key(root))
    if (!totals || totals.blocked || Number(totals.tokens) > policy.tokens) throw new Error('Unresolved or excessive usage')
    return { ...policy, remaining: policy.tokens - Number(totals.tokens), taken: Number(totals.steps) }
  }

  private charge(root: RootTicket, id: string, digest: string) {
    const row = this.db.prepare(`
      SELECT * FROM root_charges WHERE scope=? AND root=? AND generation=? AND request=?
    `).get(...key(root), id)
    if (row && row.digest !== digest) throw new Error('Request digest mismatch')
    return row
  }

  reserve(root: RootTicket, request: BudgetRequest): string {
    const { id, digest, held, controlled } = freeze(root, request)
    return this.write(() => {
      const policy = this.check(root)
      if (this.charge(root, id, digest)) return digest
      if (policy.mode === 'strict' && (!controlled || held === null)) throw new Error('Uncontrolled request')
      if (policy.taken >= policy.steps) throw new Error('Root steps exhausted')
      if (held !== null && held > policy.remaining) throw new Error('Root tokens exhausted')
      this.db.prepare(`
        INSERT INTO root_charges(scope, root, generation, request, digest, held) VALUES (?, ?, ?, ?, ?, ?)
      `).run(...key(root), id, digest, held)
      return digest
    })
  }

  claim(root: RootTicket, request: BudgetRequest) {
    const frozen = freeze(root, request)
    const policy = this.write(() => {
      const current = this.check(root)
      const row = this.charge(root, frozen.id, frozen.digest)
      if (!row || row.claimed) throw new Error('Missing or already claimed reservation')
      this.db.prepare(`
        UPDATE root_charges SET claimed=1 WHERE scope=? AND root=? AND generation=? AND request=?
      `).run(...key(root), frozen.id)
      return current
    })
    // A slow durable commit can cross the deadline. Fail closed even if the claim is spent.
    this.admission.check(root)
    if (count(this.now()) >= policy.deadline) throw new Error('Root deadline reached')
    return Object.freeze({
      ...frozen, mode: policy.mode,
      warning: policy.mode === 'observe' ? 'Observation only: internal steps and token caps are not guaranteed' : null,
    })
  }

  // Receipt-only path. Never grants execution rights or reactivates a stopped root.
  settle(root: RootTicket, id: string, digest: string, actual: number | null): boolean {
    if (actual !== null) count(actual)
    return this.write(() => {
      const row = this.charge(root, id, digest)
      if (!row?.claimed) throw new Error('Missing dispatch claim')
      if (row.actual !== null) {
        if (actual !== null && row.actual !== actual) throw new Error('Conflicting usage')
        return false
      }
      if (actual === null && row.uncertain) return false
      this.db.prepare(`
        UPDATE root_charges SET actual=?, uncertain=? WHERE scope=? AND root=? AND generation=? AND request=?
      `).run(actual, Number(actual === null), ...key(root), id)
      return true
    })
  }
}
