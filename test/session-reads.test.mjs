import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { createSessions } from '../hub/sessions.mjs';
import { cacheModels } from '../backends/transport.mjs';
import { findBelow } from '../backends/base.mjs';
import { reviewItems, remainingReview, decisionChanged } from '../public/js/inbox.js';
import { parseRoute, routeTo, targetKey } from '../public/js/router.js';
import { sessionFilter } from '../public/js/selectors.js';
import { readSidebarPreferences } from '../public/js/sidebar-preferences.js';
import { prependHistory, keepAgedTurns } from '../public/js/timeline.js';

test('slow live and history reads show saved conversations, share one RPC, and push fresh results', async () => {
  const cache = new Map(),
    pending = new Map(),
    events = [],
    calls = [];
  const args = { session: 's' };
  const snapshot = (text) => ({
    thread: { id: 's', status: { type: 'idle' } },
    turns: [{ id: 't', status: 'completed', items: [{ id: 'a', type: 'agentMessage', text }] }],
  });
  for (const method of ['live', 'history'])
    cache.set(JSON.stringify(['d', 'b', method, args]), { data: snapshot('saved'), syncedAt: 1 });
  const sessions = createSessions({
    store: {
      get: (key) => cache.get(key),
      put: (key, value) => cache.set(key, value),
      saveSessions: () => ({ rows: [], removed: [] }),
    },
    devices: {
      peers: new Map(),
      rpc(_device, _backend, method) {
        calls.push(method);
        return new Promise((resolve) => pending.set(method, resolve));
      },
    },
    emit: (type, value) => events.push({ type, value }),
  });
  try {
    const results = await Promise.all([
      sessions.read('d', 'b', 'live', args),
      sessions.read('d', 'b', 'live', args),
      sessions.read('d', 'b', 'history', args),
    ]);
    assert.deepEqual(calls, ['live', 'history']);
    assert.ok(results.every((r) => r.cached && r.data.turns[0].items[0].text === 'saved'));
    pending.get('live')(snapshot('fresh live'));
    pending.get('history')({ turns: snapshot('fresh history').turns, nextCursor: 'older' });
    await new Promise(setImmediate);
    assert.equal(events.length, 2);
    assert.ok(events.every((e) => e.type === 'read' && !e.value.value.cached));
    assert.equal(
      events.find((e) => e.value.method === 'live').value.value.data.thread.state,
      'idle',
    );
    assert.equal(
      events.find((e) => e.value.method === 'history').value.value.data.nextCursor,
      'older',
    );
  } finally {
    sessions.close();
  }
});

function browserStore() {
  let answer;
  const context = {
    parseRoute,
    routeTo,
    reviewItems,
    remainingReview,
    decisionChanged,
    targetKey,
    sessionFilter,
    readSidebarPreferences,
    prependHistory,
    keepAgedTurns,
    api: () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
    localStorage: { getItem: () => null, removeItem() {}, setItem() {} },
    location: {
      hash: '#/',
      replace(hash) {
        this.hash = hash;
      },
    },
    window: { addEventListener() {} },
    document: { hidden: true },
    setTimeout,
    clearTimeout,
    console,
  };
  vm.createContext(context);
  const source = readFileSync(new URL('../public/js/store.js', import.meta.url), 'utf8')
    .replace(/^import[\s\S]*?;\r?\n/gm, '')
    .replace(/^export /gm, '');
  vm.runInContext(
    source +
      '\nglobalThis.store = { getState,setState,syncIndex,mergeIndex,markViewed,loadLive,loadHistory,receiveRead,flushIndex,startReview,advanceReview,respond };',
    context,
  );
  return { context, store: context.store, answer: (value) => answer(value) };
}

