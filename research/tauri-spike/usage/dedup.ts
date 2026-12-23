import type { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'

const windowMs = 600_000

// winners and hidden survive pagination. Only a changed request set needs a new reconciliation.
export async function reconcile(db: DatabaseSync) {
  if (!db.prepare('SELECT 1 FROM dirty').get()) return
  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec('DELETE FROM hidden')
    if (db.prepare("SELECT 1 FROM winners WHERE source='gateway' LIMIT 1").get()) {
      db.exec(`CREATE TEMP TABLE available(seq INTEGER PRIMARY KEY,app TEXT,rid TEXT,fp TEXT,ts INTEGER);
     CREATE INDEX available_id ON available(app,rid);
     CREATE INDEX available_fp ON available(fp,ts DESC);`)
      const add = db.prepare('INSERT INTO available VALUES(?,?,?,?,?)')
      const gateway = db.prepare(`SELECT w.seq,w.app,r.rid,r.fingerprint,w.ts FROM winners w JOIN requests r ON r.rowid=w.seq WHERE w.source='gateway'`)
      let n = 0
      for (const r of gateway.iterate()) {
        add.run(r.seq, r.app, r.rid, r.fingerprint, r.ts)
        if (++n % 512 === 0) await setImmediate()
      }
      const hide = db.prepare('INSERT INTO hidden VALUES(?)')
      const consume = db.prepare('DELETE FROM available WHERE seq=?')
      const active = db.prepare("SELECT 1 FROM winners WHERE source='gateway' AND app='grok-build' AND ts BETWEEN ? AND ? LIMIT 1")
      const exact = db.prepare('SELECT seq FROM available WHERE app=? AND rid=?')
      const similar = db.prepare('SELECT seq FROM available WHERE fp=? AND ts BETWEEN ? AND ? ORDER BY ts DESC LIMIT 1')
      const native = db.prepare(`SELECT w.seq,w.ts,w.id,w.source,w.app,r.rid,r.fingerprint FROM winners w INDEXED BY timeline
     CROSS JOIN requests r ON r.rowid=w.seq WHERE w.source!='gateway' ORDER BY w.ts DESC,w.id`)
      // Reserve IDs first. The second pass consumes each remaining proxy at most once.
      for (const r of native.iterate()) {
        if (++n % 512 === 0) await setImmediate()
        const t = Number(r.ts)
        if (r.app === 'grok-build' && r.source === 'session' && active.get(t - windowMs, t + windowMs)) {
          hide.run(r.seq)
          continue
        }
        const match = exact.get(r.app, r.rid) ?? exact.get(r.app, r.id) ?? exact.get(r.app, String(r.id).slice(String(r.app).length + 1))
        if (match) {
          hide.run(r.seq)
          consume.run(match.seq)
        }
      }
      const hidden = db.prepare('SELECT 1 FROM hidden WHERE seq=?')
      for (const r of native.iterate()) {
        if (++n % 512 === 0) await setImmediate()
        if (hidden.get(r.seq)) continue
        const t = Number(r.ts)
        const match = similar.get(r.fingerprint, t - windowMs, t + windowMs)
        if (match) {
          hide.run(r.seq)
          consume.run(match.seq)
        }
      }
    }
    db.exec('DELETE FROM dirty;COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
