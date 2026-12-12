import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Storage } from '../storage.mjs';
test('storage quota evicts refetchable caches while retaining queued and uncertain work across restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sessions-quota-'));
  let s = new Storage(dir, 440000);
  try {
    s.job({ id: 'pending', device: 'd', backend: 'c', method: 'send', args: { text: 'do work' } });
    s.job({
      id: 'ambiguous',
      device: 'd',
      backend: 'c',
      method: 'send',
      args: { text: 'check before repeating' },
    });
    s.update('ambiguous', 'sending');
    for (let i = 0; i < 50; i++) s.put('cache' + i, { text: 'x'.repeat(15000) });
    assert.ok(s.size() <= 440000);
    assert.equal(s.jobs().length, 2);
    assert.equal(s.get('cache0'), null);
    assert.ok(s.get('cache49'));
    s.close();
    s = new Storage(dir, 440000);
    assert.equal(s.jobs().find((j) => j.id === 'ambiguous').state, 'uncertain');
    assert.throws(() => s.put('too-big', 'x'.repeat(500000)), { code: 'storageLimit' });
    assert.equal(s.jobs().find((j) => j.id === 'pending').state, 'queued');
    for (let i = 0; i < 40; i++) {
      s.job({
        id: 'finished' + i,
        device: 'd',
        backend: 'c',
        method: 'send',
        args: { text: 'x'.repeat(2000) },
      });
      s.update('finished' + i, 'done', { ok: true });
      s.deviceTask('d', { id: 'finished' + i, state: 'completed', updated: Date.now() });
    }
    assert.equal(s.jobs().find((j) => j.id === 'pending').state, 'queued');
    assert.ok(s.size() <= 440000);
  } finally {
    s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('task retention keeps recent 500 terminals and every task needing attention', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-retention-')),
    s = new Storage(dir),
    now = Date.now();
  try {
    const insert = s.db.prepare(
      'INSERT INTO jobs(id,device,backend,session,method,args,state,result,created,updated,device_state) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    );
    s.db.exec('BEGIN');
    for (let i = 0; i < 5000; i++)
      insert.run(
        'ended-' + i,
        'd',
        'b',
        's',
        'send',
        '{}',
        'done',
        'null',
        now - 9 * 86400000 + i,
        now - 8 * 86400000 + i,
        'completed',
      );
    for (const [id, state, deviceState] of [
      ['queued', 'queued', null],
      ['sending', 'sending', null],
      ['uncertain', 'uncertain', null],
      ['error', 'error', null],
      ['started', 'done', 'started'],
      ['device-error', 'done', 'error'],
    ])
      insert.run(id, 'd', 'b', 's', 'send', '{}', state, 'null', 0, 0, deviceState);
    s.db.exec('COMMIT');
    s.db.exec('UPDATE jobs SET synced=42');
    const overflow = s.jobPage({ since: 42 });
    assert.equal(overflow.reset, true);
    assert.ok(overflow.rows.some((r) => r.id === 'queued'));
    assert.equal(s.jobs().length, 206);
    assert.equal(s.jobs({ active: true }).length, 6);
    assert.equal(s.pruneJobs(now), 4500);
    assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n, 506);
    for (const id of ['queued', 'sending', 'uncertain', 'error', 'started', 'device-error'])
      assert.ok(s.findJob(id));
    // Device completion time, rather than old relay acceptance, controls retention.
    s.db.prepare("UPDATE jobs SET device_updated=? WHERE id='ended-4500'").run(now);
    assert.equal(s.pruneJobs(now), 0);
  } finally {
    s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('schema migration keeps rows, derives state and resets noisy unread markers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sessions-migrate-'));
  let s = new Storage(dir);
  try {
    // Recreate a version 0 database: seconds-based viewedAt and no state column.
    s.db.exec(
      'DROP TABLE sessions; DROP TABLE session_removals; ALTER TABLE jobs DROP COLUMN synced; PRAGMA user_version=0',
    );
    s.db.exec(`CREATE TABLE sessions(
      device TEXT,backend TEXT,id TEXT,title TEXT,preview TEXT,cwd TEXT,status TEXT,flags TEXT,
      updatedAt REAL,model TEXT,effort TEXT,managed INTEGER,attention TEXT,viewedAt REAL,
      finishedAt REAL,syncedAt INTEGER,derived INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(device,backend,id))`);
    const insert = s.db.prepare(
      'INSERT INTO sessions(device,backend,id,title,status,flags,updatedAt,viewedAt,finishedAt) VALUES(?,?,?,?,?,?,?,?,?)',
    );
    const now = Date.now();
    insert.run('d', 'b', 'touched', 'T', 'notLoaded', '[]', 2000, 1000, null);
    insert.run('d', 'b', 'finished', 'F', 'idle', '[]', now / 1000, now / 1000 - 600, now);
    insert.run('d', 'b', 'stale', 'S', 'idle', '[]', 1, 1, now - 2 * 86400000);
    insert.run('d', 'b', 'asking', 'A', 'active', '["waitingOnUserInput"]', 3, 3, null);
    s.close();
    s = new Storage(dir);
    const rows = Object.fromEntries(s.sessions().map((r) => [r.id, r]));
    assert.equal(rows.touched.unread, false);
    assert.equal(rows.finished.unread, true);
    assert.equal(rows.stale.unread, false);
    assert.equal(rows.asking.state, 'input');
    assert.equal(s.db.prepare('PRAGMA user_version').get().user_version, 5);
    assert.equal(s.viewedAll().length, 1);
    assert.equal(s.sessions().filter((r) => r.unread).length, 0);
  } finally {
    s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('device metadata survives v4 migration and exceeds the old combined preference limit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'devices-'));
  let s = new Storage(dir);
  try {
    s.pref('deviceRegistry', { first: { name: 'Original' } });
    s.db.exec('DROP TABLE device_registry; PRAGMA user_version=4');
    s.close();
    s = new Storage(dir);
    assert.equal(s.prefs().deviceRegistry, undefined);
    for (let i = 1; i <= 6; i++) s.rememberDevice(String(i), { name: 'x'.repeat(2000) });
    s.close();
    s = new Storage(dir);
    assert.equal(s.deviceRegistry().size, 7);
    assert.equal(s.deviceRegistry().get('first').name, 'Original');
  } finally {
    s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a complete index retains older approvals, pins and unread results beyond the history limit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'large-index-')),
    s = new Storage(dir);
  try {
    const rows = Array.from({ length: 1004 }, (_, i) => ({
      id: String(i),
      updatedAt: i,
      title: 'Title',
      status: { type: 'idle' },
    }));
    rows[0].attention = 'approval';
    s.pref('pins', [{ device: 'd', backend: 'b', session: '1' }]);
    s.saveSessions('d', 'b', [rows[2]]);
    s.turnFinished('d', 'b', '2');
    s.saveSessions('d', 'b', rows, true);
    const index = new Map(s.sessions().map((r) => [r.id, r]));
    assert.equal(index.get('0').state, 'approval');
    assert.ok(index.has('1'));
    assert.equal(index.get('2').unread, true);
    assert.equal(index.has('3'), false);
  } finally {
    s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('device batches are atomic, skip replays and accept same-time corrections without duplicating unread results', () => {
  const dir = mkdtempSync(join(tmpdir(), 'task-batch-')),
    s = new Storage(dir);
  const writes = () => s.db.prepare('SELECT total_changes() AS n').get().n;
  try {
    for (const id of ['one', 'two']) {
      s.job({ id, device: 'd', backend: 'b', session: 's', method: 'send', args: {} });
      s.update(id, 'uncertain');
    }
    s.saveSessions('d', 'b', [
      { id: 's', title: 'session', status: { type: 'idle' }, updatedAt: 1 },
    ]);
    const entries = ['one', 'two'].map((id) => ({
      id,
      state: 'completed',
      turnId: 't',
      updated: 10,
    }));
    s.db.exec(
      "CREATE TRIGGER fail_update BEFORE UPDATE ON jobs WHEN new.id='two' BEGIN SELECT RAISE(ABORT,'blocked'); END",
    );
    assert.throws(() => s.deviceTasks('d', entries), /blocked/);
    assert.equal(s.findJob('one').device_state, null);
    assert.equal(s.completion('d', 'b', 's'), null);
    s.db.exec('DROP TRIGGER fail_update');
    const first = s.deviceTasks('d', entries);
    assert.equal(first.jobs.length, 2);
    assert.equal(first.rows.length, 1);
    assert.equal(first.rows[0].unread, true);
    const seen = first.rows[0].finishedAt;
    s.viewed('d', 'b', 's', seen);
    const before = writes();
    assert.deepEqual(s.deviceTasks('d', entries), { jobs: [], rows: [] });
    assert.equal(s.deviceTask('x', { ...entries[0], updated: 11 }), false);
    assert.equal(s.deviceTask('d', { ...entries[0], updated: 9, state: 'started' }), false);
    assert.equal(writes(), before);
    assert.equal(s.deviceTask('d', { ...entries[0], turnId: 'real' }), true);
    assert.equal(s.completion('d', 'b', 's'), seen);
    assert.equal(s.sessions()[0].unread, false);
    const failure = {
      ...entries[1],
      state: 'failed',
      error: 'failed',
      code: 'turnLost',
      params: { detail: 'a' },
    };
    assert.ok(s.deviceTask('d', failure));
    assert.equal(s.deviceTask('d', failure), false);
    assert.ok(s.deviceTask('d', { ...failure, params: { detail: 'b' } }));
    assert.equal(s.findJob('two').device_error.params.detail, 'b');
    assert.equal(s.deviceTask('d', { ...entries[1], state: 'failed' }), true);
    assert.equal(s.findJob('two').device_error, null);
    const receipts = entries.map(({ id }) => ({ id, result: { queued: true } }));
    assert.equal(s.recoverReceipts('x', receipts).length, 0);
    assert.equal(s.recoverReceipts('d', receipts).length, 2);
    assert.equal(s.recoverReceipts('d', receipts).length, 0);
    assert.equal(s.findJob('one').state, 'done');
  } finally {
    s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cache byte counts track replacement, removal and restart without writing on each hit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cache-count-'));
  let s = new Storage(dir);
  const key = JSON.stringify(['d', 'b', 'live', { session: 's' }]);
  const check = () =>
    assert.equal(
      s.size(),
      statSync(s.file).size +
        readdirSync(s.cacheDir).reduce(
          (size, name) => size + statSync(join(s.cacheDir, name)).size,
          0,
        ),
    );
  try {
    s.put(key, { text: '会话'.repeat(100) });
    check();
    s.put(key, { text: 'updated' });
    check();
    s.close();
    s = new Storage(dir);
    check();
    const writes = () => s.db.prepare('SELECT total_changes() AS n').get().n;
    const before = writes();
    assert.equal(s.get(key).text, 'updated');
    assert.equal(writes(), before);
    s.eraseSessionCache('d', 'b', 's');
    check();
    assert.equal(s.get(key), null);
  } finally {
    s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
