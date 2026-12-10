import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { Backend } from '../backends/base.mjs';
import { AgyClient } from '../backends/antigravity.mjs';
import { CodexClient } from '../backends/codex-client.mjs';
import { createHub } from '../hub/app.mjs';
import { MiB, resolveBackendSettings } from '../shared/settings-policy.mjs';
import { testPort } from './ports.mjs';

test('automatic image previews stay within the session workspace', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'settings-preview-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'project');
  mkdirSync(cwd);
  const image = Buffer.from('image fixture');
  writeFileSync(join(cwd, 'figure.png'), image);
  writeFileSync(join(dir, 'outside.png'), image);
  const backend = new Backend({ id: 'code' }, { readFile: (_id, path) => readFile(path) }, 'codex');
  backend.snapshot = async () => ({ thread: { cwd } });
  assert.deepEqual(await backend.previewFile('test', 'figure.png'), {
    data: image.toString('base64'),
  });
  await assert.rejects(backend.previewFile('test', '../outside.png'), {
    code: 'previewUnavailable',
  });
  await assert.rejects(backend.previewFile('test', 'note.txt'), { code: 'previewUnavailable' });
  if (process.platform !== 'win32') {
    symlinkSync(join(dir, 'outside.png'), join(cwd, 'linked.png'));
    await assert.rejects(backend.previewFile('test', 'linked.png'), { code: 'previewUnavailable' });
  }
});

test('backend overrides win over device and global defaults, subject to device configuration', async () => {
  let settings;
  const client = {
    create(_id, _cwd, next) {
      settings = next;
      return { id: 'first' };
    },
  };
  const entry = { id: 'code', maxExecution: 'auto-edit', credentials: { token: 'secret' } };
  const backend = new Backend(entry, client, 'codex');
  const layers = {
    global: { execution: 'yolo' },
    device: { execution: 'auto-edit' },
    backend: { execution: 'default', model: 'mini' },
  };
  const resolved = resolveBackendSettings(backend.capability, layers);
  assert.deepEqual(resolved, {
    values: { execution: 'default', model: 'mini' },
    sources: { execution: 'backend', model: 'backend' },
  });
  assert.equal(
    resolveBackendSettings(backend.capability, { global: layers.global }).values.execution,
    'auto-edit',
  );
  assert.equal(resolveBackendSettings(backend.capability).sources.execution, 'builtin');
  assert.equal(
    new Backend({ ...entry, execution: 'default' }, client, 'codex').capability.fileConfig
      .execution,
    'default',
  );
  assert.equal(
    resolveBackendSettings(
      new Backend({ ...entry, execution: 'default' }, client, 'codex').capability,
      layers,
    ).sources.execution,
    'config',
  );
  assert.equal(backend.capability.fileConfig.hasCredentials, true);
  assert.ok(!JSON.stringify(backend.capability).includes('secret'));
  backend.applyHubSettings(layers);
  await backend.createSession({ cwd: process.cwd() });
  assert.deepEqual(settings, { execution: 'default', model: 'mini' });
  await assert.rejects(
    backend.createSession({ cwd: process.cwd(), settings: { execution: 'yolo' } }),
    { code: 'executionNotAllowed' },
  );
  const tooLarge = Buffer.alloc(MiB + 1).toString('base64');
  await assert.rejects(backend.writeFile('first', 'out.txt', tooLarge, 'request', 1), {
    code: 'uploadSizeLimit',
  });
});

test('maps model defaults to verified native Codex and Antigravity protocol fields', async () => {
  const calls = [];
  const codex = Object.create(CodexClient.prototype);
  codex.attached = new Set();
  codex.request = (method, args) => {
    calls.push([method, args]);
    return { thread: { id: 'native' }, model: args.model };
  };
  await codex.create('codex', process.cwd(), {
    model: 'mini',
    effort: 'low',
    serviceTier: 'fast',
    compactTokens: 8000,
  });
  assert.deepEqual(calls[0], [
    'thread/start',
    {
      cwd: process.cwd(),
      model: 'mini',
      serviceTier: 'priority',
      config: { model_reasoning_effort: 'low', model_auto_compact_token_limit: 8000 },
    },
  ]);
  const agy = Object.create(AgyClient.prototype);
  await agy.configureModel({ call: (...args) => calls.push(args) }, 'native', {
    model: 'flash',
    effort: 'low',
  });
  assert.deepEqual(calls.slice(1), [
    ['session/set_config_option', { sessionId: 'native', configId: 'model', value: 'flash' }],
    ['session/set_config_option', { sessionId: 'native', configId: 'thought_level', value: 'low' }],
  ]);
});

