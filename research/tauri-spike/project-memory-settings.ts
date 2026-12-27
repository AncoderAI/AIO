import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

type MemorySettings = {
  enabled: boolean
  managerBudget: number
  botBudget: number
  strategy: 'relevant' | 'recent'
  turns: number
  totalTokens: number
  lastTokens: number
}

const defaults: MemorySettings = {
  enabled: true,
  managerBudget: 500,
  botBudget: 200,
  strategy: 'relevant',
  turns: 0,
  totalTokens: 0,
  lastTokens: 0,
}

function validateProject(projectId: string) {
  if (
    typeof projectId !== 'string' ||
    !projectId.trim() ||
    projectId.length > 512 ||
    projectId.includes('\0') ||
    /[\uD800-\uDFFF]/u.test(projectId)
  ) {
    throw new TypeError('Invalid projectId')
  }
}

function withSettings<T>(dbPath: string, mode: 'read' | 'configure' | 'usage', operation: (db: DatabaseSync) => T): T {
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(mode === 'configure' ? 'PRAGMA busy_timeout = 50' : 'PRAGMA busy_timeout = 0')
    if (mode === 'read') return operation(db)
    db.exec(`
      CREATE TABLE IF NOT EXISTS project_memory_settings (
        project_id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
        manager_budget INTEGER NOT NULL DEFAULT 500 CHECK(manager_budget BETWEEN 0 AND 2000),
        bot_budget INTEGER NOT NULL DEFAULT 200 CHECK(bot_budget BETWEEN 0 AND 2000),
        strategy TEXT NOT NULL DEFAULT 'relevant' CHECK(strategy IN ('relevant', 'recent')),
        turns INTEGER NOT NULL DEFAULT 0 CHECK(turns BETWEEN 0 AND 9007199254740991),
        total_tokens INTEGER NOT NULL DEFAULT 0 CHECK(total_tokens BETWEEN 0 AND 9007199254740991),
        last_tokens INTEGER NOT NULL DEFAULT 0 CHECK(last_tokens BETWEEN 0 AND total_tokens)
      ) STRICT;
    `)
    return operation(db)
  } finally {
    db.close()
  }
}

function budget(value: unknown, field: string) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 2000) {
    throw new TypeError(`Invalid ${field}`)
  }
  return value
}

const columns = `enabled, manager_budget AS managerBudget, bot_budget AS botBudget, strategy,
  turns, total_tokens AS totalTokens, last_tokens AS lastTokens`

export function memorySettings(dbPath: string, projectId: string, data: Record<string, unknown>): MemorySettings {
  validateProject(projectId)
  if (
    !data ||
    typeof data !== 'object' ||
    Array.isArray(data) ||
    !Object.hasOwn(data, 'action') ||
    (data.action !== 'settings' && data.action !== 'configure')
  )
    throw new TypeError('Invalid action')

  const fields =
    data.action === 'settings' ? ['action'] : ['action', 'enabled', 'managerBudget', 'botBudget', 'strategy']
  for (const key of Reflect.ownKeys(data)) {
    if (typeof key !== 'string' || !fields.includes(key)) throw new TypeError(`Unexpected parameter: ${String(key)}`)
  }
  for (const field of fields) {
    if (!Object.hasOwn(data, field)) throw new TypeError(`Missing ${field}`)
  }

  const { action, enabled, strategy } = data
  function readRow(row: Record<string, unknown> | undefined): MemorySettings {
    if (!row) return { ...defaults }
    return { ...row, enabled: row.enabled === 1 } as MemorySettings
  }
  if (action === 'settings') {
    return withSettings(dbPath, 'read', (db) => {
      // Only a confirmed absent table implies defaults. An unreadable schema must fail closed.
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'project_memory_settings' COLLATE NOCASE").get())
        return { ...defaults }
      return readRow(db.prepare(`SELECT ${columns} FROM project_memory_settings WHERE project_id = ?`).get(projectId))
    })
  }
  if (typeof enabled !== 'boolean') throw new TypeError('Invalid enabled')
  if (strategy !== 'relevant' && strategy !== 'recent') throw new TypeError('Invalid strategy')
  const managerBudget = budget(data.managerBudget, 'managerBudget')
  const botBudget = budget(data.botBudget, 'botBudget')
  return withSettings(dbPath, 'configure', (db) =>
    readRow(
      db
        .prepare(`
    INSERT INTO project_memory_settings(project_id, enabled, manager_budget, bot_budget, strategy)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(project_id) DO UPDATE SET
      enabled = excluded.enabled, manager_budget = excluded.manager_budget,
      bot_budget = excluded.bot_budget, strategy = excluded.strategy
    RETURNING ${columns}
  `)
        .get(projectId, Number(enabled), managerBudget, botBudget, strategy),
    ),
  )
}

export function recordMemoryUsage(dbPath: string, projectId: string, tokens: number): void {
  validateProject(projectId)
  if (!Number.isSafeInteger(tokens) || tokens < 0) throw new TypeError('Invalid tokens')
  if (tokens === 0) return
  withSettings(dbPath, 'usage', (db) => {
    db.prepare(`
      INSERT INTO project_memory_settings(project_id, turns, total_tokens, last_tokens)
      VALUES (?, 1, ?, ?)
      ON CONFLICT(project_id) DO UPDATE SET
        turns = turns + 1, total_tokens = total_tokens + excluded.last_tokens, last_tokens = excluded.last_tokens
    `).run(projectId, tokens, tokens)
  })
}