test('an old index response cannot undo a pushed approval or deletion and only fresh results count as seen', async () => {
  const { store, answer, context } = browserStore();
  const route = { device: 'd', backend: 'b', session: 'a' },
    row = { ...route, id: 'a', state: 'idle' },
    other = { device: 'd', backend: 'b', id: 'b' };
  const sync = store.syncIndex(true);
  store.mergeIndex({ rows: [{ ...row, state: 'approval' }], removed: [other] });
  answer({ rows: [row, other], serverTime: 1 });
  await sync;
  store.flushIndex();
  assert.equal(store.getState().rows.length, 1);
  assert.equal(store.getState().rows[0].state, 'approval');
  const acknowledgements = [];
  context.document.hidden = false;
  context.api = async (path, body) => acknowledgements.push([path, body.finishedAt]);
  store.setState({ route, rows: [{ ...row, unread: true, finishedAt: 2 }] });
  for (const [cached, finishedAt] of [
    [true, 2],
    [false, 1],
    [false, 2],
  ]) {
    store.receiveRead({
      ...route,
      method: 'live',
      args: { session: 'a' },
      value: { cached, finishedAt, syncedAt: 10, data: { thread: row, turns: [] } },
    });
    await store.markViewed(route);
    assert.equal(acknowledgements.length, !cached && finishedAt === 2 ? 1 : 0);
  }
  assert.deepEqual(acknowledgements, [['viewed', 2]]);
});

test('fresh read events replace cached history and cannot be overwritten by older HTTP responses', async () => {
  const { store, answer } = browserStore(),
    target = { device: 'd', backend: 'b', session: 's' };
  const live = store.loadLive(target);
  const value = (text, syncedAt) => ({
    data: { thread: {}, turns: [{ id: text }] },
    syncedAt,
    cached: false,
  });
  store.receiveRead({
    ...target,
    method: 'live',
    args: { session: 's' },
    value: value('fresh', 20),
  });
  answer(value('old', 10));
  await live;
  assert.equal(store.getState().views[targetKey(target)].live.turns[0].id, 'fresh');
  const history = store.loadHistory(target);
  answer({ data: { turns: [{ id: 'saved' }], nextCursor: 'older' }, syncedAt: 10, cached: true });
  await history;
  store.receiveRead({
    ...target,
    method: 'history',
    args: { session: 's', limit: 10 },
    value: {
      data: { turns: [{ id: 'fresh history' }], nextCursor: 'older' },
      syncedAt: 20,
      cached: false,
    },
  });
  assert.equal(store.getState().views[targetKey(target)].history[0].id, 'fresh history');
  const more = store.loadHistory(target, true);
  answer({
    data: { turns: [{ id: 'older history' }], nextCursor: null },
    syncedAt: 30,
    cached: false,
  });
  await more;
  store.receiveRead({
    ...target,
    method: 'history',
    args: { session: 's', limit: 10 },
    value: { data: { turns: [{ id: 'outdated page' }] }, syncedAt: 40, cached: false },
  });
  assert.equal(store.getState().views[targetKey(target)].history.length, 2);
  assert.ok(
    store.getState().views[targetKey(target)].history.every((t) => t.id !== 'outdated page'),
  );
});

test('the model list is kept and refreshed behind the last copy', async () => {
  let calls = 0,
    fail = false;
  const client = {
    async models() {
      calls++;
      if (fail) throw Error('model/list 超时，调用结果未知');
      return ['m' + calls];
    },
  };
  cacheModels(client, 50);
  assert.deepEqual(await client.models('a'), ['m1']);
  assert.deepEqual(await client.models('b'), ['m1']);
  assert.equal(calls, 1);
  await new Promise((r) => setTimeout(r, 60));
  fail = true;
  // A stale copy answers at once; a failed refresh keeps it.
  assert.deepEqual(await client.models('a'), ['m1']);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(calls, 2);
  fail = false;
  await client.models('a');
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(await client.models('a'), ['m3']);
});

