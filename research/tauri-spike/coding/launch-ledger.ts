import { mkdirSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { TerminalAgent } from '../../../src/types/api'

const MAX_PATH_LENGTH = 4_096
const LAUNCH_GROUP_COLUMNS = `
  id INTEGER PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  agent TEXT NOT NULL CHECK (agent IN ('omp', 'claude', 'codex', 'pi')),
  launch_count INTEGER NOT NULL DEFAULT 0 CHECK (launch_count >= 0),
  first_started_at INTEGER,
  last_started_at INTEGER,
  UNIQUE (workspace_id, agent)
`

export interface CodingCliLaunchInput {
  agent: TerminalAgent
  cwd: string
  startedAt?: number
}

export interface CodingCliLaunchResult { launchId: number }

export interface CodingCliLaunchPathSummary {
  pathId: number
  agent: TerminalAgent
  cwd: string
  launchCount: number
  firstStartedAt: number
  lastStartedAt: number
  diskBytes: number | null
  sizeUpdatedAt: number | null
}

interface ValidatedLaunch { agent: TerminalAgent; cwd: string; startedAt: number }
interface IdRow { id: number }
interface SummaryRow {
  id: number
  agent: TerminalAgent
  cwd: string
  launch_count: number
  first_started_at: number
  last_started_at: number
  disk_bytes: number | null
  size_updated_at: number | null
}

function safeInteger(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new TypeError(`Invalid ${name}`)
  return value
}

function canonicalCwd(value: unknown): string {
  if (typeof value !== 'string' || !isAbsolute(value) || value.length > MAX_PATH_LENGTH) throw new TypeError('Invalid launch cwd')
  return resolve(value)
}

function validateAgent(value: unknown): TerminalAgent {
  if (value === 'omp' || value === 'claude' || value === 'codex' || value === 'pi') return value
  throw new TypeError('Invalid coding CLI agent')
}

/** SQLite launch ledger for CLI processes started by the AIO Tauri service. */
export class CodingCliLaunchLedger {
  private database?: DatabaseSync
  private writeQueue = Promise.resolve()
  private closed = false

  constructor(private readonly file: string) {
    if (!isAbsolute(file)) throw new TypeError('Coding CLI launch ledger path must be absolute')
  }

  record(input: CodingCliLaunchInput): Promise<CodingCliLaunchResult> {
    const launch = this.validate(input)
    const request = this.writeQueue.then(() => this.recordOnce(launch))
    this.writeQueue = request.then(() => undefined, () => undefined)
    return request
  }

  async listPaths(): Promise<CodingCliLaunchPathSummary[]> {
    await this.writeQueue
    const rows = this.db().prepare(`
      SELECT launch_groups.id, launch_groups.agent, workspaces.cwd,
             launch_groups.launch_count, launch_groups.first_started_at, launch_groups.last_started_at,
             workspaces.disk_bytes, workspaces.size_updated_at
      FROM launch_groups
      JOIN workspaces ON workspaces.id = launch_groups.workspace_id
      ORDER BY launch_groups.last_started_at DESC, launch_groups.id DESC
    `).all() as unknown as SummaryRow[]
    return rows.map((row) => ({
      pathId: row.id,
      agent: row.agent,
      cwd: row.cwd,
      launchCount: row.launch_count,
      firstStartedAt: row.first_started_at,
      lastStartedAt: row.last_started_at,
      diskBytes: row.disk_bytes,
      sizeUpdatedAt: row.size_updated_at,
    }))
  }

  updateCwdDiskBytes(cwdValue: string, bytesValue: number | null, updatedAtValue = Date.now()): Promise<boolean> {
    const cwd = canonicalCwd(cwdValue)
    const bytes = bytesValue === null ? null : safeInteger(bytesValue, 'disk bytes')
    const updatedAt = safeInteger(updatedAtValue, 'size update time')
    const request = this.writeQueue.then(() => this.db().prepare(`
      UPDATE workspaces SET disk_bytes = ?, size_updated_at = ? WHERE cwd = ?
    `).run(bytes, updatedAt, cwd).changes > 0)
    this.writeQueue = request.then(() => undefined, () => undefined)
    return request
  }

  async close(): Promise<void> {
    await this.writeQueue
    if (this.closed) return
    this.closed = true
    this.database?.close()
    this.database = undefined
  }

  private validate(input: CodingCliLaunchInput): ValidatedLaunch {
    if (!input || typeof input !== 'object') throw new TypeError('Invalid coding CLI launch')
    return {
      agent: validateAgent(input.agent),
      cwd: canonicalCwd(input.cwd),
      startedAt: input.startedAt === undefined ? Date.now() : safeInteger(input.startedAt, 'launch time'),
    }
  }

  private recordOnce(launch: ValidatedLaunch): CodingCliLaunchResult {
    const database = this.db()
    database.exec('BEGIN IMMEDIATE')
    try {
      database.prepare('INSERT INTO workspaces(cwd) VALUES (?) ON CONFLICT(cwd) DO NOTHING').run(launch.cwd)
      const workspace = database.prepare('SELECT id FROM workspaces WHERE cwd = ?').get(launch.cwd) as unknown as IdRow
      database.prepare(`
        INSERT INTO launch_groups(workspace_id, agent) VALUES (?, ?)
        ON CONFLICT(workspace_id, agent) DO NOTHING
      `).run(workspace.id, launch.agent)
      const group = database.prepare('SELECT id FROM launch_groups WHERE workspace_id = ? AND agent = ?')
        .get(workspace.id, launch.agent) as unknown as IdRow
      const inserted = database.prepare('INSERT INTO launches(group_id, started_at) VALUES (?, ?)')
        .run(group.id, launch.startedAt)
      database.prepare(`
        UPDATE launch_groups
        SET launch_count = launch_count + 1,
            first_started_at = CASE WHEN first_started_at IS NULL OR first_started_at > ? THEN ? ELSE first_started_at END,
            last_started_at = CASE WHEN last_started_at IS NULL OR last_started_at < ? THEN ? ELSE last_started_at END
        WHERE id = ?
      `).run(launch.startedAt, launch.startedAt, launch.startedAt, launch.startedAt, group.id)
      database.exec('COMMIT')
      return { launchId: Number(inserted.lastInsertRowid) }
    } catch (error) {
      if (database.isTransaction) database.exec('ROLLBACK')
      throw error
    }
  }

  private db(): DatabaseSync {
    if (this.closed) throw new Error('Coding CLI launch ledger is closed')
    if (this.database) return this.database
    mkdirSync(dirname(this.file), { recursive: true })
    const database = new DatabaseSync(this.file)
    database.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS workspaces (
        id INTEGER PRIMARY KEY,
        cwd TEXT NOT NULL UNIQUE,
        disk_bytes INTEGER CHECK (disk_bytes IS NULL OR disk_bytes >= 0),
        size_updated_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS launch_groups (
        ${LAUNCH_GROUP_COLUMNS}
      );
      CREATE TABLE IF NOT EXISTS launches (
        id INTEGER PRIMARY KEY,
        group_id INTEGER NOT NULL REFERENCES launch_groups(id) ON DELETE CASCADE,
        started_at INTEGER NOT NULL
      );
    `)
    const schema = database.prepare("SELECT sql FROM sqlite_schema WHERE name = 'launch_groups'").get()
    if (typeof schema?.sql === 'string' && !schema.sql.includes("'pi'")) {
      // Keep group IDs so existing launches continue to reference their original groups.
      try {
        database.exec(`
          PRAGMA foreign_keys = OFF;
          BEGIN IMMEDIATE;
          CREATE TABLE launch_groups_next (${LAUNCH_GROUP_COLUMNS});
          INSERT INTO launch_groups_next SELECT * FROM launch_groups;
          DROP TABLE launch_groups;
          ALTER TABLE launch_groups_next RENAME TO launch_groups;
          COMMIT;
          PRAGMA foreign_keys = ON;
        `)
      } catch (error) {
        database.close()
        throw error
      }
    }
    this.database = database
    return database
  }
}
