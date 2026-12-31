import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

export interface RootTicket {
  readonly scope: string
  readonly id: string
  readonly generation: number
}

export function freshRoot(scope: string): RootTicket {
  return { scope, id: randomUUID(), generation: 1 }
}

// Single workbench writer. Keep checks synchronous through the host dispatch boundary.
// First-generation starts require no write. Only host-authorized continuations advance.
export class RootAdmission {
  private readonly db: DatabaseSync
  private readonly listeners = new Map<string, Set<() => void>>()

  private listenerKey(root: RootTicket) {
    return JSON.stringify([root.scope, root.id, root.generation])
  }

  onStop(root: RootTicket, abort: () => void) {
    this.check(root)
    const key = this.listenerKey(root)
    const group = this.listeners.get(key) ?? new Set()
    group.add(abort)
    this.listeners.set(key, group)
    return () => {
      group.delete(abort)
      if (!group.size) this.listeners.delete(key)
    }
  }

  constructor(database: string | DatabaseSync) {
    this.db = typeof database === 'string' ? new DatabaseSync(database) : database
    this.db.exec(`
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS roots (
        scope TEXT NOT NULL, id TEXT NOT NULL, generation INTEGER NOT NULL,
        cancelled INTEGER NOT NULL, PRIMARY KEY (scope, id)
      ) STRICT;
    `)
  }

  private state({ scope, id, generation }: RootTicket) {
    if (!scope || !id || !Number.isSafeInteger(generation) || generation < 0) throw new Error('Invalid root ticket')
    return this.db.prepare('SELECT generation, cancelled FROM roots WHERE scope = ? AND id = ?').get(scope, id)
  }

  check(ticket: RootTicket): void {
    const row = this.state(ticket)
    if ((row?.generation ?? 1) !== ticket.generation) throw new Error('Root generation is stale')
    if (row?.cancelled) throw new Error('Root task cancelled')
  }

  // Seed pre-ledger named tasks once. Recovery must never supersede a stop.
  restore(ticket: RootTicket): void {
    if (ticket.generation !== 1 && !this.state(ticket)) {
      this.db.prepare('INSERT OR IGNORE INTO roots VALUES (?, ?, ?, 0)')
        .run(ticket.scope, ticket.id, ticket.generation)
    }
  }

  advance(ticket: RootTicket): void {
    const row = this.state(ticket)
    if (!row && ticket.generation === 1) return
    this.db.prepare(`
      INSERT INTO roots VALUES (?, ?, ?, 0)
      ON CONFLICT(scope, id) DO UPDATE SET generation = excluded.generation, cancelled = 0
      WHERE roots.generation < excluded.generation
    `).run(ticket.scope, ticket.id, ticket.generation)
    this.check(ticket)
  }

  stop(ticket: RootTicket): void {
    const row = this.state(ticket)
    if ((row?.generation ?? 1) !== ticket.generation) throw new Error('Root generation is stale')
    if (row?.cancelled) return
    const result = this.db.prepare(`
      INSERT INTO roots VALUES (?, ?, ?, 1)
      ON CONFLICT(scope, id) DO UPDATE SET cancelled = 1
      WHERE roots.generation = excluded.generation
    `).run(ticket.scope, ticket.id, ticket.generation)
    if (!result.changes) throw new Error('Root generation is stale')
    // Notify children only after the stop is durable.
    const key = this.listenerKey(ticket)
    const group = this.listeners.get(key)
    this.listeners.delete(key)
    for (const abort of group ?? []) abort()
  }
}