test('turns that leave the live window stay on screen through history', () => {
  const t = (id, status = 'completed') => ({ id, status, items: [] });
  // Opened with one turn; three more ran while the page stayed open.
  let history = [t('a')],
    live = [t('a')];
  for (const next of [
    [t('b', 'inProgress'), t('a')],
    [t('b'), t('a')],
    [t('c'), t('b')],
    [t('d'), t('c')],
  ]) {
    const kept = keepAgedTurns(history, live, next);
    assert.equal(kept.gap, false);
    history = kept.history;
    live = next;
  }
  assert.deepEqual(
    history.map((x) => x.id),
    ['b', 'a'],
  );
  // A newer copy replaces the one history held.
  assert.equal(
    keepAgedTurns([t('a', 'inProgress')], [t('b'), t('a')], [t('c'), t('b')]).history[0].status,
    'completed',
  );
  // Two reads with nothing in common: turns may be missing in between.
  assert.equal(keepAgedTurns(history, [t('d'), t('c')], [t('f'), t('e')]).gap, true);
});

test('a relative path written from a subdirectory finds the nearest file below the session', async () => {
  const root = mkdtempSync(join(tmpdir(), 'find-below-'));
  const file = (path) => {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), '');
  };
  try {
    file('source/WAMs/continuous_control/bonded_learning/control.py');
    file('source/WAMs/archive/old/bonded_learning/control.py');
    file('a/configs/x.json');
    file('b/configs/x.json');
    file('node_modules/pkg/lib/y.js');
    assert.deepEqual(await findBelow(root, 'bonded_learning/control.py'), [
      join(root, 'source/WAMs/continuous_control/bonded_learning/control.py'),
    ]);
    assert.equal((await findBelow(root, './configs/x.json')).length, 2);
    assert.deepEqual(await findBelow(root, 'lib/y.js'), []);
    assert.deepEqual(await findBelow(root, '../configs/x.json'), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Hub refresh preserves pushes and a deleted live read cannot repopulate the cache', async () => {
  const pending = new Map(),
    snapshots = [];
  const sessions = createSessions({
    devices: {
      peers: new Map([['d', {}]]),
      rpc: (_d, _b, method) => new Promise((resolve) => pending.set(method, resolve)),
    },
    store: {
      get: () => null,
      eraseSessionCache() {},
      saveSessions(_d, _b, rows) {
        snapshots.push(rows);
        return { rows: [], removed: [] };
      },
    },
    emit() {},
  });
  try {
    const old = { id: 'a', status: { type: 'idle' } },
      approval = { ...old, attention: 'approval' };
    const refresh = sessions.refresh('d', 'b');
    sessions.push('d', 'b', [approval, { ...old, id: 'new' }]);
    const live = sessions.read('d', 'b', 'live', { session: 'removed' });
    sessions.push('d', 'b', [], ['removed']);
    pending.get('index')({ complete: true, rows: [old, { ...old, id: 'removed' }] });
    pending.get('live')({ thread: { ...old, id: 'removed' }, turns: [] });
    await assert.rejects(live, { code: 'sessionDeleted' });
    await refresh;
    assert.deepEqual(snapshots.at(-1), [approval, { ...old, id: 'new' }]);
  } finally {
    sessions.close();
  }
});

test('monitor pushes combine only idle rows and never delay interactive changes', async () => {
  const writes = [];
  const sessions = createSessions({
    store: {
      canBatchSession: (_d, _b, row) => row.state === 'idle',
      saveSessions: (_d, _b, rows, _complete, removed) => {
        writes.push({ rows, removed });
        return { rows: [], removed: [] };
      },
      eraseSessionCache() {},
    },
    devices: { peers: new Map() },
    emit() {},
  });
  try {
    const push = (id, state = 'idle', version = 1) =>
      sessions.push('d', 'b', [{ id, state, version }], [], true);
    for (let i = 0; i < 20; i++) push(String(i));
    push('0', 'idle', 2);
    assert.equal(writes.length, 0);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(writes.length, 1);
    assert.equal(writes[0].rows.length, 20);
    assert.equal(writes[0].rows[0].version, 2);
    push('a');
    push('a', 'approval');
    assert.equal(writes.at(-1).rows[0].state, 'approval');
    push('b');
    sessions.push('d', 'b', [], ['b'], true);
    assert.deepEqual(writes.at(-1).removed, ['b']);
    push('c');
  } finally {
    sessions.close();
  }
  assert.equal(writes.at(-1).rows[0].id, 'c');
});

