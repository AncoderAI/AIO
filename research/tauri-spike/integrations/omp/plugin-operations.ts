import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import type { PluginService } from '../../../../electron/main/plugins'
import { validateCapabilityMutation } from '../../../../electron/main/plugins/mcp'
import { validatePackageSource } from '../../../../electron/main/plugins/package-execution'
import { isRecord, requireString } from '../../../../electron/main/validation'
import type { PluginReceipt, ProcessOutcome } from '../../../../src/types/api'

function digest(...parts: unknown[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

const fields = 'operationId, action, status, reason, target'
const pending = "('queued','running','cancelRequested','unknown')"
const bridgeMs = 90_000
class PendingOperation extends Error {}

// One instance per workbench lifetime. Open lazily so an inaccessible journal
// disables only this channel. No transaction spans authorization or CLI work.
export class PluginOperations {
  private readonly owner = randomUUID()

  constructor(
    private readonly file: string,
    private readonly principal: string,
    private readonly authorize: (path: string) => Promise<string>,
  ) {}

  private write<T>(run: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(this.file)
    try {
      db.exec(`PRAGMA busy_timeout=1500;
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS operations_v1 (
          operationId TEXT PRIMARY KEY, scope TEXT NOT NULL, owner TEXT NOT NULL,
          request TEXT UNIQUE NOT NULL, args TEXT NOT NULL, binding TEXT NOT NULL,
          target TEXT NOT NULL, action TEXT NOT NULL, status TEXT NOT NULL, reason TEXT
        );
        CREATE TABLE IF NOT EXISTS plugin_late_success (operationId TEXT PRIMARY KEY);
        CREATE INDEX IF NOT EXISTS plugin_scope ON operations_v1(scope, status);
        CREATE INDEX IF NOT EXISTS plugin_binding ON operations_v1(binding, status)`)
      const result = run(db)
      db.exec('COMMIT')
      return result
    } finally {
      db.close()
    }
  }

  async handle(service: PluginService, input: unknown): Promise<PluginReceipt[]> {
    const { receipts, dispatch } = await this.prepare(service, input)
    if (dispatch) void dispatch().catch(() => console.error('Plugin receipt write failed'))
    return receipts
  }

  async legacyInstall(service: PluginService, source: unknown): Promise<ProcessOutcome> {
    return this.legacy(service, { action: 'install', source })
  }

  async legacyMutate(service: PluginService, input: unknown): Promise<ProcessOutcome> {
    if (isRecord(input) && input.kind === 'mcp') return service.mutateCapability(input)
    return this.legacy(service, validateCapabilityMutation(input))
  }

  private async legacy(service: PluginService, operation: object): Promise<ProcessOutcome> {
    try {
      const { dispatch } = await this.prepare(service, { ...operation, type: 'start', requestKey: randomUUID() }, true)
      if (!dispatch) throw new Error('Missing legacy plugin dispatch')
      return await dispatch()
    } catch (error) {
      if (!(error instanceof PendingOperation)) throw error
      return { ok: false, reason: 'blocked', output: error.message }
    }
  }

  private async prepare(service: PluginService, input: unknown, legacy = false) {
    const submitted = Date.now()
    if (!isRecord(input)) throw new TypeError('Invalid plugin operation')
    const project = input.projectPath === undefined ? '' :
      await this.authorize(requireString(input.projectPath, 'projectPath', { min: 1, max: 4096 }))
    const scope = digest('aio-desktop', this.principal, 'omp', project)
    let dispatch: (() => Promise<ProcessOutcome>) | undefined
    const rows = this.write((db) => {
      // Recovery is lazy and scoped. A queued command cannot have passed the spawn gate.
      db.prepare(`UPDATE operations_v1 SET status=CASE WHEN status='queued' THEN 'cancelled' ELSE 'unknown' END,
        reason='restart' WHERE scope=? AND owner<>? AND status IN ('queued','running','cancelRequested')`).run(scope, this.owner)
      const read = (id: string) => {
        const row = db.prepare(`SELECT ${fields} FROM operations_v1 WHERE scope=? AND operationId=?`).get(scope, id)
        if (!row) throw new Error('Plugin operation not found')
        return [row]
      }
      if (input.type === 'list') {
        return db.prepare(`SELECT ${fields} FROM operations_v1 WHERE scope=? AND
          (status IN ${pending} OR rowid IN (SELECT rowid FROM operations_v1 WHERE scope=? ORDER BY rowid DESC LIMIT 5))
          ORDER BY rowid DESC`).all(scope, scope)
      }
      if (input.type === 'reconcile') {
        const id = requireString(input.operationId, 'operationId', { min: 1, max: 64 })
        const [row] = read(id)
        if (input.confirmedStopped !== true) throw new Error('Explicit confirmation required')
        if (row.status === 'reviewed') return [row]
        if (row.status !== 'unknown') throw new Error('Only unknown outcomes can be reconciled')
        // Manual acknowledgement releases the binding, never the original request key.
        db.prepare("UPDATE operations_v1 SET status='reviewed' WHERE scope=? AND operationId=?").run(scope, id)
        return read(id)
      }
      if (input.type === 'get' || input.type === 'cancel') {
        const id = requireString(input.operationId, 'operationId', { min: 1, max: 64 })
        if (input.type === 'cancel') {
          db.prepare(`UPDATE operations_v1 SET status=CASE WHEN status='queued' THEN 'cancelled' ELSE 'cancelRequested' END
            WHERE scope=? AND operationId=? AND status IN ('queued','running')`).run(scope, id)
        }
        return read(id)
      }
      if (input.type !== 'start') throw new TypeError('Invalid plugin operation')
      const key = requireString(input.requestKey, 'requestKey', { min: 1, max: 128 })
      const mutation = input.action === 'install' ? undefined : validateCapabilityMutation({
        kind: 'package', action: input.action, scope: input.scope, projectPath: project, name: input.name, source: input.source,
      })
      const action = mutation?.action ?? 'install'
      const location = mutation?.scope ?? 'user'
      const source = mutation?.source ?? validatePackageSource(input.source, { allowOmpMarketplaceTarget: true })
      const target = source.replace(/^(npm|git):/, '')
      const packageId = source.startsWith('npm:') ? target.replace(/([^@])@.*$/, '$1') : target
      const binding = digest(this.principal, location, location === 'project' ? project : '', packageId)
      const request = digest(scope, location, action, key)
      const args = digest(source, mutation?.name)
      const prior = db.prepare('SELECT operationId,args FROM operations_v1 WHERE request=?').get(request)
      if (prior) {
        if (prior.args !== args) throw new Error('Plugin request key conflict')
        return read(String(prior.operationId))
      }
      if (db.prepare(`SELECT 1 FROM operations_v1 WHERE binding=? AND status IN ${pending}`).get(binding)) {
        throw new PendingOperation('Plugin operation pending reconciliation')
      }
      // Legacy callers cannot supply a request key. A late success may have lost
      // its receiver. Require a keyed command to repeat it until the binding changes.
      if (legacy) {
        const last = db.prepare(`SELECT operationId, action, args FROM operations_v1
          WHERE binding=? AND status='succeeded' ORDER BY rowid DESC LIMIT 1`).get(binding)
        if (last?.action === action && last.args === args &&
          db.prepare('SELECT 1 FROM plugin_late_success WHERE operationId=?').get(last.operationId)) {
          throw new PendingOperation('Plugin operation already succeeded after the bridge deadline')
        }
      }
      const id = randomUUID()
      // Persist only a display label for potentially sensitive URLs and paths.
      const label = mutation?.name ?? (source.startsWith('npm:') ? target : binding.slice(0, 12))
      db.prepare(`INSERT INTO operations_v1 (operationId,scope,owner,request,args,binding,target,action,status)
        VALUES (?,?,?,?,?,?,?,?,'queued')`).run(id, scope, this.owner, request, args, binding, label, action)
      dispatch = () => this.execute(id, project, submitted, legacy, (gate) =>
        mutation ? service.mutateCapability(mutation, gate) : service.install(source, gate))
      return read(id)
    })
    // Never turn a lost response or a journal failure into a second dispatch.
    return { receipts: rows as unknown as PluginReceipt[], dispatch }
  }

  private async execute(id: string, project: string, submitted: number, legacy: boolean,
    run: (gate: () => Promise<void>) => Promise<ProcessOutcome>) {
    let started = false
    let result: ProcessOutcome | undefined
    let failure: unknown
    try {
      result = await run(async () => {
        if (project && await this.authorize(project) !== project) throw new Error('Project authorization changed')
        started = this.write((db) => db.prepare(`UPDATE operations_v1 SET status='running'
          WHERE operationId=? AND owner=? AND status='queued'`).run(id, this.owner).changes === 1)
        if (!started) throw new Error('Plugin operation cancelled')
      })
    } catch (error) {
      // An exception after spawn cannot establish whether OMP changed its files.
      failure = error
    }
    const reason = result?.reason ?? (result?.ok ? null : started ? 'interrupted' : 'blocked')
    const status = result?.ok ? 'succeeded' : !started || reason === 'exit' ? 'failed' : 'unknown'
    this.write((db) => {
      const updated = db.prepare(`UPDATE operations_v1 SET status=?,reason=? WHERE operationId=? AND owner=?
        AND (status IN ('queued','running','cancelRequested') OR (status='unknown' AND reason='restart'))`)
        .run(status, reason, id, this.owner)
      if (updated.changes && result?.ok && Date.now() - submitted >= bridgeMs) {
        db.prepare('INSERT INTO plugin_late_success (operationId) VALUES (?)').run(id)
      }
    })
    if (!result && legacy) throw failure
    return result ?? { ok: false, output: 'Plugin operation interrupted' }
  }
}
