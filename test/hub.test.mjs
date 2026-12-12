import { testPort } from './ports.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { createHub } from '../hub/app.mjs';
import { Storage } from '../storage.mjs';
import { ASSET_BASE } from '../public/js/release.js';
const wait = async (fn) => {
  for (let i = 0; i < 100; i++) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw Error('condition timeout');
};
test('persistent login, idempotent offline dispatch, device status reconciliation, file relay and cache fallback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-test-'));
  const config = {
    dataDir: dir,
    password: 'test',
    secureCookie: false,
    devices: { test: { name: 'Test', token: 'token' } },
  };
  let hub = createHub(config),
    socket,
    cookie;
  async function listen() {
    await new Promise((r) => hub.server.listen(testPort(import.meta.url), '127.0.0.1', r));
  }
  await listen();
  const api = async (path, data, raw = false) => {
    const res = await fetch(`http://127.0.0.1:${hub.server.address().port}${path}`, {
      headers: {
        ...(cookie ? { Cookie: cookie } : {}),
        ...(data ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(data ? { method: 'POST', body: JSON.stringify(data) } : {}),
    });
    if (raw) return res;
    return { status: res.status, ...(await res.json()) };
  };
  try {
    assert.equal((await api('/api/status')).status, 401);
    assert.equal((await api('/api/device-proxy?device=test')).status, 401);
    const login = await api('/api/login', { password: 'test' }, true);
    cookie = login.headers.get('set-cookie').split(';')[0];
    assert.match((await api('/api/device-proxy?device=test')).code, /^proxyDeviceOffline$/);
    const p = {
      id: 'same-id',
      device: 'test',
      backend: 'codex',
      session: 't',
      method: 'send',
      args: { text: 'hello' },
    };
    await api('/api/action', p);
    await api('/api/action', p);
    assert.equal(hub.store.jobs().length, 1);
    assert.equal((await api('/api/action', { ...p, args: { text: 'different' } })).status, 400);
    const stop = await api('/api/action', { ...p, id: 'stop-id', method: 'stop', args: {} });
    assert.match(stop.code, /^stopOffline$/);
    assert.equal(hub.store.findJob(p.id).state, 'removed');
    await api('/api/action', { ...p, id: 'online-id' });
    await api('/api/action', { ...p, id: 'second' });
    await hub.close();
    hub = createHub(config);
    await listen();
    assert.equal((await api('/api/status')).status, 200);
    const requests = [];
    socket = new WebSocket(`ws://127.0.0.1:${hub.server.address().port}/agent`, {
      headers: { 'X-Device-Id': 'test', Authorization: 'Bearer token' },
    });
    socket.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.type !== 'request') return;
      requests.push(m);
      let result;
      if (m.method === 'index')
        result = {
          complete: true,
          rows: [
            {
              id: 't',
              title: 'Test',
              preview: '',
              cwd: '/tmp',
              updatedAt: 1,
              status: { type: 'idle', activeFlags: [] },
            },
          ],
        };
      else if (m.method === 'live')
        result = {
          thread: { id: 't', cwd: '/tmp', updatedAt: 2, status: { type: 'idle' } },
          turns: [],
        };
      else if (m.method === 'readFile')
        result = { name: 'a.txt', data: Buffer.from('test bytes').toString('base64') };
      else if (m.method === 'writeFile') result = { path: '/tmp/a.txt', name: 'a.txt' };
      else if (m.method === 'proxy/status' || m.method === 'proxy/use')
        result = { active: m.args.id || 'office-relay', proxies: ['office-relay', 'backup-relay'] };
      else if (m.method === 'proxy/test') result = { results: [{ backend: 'codex', ms: 50 }] };
      else result = { queued: true };
      socket.send(JSON.stringify({ type: 'result', id: m.id, result }));
    });
    await new Promise((r) => socket.on('open', r));
    // A new message can arrive between the handshake and the device hello.
    await api('/api/action', { ...p, id: 'third' });
    assert.equal(hub.store.findJob('third').state, 'queued');
    socket.send(
      JSON.stringify({
        type: 'hello',
        protocol: 2,
        proxy: true,
        backends: [
          { id: 'codex', methods: ['index', 'live'] },
          { id: 'writer-local', methods: [] },
        ],
      }),
    );
    await wait(() => hub.store.findJob('third').state === 'done');
    assert.deepEqual(
      requests.filter((m) => m.method === 'send').map((m) => m.id),
      ['online-id', 'second', 'third'],
    );
    assert.equal((await api('/api/status')).devices[0].proxy, true);
    assert.equal((await api('/api/device-proxy?device=test')).active, 'office-relay');
    assert.equal(
      (await api('/api/device-proxy', { device: 'test', action: 'use', id: 'backup-relay' }))
        .active,
      'backup-relay',
    );
    assert.equal(
      (await api('/api/device-proxy', { device: 'test', action: 'test' })).results[0].ms,
      50,
    );
    assert.equal(
      (await api('/api/device-proxy', { device: 'test', action: 'tunnel' })).status,
      400,
    );
    assert.ok(
      requests.filter((r) => r.method.startsWith('proxy/')).every((r) => r.backend === null),
    );
    assert.equal(
      (
        await api('/api/device-proxy', {
          device: 'test',
          action: 'use',
          id: 'lab-relay',
          backend: 'writer-local',
        })
      ).active,
      'lab-relay',
    );
    assert.equal(requests.at(-1).args.backend, 'writer-local');
    assert.equal(
      (
        await api('/api/device-proxy', {
          device: 'test',
          action: 'use',
          id: 'lab-relay',
          backend: 'other',
        })
      ).status,
      400,
    );
    assert.equal(requests.filter((r) => r.method === 'send').length, 3);
    socket.send(
      JSON.stringify({
        type: 'tasks',
        entries: [{ id: 'online-id', state: 'completed', turnId: 'turn', updated: Date.now() }],
      }),
    );
    await wait(() => hub.store.findJob('online-id').device_state === 'completed');
    const live = await api('/api/read', {
      device: 'test',
      backend: 'codex',
      method: 'live',
      args: { session: 't' },
    });
    assert.equal(live.cached, false);
    const download = await api(
      '/api/download',
      { device: 'test', backend: 'codex', session: 't', path: 'a.txt' },
      true,
    );
    assert.equal(await download.text(), 'test bytes');
    assert.equal(
      (
        await api('/api/upload', {
          device: 'test',
          backend: 'codex',
          session: 't',
          name: 'a.txt',
          data: 'dA==',
        })
      ).path,
      '/tmp/a.txt',
    );
    socket.close();
    await wait(() => !hub.devices.peers.size);
    assert.equal(
      (
        await api('/api/read', {
          device: 'test',
          backend: 'codex',
          method: 'live',
          args: { session: 't' },
        })
      ).cached,
      true,
    );
    assert.ok((await api('/api/sessions')).rows.length);
    const staticRes = await api('/js/task-state.js', null, true);
    assert.equal(staticRes.status, 200);
    assert.ok(staticRes.headers.get('last-modified'));
    assert.equal(
      staticRes.headers.get('cache-control'),
      'private, no-cache, max-age=0, must-revalidate',
    );
    assert.equal(staticRes.headers.get('cloudflare-cdn-cache-control'), 'no-store');
    const html = await (await api('/', null, true)).text();
    assert.ok(html.includes('src="' + ASSET_BASE + '/js/main.js"'));
    assert.ok(!html.includes('__ASSET_BASE__'));
    const script = await api(ASSET_BASE + '/js/ui/Chrome.js', null, true);
    assert.equal(script.status, 200);
    assert.ok((await script.text()).includes('export function DeviceList'));
    const vendor = await api(ASSET_BASE + '/vendor/preact-htm.mjs', null, true);
    assert.equal(vendor.status, 200);
    assert.equal((await api('/assets/unknown/js/main.js', null, true)).status, 404);
    assert.equal((await api(ASSET_BASE + '/%2e%2e%2fhub.json', null, true)).status, 404);
    const traversal = await api('/%2e%2e%2fhub.json', null, true);
    assert.equal(traversal.status, 404);
    for (let i = 0; i < 12; i++)
      assert.equal((await api('/api/login', { password: 'wrong' })).status, 401);
    assert.equal((await api('/api/login', { password: 'wrong' })).status, 429);
  } finally {
    socket?.terminate();
    await hub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test('index complete refresh removes stale rows, tracks unread and compares preview and cwd', () => {
  const dir = mkdtempSync(join(tmpdir(), 'index-test-')),
    store = new Storage(dir);
  try {
    const row = {
      id: 'a',
      title: 'A',
      preview: 'first',
      cwd: '/a',
      updatedAt: 1,
      status: { type: 'idle', activeFlags: [] },
    };
    store.saveSessions('d', 'b', [row], true);
    assert.equal(store.sessions()[0].unread, false);
    // Activity seen elsewhere (CLI, desktop) without a finished turn is not unread.
    store.saveSessions('d', 'b', [{ ...row, updatedAt: 2, preview: 'touched' }], true);
    assert.equal(store.sessions()[0].unread, false);
    store.saveSessions(
      'd',
      'b',
      [{ ...row, updatedAt: 2, status: { type: 'active', activeFlags: [] } }],
      true,
    );
    assert.equal(store.sessions()[0].state, 'running');
    assert.equal(store.sessions()[0].unread, false);
    const beforeFinish = Date.now();
    store.saveSessions('d', 'b', [{ ...row, updatedAt: 3, cwd: '/new', preview: 'changed' }], true);
    let r = store.sessions()[0];
    assert.equal(r.state, 'idle');
    assert.equal(r.unread, true);
    assert.ok(r.finishedAt >= beforeFinish);
    assert.equal(r.cwd, '/new');
    const [again] = store.turnFinished('d', 'b', 'a', r.finishedAt);
    assert.ok(again.finishedAt > r.finishedAt);
    assert.deepEqual(store.viewed('d', 'b', 'a', r.finishedAt), []);
    assert.equal(store.viewed('d', 'b', 'a', again.finishedAt).length, 1);
    assert.equal(store.sessions()[0].unread, false);
    assert.equal(store.viewed('d', 'b', 'a').length, 0);
    const delta = store.sessionsSince(beforeFinish);
    assert.deepEqual(
      delta.rows.map((x) => x.id),
      ['a'],
    );
    const beforeRemoval = Date.now();
    assert.equal(store.saveSessions('d', 'b', [], true).removed.length, 1);
    assert.equal(store.sessions().length, 0);
    assert.deepEqual(store.sessionsSince(beforeRemoval).removed, [
      { device: 'd', backend: 'b', id: 'a' },
    ]);
    store.saveSessions('d', 'b', [row], true);
    assert.equal(store.sessionsSince(beforeRemoval).rows.length, 1);
    assert.deepEqual(store.sessionsSince(beforeRemoval).removed, []);
    // Clients older than the index epoch reload in full.
    assert.equal(store.sessionsSince(1), null);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pushed indexes preserve other sessions, duplicate viewed requests are silent and task responses are bounded', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-push-')),
    hub = createHub({
      dataDir: dir,
      password: 'test',
      secureCookie: false,
      devices: { test: { token: 'token', name: 'Test' } },
    });
  await new Promise((r) => hub.server.listen(testPort(import.meta.url), '127.0.0.1', r));
  const base = `http://127.0.0.1:${hub.server.address().port}`,
    abort = new AbortController();
  let socket;
  try {
    const login = await fetch(base + '/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'test' }),
      }),
      headers = { Cookie: login.headers.get('set-cookie').split(';')[0] };
    const row = {
      id: 'a',
      title: 'A',
      preview: '',
      cwd: '/tmp',
      updatedAt: 1,
      status: { type: 'idle', activeFlags: [] },
    };
    hub.store.saveSessions('test', 'codex', [row, { ...row, id: 'b' }], true);
    socket = new WebSocket(base.replace('http', 'ws') + '/agent', {
      headers: { 'X-Device-Id': 'test', Authorization: 'Bearer token' },
    });
    socket.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.type === 'request')
        socket.send(
          JSON.stringify({
            type: 'result',
            id: m.id,
            result: { complete: true, rows: [row, { ...row, id: 'b' }] },
          }),
        );
    });
    await new Promise((r) => socket.on('open', r));
    socket.send(
      JSON.stringify({ type: 'hello', protocol: 2, push: ['index'], backends: [{ id: 'codex' }] }),
    );
    await wait(() => hub.devices.peers.get('test')?.info.push?.includes('index'));
    const response = await fetch(base + '/api/events', { headers, signal: abort.signal });
    let text = '';
    const reading = (async () => {
      try {
        for await (const chunk of response.body) text += Buffer.from(chunk).toString();
      } catch {}
    })();
    socket.send(
      JSON.stringify({
        type: 'index',
        backend: 'codex',
        rows: [
          { ...row, updatedAt: 2, status: { type: 'active', activeFlags: [], derived: true } },
        ],
      }),
    );
    await wait(() => hub.store.sessions().find((r) => r.id === 'a').status.derived);
    assert.equal(hub.store.sessions().length, 2);
    assert.equal(hub.store.sessions().find((r) => r.id === 'b').updatedAt, 1);
    socket.send(
      JSON.stringify({ type: 'index', backend: 'codex', rows: [{ ...row, updatedAt: 3 }] }),
    );
    await wait(() => hub.store.sessions().find((r) => r.id === 'a').unread);
    const viewed = () =>
      fetch(base + '/api/viewed', {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ device: 'test', backend: 'codex', session: 'a' }),
      });
    const count = () => text.split('event: index').length;
    const first = count();
    await viewed();
    await wait(() => count() > first);
    assert.equal(hub.store.sessions().find((r) => r.id === 'a').unread, false);
    const before = count();
    await viewed();
    await viewed();
    await viewed();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(count(), before);
    const insert = hub.store.db.prepare(
      'INSERT INTO jobs(id,device,backend,session,method,args,state,result,created,updated,device_state) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    );
    hub.store.db.exec('BEGIN');
    for (let i = 0; i < 5000; i++)
      insert.run(
        'task-' + i,
        'test',
        'codex',
        'a',
        'send',
        '{}',
        'done',
        'null',
        i,
        i,
        'completed',
      );
    hub.store.db.exec('COMMIT');
    const tasks = await (await fetch(base + '/api/tasks', { headers })).json();
    assert.equal(tasks.rows.length, 200);
    hub.sessions.push('test', 'codex', [], ['b']);
    const deleted = await fetch(base + '/api/read', {
      headers,
      method: 'POST',
      body: JSON.stringify({
        device: 'test',
        backend: 'codex',
        method: 'live',
        args: { session: 'b' },
      }),
    });
    assert.equal((await deleted.json()).code, 'sessionDeleted');
    abort.abort();
    await reading;
  } finally {
    abort.abort();
    socket?.terminate();
    await hub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('late device results, device task reports and removals settle what the hub could not confirm', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-settle-'));
  const hub = createHub({
    dataDir: dir,
    password: 'test',
    secureCookie: false,
    rpcTimeout: 100,
    devices: { test: { name: 'Test', token: 'token' } },
  });
  await new Promise((r) => hub.server.listen(testPort(import.meta.url), '127.0.0.1', r));
  const port = hub.server.address().port;
  const login = await fetch(`http://127.0.0.1:${port}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'test' }),
  });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const api = async (path, data) =>
    (
      await fetch(`http://127.0.0.1:${port}${path}`, {
        headers: { Cookie: cookie, ...(data ? { 'Content-Type': 'application/json' } : {}) },
        ...(data ? { method: 'POST', body: JSON.stringify(data) } : {}),
      })
    ).json();
  const requests = [];
  const socket = new WebSocket(`ws://127.0.0.1:${port}/agent`, {
    headers: { 'X-Device-Id': 'test', Authorization: 'Bearer token' },
  });
  socket.on('message', (raw) => {
    const m = JSON.parse(raw);
    if (m.type === 'request') requests.push(m);
    if (m.method === 'index')
      socket.send(
        JSON.stringify({ type: 'result', id: m.id, result: { rows: [], complete: true } }),
      );
  });
  const send = (m) => socket.send(JSON.stringify(m));
  try {
    await new Promise((r) => socket.on('open', r));
    send({
      type: 'hello',
      protocol: 2,
      backends: [{ id: 'codex', name: 'Codex' }],
      push: ['index'],
    });
    // A create the device answers after the hub stopped waiting.
    await api('/api/action', {
      id: 'slow-create',
      device: 'test',
      backend: 'codex',
      method: 'create',
      args: { cwd: '/p' },
    });
    await wait(() => hub.store.findJob('slow-create').state === 'uncertain');
    send({ type: 'result', id: 'slow-create', result: { id: 'new-session' } });
    await wait(() => hub.store.findJob('slow-create').state === 'done');
    assert.equal(hub.store.findJob('slow-create').result.id, 'new-session');
    // A device report timed earlier than a client's last sync still reaches it.
    const since = Date.now();
    await api('/api/action', {
      id: 'sent',
      device: 'test',
      backend: 'codex',
      session: 's',
      method: 'send',
      args: { text: 'hi' },
    });
    send({ type: 'result', id: 'sent', result: { queued: true } });
    await wait(() => hub.store.findJob('sent').state === 'done');
    send({
      type: 'index',
      backend: 'codex',
      rows: [{ id: 's', title: 'S', updatedAt: 1, status: { type: 'idle' } }],
    });
    await wait(() => hub.store.sessions().length === 1);
    send({ type: 'tasks', entries: [{ id: 'sent', state: 'completed', updated: since - 60000 }] });
    await wait(() => hub.store.findJob('sent').device_state === 'completed');
    // The device reconnected and completed the message after a caller saw it queued.
    const late = await api('/api/remove', { id: 'sent', queuedOnly: true });
    assert.equal(late.code, 'messageNotQueued');
    assert.equal(hub.store.findJob('sent').state, 'done');
    assert.ok((await api('/api/tasks?since=' + since)).rows.some((t) => t.id === 'sent'));
    // The short turn was never seen running, yet the session is unread.
    assert.equal(hub.store.sessions()[0].unread, true);
    // Removing a device-uncertain task also cancels the device's record.
    await api('/api/action', {
      id: 'lost',
      device: 'test',
      backend: 'codex',
      session: 's',
      method: 'send',
      args: { text: 'x' },
    });
    send({ type: 'result', id: 'lost', result: { queued: true } });
    await wait(() => hub.store.findJob('lost').state === 'done');
    send({ type: 'tasks', entries: [{ id: 'lost', state: 'uncertain', updated: Date.now() }] });
    await wait(() => hub.store.findJob('lost').device_state === 'uncertain');
    await api('/api/remove', { id: 'lost' });
    await wait(() => requests.some((m) => m.method === 'cancel' && m.args.id === 'lost'));
  } finally {
    socket.close();
    await hub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
