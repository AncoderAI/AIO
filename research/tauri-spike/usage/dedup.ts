import type { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'

const windowMs = 600_000

async function mayMatchGateway(db: DatabaseSync) {
  const exact = db.prepare(`SELECT 1 FROM requests r
    WHERE r.source='gateway' AND r.app=? AND r.rid IN (?,?,?) LIMIT 1`)
  const similar = db.prepare(`SELECT 1 FROM requests r
    WHERE r.source='gateway' AND r.fingerprint=? AND r.ts BETWEEN ? AND ? LIMIT 1`)
  const grok = db.prepare(`SELECT 1 FROM winners
    WHERE source='gateway' AND app='grok-build' AND ts BETWEEN ? AND ? LIMIT 1`)
  const appended = db.prepare(`SELECT r.id,r.app,r.rid,r.fingerprint,r.ts FROM dedup_appended a
    CROSS JOIN requests r ON r.rowid=a.seq`)
  // Include consumed gateways and losing copies. A false positive only triggers a rebuild.
  let count = 0
  for (const r of appended.iterate()) {
    if (++count % 512 === 0) await setImmediate()
    const t = Number(r.ts)
    const suffix = String(r.id).slice(String(r.app).length + 1)
    if (exact.get(r.app, r.rid, r.id, suffix) || similar.get(r.fingerprint, t - windowMs, t + windowMs)
      || (r.app === 'grok-build' && grok.get(t - windowMs, t + windowMs))) return true
  }
  return false
}

// winners and hidden survive pagination. Only a changed request set needs a new reconciliation.
export async function reconcile(db: DatabaseSync) {
  if (!db.prepare('SELECT 1 FROM dirty').get()) return
  db.exec('BEGIN IMMEDIATE')
  try {
    const hasGateway = db.prepare("SELECT 1 FROM winners WHERE source='gateway' LIMIT 1").get()
    // Existing matches are unaffected when every new session lacks any possible partner.
    if (!db.prepare('SELECT 1 FROM dirty WHERE flag=1').get() && (!hasGateway || !(await mayMatchGateway(db)))) {
      db.exec('DELETE FROM dedup_appended;DELETE FROM dirty;COMMIT')
      return
    }
    db.exec('DELETE FROM hidden')
    if (hasGateway) {
      db.exec(`CREATE TEMP TABLE available(seq INTEGER PRIMARY KEY,app TEXT,rid TEXT,fp TEXT,ts INTEGER,model TEXT,used INTEGER DEFAULT 0);
     CREATE INDEX available_id ON available(app,rid) WHERE used=0;
     CREATE INDEX available_fp ON available(fp,ts DESC) WHERE used=0;
     CREATE INDEX grok_activity ON available(model,ts) WHERE app='grok-build';`)
      const add = db.prepare('INSERT INTO available(seq,app,rid,fp,ts,model) VALUES(?,?,?,?,?,?)')
      const gateway = db.prepare(`SELECT w.seq,w.app,r.rid,r.fingerprint,w.ts,json_extract(r.data,'$.model') AS model
     FROM winners w JOIN requests r ON r.rowid=w.seq WHERE w.source='gateway'`)
      let n = 0
      for (const r of gateway.iterate()) {
        add.run(r.seq, r.app, r.rid, r.fingerprint, r.ts, r.model)
        if (++n % 512 === 0) await setImmediate()
      }
      const hide = db.prepare('INSERT INTO hidden(seq,gateway) VALUES(?,?)')
      const consume = db.prepare('UPDATE available SET used=1 WHERE seq=?')
      const active = db.prepare("SELECT 1 FROM available WHERE app='grok-build' AND model=? AND ts BETWEEN ? AND ? LIMIT 1")
      const exact = db.prepare('SELECT seq FROM available WHERE used=0 AND app=? AND rid=? AND (? IS NULL OR model=?)')
      const similar = db.prepare('SELECT seq FROM available WHERE used=0 AND fp=? AND ts BETWEEN ? AND ? ORDER BY ts DESC LIMIT 1')
      const native = db.prepare(`SELECT w.seq,w.ts,w.id,r.rid,r.fingerprint,w.app,
     CASE WHEN w.app='grok-build' AND w.source='session' THEN json_extract(r.data,'$.model') END AS turnModel
     FROM winners w INDEXED BY timeline
     CROSS JOIN requests r ON r.rowid=w.seq WHERE w.source!='gateway' ORDER BY w.ts DESC,w.id`)
      // Reserve IDs first. The second pass consumes each remaining proxy at most once.
      for (const r of native.iterate()) {
        if (++n % 512 === 0) await setImmediate()
        const byId = (id: typeof r.rid) => exact.get(r.app, id, r.turnModel, r.turnModel)
        const match = byId(r.rid) ?? byId(r.id) ?? byId(String(r.id).slice(String(r.app).length + 1))
        if (match) {
          hide.run(r.seq, match.seq)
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
          hide.run(r.seq, match.seq)
          consume.run(match.seq)
        } else if (r.turnModel !== null && active.get(r.turnModel, t - windowMs, t + windowMs)) {
          // Activity alone cannot attribute a whole turn's cost to one gateway request.
          hide.run(r.seq, null)
        }
      }
      db.exec('DROP TABLE available')
    }
    db.exec('DELETE FROM dedup_appended;DELETE FROM dirty;COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
