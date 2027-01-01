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
} from '../../contracts/plugins/platform-workflows'

const schema = `
  CREATE TABLE IF NOT EXISTS artifacts(
    artifact_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS artifact_project ON artifacts(project_id, artifact_id);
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
    if (!compatible()) throw Error('Artifact catalog is read-only')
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

  return {
    get readOnly() {
      return !compatible()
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
        const createdAt = String(clock())
        if (!artifact) db.prepare('INSERT INTO artifacts VALUES(?, ?, ?)').run(value.artifactId, value.projectId, createdAt)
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

    verify(input: ArtifactRevisionKey): ArtifactVerification {
      const value = parseArtifactRevisionRef(input)
      return transaction(false, () => {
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
