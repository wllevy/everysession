import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as settle } from 'node:timers/promises';
import { SendQueue } from '../connector/send-queue.mjs';
import { Journal } from '../connector/journal.mjs';

const idle = { thread: { status: { type: 'idle' } }, turns: [] };
function fixture(t, overrides) {
  const dir = mkdtempSync(join(tmpdir(), 'send-queue-'));
  const journal = new Journal(dir, () => {});
  const sent = [];
  const backend = {
    id: 'b',
    decorate: (thread) => thread,
    snapshot: async () => idle,
    canSendWhileRunning: () => false,
    async send(_session, _text, id) {
      sent.push(id);
      return { id };
    },
    ...overrides,
  };
  const queue = new SendQueue(backend, journal, () => {});
  t.after(() => {
    queue.close();
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const add = (session, id = session) =>
    journal.add({ backend: 'b', method: 'send', id, args: { session, text: id } });
  return { queue, journal, sent, add };
}

test('withdrawal cannot overwrite a result or dismiss an uncertain send', (t) => {
  const { journal, add } = fixture(t);
  const message = add('thread');
  assert.throws(() => journal.cancel('b', message.id, 'other'), { code: 'recordNotFound' });
  for (const state of [
    'sending',
    'started',
    'completed',
    'failed',
    'interrupted',
    'error',
    'uncertain',
  ]) {
    message.state = state;
    assert.throws(() => journal.cancel('b', message.id, 'thread'));
    assert.equal(message.state, state);
  }
  // Removing a previously verified uncertain record in the UI still works.
  journal.cancel('b', message.id);
  assert.equal(message.state, 'cancelled');
});

test('a blocked read does not delay other sessions or allow a cancelled message to start', async (t) => {
  const slow = Promise.withResolvers();
  const { queue, journal, sent, add } = fixture(t, {
    snapshot: async (id) => (id === 'slow' ? slow.promise : idle),
  });
  const first = add('slow');
  add('fast');
  queue.tick();
  await settle();
  assert.deepEqual(sent, ['fast']);
  await queue.mutate('slow', () => journal.cancel('b', first.id));
  slow.resolve(idle);
  await settle();
  assert.deepEqual(sent, ['fast']);
  assert.equal(first.state, 'cancelled');
});

test('queued sessions share a bounded pool, and later sessions run as soon as a slot frees up', async (t) => {
  const requests = [];
  const { queue, add } = fixture(t, {
    snapshot(id) {
      const read = Promise.withResolvers();
      requests.push({ id, ...read });
      return read.promise;
    },
  });
  for (let i = 0; i < 6; i++) add(String(i));
  queue.tick();
  queue.tick();
  assert.equal(requests.length, 4);
  requests[2].resolve(idle);
  await settle();
  assert.equal(requests[4].id, '4');
  requests[3].resolve(idle);
  await settle();
  assert.equal(requests[5].id, '5');
  for (const r of requests) r.resolve(idle);
  await settle();
});

test('two folded inputs finish from one snapshot, then the first queued message starts', async (t) => {
  let reads = 0;
  const { queue, add, sent } = fixture(t, {
    async snapshot() {
      reads++;
      return { ...idle, turns: [{ id: 'one', status: 'completed', items: [{ id: 'two' }] }] };
    },
  });
  const first = add('s', 'one'),
    second = add('s', 'two');
  for (const r of [first, second]) Object.assign(r, { state: 'started', turnId: r.id });
  add('s', 'three');
  queue.tick();
  queue.tick();
  await settle();
  assert.equal(reads, 1);
  assert.equal(first.state, 'completed');
  assert.equal(second.state, 'completed');
  assert.equal(second.turnId, first.turnId);
  assert.equal(second.delivery, 'steered');
  assert.deepEqual(sent, ['three']);
});

test('the device distinguishes an interjection from a send waiting for a new turn', async (t) => {
  const { queue, add, journal } = fixture(t, {
    snapshot: async () => ({
      thread: { status: { type: 'active' } },
      turns: [{ id: 'host', status: 'inProgress' }],
    }),
    canSendWhileRunning: () => true,
    send: async () => ({ id: 'host' }),
  });
  const first = add('s', 'first'),
    next = add('s', 'next');
  next.args.execution = 'default';
  queue.tick();
  await settle();
  assert.equal(first.turnId, 'host');
  assert.equal(next.state, 'queued');
  assert.deepEqual(
    journal.entries().map((r) => r.delivery),
    ['steered', 'next-turn'],
  );
});

test('a fresh snapshot separates sends and stop waits for an in-flight submission', async (t) => {
  const sending = Promise.withResolvers(),
    events = [];
  const { queue, journal, add } = fixture(t, {
    async snapshot() {
      events.push('read');
      return idle;
    },
    async send(_session, _text, id) {
      events.push(id);
      if (id === 'two') await sending.promise;
      return { id };
    },
  });
  add('s', 'one');
  add('s', 'two');
  const third = add('s', 'three');
  queue.tick();
  await settle();
  const stop = queue.mutate('s', () => {
    events.push('stop');
    journal.cancelQueued('b', 's');
  });
  await settle();
  assert.deepEqual(events, ['read', 'one', 'read', 'two']);
  sending.resolve();
  await stop;
  await settle();
  assert.equal(third.state, 'cancelled');
  assert.deepEqual(events, ['read', 'one', 'read', 'two', 'stop']);
});

test('unreadable queued sessions report the cause, back off, and clear the warning when recovered', async (t) => {
  let reads = 0;
  const { queue, add, sent, journal } = fixture(t, {
    async snapshot() {
      if (++reads < 3) throw Error('Agent offline');
      return idle;
    },
  });
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const first = add('s');
  queue.tick();
  await settle();
  assert.equal(first.state, 'queued');
  assert.match(journal.entries()[0].error, /Agent offline/);
  t.mock.timers.tick(3000);
  queue.tick();
  await settle();
  assert.equal(reads, 1);
  t.mock.timers.tick(3000);
  queue.tick();
  await settle();
  assert.equal(reads, 2);
  t.mock.timers.tick(6000);
  queue.tick();
  await settle();
  assert.equal(reads, 2);
  t.mock.timers.tick(6000);
  queue.tick();
  await settle();
  assert.equal(first.error, undefined);
  assert.deepEqual(sent, ['s']);
});

test('a stop waiting for a write leaves messages that arrived after the stop queued', async (t) => {
  const { journal, add } = fixture(t, {});
  const before = add('s', 'before');
  journal.add({ id: 'stop', method: 'stop', backend: 'b', args: { session: 's' } });
  const after = add('s', 'after');
  journal.cancelQueued('b', 's', 'stop');
  assert.equal(before.state, 'cancelled');
  assert.equal(after.state, 'queued');
});

test('a task finishing as the journal trims old records still publishes its last update', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { journal } = fixture(t, {});
  const updates = [];
  journal.transmit = (m) => updates.push(...m.entries);
  journal.records = Array.from({ length: 301 }, (_, i) => ({
    id: String(i),
    backend: 'b',
    method: 'send',
    state: 'completed',
    args: { session: 'a' },
  }));
  journal.save();
  assert.equal(journal.records.length, 300);
  t.mock.timers.tick(30);
  assert.equal(updates.length, 301);
  assert.equal(updates[0].state, 'completed');
});
