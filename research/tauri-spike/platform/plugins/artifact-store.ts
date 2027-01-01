import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  type ArtifactExport,
  type ArtifactExportInput,
  type ArtifactListInput,
  type ArtifactRelationInput,
  type ArtifactRelationRecord,
  type ArtifactRevision,
  type ArtifactRevisionInput,
  type ArtifactRevisionKey,
  type ArtifactSignoffInput,
  type ArtifactSignoffRecord,
  type ArtifactVerification,
  canonicalJson,
  parseArtifactExportInput,
  parseArtifactListInput,
  parseArtifactRelationInput,
  parseArtifactRevisionInput,
  parseArtifactRevisionRef,
  parseArtifactSignoffInput,
  PLATFORM_LIMITS,
  requireKey,
  requireText,
  type ValidatedArtifactRevisionInput,
} from '../../contracts/plugins/platform-workflows'
import {
  parseProjectArtifactDraft,
  type ProjectArtifactDraft,
  ProjectArtifactError,
  type ProjectArtifactReceipt,
  requireArtifactDigest,
} from '../../contracts/plugins/project-artifacts'

export interface ArtifactOperation {
  projectId: string
  subjectId: string
  opId: string
}

// Host-only context. scopeDigest binds the project instance and confirmation context.
// Never accept the target, subject, author or scope from the renderer.
export interface ArtifactAppendPlan extends Omit<ArtifactOperation, 'opId'> {
  planId: string
  scopeDigest: string
  author: string
  draft: ProjectArtifactDraft
  target:
    | { kind: 'new'; artifactId: string }
    | { kind: 'existing'; revision: string; digest: string }
}

export interface ArtifactAppendConfirmation {
  baseline: string
  requestDigest: string
}

type ReadScope = ArtifactRevisionKey & Pick<ArtifactRevision, 'classification' | 'digest'>
export interface ArtifactAppendGuard {
  instanceId?: string
  canRead: (ref: ReadScope) => boolean
  reauthorize: () => boolean
}

const instanceSchema = `
  CREATE TABLE IF NOT EXISTS artifact_project_instances(
    project_id TEXT NOT NULL,
    instance_id TEXT NOT NULL,
    artifact_id TEXT NOT NULL,
    PRIMARY KEY(project_id, instance_id, artifact_id),
    FOREIGN KEY(artifact_id) REFERENCES artifacts(artifact_id)
  )
`

const instanceFilter = ` AND EXISTS (
  SELECT 1 FROM artifact_project_instances i
  WHERE i.project_id=a.project_id AND i.instance_id=? AND i.artifact_id=a.artifact_id
)`

const receiptSchema = `
  CREATE TABLE IF NOT EXISTS artifact_append_receipts(
    op_id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL,
    subject_id TEXT NOT NULL,
    request_digest TEXT NOT NULL,
    artifact_id TEXT NOT NULL,
    revision TEXT NOT NULL,
    digest TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE(artifact_id, revision),
    FOREIGN KEY(artifact_id, revision) REFERENCES artifact_revisions(artifact_id, revision)
  )
`

function denied(): never {
  throw new ProjectArtifactError('denied')
}

function conflict(): never {
  throw new ProjectArtifactError('conflict')
}

function operationIdentity(input: Omit<ArtifactOperation, 'opId'>) {
  return {
    projectId: requireKey(input.projectId, 'projectId', PLATFORM_LIMITS.key),
    subjectId: requireText(input.subjectId, 'subjectId', 256),
  }
}

function prepareAppend(plan: ArtifactAppendPlan) {
  const identity = operationIdentity(plan)
  const draft = parseProjectArtifactDraft(plan.draft)
  const target = plan.target
  if (target.kind !== 'existing' && target.kind !== 'new') denied()
  const destination: ArtifactAppendPlan['target'] = target.kind === 'new'
    ? { kind: target.kind, artifactId: requireKey(target.artifactId, 'artifactId', PLATFORM_LIMITS.key) }
    : {
        kind: target.kind,
        revision: requireKey(target.revision, 'revision', PLATFORM_LIMITS.revision),
        digest: requireArtifactDigest(target.digest),
      }
  const value = parseArtifactRevisionInput({
    ...draft,
    artifactId: destination.kind === 'new' ? destination.artifactId : draft.artifactId,
    projectId: identity.projectId,
    author: plan.author,
  })
  const request = {
    v: 1, action: 'append', ...identity,
    planId: requireKey(plan.planId, 'planId', PLATFORM_LIMITS.key),
    scopeDigest: requireArtifactDigest(plan.scopeDigest),
    author: value.author, draft, target: destination,
  }
  return { identity, value, request, digest: digestOf(value.contentJson) }
}