test('settings survive offline devices, synchronize on hello, preserve old connectors and limit uploads', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'settings-hub-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const hub = createHub({
    dataDir: dir,
    password: 'test',
    rpcTimeout: 1000,
    devices: { new: { name: 'New', token: 'n' }, old: { name: 'Old', token: 'o' } },
  });
  await new Promise((resolve) =>
    hub.server.listen(testPort(import.meta.url), '127.0.0.1', resolve),
  );
  const base = 'http://127.0.0.1:' + hub.server.address().port;
  let peer, old;
  const api = (path, body, token = cookie) =>
    fetch(base + path, {
      ...(body && { method: 'POST', body: JSON.stringify(body) }),
      headers: { ...(token && { Cookie: token }), 'Content-Type': 'application/json' },
    });
  const login = () =>
    api('/api/login', { password: 'test' }, '').then(
      (r) => r.headers.get('set-cookie').split(';')[0],
    );
  const cookie = await login();
  const awaitState = async (device, state) => {
    for (let i = 0; i < 80; i++) {
      const report = await api('/api/settings').then((r) => r.json());
      const item = report.devices.find((d) => d.id === device);
      if (item.settingsState === state) return item;
      await delay(20);
    }
    assert.fail('settings state did not become ' + state);
  };
  const messages = [];
  const connect = async (device, token, settings) => {
    const ws = new WebSocket(base.replace('http', 'ws') + '/agent', {
      headers: { 'x-device-id': device, Authorization: 'Bearer ' + token },
    });
    await once(ws, 'open');
    const capability = new Backend({ id: 'code', maxExecution: 'default' }, {}, 'codex').capability;
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      messages.push({ device, ...m });
      ws.send(
        JSON.stringify({
          type: 'result',
          id: m.id,
          result: m.method === 'settings/apply' ? { revision: m.args.revision } : { rows: [] },
        }),
      );
    });
    ws.send(
      JSON.stringify({
        type: 'hello',
        protocol: 2,
        agentVersion: settings ? '0.4.0' : '0.3.0',
        ...(settings && { settings }),
        backends: [capability],
      }),
    );
    return ws;
  };
  try {
    peer = await connect('new', 'n', true);
    old = await connect('old', 'o', false);
    await awaitState('new', 'synced');
    await awaitState('old', 'upgrade');
    const complete = once(peer, 'close');
    peer.close();
    await complete;
    await awaitState('new', 'pending');
    assert.equal((await api('/api/settings', { key: 'execution', value: 'yolo' })).status, 400);
    assert.equal(
      (
        await api('/api/settings', {
          key: 'execution',
          value: 'auto-edit',
          device: 'new',
          backend: 'code',
        })
      ).status,
      400,
    );
    assert.equal(
      (await api('/api/settings', { key: 'trashDays', value: 15, device: 'new' })).status,
      200,
    );
    assert.equal((await api('/api/settings', { key: 'uploadMiB', value: 1 })).status, 200);
    assert.equal(
      (
        await api('/api/upload', {
          device: 'old',
          backend: 'code',
          data: Buffer.alloc(MiB + 1).toString('base64'),
        })
      ).status,
      400,
    );
    assert.ok(
      !messages.find(
        (m) => m.device === 'old' && ['writeFile', 'settings/apply'].includes(m.method),
      ),
    );
    peer = await connect('new', 'n', true);
    const synced = await awaitState('new', 'synced');
    assert.equal(synced.trashDays, 15);
    assert.equal(messages.findLast((m) => m.method === 'settings/apply').args.global.uploadMiB, 1);
    assert.equal((await api('/settings/models')).status, 200);
    const second = await login();
    assert.equal((await api('/api/logout-all', { confirm: true })).status, 200);
    assert.equal((await api('/api/status', undefined, second)).status, 401);
  } finally {
    peer?.terminate();
    old?.terminate();
    await hub.close();
  }
});
