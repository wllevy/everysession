import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { createSessions } from '../hub/sessions.mjs';
import { cacheModels } from '../backends/transport.mjs';
import { findBelow } from '../backends/base.mjs';
import { parseRoute, targetKey } from '../public/js/router.js';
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

test('fresh read events replace cached history and cannot be overwritten by older HTTP responses', async () => {
  let answer;
  const context = {
    parseRoute,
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
    location: { hash: '#/' },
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
    source + '\nglobalThis.store = { getState, loadLive, loadHistory, receiveRead };',
    context,
  );
  const store = context.store,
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