type PreparedAppend = ReturnType<typeof prepareAppend>

function confirmation(prepared: PreparedAppend, baseline: string): ArtifactAppendConfirmation {
  return { baseline, requestDigest: digestOf(canonicalJson({ ...prepared.request, baseline })) }
}

function checkedRevision(row: Row): ArtifactRevision {
  try {
    const item = toRevision(row)
    if (canonicalJson(item.content) !== item.contentJson || digestOf(item.contentJson) !== item.digest) corrupt()
    if (canonicalJson(item.inputs) !== item.inputsJson) corrupt()
    return item
  } catch {
    throw new ProjectArtifactError('integrity')
  }
}

function matchesRevision(item: ArtifactRevision, value: ValidatedArtifactRevisionInput) {
  return item.projectId === value.projectId && item.artifactId === value.artifactId && item.revision === value.revision &&
    item.contentJson === value.contentJson && item.inputsJson === value.inputsJson &&
    canonicalJson(item.exportFormats) === canonicalJson(value.exportFormats) &&
    item.source === value.source && item.author === value.author && item.tool === value.tool &&
    item.environment === value.environment && item.classification === value.classification
}

function receiptOf(item: ArtifactRevision): ProjectArtifactReceipt {
  const { artifactId, revision, digest, createdAt } = item
  return { artifactId, revision, digest, createdAt }
}

const schema = `
  CREATE TABLE IF NOT EXISTS artifacts(
    artifact_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS artifact_project ON artifacts(project_id, artifact_id);
  ${instanceSchema};
  CREATE TABLE IF NOT EXISTS artifact_revisions(
    artifact_id TEXT NOT NULL REFERENCES artifacts(artifact_id),
    revision TEXT NOT NULL,
    digest TEXT NOT NULL,
    content_json TEXT NOT NULL,
    export_formats TEXT NOT NULL,
    source TEXT NOT NULL,
    author TEXT NOT NULL,
    tool TEXT NOT NULL,
    environment TEXT NOT NULL,
    inputs_json TEXT NOT NULL,
    classification TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY(artifact_id, revision)
  );
  CREATE TABLE IF NOT EXISTS artifact_relations(
    from_artifact TEXT NOT NULL,
    from_revision TEXT NOT NULL,
    relation TEXT NOT NULL CHECK(relation IN ('derivesFrom','satisfies','verifiedBy','supersedes')),
    to_artifact TEXT NOT NULL,
    to_revision TEXT NOT NULL,
    PRIMARY KEY(from_artifact, from_revision, relation, to_artifact, to_revision),
    FOREIGN KEY(from_artifact, from_revision) REFERENCES artifact_revisions(artifact_id, revision),
    FOREIGN KEY(to_artifact, to_revision) REFERENCES artifact_revisions(artifact_id, revision)
  );
  CREATE TABLE IF NOT EXISTS artifact_signoffs(
    artifact_id TEXT NOT NULL,
    revision TEXT NOT NULL,
    digest TEXT NOT NULL,
    signer TEXT NOT NULL,
    signed_at TEXT NOT NULL,
    statement TEXT NOT NULL,
    PRIMARY KEY(artifact_id, revision, digest, signer, signed_at),
    FOREIGN KEY(artifact_id, revision) REFERENCES artifact_revisions(artifact_id, revision)
  );
`

type Row = Record<string, unknown>
type RevisionRow = Row & { project_id: unknown }

function digestOf(canonical: string) {
  return createHash('sha256').update(canonical, 'utf8').digest('hex')
}

function corrupt(): never {
  throw Error('Corrupt artifact revision')
}

function parseStoredFormats(value: unknown) {
  try {
    const parsed: unknown = JSON.parse(String(value))
    if (!Array.isArray(parsed) || !parsed.length || !parsed.every((item) => item === 'json' || item === 'text') || !parsed.includes('json')) corrupt()
    return parsed as Array<'json' | 'text'>
  } catch (error) {
    if (error instanceof Error && error.message === 'Corrupt artifact revision') throw error
    corrupt()
  }
}

