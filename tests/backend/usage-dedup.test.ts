import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { withDatabase } from '../../research/tauri-spike/usage/database'
import { reconcile } from '../../research/tauri-spike/usage/dedup'

const now = 1_000_000

function add(db: DatabaseSync, id: string, {
  source = 'session', app = 'codex', rid = id, fp = id, ts = now, model = 'demo', tokens = 1,
} = {}) {
  const row = db.prepare(`INSERT INTO requests(path,ordinal,data,id,tokens,priced,ts,source,app,rid,fingerprint)
    VALUES(?,0,?,?,?,0,?,?,?,?,?)`).run(`${source}-${id}-${tokens}`, JSON.stringify({ model }), id, tokens, ts, source, app, rid, fp)
  return row.lastInsertRowid
}

function hidden(db: DatabaseSync) {
  return db.prepare('SELECT seq,gateway FROM hidden ORDER BY seq').all().map(row => ({ ...row }))
}

async function profile(run: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'aio-usage-dedup-'))
  try {
    await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

it('skips full reconciliation for a persisted, disjoint session append', async () => {
  await profile(async dir => {
    let expected: ReturnType<typeof hidden> = []
    await withDatabase(dir, async db => {
      const gateway = add(db, 'proxy', { source: 'gateway', rid: 'shared', fp: 'same' })
      const native = add(db, 'codex:matched', { rid: 'shared' })
      await reconcile(db)
      expected = [{ seq: native, gateway }]
      expect(hidden(db)).toEqual(expected)
      add(db, 'codex:new', { fp: 'same', ts: now + 600_001 })
    })
    await withDatabase(dir, async db => {
      db.exec(`CREATE TEMP TRIGGER forbid_rebuild BEFORE DELETE ON main.hidden
        BEGIN SELECT RAISE(ABORT, 'unexpected full reconciliation'); END`)
      await reconcile(db)
      expect(hidden(db)).toEqual(expected)
      expect(db.prepare('SELECT 1 FROM dirty').get()).toBeUndefined()
      db.exec('DROP TRIGGER forbid_rebuild; INSERT INTO dirty VALUES(1)')
      await reconcile(db)
      expect(hidden(db)).toEqual(expected)
    })
  })
})

it.each([
  ['request ID', { rid: 'incoming' }, { rid: 'incoming' }],
  ['canonical ID', { rid: 'codex:new' }, { rid: 'distinct' }],
  ['ID suffix', { rid: 'new' }, { rid: 'distinct' }],
  ['fingerprint at the inclusive boundary', { fp: 'same' }, { fp: 'same', ts: now + 600_000 }],
])('rebuilds when a new session can compete by %s', async (_case, proxy, session) => {
  await profile(dir => withDatabase(dir, async db => {
    const gateway = add(db, 'proxy', { ...proxy, source: 'gateway', fp: 'same' })
    const previous = add(db, 'codex:old', { fp: 'same' })
    await reconcile(db)
    expect(hidden(db)).toEqual([{ seq: previous, gateway }])
    const current = add(db, 'codex:new', { ts: now + 1, ...session })
    await reconcile(db)
    expect(hidden(db)).toEqual([{ seq: current, gateway }])
  }))
})

it('includes Grok activity even when the gateway was already consumed', async () => {
  await profile(dir => withDatabase(dir, async db => {
    const gateway = add(db, 'proxy', { source: 'gateway', app: 'grok-build', rid: 'shared' })
    const matched = add(db, 'grok-build:matched', { app: 'grok-build', rid: 'shared' })
    await reconcile(db)
    const turn = add(db, 'grok-build:turn', { app: 'grok-build' })
    const otherModel = add(db, 'grok-build:other', { app: 'grok-build', model: 'other' })
    await reconcile(db)
    expect(hidden(db)).toEqual([{ seq: matched, gateway }, { seq: turn, gateway: null }])
    expect(hidden(db).some(row => row.seq === otherModel)).toBe(false)
  }))
})

it('rebuilds for late gateway requests, winner replacement, and winner deletion', async () => {
  await profile(dir => withDatabase(dir, async db => {
    const native = add(db, 'codex:session', { rid: 'shared' })
    await reconcile(db)
    const gateway = add(db, 'proxy', { source: 'gateway', rid: 'shared' })
    await reconcile(db)
    expect(hidden(db)).toEqual([{ seq: native, gateway }])
    const replacement = add(db, 'codex:session', { tokens: 2 })
    await reconcile(db)
    expect(hidden(db)).toEqual([])
    db.prepare('DELETE FROM requests WHERE seq=?').run(replacement)
    await reconcile(db)
    expect(hidden(db)).toEqual([{ seq: native, gateway }])
  }))
})

it('recovers when a pending session is removed and its rowid is reused before reconciliation', async () => {
  await profile(dir => withDatabase(dir, async db => {
    const gateway = add(db, 'proxy', { source: 'gateway', rid: 'shared' })
    await reconcile(db)
    const pending = add(db, 'codex:pending')
    db.prepare('DELETE FROM requests WHERE seq=?').run(pending)
    const current = add(db, 'codex:current', { rid: 'shared' })
    expect(current).toBe(pending)
    await reconcile(db)
    expect(hidden(db)).toEqual([{ seq: current, gateway }])
  }))
})
