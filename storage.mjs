import { appError, errorPayload } from './shared/errors.mjs';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, statSync, readdirSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { sessionState, isActive, needsYou } from './public/js/session-state.js';
// Removal tombstones let clients sync the index incrementally; older clients reload it.
const REMOVAL_RETENTION = 30 * 86400000;
// A completion also serves as the acknowledgement version, even for two
// transitions observed in the same millisecond.
const nextFinish = (row, now) => Math.max(now, (row.viewedAt || 0) + 1, (row.finishedAt || 0) + 1);
const terminalDevice = "'completed','failed','interrupted','cancelled','legacy'";
const finishedJob = `(state='removed' OR (state='done' AND (method!='send' OR device_state IN (${terminalDevice}))))`;
const activeJob = `(state!='removed' AND COALESCE(device_state,'')!='cancelled' AND ((method='send' AND COALESCE(device_state,'') NOT IN (${terminalDevice})) OR (method!='send' AND state!='done')))`;
// Count waiting time from when the Hub first observed this particular
// request. File timestamps can change while the user is still deciding.
function inboxFields(row, state, old, now) {
  const fields = {};
  if (row.readOnly) fields.readOnly = true;
  if (row.openInTerminal) fields.openInTerminal = true;
  if (needsYou(state)) {
    const prior = old?.inbox && JSON.parse(old.inbox);
    const same = old?.state === state && prior?.decision?.id === row.decision?.id;
    fields.waitingSince = (same && prior?.waitingSince) || now;
    if (row.decision) fields.decision = row.decision;
  }
  return Object.keys(fields).length ? JSON.stringify(fields) : null;
}
function decodeDeviceError(value) {
  if (!value?.startsWith('{')) return value;
  try {
    const parsed = JSON.parse(value);
    return typeof parsed?.error === 'string' ? parsed : value;
  } catch {
    return value;
  }
}

function decodeJob(r) {
  return {
    ...r,
    device_error: decodeDeviceError(r.device_error),
    args: JSON.parse(r.args),
    result: JSON.parse(r.result || 'null'),
  };
}
function jobResult(result) {
  const value = JSON.stringify(result ?? null);
  return Buffer.byteLength(value) > 100000
    ? JSON.stringify(errorPayload(appError('responseTooLarge')))
    : value;
}

