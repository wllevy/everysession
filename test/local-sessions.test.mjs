import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, writeFileSync, rmSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LocalSessions,
  rolloutMarker,
  rolloutStatus,
  rolloutContext,
  coalesceFiles,
  sessionId,
} from '../local-sessions.mjs';
import { CodexBackend } from '../backends/codex.mjs';
import { trailingThrottle } from '../public/js/rate-limit.js';
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const line = (type) =>
  JSON.stringify({ type: 'event_msg', payload: { type, turn_id: 'turn' } }) + '\n';

test('Codex index, pushes and live reads keep the last real turn after settings are reapplied', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'codex-time-'));
  const id = '00000000-0000-4000-8000-000000000001';
  const file = join(root, 'rollout-test-' + id + '.jsonl');
  const event = (type, at, extra) =>
    JSON.stringify({
      timestamp: new Date(at * 1000),
      type: 'event_msg',
      payload: { type, ...extra },
    }) + '\n';
  const settings = Math.floor(Date.now() / 1000);
  const end = settings - 3 * 86400;
  const start = end - 12 * 3600;
  const thread = { id, status: { type: 'notLoaded' }, updatedAt: settings, recencyAt: start };
  const b = new CodexBackend(
    { id: 'codex' },
    {
      list: async () => [thread],
      snapshot: async () => ({ thread: { ...thread }, turns: [] }),
    },
  );
  t.after(() => {
    b.monitor?.close();
    rmSync(root, { recursive: true, force: true });
  });
  writeFileSync(
    file,
    event('task_started', start) +
      event('task_complete', end, { last_agent_message: 'x'.repeat(80000) }),
  );
  appendFileSync(file, event('thread_settings_applied', settings));
  b.monitor = new LocalSessions({ root, onChange() {} });
  assert.equal((await b.index()).rows[0].updatedAt, end);
  assert.equal((await b.liveSnapshot(id)).thread.updatedAt, end);
  appendFileSync(file, event('thread_settings_applied', settings + 1));
  assert.equal((await b.row(id)).updatedAt, end);
  // A connector restart much later must produce the same index.
  b.monitor.close();
  utimesSync(file, end + 7200, end + 7200);
  b.monitor = new LocalSessions({ root, onChange() {} });
  assert.equal((await b.row(id)).updatedAt, end);
  // Activity from another process can arrive ahead of the app-server's index.
  appendFileSync(file, event('task_started', settings));
  assert.equal((await b.row(id)).status.derived, true);
  appendFileSync(file, event('turn_aborted', settings + 3));
  const after = await b.row(id);
  assert.equal(after.updatedAt, settings + 3);
  assert.equal(after.status.type, 'notLoaded');
});

test('Codex selects the current rollout when several files share a thread ID', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'codex-multiple-'));
  const id = '00000000-0000-4000-8000-000000000001';
  const suffix = '00000000-0000-4000-8000-000000000002';
  const first = join(root, 'rollout-date-' + id + '.jsonl');
  const second = join(root, 'rollout-date-' + id + '_' + suffix + '.jsonl');
  assert.equal(sessionId(second), id);
  const now = Math.floor(Date.now() / 1000);
  for (const [path, at] of [
    [first, now - 900],
    [second, now - 60],
  ]) {
    writeFileSync(
      path,
      JSON.stringify({
        timestamp: new Date(at * 1000),
        type: 'event_msg',
        payload: { type: 'task_complete' },
      }) + '\n',
    );
    utimesSync(path, now, now);
  }
  const monitor = new LocalSessions({ root, onChange() {} });
  t.after(() => {
    monitor.close();
    rmSync(root, { recursive: true, force: true });
  });
  const thread = { id, recencyAt: now - 1000, updatedAt: now };
  // Both files have identical size and mtime, but different activity.
  assert.equal(monitor.decorate({ ...thread, path: first }).updatedAt, now - 900);
  assert.equal(monitor.decorate({ ...thread, path: second }).updatedAt, now - 60);
  monitor.remember(first);
  assert.equal(monitor.decorate({ ...thread, path: second }).updatedAt, now - 60);
});