function toRevision(row: Row): ArtifactRevision {
  const contentJson = String(row.content_json)
  const inputsJson = String(row.inputs_json)
  let content: unknown
  let inputs: unknown
  try {
    content = JSON.parse(contentJson)
    inputs = JSON.parse(inputsJson)
  } catch {
    corrupt()
  }
  return {
    projectId: String(row.project_id),
    artifactId: String(row.artifact_id),
    revision: String(row.revision),
    digest: String(row.digest),
    content,
    contentJson,
    exportFormats: parseStoredFormats(row.export_formats),
    source: String(row.source),
    author: String(row.author),
    tool: String(row.tool),
    environment: String(row.environment),
    inputs,
    inputsJson,
    classification: String(row.classification),
    createdAt: String(row.created_at),
  }
}

export interface ArtifactStoreOptions {
  now?: () => string
  strictCatalog?: boolean
}

// A dedicated host-owned SQLite database. Callers supply an opened DatabaseSync.
export function openArtifactStore(db: DatabaseSync, options: ArtifactStoreOptions = {}) {
  const clock = options.now ?? (() => new Date().toISOString())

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
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='artifacts'").get()) return
    transaction(true, () => {
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='artifacts'").get()) return
      const hasAny = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get()
      const hasCatalog = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='catalog'").get()
      if (!hasAny) {
        db.exec('CREATE TABLE catalog(format INTEGER, min_writer INTEGER, committed INTEGER)')
        db.exec('INSERT INTO catalog VALUES(1, 1, 1)')
        db.exec(schema)
      } else if (hasCatalog) {
        if (options.strictCatalog) {
          if (!compatible()) throw new ProjectArtifactError('read_only')
          if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name GLOB 'artifact_*' LIMIT 1").get()) {
            throw new ProjectArtifactError('integrity')
          }
        }
        db.exec(schema)
      }
    })
  }
  ensureSchema()

  function compatible() {
    try {
      const rows = db.prepare('SELECT format, min_writer, committed FROM catalog').all()
      return rows.length === 1 && rows[0].format === 1 && rows[0].min_writer === 1 && rows[0].committed === 1
    } catch (error) {
      if (options.strictCatalog && !(error instanceof Error && 'errcode' in error && error.errcode === 1)) throw error
      return false
    }
  }

  function guard() {
    if (!compatible()) {
      if (options.strictCatalog) throw new ProjectArtifactError('read_only')
      throw Error('Artifact catalog is read-only')
    }
  }

  if (options.strictCatalog) {
    guard()
    // Probe only the artifact schema. Other platform domains may be offline.
    db.prepare(`SELECT a.project_id, a.created_at, r.artifact_id, r.revision, r.digest, r.content_json,
      r.export_formats, r.source, r.author, r.tool, r.environment, r.inputs_json, r.classification, r.created_at,
      s.signer, s.signed_at, s.statement, s.digest
      FROM artifacts a JOIN artifact_revisions r USING (artifact_id)
      LEFT JOIN artifact_signoffs s USING (artifact_id, revision) LIMIT 0`).all()
  }

  function write<T>(fn: () => T) {
    guard()
    return transaction(true, () => {
      guard()
      return fn()
    })
  }

  function requireRevisionRow(projectId: string, artifactId: string, revision: string): RevisionRow {
    const artifact = db.prepare('SELECT project_id FROM artifacts WHERE artifact_id=?').get(artifactId)
    if (!artifact) throw Error('Artifact not found')
    if (String(artifact.project_id) !== projectId) throw Error('Cross-project artifact access denied')
    const row = db
      .prepare(`
      SELECT a.project_id AS project_id, r.*
      FROM artifact_revisions r JOIN artifacts a ON a.artifact_id = r.artifact_id
      WHERE r.artifact_id=? AND r.revision=?
    `)
      .get(artifactId, revision)
    if (!row) throw Error('Artifact revision not found')
    return row as RevisionRow
  }

  function readRevision(key: ArtifactRevisionKey) {
    return transaction(false, () => toRevision(requireRevisionRow(key.projectId, key.artifactId, key.revision)))
  }

  function insertRevision(value: ValidatedArtifactRevisionInput, digest: string, createArtifact: boolean) {
    const createdAt = String(clock())
    if (createArtifact) db.prepare('INSERT INTO artifacts VALUES(?, ?, ?)').run(value.artifactId, value.projectId, createdAt)
    db.prepare(`
      INSERT INTO artifact_revisions
      (artifact_id, revision, digest, content_json, export_formats, source, author, tool, environment, inputs_json, classification, created_at)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      value.artifactId,
      value.revision,
      digest,
      value.contentJson,
      JSON.stringify(value.exportFormats),
      value.source,
      value.author,
      value.tool,
      value.environment,
      value.inputsJson,
      value.classification,
      createdAt,
    )
    return toRevision(requireRevisionRow(value.projectId, value.artifactId, value.revision))
  }

  function hasInstanceTable() {
    return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='artifact_project_instances'").get()
  }

  function scopedRevision(key: ArtifactRevisionKey, canRead: ArtifactAppendGuard['canRead'], instanceId?: string) {
    if (instanceId !== undefined && !hasInstanceTable()) denied()
    const row = db.prepare(`
      SELECT a.project_id, r.* FROM artifact_revisions r JOIN artifacts a ON a.artifact_id=r.artifact_id
      WHERE a.project_id=? AND r.artifact_id=? AND r.revision=?${instanceId === undefined ? '' : instanceFilter}
    `).get(key.projectId, key.artifactId, key.revision, ...(instanceId === undefined ? [] : [instanceId]))
    if (!row || canRead({
      projectId: key.projectId, artifactId: key.artifactId, revision: key.revision,
      classification: String(row.classification), digest: String(row.digest),
    }) !== true) denied()
    return checkedRevision(row)
  }

  // Bind the whole destination history, including revisions added through P6.
  // Only the explicitly authorized base and inputs are exposed to the read guard.
  function appendBaseline(prepared: PreparedAppend, { canRead, instanceId }: ArtifactAppendGuard) {
    const { value, request } = prepared
    const { projectId, artifactId, classification } = value
    const owner = db.prepare('SELECT project_id FROM artifacts WHERE artifact_id=?').get(artifactId)
    const hash = createHash('sha256')
    if (request.target.kind === 'new') {
      if (instanceId === undefined && owner && owner.project_id !== projectId) denied()
      if (owner) conflict()
    } else {
      if (!owner || owner.project_id !== projectId) denied()
      const base = scopedRevision({ projectId, artifactId, revision: request.target.revision }, canRead, instanceId)
      if (base.classification !== classification) denied()
      if (base.digest !== request.target.digest) conflict()
      const rows = db.prepare('SELECT * FROM artifact_revisions WHERE artifact_id=? ORDER BY revision')
      for (const row of rows.iterate(artifactId)) {
        if (row.classification !== classification) denied()
        if (row.revision === value.revision) {
          const existing = checkedRevision({ ...row, project_id: projectId })
          if (!matchesRevision(existing, value)) conflict()
          // Even an exact match cannot establish that this operation created it.
          conflict()
        }
        hash.update(canonicalJson(row)).update('\n')
      }
    }
    for (const ref of request.draft.inputs ?? []) {
      if (ref.projectId !== undefined && ref.projectId !== projectId) denied()
      const input = scopedRevision({ projectId, artifactId: ref.artifactId, revision: ref.revision }, canRead, instanceId)
      if (input.classification !== classification) denied()
      if (input.digest !== ref.digest) conflict()
      hash.update(canonicalJson(input)).update('\n')
    }
    return hash.digest('hex')
  }

  function readReceipt(operation: ArtifactOperation, expected?: PreparedAppend & { requestDigest: string },
    visible?: ArtifactAppendGuard['canRead'], instanceId?: string) {
    const { projectId, subjectId } = operationIdentity(operation)
    const opId = requireKey(operation.opId, 'opId', PLATFORM_LIMITS.key)
    const row = db.prepare('SELECT * FROM artifact_append_receipts WHERE op_id=?').get(opId)
    if (!row) return null
    if (row.project_id !== projectId || row.subject_id !== subjectId) denied()
    const mismatch = expected && row.request_digest !== expected.requestDigest
    if (instanceId === undefined && mismatch) conflict()
    const item = scopedRevision({ projectId, artifactId: String(row.artifact_id), revision: String(row.revision) },
      visible ?? (() => true), instanceId)
    if (mismatch) conflict()
    if (item.digest !== row.digest || item.createdAt !== row.created_at || (expected && !matchesRevision(item, expected.value))) {
      throw new ProjectArtifactError('integrity')
    }
    return receiptOf(item)
  }

  function checkAuthorization(reauthorize: ArtifactAppendGuard['reauthorize']) {
    if (reauthorize() !== true) denied()
  }

  return {
    get readOnly() {
      return !compatible()
    },

    listScoped(input: ArtifactListInput, access: ArtifactAppendGuard, offset: number, limit: number, snapshot?: string) {
      const { projectId, artifactId } = parseArtifactListInput(input)
      return transaction(false, () => {
        if (!compatible()) throw new ProjectArtifactError('read_only')
        const { instanceId } = access
        const rows = instanceId !== undefined && !hasInstanceTable() ? [] : db.prepare(`
          SELECT r.artifact_id, r.revision, r.digest, r.created_at, r.classification
          FROM artifact_revisions r JOIN artifacts a ON a.artifact_id=r.artifact_id
          WHERE a.project_id=? AND (? IS NULL OR r.artifact_id=?)${instanceId === undefined ? '' : instanceFilter} ORDER BY r.artifact_id, r.revision
        `).iterate(projectId, artifactId ?? null, artifactId ?? null, ...(instanceId === undefined ? [] : [instanceId]))
        const hash = createHash('sha256')
        const items: ProjectArtifactReceipt[] = []
        let count = 0
        for (const row of rows) {
          const ref = { projectId, artifactId: String(row.artifact_id), revision: String(row.revision),
            digest: String(row.digest), classification: String(row.classification) }
          if (access.canRead(ref) !== true) continue
          hash.update(canonicalJson(row)).update('\n')
          if (count++ >= offset && items.length < limit) {
            items.push({ artifactId: ref.artifactId, revision: ref.revision, digest: ref.digest, createdAt: String(row.created_at) })
          }
        }
        if (artifactId && !count) denied()
        const generation = hash.digest('hex')
        if (snapshot !== undefined && snapshot !== generation) throw new ProjectArtifactError('stale')
        checkAuthorization(access.reauthorize)
        return { items, generation, more: count > offset + items.length }
      })
    },

    getScoped(key: ArtifactRevisionKey, access: ArtifactAppendGuard) {
      return transaction(false, () => {
        if (!compatible()) throw new ProjectArtifactError('read_only')
        const item = scopedRevision(parseArtifactRevisionRef(key), access.canRead, access.instanceId)
        checkAuthorization(access.reauthorize)
        return item
      })
    },

    previewAppend(plan: ArtifactAppendPlan, access: ArtifactAppendGuard) {
      const prepared = prepareAppend(plan)
      return transaction(false, () => {
        if (!compatible()) throw new ProjectArtifactError('read_only')
        const result = confirmation(prepared, appendBaseline(prepared, access))
        checkAuthorization(access.reauthorize)
        const { artifactId, revision, classification, source } = prepared.value
        return {
          ...result,
          planId: prepared.request.planId,
          digest: prepared.digest,
          summary: { artifactId, revision, classification, source },
        }
      })
    },

    appendGuarded(plan: ArtifactAppendPlan, confirmed: ArtifactAppendConfirmation, operationId: string, access: ArtifactAppendGuard): ProjectArtifactReceipt {
      const prepared = prepareAppend(plan)
      const opId = requireKey(operationId, 'opId', PLATFORM_LIMITS.key)
      const { value, digest, identity } = prepared
      const { baseline, requestDigest } = confirmation(prepared, requireArtifactDigest(confirmed.baseline))
      if (requestDigest !== confirmed.requestDigest) conflict()
      if (!compatible()) throw new ProjectArtifactError('read_only')
      return write(() => {
        const { instanceId } = access
        if (instanceId !== undefined) db.exec(instanceSchema)
        db.exec(receiptSchema)
        const previous = readReceipt({ ...identity, opId }, { ...prepared, requestDigest }, undefined, instanceId)
        if (previous) {
          checkAuthorization(access.reauthorize)
          return previous
        }
        if (appendBaseline(prepared, access) !== baseline) throw new ProjectArtifactError('stale')
        const createArtifact = prepared.request.target.kind === 'new'
        const item = insertRevision(value, digest, createArtifact)
        if (createArtifact && instanceId !== undefined) {
          db.prepare('INSERT INTO artifact_project_instances(project_id, instance_id, artifact_id) VALUES(?, ?, ?)')
            .run(identity.projectId, instanceId, item.artifactId)
        }
        if (!matchesRevision(item, value) || item.digest !== digest) throw new ProjectArtifactError('integrity')
        const receipt = receiptOf(item)
        db.prepare(`
          INSERT INTO artifact_append_receipts
          (op_id, project_id, subject_id, request_digest, artifact_id, revision, digest, created_at)
          VALUES(?, ?, ?, ?, ?, ?, ?, ?)
        `).run(opId, identity.projectId, identity.subjectId, requestDigest, item.artifactId, item.revision, digest, item.createdAt)
        guard()
        checkAuthorization(access.reauthorize)
        return receipt
      })
    },

    appendStatus(operation: ArtifactOperation, reauthorize: ArtifactAppendGuard['reauthorize'],
      visible?: ArtifactAppendGuard['canRead'], instanceId?: string): ProjectArtifactReceipt {
      return transaction(false, () => {
        if (!compatible()) throw new ProjectArtifactError('read_only')
        if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='artifact_append_receipts'").get()) denied()
        const receipt = readReceipt(operation, undefined, visible, instanceId)
        if (!receipt) denied()
        checkAuthorization(reauthorize)
        return receipt
      })
    },

    exportVerified(input: ArtifactExportInput & { expectedDigest: string }, access: ArtifactAppendGuard): ArtifactExport {
      const { expectedDigest, ...rest } = input
      const value = parseArtifactExportInput(rest)
      const { projectId, artifactId, revision, format } = value
      return transaction(false, () => {
        if (!compatible()) throw new ProjectArtifactError('read_only')
        const item = scopedRevision(value, access.canRead, access.instanceId)
        if (!item.exportFormats.includes(format)) denied()
        if (item.digest !== requireArtifactDigest(expectedDigest)) throw new ProjectArtifactError('integrity')
        const content = format === 'json' ? item.contentJson
          : typeof item.content === 'string' ? item.content : JSON.stringify(item.content, null, 2)
        checkAuthorization(access.reauthorize)
        return { projectId, artifactId, revision, digest: item.digest, format,
          mediaType: format === 'json' ? 'application/json' : 'text/plain', content }
      })
    },

    createRevision(input: ArtifactRevisionInput): ArtifactRevision {
      const value = parseArtifactRevisionInput(input)
      return write(() => {
        const digest = digestOf(value.contentJson)
        const artifact = db.prepare('SELECT project_id FROM artifacts WHERE artifact_id=?').get(value.artifactId)
        if (artifact && String(artifact.project_id) !== value.projectId) throw Error('Cross-project artifact access denied')
        const existing = db
          .prepare(`
          SELECT a.project_id AS project_id, r.*
          FROM artifact_revisions r JOIN artifacts a ON a.artifact_id = r.artifact_id
          WHERE r.artifact_id=? AND r.revision=?
        `)
          .get(value.artifactId, value.revision)
        if (existing) {
          if (String(existing.digest) !== digest) throw Error('Artifact revision is immutable: different digest')
          return toRevision(existing as Row)
        }
        return insertRevision(value, digest, !artifact)
      })
    },

    get(input: ArtifactRevisionKey): ArtifactRevision {
      return readRevision(parseArtifactRevisionRef(input))
    },

    list(input: ArtifactListInput): ArtifactRevision[] {
      const value = parseArtifactListInput(input)
      return transaction(false, () => {
        if (value.artifactId) {
          const artifact = db.prepare('SELECT project_id FROM artifacts WHERE artifact_id=?').get(value.artifactId)
          if (artifact && String(artifact.project_id) !== value.projectId) throw Error('Cross-project artifact access denied')
        }
        const rows = value.artifactId
          ? db
              .prepare(`
              SELECT a.project_id AS project_id, r.*
              FROM artifact_revisions r JOIN artifacts a ON a.artifact_id = r.artifact_id
              WHERE a.project_id=? AND r.artifact_id=? ORDER BY r.artifact_id, r.revision
            `)
              .all(value.projectId, value.artifactId)
          : db
              .prepare(`
              SELECT a.project_id AS project_id, r.*
              FROM artifact_revisions r JOIN artifacts a ON a.artifact_id = r.artifact_id
              WHERE a.project_id=? ORDER BY r.artifact_id, r.revision
            `)
              .all(value.projectId)
        return rows.map((row) => toRevision(row as Row))
      })
    },

    addRelation(input: ArtifactRelationInput): ArtifactRelationRecord {
      const value = parseArtifactRelationInput(input)
      return write(() => {
        requireRevisionRow(value.projectId, value.fromArtifactId, value.fromRevision)
        requireRevisionRow(value.projectId, value.toArtifactId, value.toRevision)
        if (value.relation === 'supersedes' && value.fromArtifactId === value.toArtifactId && value.fromRevision === value.toRevision) {
          throw Error('Supersedes must target an existing older revision')
        }
        const existing = db
          .prepare(`
          SELECT 1 FROM artifact_relations
          WHERE from_artifact=? AND from_revision=? AND relation=? AND to_artifact=? AND to_revision=?
        `)
          .get(value.fromArtifactId, value.fromRevision, value.relation, value.toArtifactId, value.toRevision)
        if (existing) throw Error('Artifact relation already exists')
        db.prepare('INSERT INTO artifact_relations VALUES(?, ?, ?, ?, ?)').run(value.fromArtifactId, value.fromRevision, value.relation, value.toArtifactId, value.toRevision)
        return {
          fromArtifactId: value.fromArtifactId,
          fromRevision: value.fromRevision,
          relation: value.relation,
          toArtifactId: value.toArtifactId,
          toRevision: value.toRevision,
        }
      })
    },

    signoff(input: ArtifactSignoffInput): ArtifactSignoffRecord {
      const value = parseArtifactSignoffInput(input)
      return write(() => {
        const row = requireRevisionRow(value.projectId, value.artifactId, value.revision)
        let canonical: string
        try {
          canonical = canonicalJson(JSON.parse(String(row.content_json)))
        } catch {
          corrupt()
        }
        const digest = digestOf(canonical)
        if (digest !== String(row.digest)) throw Error('Artifact revision is corrupt')
        const signedAt = String(clock())
        db.prepare('INSERT INTO artifact_signoffs VALUES(?, ?, ?, ?, ?, ?)').run(value.artifactId, value.revision, digest, value.signer, signedAt, value.statement)
        return {
          artifactId: value.artifactId,
          revision: value.revision,
          digest,
          signer: value.signer,
          signedAt,
          statement: value.statement,
        }
      })
    },

    verify(input: ArtifactRevisionKey, access?: ArtifactAppendGuard): ArtifactVerification {
      const value = parseArtifactRevisionRef(input)
      return transaction(false, () => {
        if (access) {
          if (!compatible()) throw new ProjectArtifactError('read_only')
          scopedRevision(value, access.canRead, access.instanceId)
        }
        const row = requireRevisionRow(value.projectId, value.artifactId, value.revision)
        let computedDigest: string | null = null
        try {
          computedDigest = digestOf(canonicalJson(JSON.parse(String(row.content_json))))
        } catch {
          computedDigest = null
        }
        const storedDigest = String(row.digest)
        const valid = computedDigest !== null && computedDigest === storedDigest
        const signoffs = db
          .prepare(`
          SELECT * FROM artifact_signoffs WHERE artifact_id=? AND revision=? ORDER BY signed_at, signer, digest
        `)
          .all(value.artifactId, value.revision)
          .map((item) => {
            const record = item as Row
            const digest = String(record.digest)
            const result: ArtifactSignoffRecord & { valid: boolean } = {
              artifactId: String(record.artifact_id),
              revision: String(record.revision),
              digest,
              signer: String(record.signer),
              signedAt: String(record.signed_at),
              statement: String(record.statement),
              valid: valid && digest === computedDigest,
            }
            return result
          })
        if (access) checkAuthorization(access.reauthorize)
        return {
          projectId: value.projectId,
          artifactId: value.artifactId,
          revision: value.revision,
          storedDigest,
          computedDigest,
          valid,
          signoffs,
        }
      })
    },

    export(input: ArtifactExportInput): ArtifactExport {
      const value = parseArtifactExportInput(input)
      return transaction(false, () => {
        const row = requireRevisionRow(value.projectId, value.artifactId, value.revision)
        const contentJson = String(row.content_json)
        const digest = String(row.digest)
        if (value.format === 'json') {
          return {
            projectId: value.projectId,
            artifactId: value.artifactId,
            revision: value.revision,
            digest,
            format: 'json',
            mediaType: 'application/json',
            content: contentJson,
          }
        }
        let parsed: unknown
        try {
          parsed = JSON.parse(contentJson)
        } catch {
          corrupt()
        }
        return {
          projectId: value.projectId,
          artifactId: value.artifactId,
          revision: value.revision,
          digest,
          format: 'text',
          mediaType: 'text/plain',
          content: typeof parsed === 'string' ? parsed : (JSON.stringify(parsed, null, 2) ?? 'null'),
        }
      })
    },
  }
}