export class Storage {
  constructor(directory, limit = 500_000_000) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.file = join(directory, 'hub.sqlite');
    this.limit = limit;
    this.cacheDir = join(directory, 'cache');
    mkdirSync(this.cacheDir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(this.file);
    this.db.exec(`PRAGMA journal_mode=DELETE; PRAGMA auto_vacuum=FULL;
      CREATE TABLE IF NOT EXISTS cache(key TEXT PRIMARY KEY,value TEXT NOT NULL,used INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,device TEXT,backend TEXT,session TEXT,method TEXT,args TEXT,state TEXT,result TEXT,created INTEGER,updated INTEGER);
      CREATE TABLE IF NOT EXISTS prefs(key TEXT PRIMARY KEY,value TEXT);
      CREATE TABLE IF NOT EXISTS logins(token TEXT PRIMARY KEY,expires INTEGER);
      CREATE TABLE IF NOT EXISTS sessions(
        device TEXT,backend TEXT,id TEXT,title TEXT,preview TEXT,cwd TEXT,status TEXT,flags TEXT,
        updatedAt REAL,model TEXT,effort TEXT,managed INTEGER,attention TEXT,viewedAt REAL,
        finishedAt REAL,syncedAt INTEGER,PRIMARY KEY(device,backend,id));
    `);
    for (const column of [
      'device_state TEXT',
      'turn_id TEXT',
      'device_error TEXT',
      'device_updated INTEGER',
    ]) {
      if (
        !this.db
          .prepare('PRAGMA table_info(jobs)')
          .all()
          .some((c) => c.name === column.split(' ')[0])
      ) {
        this.db.exec('ALTER TABLE jobs ADD COLUMN ' + column);
        if (column.startsWith('device_state '))
          this.db.exec("UPDATE jobs SET device_state='legacy' WHERE state='done'");
      }
    }
    if (
      !this.db
        .prepare('PRAGMA table_info(sessions)')
        .all()
        .some((c) => c.name === 'derived')
    )
      this.db.exec('ALTER TABLE sessions ADD COLUMN derived INTEGER NOT NULL DEFAULT 0');
    this.db.exec("DELETE FROM prefs WHERE key LIKE 'seen:%' OR key='notices'");
    this.migrate();
    // Keep the durable ledger bounded and reserve enough space for its rollback
    // journal. Large, refetchable snapshots live in separate immutable files.
    this.ledgerLimit = Math.min(16 * 1024 * 1024, Math.floor(limit / 4));
    this.db.exec(`PRAGMA max_page_count=${Math.max(8, Math.floor(this.ledgerLimit / 4096))}`);
    for (const row of this.db.prepare('SELECT key,value FROM cache').all()) {
      if (row.value.startsWith('{') || row.value.startsWith('[')) {
        const name = randomUUID() + '.json';
        writeFileSync(join(this.cacheDir, name), row.value, { mode: 0o600 });
        this.db.prepare('UPDATE cache SET value=? WHERE key=?').run(name, row.key);
      }
    }
    const keep = new Set(
      this.db
        .prepare('SELECT value FROM cache')
        .all()
        .map((r) => r.value),
    );
    // Cache files are immutable and owned by this process. Reconcile once at startup.
    this.cacheBytes = 0;
    this.cacheSizes = new Map();
    for (const name of readdirSync(this.cacheDir)) {
      if (!keep.has(name)) unlinkSync(join(this.cacheDir, name));
      else this.trackCache(name, statSync(join(this.cacheDir, name)).size);
    }
    this.db.exec("UPDATE jobs SET state='uncertain' WHERE state='sending'");
    this.pruneJobs();
    this.reserve(0);
  }
  // Numbered schema migrations tracked in PRAGMA user_version.
  migrate() {
    const version = this.db.prepare('PRAGMA user_version').get().user_version;
    if (version < 1) {
      this.db.exec('BEGIN');
      try {
        // One canonical state per session; unread now means "a turn finished
        // since you last looked", measured on the hub clock in milliseconds.
        this.db.exec("ALTER TABLE sessions ADD COLUMN state TEXT NOT NULL DEFAULT 'idle'");
        const update = this.db.prepare(
          'UPDATE sessions SET state=? WHERE device=? AND backend=? AND id=?',
        );
        for (const r of this.db.prepare('SELECT * FROM sessions').all())
          update.run(
            sessionState({
              status: { type: r.status, activeFlags: JSON.parse(r.flags || '[]') },
              attention: r.attention,
            }),
            r.device,
            r.backend,
            r.id,
          );
        this.db.exec('UPDATE sessions SET viewedAt=viewedAt*1000 WHERE viewedAt<1e12');
        // Start the new meaning fresh: turns that finished well before the
        // upgrade count as seen; only recent ones stay unread.
        this.db
          .prepare(
            'UPDATE sessions SET viewedAt=finishedAt WHERE finishedAt>viewedAt AND finishedAt<?',
          )
          .run(Date.now() - 12 * 3600000);
        this.db.exec(`CREATE TABLE IF NOT EXISTS session_removals(
          device TEXT,backend TEXT,id TEXT,removedAt INTEGER,PRIMARY KEY(device,backend,id))`);
        this.db.exec('PRAGMA user_version=1');
        this.db.exec('COMMIT');
      } catch (e) {
        this.db.exec('ROLLBACK');
        throw e;
      }
      this.resetIndexEpoch();
    }
    if (version < 2) {
      // Task changes are synced by the hub clock; device times can be older
      // than a client's last sync when a device reports late.
      this.db.exec(`BEGIN;
        ALTER TABLE jobs ADD COLUMN synced INTEGER;
        UPDATE jobs SET synced=MAX(updated,COALESCE(device_updated,0));
        PRAGMA user_version=2;
        COMMIT;`);
    }
    if (version < 3) {
      this.db.exec(`BEGIN;
        ALTER TABLE sessions ADD COLUMN execution TEXT;
        ALTER TABLE sessions ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;
        PRAGMA user_version=3;
        COMMIT;`);
    }
    if (version < 4) {
      this.db.exec(`BEGIN;
        CREATE TABLE IF NOT EXISTS hub_settings(device TEXT NOT NULL, backend TEXT NOT NULL,
          key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(device,backend,key));
        PRAGMA user_version=4;
        COMMIT;`);
    }
    if (version < 5) {
      this.db.exec(`BEGIN;
        CREATE TABLE IF NOT EXISTS device_registry(id TEXT PRIMARY KEY, info TEXT NOT NULL);
        INSERT OR REPLACE INTO device_registry SELECT j.key,j.value FROM prefs p,
          json_each(p.value) j WHERE p.key='deviceRegistry';
        DELETE FROM prefs WHERE key='deviceRegistry';
        DELETE FROM session_removals AS d WHERE EXISTS (
          SELECT 1 FROM sessions s WHERE s.device=d.device AND s.backend=d.backend AND s.id=d.id);
        PRAGMA user_version=5;
        COMMIT;`);
      this.resetIndexEpoch();
    }
    if (version < 6) {
      if (
        !this.db
          .prepare('PRAGMA table_info(sessions)')
          .all()
          .some((c) => c.name === 'inbox')
      )
        this.db.exec('ALTER TABLE sessions ADD COLUMN inbox TEXT');
      this.resetIndexEpoch();
      this.db.exec('PRAGMA user_version=6');
    }
    if (version < 7) {
      if (
        !this.db
          .prepare('PRAGMA table_info(jobs)')
          .all()
          .some((c) => c.name === 'delivery')
      )
        this.db.exec('ALTER TABLE jobs ADD COLUMN delivery TEXT');
      this.db.exec('PRAGMA user_version=7');
    }
  }
  rememberDevice(id, info) {
    const text = JSON.stringify(info);
    this.reserve(Buffer.byteLength(text) + 1024);
    this.db.prepare('INSERT OR REPLACE INTO device_registry VALUES(?,?)').run(id, text);
  }
  deviceRegistry() {
    return new Map(
      this.db
        .prepare('SELECT * FROM device_registry')
        .all()
        .map((r) => [r.id, JSON.parse(r.info)]),
    );
  }
  getSettings() {
    const global = Object.create(null);
    const device = Object.create(null);
    const backend = Object.create(null);
    let revision = 0;
    for (const row of this.db.prepare('SELECT * FROM hub_settings').all()) {
      const value = JSON.parse(row.value);
      if (row.key === 'revision') revision = value;
      else if (!row.device) global[row.key] = value;
      else if (!row.backend) (device[row.device] ??= Object.create(null))[row.key] = value;
      else {
        const byBackend = (backend[row.device] ??= Object.create(null));
        (byBackend[row.backend] ??= Object.create(null))[row.key] = value;
      }
    }
    return { revision, global, device, backend };
  }
  setSetting(device, backend, key, value) {
    this.db.exec('BEGIN');
    try {
      if (value === null)
        this.db
          .prepare('DELETE FROM hub_settings WHERE device=? AND backend=? AND key=?')
          .run(device, backend, key);
      else
        this.db
          .prepare('INSERT OR REPLACE INTO hub_settings VALUES(?,?,?,?)')
          .run(device, backend, key, JSON.stringify(value));
      this.db.exec(`INSERT INTO hub_settings VALUES('','','revision','1')
        ON CONFLICT(device,backend,key) DO UPDATE SET value=CAST(value AS INTEGER)+1`);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  // Clients holding an index older than the epoch must reload it in full.
  resetIndexEpoch() {
    this.db
      .prepare("INSERT OR REPLACE INTO prefs VALUES('indexEpoch',?)")
      .run(JSON.stringify(Date.now()));
  }
  transaction(write) {
    this.db.exec('BEGIN');
    try {
      write();
      this.db.exec('COMMIT');
    } catch (e) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw e;
    }
  }
  size() {
    return ['', '-journal', '-wal', '-shm'].reduce(
      (n, suffix) => n + (statSync(this.file + suffix, { throwIfNoEntry: false })?.size || 0),
      this.cacheBytes,
    );
  }
  trackCache(name, bytes) {
    this.cacheSizes.set(name, bytes);
    this.cacheBytes += bytes;
  }
  unlinkCache(name) {
    try {
      unlinkSync(join(this.cacheDir, name));
    } catch (e) {
      if (e.code !== 'ENOENT') return;
    }
    this.cacheBytes -= this.cacheSizes.get(name) || 0;
    this.cacheSizes.delete(name);
  }
  evict(row) {
    this.db.prepare('DELETE FROM cache WHERE key=?').run(row.key);
    this.unlinkCache(row.value);
  }
  reserve(bytes, ledgerBytes = bytes) {
    const ledgerTarget =
      this.ledgerLimit - ledgerBytes - Math.min(32768, Math.floor(this.ledgerLimit / 8));
    while (statSync(this.file).size > ledgerTarget) {
      const old = this.db
        .prepare(`SELECT id FROM jobs WHERE ${finishedJob} ORDER BY updated LIMIT 1`)
        .get();
      if (old) {
        this.db.prepare('DELETE FROM jobs WHERE id=?').run(old.id);
        continue;
      }
      const cached = this.db.prepare('SELECT key,value FROM cache ORDER BY used LIMIT 1').get();
      if (cached) {
        this.evict(cached);
        continue;
      }
      const session = this.db
        .prepare('SELECT rowid FROM sessions ORDER BY updatedAt LIMIT 1')
        .get();
      const removal = this.db
        .prepare('SELECT rowid FROM session_removals ORDER BY removedAt LIMIT 1')
        .get();
      if (removal) {
        this.db.prepare('DELETE FROM session_removals WHERE rowid=?').run(removal.rowid);
        this.resetIndexEpoch();
        continue;
      }
      if (session) {
        this.db.prepare('DELETE FROM sessions WHERE rowid=?').run(session.rowid);
        this.resetIndexEpoch();
        continue;
      }
      throw appError('taskLedgerFull');
    }
    if (bytes > this.limit - this.ledgerLimit - 32768) throw appError('storageLimit');
    const target = this.limit - bytes - this.ledgerLimit - 32768;
    while (this.size() > target) {
      const row = this.db.prepare('SELECT key,value FROM cache ORDER BY used LIMIT 1').get();
      if (row) {
        this.evict(row);
        continue;
      }
      const old = this.db
        .prepare(`SELECT id FROM jobs WHERE ${finishedJob} ORDER BY updated LIMIT 1`)
        .get();
      if (old) {
        this.db.prepare('DELETE FROM jobs WHERE id=?').run(old.id);
        continue;
      }
      throw appError('storageFull');
    }
  }
  put(key, value) {
    const text = JSON.stringify(value),
      bytes = Buffer.byteLength(text);
    this.reserve(bytes, 2048);
    const name = randomUUID() + '.json';
    const old = this.db.prepare('SELECT value FROM cache WHERE key=?').get(key);
    try {
      writeFileSync(join(this.cacheDir, name), text, { mode: 0o600 });
      this.trackCache(name, bytes);
      this.db.prepare('INSERT OR REPLACE INTO cache VALUES(?,?,?)').run(key, name, Date.now());
    } catch (e) {
      this.unlinkCache(name);
      throw e;
    }
    if (old) this.unlinkCache(old.value);
  }
  eraseSessionCache(device, backend, session) {
    for (const row of this.db.prepare('SELECT key,value FROM cache').all()) {
      let parts;
      try {
        parts = JSON.parse(row.key);
      } catch {
        continue;
      }
      if (
        Array.isArray(parts) &&
        parts[0] === device &&
        parts[1] === backend &&
        parts[3]?.session === session
      )
        this.evict(row);
    }
  }
  get(key) {
    const r = this.db.prepare('SELECT value,used FROM cache WHERE key=?').get(key);
    if (!r) return null;
    if (Date.now() - r.used >= 30000)
      this.db.prepare('UPDATE cache SET used=? WHERE key=?').run(Date.now(), key);
    try {
      return JSON.parse(readFileSync(join(this.cacheDir, r.value), 'utf8'));
    } catch {
      return null;
    }
  }
  job(row) {
    const args = JSON.stringify(row.args);
    this.reserve(Buffer.byteLength(args) + 1024);
    const now = Date.now();
    this.db
      .prepare(
        'INSERT INTO jobs(id,device,backend,session,method,args,state,result,created,updated,synced) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      )
      .run(
        row.id,
        row.device,
        row.backend,
        row.session || '',
        row.method,
        args,
        'queued',
        null,
        now,
        now,
        now,
      );
  }
  update(id, state, result) {
    const value = jobResult(result);
    this.reserve(Buffer.byteLength(value) + 1024);
    this.db
      .prepare('UPDATE jobs SET state=?,result=?,updated=?,synced=? WHERE id=?')
      .run(state, value, Date.now(), Date.now(), id);
  }
  findJob(id) {
    const r = this.db.prepare('SELECT * FROM jobs WHERE id=?').get(id);
    return r ? decodeJob(r) : null;
  }
  // The append-only job row order also breaks ties within a millisecond.
  queued(device) {
    return this.db
      .prepare("SELECT * FROM jobs WHERE device=? AND state='queued' ORDER BY rowid")
      .all(device)
      .map(decodeJob);
  }
  jobs(filters = {}) {
    return this.jobPage(filters).rows;
  }
  jobPage(filters = {}) {
    const fields = ['id', 'device', 'backend', 'session'].filter((k) => filters[k]);
    const where = fields.length ? fields.map((k) => k + '=?').join(' AND ') : '1';
    const params = fields.map((k) => filters[k]);
    const active = filters.active === true || filters.active === '1';
    const recent = Math.max(0, Math.min(500, Number(filters.recent ?? 200)));
    const since = Number(filters.since);
    const delta =
      since > 0 &&
      this.db
        .prepare(`SELECT * FROM jobs WHERE ${where} AND synced>=? ORDER BY created DESC LIMIT 501`)
        .all(...params, since);
    // Advancing a cursor over a truncated delta would lose older active jobs.
    const reset = delta && delta.length > 500;
    const sql = active
      ? `SELECT * FROM jobs WHERE ${where} AND ${activeJob} ORDER BY created DESC`
      : `SELECT * FROM jobs WHERE ${where} AND (${activeJob} OR id IN (SELECT id FROM jobs WHERE ${where} AND NOT ${activeJob} ORDER BY MAX(updated,COALESCE(device_updated,0)) DESC LIMIT ?)) ORDER BY created DESC`;
    const records =
      delta && !reset
        ? delta
        : this.db.prepare(sql).all(...(active ? params : [...params, ...params, recent]));
    return {
      ...(reset && { reset: true }),
      rows: records.map(decodeJob),
    };
  }
  pruneJobs(now = Date.now()) {
    return this.db
      .prepare(
        `DELETE FROM jobs WHERE ${finishedJob} AND MAX(updated,COALESCE(device_updated,0))<? AND id NOT IN (SELECT id FROM jobs WHERE ${finishedJob} ORDER BY MAX(updated,COALESCE(device_updated,0)) DESC LIMIT 500)`,
      )
      .run(now - 7 * 86400000).changes;
  }
  prefs() {
    return Object.fromEntries(
      this.db
        .prepare('SELECT * FROM prefs')
        .all()
        .map((r) => [r.key, JSON.parse(r.value)]),
    );
  }
  pref(key, value) {
    const text = JSON.stringify(value);
    if (text.length > 10000) throw appError('settingsTooLarge');
    this.reserve(Buffer.byteLength(text) + 1024);
    this.db.prepare('INSERT OR REPLACE INTO prefs VALUES(?,?)').run(key, text);
  }
  deviceTask(device, entry) {
    return this.deviceTasks(device, [entry]).jobs.length > 0;
  }
  // Reconnects replay the journal. Compare the whole receipt, including
  // same-millisecond corrections, without decoding large request bodies.
  deviceTasks(device, entries) {
    const jobs = [],
      rows = [],
      latest = new Map(),
      now = Date.now();
    for (const e of entries) {
      if (typeof e?.id !== 'string' || typeof e.state !== 'string') continue;
      const updated = Number.isFinite(e.updated) ? e.updated : now;
      if ((latest.get(e.id)?.updated ?? 0) <= updated) latest.set(e.id, { ...e, updated });
    }
    const lookup = this.db.prepare(
      'SELECT device_state,turn_id,delivery,device_error,device_updated FROM jobs WHERE id=? AND device=?',
    );
    const changes = [];
    let bytes = 2048;
    for (const e of latest.values()) {
      const old = lookup.get(e.id, device);
      if (!old || old.device_updated > e.updated) continue;
      const turn = e.turnId ? String(e.turnId) : null,
        delivery = ['steered', 'new-turn', 'next-turn', 'submitted-running'].includes(e.delivery)
          ? e.delivery
          : null,
        error = e.error ? JSON.stringify(errorPayload(e)) : null;
      if (
        old.device_updated === e.updated &&
        old.device_state === e.state &&
        old.turn_id === turn &&
        old.delivery === delivery &&
        old.device_error === error
      )
        continue;
      bytes += Buffer.byteLength(error || '') + Buffer.byteLength(turn || '') + 32;
      changes.push({ e, turn, error, delivery, before: old.device_state });
    }
    if (!changes.length) return { jobs, rows };
    this.reserve(bytes);
    const update = this.db.prepare(
      'UPDATE jobs SET device_state=?,turn_id=?,delivery=?,device_error=?,device_updated=?,synced=? WHERE id=? RETURNING *',
    );
    this.transaction(() => {
      const finished = new Map();
      for (const { e, turn, error, delivery, before } of changes) {
        const job = update.get(e.state, turn, delivery, error, e.updated, now, e.id);
        if (!job) continue;
        jobs.push(decodeJob(job));
        if (
          job.method === 'send' &&
          before !== e.state &&
          ['completed', 'failed'].includes(e.state)
        )
          finished.set(JSON.stringify([job.backend, job.session]), job);
      }
      // Multiple inputs can finish in the same turn.
      for (const job of finished.values())
        rows.push(...this.turnFinished(device, job.backend, job.session, now));
    });
    return { jobs, rows };
  }
  // Only requests whose RPC outcome was lost need recovery from a replay.
  recoverReceipts(device, entries) {
    const pending = new Set(
      this.db
        .prepare("SELECT id FROM jobs WHERE device=? AND state='uncertain'")
        .all(device)
        .map((r) => r.id),
    );
    if (!pending.size) return [];
    const changes = [];
    let bytes = 1024;
    for (const e of entries)
      if (pending.delete(e.id)) {
        const value = jobResult(e.result);
        changes.push([e.id, value]);
        bytes += Buffer.byteLength(value);
      }
    if (!changes.length) return [];
    this.reserve(bytes);
    const jobs = [],
      now = Date.now();
    const update = this.db.prepare(
      "UPDATE jobs SET state='done',result=?,updated=?,synced=? WHERE id=? RETURNING *",
    );
    this.transaction(() => {
      for (const [id, value] of changes) jobs.push(decodeJob(update.get(value, now, now, id)));
    });
    return jobs;
  }
  login(token, expires) {
    this.reserve(1024);
    this.db.prepare('INSERT OR REPLACE INTO logins VALUES(?,?)').run(token, expires);
  }
  validLogin(token) {
    return (
      token &&
      (this.db.prepare('SELECT expires FROM logins WHERE token=?').get(token)?.expires || 0) >
        Date.now()
    );
  }
  logout(token) {
    this.db.prepare('DELETE FROM logins WHERE token=?').run(token);
  }
  logoutAll() {
    this.db.exec('DELETE FROM logins');
  }
  cleanupLogins() {
    this.db.prepare('DELETE FROM logins WHERE expires<?').run(Date.now());
  }
  // API shape of an index row. status/attention remain for browsers that loaded
  // an older UI release; current clients only read `state`.
  row(r) {
    const flags = JSON.parse(r.flags || '[]');
    return {
      device: r.device,
      backend: r.backend,
      id: r.id,
      title: r.title,
      preview: r.preview && r.preview !== r.title ? r.preview.slice(0, 120) : '',
      cwd: r.cwd,
      state: r.state,
      updatedAt: r.updatedAt,
      finishedAt: r.finishedAt,
      model: r.model,
      execution: r.execution,
      archived: !!r.archived,
      effort: r.effort,
      managed: r.managed === null ? null : !!r.managed,
      unread: r.state === 'idle' && (r.finishedAt || 0) > (r.viewedAt || 0),
      status: { type: r.status, activeFlags: flags, ...(r.derived ? { derived: true } : {}) },
      attention: r.attention,
      ...(r.inbox && JSON.parse(r.inbox)),
    };
  }
  sessions(device, backend) {
    const rows = device
      ? this.db.prepare('SELECT * FROM sessions WHERE device=? AND backend=?').all(device, backend)
      : this.db.prepare('SELECT * FROM sessions ORDER BY updatedAt DESC').all();
    return rows.map((r) => this.row(r));
  }
  // Rows changed and removed since a previous response's serverTime, or null
  // when that client must reload the full index.
  sessionsSince(since) {
    const epoch = this.prefs().indexEpoch || 0;
    if (!(since >= epoch) || since < Date.now() - REMOVAL_RETENTION) return null;
    return {
      rows: this.db
        .prepare('SELECT * FROM sessions WHERE syncedAt>=? ORDER BY updatedAt DESC')
        .all(since)
        .map((r) => this.row(r)),
      removed: this.db
        .prepare('SELECT device,backend,id FROM session_removals WHERE removedAt>=?')
        .all(since)
        .map((r) => ({ ...r })),
    };
  }
  canBatchSession(device, backend, row) {
    if (isActive(sessionState(row))) return false;
    const old = this.db
      .prepare('SELECT state,archived FROM sessions WHERE device=? AND backend=? AND id=?')
      .get(device, backend, row.id);
    return old?.state === 'idle' && !!old.archived === !!row.archived;
  }
  saveSessions(device, backend, incoming, complete = false, deleted = []) {
    const rows = [],
      removed = [],
      now = Date.now(),
      gone = new Set(deleted);
    const previous = complete
      ? new Map(
          this.db
            .prepare('SELECT * FROM sessions WHERE device=? AND backend=?')
            .all(device, backend)
            .map((r) => [r.id, r]),
        )
      : null;
    const lookup = complete
      ? null
      : this.db.prepare('SELECT * FROM sessions WHERE device=? AND backend=? AND id=?');
    let wanted = incoming;
    if (complete && incoming.length > 1000) {
      const pins = new Set(
        (this.prefs().pins || [])
          .filter((p) => p.device === device && p.backend === backend)
          .map((p) => p.session),
      );
      wanted = [...incoming]
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .filter((r, i) => {
          if (i < 1000 || pins.has(r.id) || isActive(sessionState(r))) return true;
          const old = previous.get(r.id);
          return old && (isActive(old.state) || old.finishedAt > old.viewedAt);
        });
    }
    const changes = [];
    for (const r of wanted) {
      if (gone.has(r.id)) continue;
      const old = complete ? previous.get(r.id) : lookup.get(device, backend, r.id),
        flags = JSON.stringify(r.status.activeFlags || []),
        state = sessionState(r),
        inbox = inboxFields(r, state, old, now);
      const changed =
        !old ||
        ['title', 'updatedAt', 'model', 'effort', 'attention', 'execution'].some(
          (k) => (old[k] ?? null) !== (r[k] ?? null),
        ) ||
        old.preview !== (r.preview || '') ||
        old.cwd !== (r.cwd || '') ||
        (old.managed === null ? null : !!old.managed) !== (r.managed ?? null) ||
        !!old.archived !== !!r.archived ||
        old.status !== r.status.type ||
        old.flags !== flags ||
        !!old.derived !== !!r.status.derived ||
        old.state !== state ||
        old.inbox !== inbox;
      if (changed) changes.push({ r, old, flags, state, inbox });
    }
    if (complete) {
      const ids = new Set(wanted.map((r) => r.id));
      for (const id of previous.keys()) if (!ids.has(id)) gone.add(id);
    }
    if (!changes.length && !gone.size) return { rows, removed };
    // Reserve only the changed data, before opening the transaction.
    this.reserve(Buffer.byteLength(JSON.stringify(changes.map((c) => c.r))) + 4096);
    this.transaction(() => {
      const insert = this.db.prepare(
        'INSERT OR REPLACE INTO sessions(device,backend,id,title,preview,cwd,status,flags,updatedAt,model,effort,managed,attention,viewedAt,finishedAt,syncedAt,derived,state,execution,archived,inbox) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING *',
      );
      const restore = this.db.prepare(
        'DELETE FROM session_removals WHERE device=? AND backend=? AND id=?',
      );
      for (const { r, old, flags, state, inbox } of changes) {
        if (!old) restore.run(device, backend, r.id);
        const saved = insert.get(
          device,
          backend,
          r.id,
          r.title,
          r.preview || '',
          r.cwd || '',
          r.status.type,
          flags,
          r.updatedAt,
          r.model ?? null,
          r.effort ?? null,
          r.managed == null ? null : Number(r.managed),
          r.attention ?? null,
          // A session first seen by the hub starts out read.
          old?.viewedAt ?? now,
          old && isActive(old.state) && state === 'idle'
            ? nextFinish(old, now)
            : (old?.finishedAt ?? null),
          now,
          Number(!!r.status.derived),
          state,
          r.execution ?? null,
          Number(!!r.archived),
          inbox,
        );
        rows.push(this.row(saved));
      }
      if (!gone.size) return;
      const tombstone = this.db.prepare('INSERT OR REPLACE INTO session_removals VALUES(?,?,?,?)');
      const remove = this.db.prepare('DELETE FROM sessions WHERE device=? AND backend=? AND id=?');
      for (const id of gone) {
        remove.run(device, backend, id);
        tombstone.run(device, backend, id, now);
        removed.push({ device, backend, id });
      }
      this.db
        .prepare('DELETE FROM session_removals WHERE removedAt<?')
        .run(now - REMOVAL_RETENTION);
    });
    return { rows, removed };
  }
  // Marks finished turns as seen. Returns the rows whose unread state changed.
  completion(device, backend, id) {
    return (
      this.db
        .prepare('SELECT finishedAt FROM sessions WHERE device=? AND backend=? AND id=?')
        .get(device, backend, id)?.finishedAt ?? null
    );
  }
  viewed(device, backend, id, finishedAt) {
    const row = this.db
      .prepare(
        "SELECT * FROM sessions WHERE device=? AND backend=? AND id=? AND state='idle' AND finishedAt>viewedAt",
      )
      .get(device, backend, id);
    if (!row || (finishedAt !== undefined && row.finishedAt !== finishedAt)) return [];
    return this.markViewed([row]);
  }
  viewedAll() {
    return this.markViewed(
      this.db.prepare("SELECT * FROM sessions WHERE state='idle' AND finishedAt>viewedAt").all(),
    );
  }
  // A turn sent from the web finished: the session is unread even when the
  // index never saw it running (a short turn between two index pushes).
  turnFinished(device, backend, id, now = Date.now()) {
    const r = this.db
      .prepare('SELECT * FROM sessions WHERE device=? AND backend=? AND id=?')
      .get(device, backend, id);
    if (!r) return [];
    const finishedAt = nextFinish(r, now);
    this.db
      .prepare('UPDATE sessions SET finishedAt=?,syncedAt=? WHERE device=? AND backend=? AND id=?')
      .run(finishedAt, now, device, backend, id);
    return [this.row({ ...r, finishedAt })];
  }
  markViewed(target) {
    const now = Date.now();
    const update = this.db.prepare(
      'UPDATE sessions SET viewedAt=?,syncedAt=? WHERE device=? AND backend=? AND id=?',
    );
    for (const r of target) update.run(r.finishedAt, now, r.device, r.backend, r.id);
    return target.map((r) => this.row({ ...r, viewedAt: r.finishedAt }));
  }
  close() {
    this.db.close();
  }
}
