import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  rolloutMarker,
  rolloutStatus,
  rolloutContext,
  coalesceFiles,
  sessionId,
} from '../local-sessions.mjs';
import { trailingThrottle } from '../public/js/rate-limit.js';
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const line = (type) =>
  JSON.stringify({ type: 'event_msg', payload: { type, turn_id: 'turn' } }) + '\n';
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