test('fast reads skip disk fallback and a shared offline result loads the cache once', async () => {
  let reads = 0,
    offline = false;
  const sessions = createSessions({
    store: {
      get() {
        reads++;
        return { data: { turns: [] } };
      },
      put() {},
    },
    devices: {
      peers: new Map(),
      async rpc() {
        if (offline) throw Error('offline');
        return { turns: [] };
      },
    },
    emit() {},
  });
  try {
    const read = () => sessions.read('d', 'b', 'history', { session: 's' });
    assert.equal((await read()).cached, false);
    assert.equal(reads, 0);
    offline = true;
    const results = await Promise.all([read(), read()]);
    assert.ok(results.every((r) => r.cached));
    assert.equal(reads, 1);
  } finally {
    sessions.close();
  }
});

test('review advances only after acknowledgement, skips a lost device and returns to the original session', async () => {
  const { store, context } = browserStore();
  const origin = { device: 'a', backend: 'b', session: 'original' };
  const devices = ['a', 'b', 'c'].map((id) => ({
    id,
    online: true,
    backends: [{ id: 'b', respond: true }],
  }));
  const rows = devices.map((d, i) => ({
    device: d.id,
    backend: 'b',
    id: 'same',
    state: 'approval',
    waitingSince: i + 1,
    decision: { id: 'request' },
  }));
  store.setState({ route: origin, devices, rows });
  store.startReview();
  const first = parseRoute(context.location.hash);
  assert.equal(first.device, 'a');
  const pending = { id: 'request' };
  const key = targetKey(first);
  const live = { pendingAction: pending };
  context.t = (key) => key;
  store.setState({ route: first, views: { [key]: { live, cached: true } } });
  await assert.rejects(store.respond(first, pending, 'accept', 'cached'), /verifySession/);
  store.setState({ views: { [key]: { live } } });
  rows[0].decision = { id: 'another' };
  await assert.rejects(store.respond(first, pending, 'accept', 'stale'), /verifySession/);
  rows[0].decision = { id: 'request' };
  context.api = async () => {
    throw Error('device disconnected');
  };
  await assert.rejects(store.respond(first, pending, 'decline', 'one'), /disconnected/);
  assert.deepEqual(parseRoute(context.location.hash), first);
  assert.equal(store.getState().responding[key], undefined);
  const submitted = Promise.withResolvers();
  context.api = async (path, body) => {
    if (path === 'action') return submitted.promise;
    if (path === 'read')
      return { data: { thread: { state: 'idle' }, turns: [] }, cached: false, syncedAt: 1 };
    return { rows, serverTime: 2 };
  };
  context.crypto = { randomUUID: () => 'toast' };
  context.setTimeout = (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref();
    return timer;
  };
  const response = store.respond(first, pending, 'accept', 'two');
  assert.deepEqual(parseRoute(context.location.hash), first);
  assert.equal(store.getState().responding[key], true);
  await assert.rejects(store.respond(first, pending, 'decline', 'duplicate'), /stillProcessing/);
  devices[1].online = false;
  store.setState({ tasks: [{ id: 'two', hubState: 'done' }] });
  submitted.resolve({});
  await response;
  assert.equal(store.getState().responding[key], undefined);
  await assert.rejects(store.respond(first, pending, 'accept', 'old'), /verifySession/);
  const last = parseRoute(context.location.hash);
  assert.equal(last.device, 'c');
  store.setState({ route: last });
  store.advanceReview();
  assert.deepEqual(parseRoute(context.location.hash), origin);
  assert.equal(store.getState().review, null);
  store.flushIndex();
});
