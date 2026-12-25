import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

function open(file: string) {
  const db = new DatabaseSync(file)
  try {
    db.exec(`PRAGMA journal_mode=WAL;
 PRAGMA wal_autocheckpoint=1024;
 PRAGMA temp_store=FILE;
 PRAGMA cache_size=-4096;
 PRAGMA temp.cache_size=-2048;
 PRAGMA mmap_size=0;
 PRAGMA synchronous=NORMAL;`)
    const version = Number(db.prepare('PRAGMA user_version').get()?.user_version)
    if (version > 4) throw new Error('Unsupported usage database version')
    if (version < 2) {
      // v1 was a disposable snapshot. Rebuild it from the authoritative logs.
      db.exec(`BEGIN IMMEDIATE;
 DROP TABLE IF EXISTS requests;
 DROP TABLE IF EXISTS cursors;
 CREATE TABLE cursors(path TEXT PRIMARY KEY, metadata TEXT NOT NULL);
 CREATE TABLE requests(seq INTEGER PRIMARY KEY,path TEXT NOT NULL,ordinal INTEGER NOT NULL,data TEXT NOT NULL,
 id TEXT NOT NULL, tokens INTEGER, priced INTEGER, ts INTEGER, source TEXT, app TEXT, rid TEXT, fingerprint TEXT,
 UNIQUE(path,ordinal));
 CREATE INDEX best ON requests(id,tokens DESC,priced DESC,seq DESC);
 CREATE TABLE winners(id TEXT PRIMARY KEY,seq INTEGER UNIQUE,ts INTEGER,source TEXT,app TEXT);
 CREATE INDEX timeline ON winners(ts DESC,id);
 CREATE INDEX activity ON winners(source,app,ts);
 CREATE TABLE hidden(seq INTEGER PRIMARY KEY);
 CREATE TABLE dirty(flag INTEGER PRIMARY KEY);
 CREATE TRIGGER added AFTER INSERT ON requests BEGIN
 INSERT OR IGNORE INTO dirty VALUES(1);
 INSERT INTO winners SELECT id,rowid,ts,source,app FROM requests WHERE id=new.id
 ORDER BY tokens DESC,priced DESC,rowid DESC LIMIT 1
 ON CONFLICT(id) DO UPDATE SET seq=excluded.seq,ts=excluded.ts,source=excluded.source,app=excluded.app;
 END;
 CREATE TRIGGER removed AFTER DELETE ON requests WHEN EXISTS(SELECT 1 FROM winners WHERE seq=old.rowid) BEGIN
 INSERT OR IGNORE INTO dirty VALUES(1);
 DELETE FROM winners WHERE seq=old.rowid;
 INSERT INTO winners SELECT id,rowid,ts,source,app FROM requests WHERE id=old.id
 ORDER BY tokens DESC,priced DESC,rowid DESC LIMIT 1;
 END;
 PRAGMA user_version=2;
 COMMIT;`)
    }
    if (version < 3) {
      // Reconcile existing winners without reimporting logs or invalidating cursors.
      db.exec(`BEGIN IMMEDIATE;
 ALTER TABLE hidden ADD COLUMN gateway INTEGER;
 CREATE UNIQUE INDEX matched_gateway ON hidden(gateway) WHERE gateway IS NOT NULL;
 INSERT OR IGNORE INTO dirty VALUES(1);
 PRAGMA user_version=3;
 COMMIT;`)
    }
    if (version < 4) {
      // Keep pending changes durable across partial imports and worker restarts.
      db.exec(`BEGIN IMMEDIATE;
 CREATE TABLE IF NOT EXISTS dedup_appended(seq INTEGER PRIMARY KEY);
 CREATE INDEX IF NOT EXISTS gateway_rid ON requests(app,rid) WHERE source='gateway';
 CREATE INDEX IF NOT EXISTS gateway_fingerprint ON requests(fingerprint,ts) WHERE source='gateway';
 DROP TRIGGER added;
 DROP TRIGGER removed;
 CREATE TRIGGER added AFTER INSERT ON requests BEGIN
 INSERT OR IGNORE INTO dirty VALUES(
   CASE WHEN new.source='session' AND NOT EXISTS(SELECT 1 FROM winners WHERE id=new.id) THEN 2 ELSE 1 END);
 INSERT OR IGNORE INTO dedup_appended SELECT new.seq
 WHERE new.source='session' AND NOT EXISTS(SELECT 1 FROM winners WHERE id=new.id);
 INSERT INTO winners SELECT id,rowid,ts,source,app FROM requests WHERE id=new.id
 ORDER BY tokens DESC,priced DESC,rowid DESC LIMIT 1
 ON CONFLICT(id) DO UPDATE SET seq=excluded.seq,ts=excluded.ts,source=excluded.source,app=excluded.app;
 END;
 CREATE TRIGGER removed AFTER DELETE ON requests WHEN EXISTS(SELECT 1 FROM winners WHERE seq=old.rowid) BEGIN
 INSERT OR IGNORE INTO dirty VALUES(1);
 DELETE FROM winners WHERE seq=old.rowid;
 INSERT INTO winners SELECT id,rowid,ts,source,app FROM requests WHERE id=old.id
 ORDER BY tokens DESC,priced DESC,rowid DESC LIMIT 1;
 END;
 INSERT OR IGNORE INTO dirty VALUES(1);
 PRAGMA user_version=4;
 COMMIT;`)
    }
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

export function transaction(db: DatabaseSync, run: () => void) {
  db.exec('BEGIN IMMEDIATE')
  try {
    run()
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export async function withDatabase<T>(profile: string, run: (db: DatabaseSync, temporary: boolean) => Promise<T>) {
  async function use(file: string, temporary: boolean) {
    const db = open(file)
    try {
      return await run(db, temporary)
    } finally {
      db.close()
    }
  }
  const dir = join(profile, 'usage')
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    return await use(join(dir, 'usage-v1.sqlite3'), false)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (!code?.startsWith('ERR_SQLITE') && !['EACCES', 'EPERM', 'EROFS', 'ENOTDIR', 'EEXIST'].includes(code ?? '')) throw error
    const fallback = await mkdtemp(join(tmpdir(), 'aio-usage-'))
    try {
      return await use(join(fallback, 'usage.sqlite3'), true)
    } finally {
      await rm(fallback, { recursive: true, force: true })
    }
  }
}