test('Codex settings cannot revive an old unfinished turn, even on a freshly touched rollout', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'codex-stale-'));
  const id = '00000000-0000-4000-8000-000000000002';
  const file = join(root, 'rollout-test-' + id + '.jsonl');
  const now = Math.floor(Date.now() / 1000);
  const old = now - 3600;
  writeFileSync(
    file,
    JSON.stringify({
      timestamp: new Date(old * 1000),
      type: 'event_msg',
      payload: { type: 'task_started' },
    }) +
      '\n' +
      line('thread_settings_applied'),
  );
  const monitor = new LocalSessions({ root, onChange() {} });
  t.after(() => {
    monitor.close();
    rmSync(root, { recursive: true, force: true });
  });
  const stale = monitor.decorate({ id, updatedAt: now, status: { type: 'notLoaded' } });
  assert.equal(stale.status.type, 'notLoaded');
  assert.equal(stale.updatedAt, old);
  assert.equal(monitor.decorate({ id: 'missing', recencyAt: old, updatedAt: now }).updatedAt, old);
  assert.equal(monitor.decorate({ id: 'missing', updatedAt: old }).updatedAt, old);
});
test('rollout tails distinguish start, completion, abort, stale files and authoritative daemon activity', () => {
  const status = { type: 'notLoaded' },
    now = Date.now();
  const running = rolloutMarker('partial line\n' + line('task_started'));
  assert.equal(rolloutStatus(status, running, now, now).derived, true);
  assert.equal(rolloutStatus(status, running, now - 31 * 60000, now).type, 'notLoaded');
  for (const end of ['task_complete', 'turn_aborted'])
    assert.equal(rolloutStatus(status, rolloutMarker(line(end), running), now).type, 'notLoaded');
  assert.equal(rolloutMarker('partial update', running), running);
  const active = { type: 'active', activeFlags: ['waitingOnUserInput'] };
  assert.equal(rolloutStatus(active, { running: false }, now), active);
  assert.equal(
    sessionId('C:\\sessions\\rollout-date-00000000-0000-4000-8000-000000000001.jsonl'),
    '00000000-0000-4000-8000-000000000001',
  );
  assert.equal(
    sessionId('00000000-0000-4000-8000-000000000001.jsonl', 'claude'),
    '00000000-0000-4000-8000-000000000001',
  );
});
test('file bursts settle after quiet time and continuous writes flush within max delay', async () => {
  const events = [],
    start = Date.now(),
    queue = coalesceFiles((id) => events.push({ id, at: Date.now() }));
  try {
    queue('quiet');
    await delay(200);
    queue('quiet');
    await delay(350);
    assert.equal(events.length, 0);
    await delay(220);
    assert.equal(events[0].id, 'quiet');
    assert.ok(events[0].at - start >= 650);
    const continuous = Date.now();
    const timer = setInterval(() => queue('busy'), 150);
    queue('busy');
    await delay(2150);
    clearInterval(timer);
    assert.ok(events.some((e) => e.id === 'busy' && e.at - continuous <= 2100));
    await delay(550);
    assert.equal(events.at(-1).id, 'busy');
  } finally {
    queue.close();
  }
});
test('browser live reads are throttled and the final session event is retained', async () => {
  const calls = [],
    read = trailingThrottle((v) => calls.push({ v, at: Date.now() }), 40);
  try {
    read(1);
    await delay(10);
    read(2);
    read(3);
    await delay(45);
    read(4);
    await delay(55);
    assert.equal(calls[0].v, 1);
    assert.equal(calls.at(-1).v, 4);
    for (let i = 1; i < calls.length; i++) assert.ok(calls[i].at - calls[i - 1].at >= 35);
  } finally {
    read.cancel();
  }
});

test('rollout context comes from the latest token count, across large lines and compactions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rollout-context-')),
    file = join(dir, 'rollout.jsonl');
  const count = (used) =>
    JSON.stringify({
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: { last_token_usage: { total_tokens: used }, model_context_window: 258400 },
      },
    });
  const big = JSON.stringify({ type: 'response_item', payload: { text: 'x'.repeat(600000) } });
  const rateOnly = JSON.stringify({
    type: 'event_msg',
    payload: { type: 'token_count', info: null },
  });
  const read = (lines) => {
    writeFileSync(file, lines.join('\n') + '\n');
    return rolloutContext(file, statSync(file).size);
  };
  try {
    assert.equal(read([big]), null);
    assert.deepEqual(read([count(1000), big, count(226356), big, rateOnly]), {
      used: 226356,
      window: 258400,
    });
    assert.deepEqual(read([count(226356), JSON.stringify({ type: 'compacted', payload: {} })]), {
      used: null,
      compacted: true,
    });
    assert.equal(read([count(5), JSON.stringify({ type: 'compacted' }), count(9000)]).used, 9000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
