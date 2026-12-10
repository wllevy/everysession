import { testPort } from './ports.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { constants, createPublicKey, publicEncrypt } from 'node:crypto';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createHub } from '../hub/app.mjs';
import { createController } from '../deploy/session-proxy/controller.mjs';
import {
  exitFor,
  legacyPorts,
  proxyEnvironment,
  traceRegion,
  transportConfig,
} from '../deploy/session-proxy/profiles.mjs';

const repo = (name) => fileURLToPath(new URL('../' + name, import.meta.url));
const write = (file, value) => writeFileSync(file, JSON.stringify(value));
const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
const tools = (dir) => {
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  for (const name of ['sing-box', 'curl']) {
    const path = join(bin, name);
    copyFileSync(repo('test/fixtures/proxy-tool.mjs'), path);
    chmodSync(path, 0o755);
  }
  return bin;
};

test('setup migrates effective v1 routes, preserves the original backup and is repeatable for stable IDs', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'proxy-migrate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const old = {
    version: 1,
    servers: ['relay-a', 'relay-b'],
    active: 'relay-a',
    agents: { claude: 'relay-b', antigravity: 'direct' },
  };
  const cfg = join(dir, 'proxy.json');
  write(cfg, old);
  const bin = tools(dir);
  const controller = createController({ directory: dir, binary: join(bin, 'sing-box') });
  const entries = [
    { id: 'coding' },
    { id: 'coding-2' },
    { id: 'writing', endpoint: 'claude' },
    { id: 'research', endpoint: 'antigravity' },
  ];
  await controller.setup(entries);
  const migrated = controller.read();
  const expected = {
    coding: 'relay-a',
    'coding-2': 'relay-a',
    writing: 'relay-b',
    research: 'direct',
  };
  assert.deepEqual(
    Object.fromEntries(entries.map(({ id }) => [id, exitFor(migrated, id)])),
    expected,
  );
  assert.equal(migrated.proxies['relay-a'].sshAlias, 'relay-a');
  assert.deepEqual(migrated.ports.coding, legacyPorts.codex);
  assert.deepEqual(migrated.ports.writing, legacyPorts.claude);
  assert.deepEqual(migrated.ports.research, legacyPorts.antigravity);
  assert.notEqual(migrated.ports['coding-2'].http, migrated.ports.coding.http);
  assert.equal(readFileSync(cfg + '.v1', 'utf8'), JSON.stringify(old));
  await controller.setup(entries);
  assert.deepEqual(controller.read(), migrated);
  assert.deepEqual(read(cfg + '.v1'), old);
  assert.equal(
    transportConfig(migrated).inbounds.find((item) => item.tag === 'writing').listen_port,
    18128,
  );
  const env = proxyEnvironment(
    { ...migrated, noProxy: ['example.test'] },
    'writing',
    'wss://hub.test/agent',
  );
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:18128');
  assert.match(env.NO_PROXY, /example\.test,hub\.test/);
  assert.equal(traceRegion('ip=127.0.0.1\nloc=US\n'), 'US');
  await assert.rejects(controller.request('delete', { id: 'relay-a' }), {
    code: 'proxyInUse',
    params: { users: 'default' },
  });
  await assert.rejects(controller.request('delete', { id: 'relay-b' }), /writing/);
});

async function freePort() {
  const server = createServer().listen(testPort(import.meta.url), '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}
async function until(readValue) {
  for (let n = 0; n < 80; n++) {
    const value = await readValue();
    if (value) return value;
    await delay(50);
  }
  throw Error('proxy status did not become ready');
}

test('web proxy credentials stay on the device, and failed live probe restores a bound proxy', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'proxy-web-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const proxyDir = join(dir, 'proxy'),
    dataDir = join(dir, 'device'),
    hubDir = join(dir, 'hub');
  const bin = tools(dir),
    fail = join(dir, 'failed-route');
  const env = {
    ...process.env,
    PATH: bin + ':' + process.env.PATH,
    EVERYSESSION_PROXY_DIR: proxyDir,
    EVERYSESSION_PROXY_TEST_PORT_START: '28900',
    EVERYSESSION_BRIDGE_FILE: join(dir, 'bridge.json'),
    EVERYSESSION_BRIDGE_PORT: testPort(import.meta.url),
    EVERYSESSION_FAIL_PROXY: fail,
  };
  const control = createController({ directory: proxyDir, binary: join(bin, 'sing-box') });
  const entries = [
    { id: 'coding', module: repo('dev/fake-backend.mjs'), sessionsDir: join(dir, 'rollouts') },
  ];
  await control.setup(entries);
  const configPath = join(proxyDir, 'proxy.json');
  const ports = { http: await freePort(), socks: await freePort() };
  while (ports.http === ports.socks) ports.socks = await freePort();
  const initial = read(configPath);
  initial.ports.coding = ports;
  write(configPath, initial);

  const hub = createHub({
    dataDir: hubDir,
    password: 'test',
    secureCookie: false,
    devices: { test: { token: 'device-token' } },
  });
  await new Promise((resolve) =>
    hub.server.listen(testPort(import.meta.url), '127.0.0.1', resolve),
  );
  const children = [];
  let logs = '';
  function start(file, arg) {
    const child = spawn(process.execPath, [repo(file), arg], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', (chunk) => {
        logs += chunk;
      });
  }
  const base = 'http://127.0.0.1:' + hub.server.address().port;
  let cookie;
  async function api(path, payload) {
    const response = await fetch(base + '/api/' + path, {
      headers: { cookie: cookie || '', 'content-type': 'application/json' },
      ...(payload ? { method: 'POST', body: JSON.stringify(payload) } : {}),
    });
    cookie ||= response.headers.get('set-cookie')?.split(';')[0];
    return { status: response.status, data: await response.json() };
  }
  const replies = [];
  async function action(action, args) {
    const response = await api('device-proxy', { device: 'test', action, ...args });
    replies.push(response);
    return response.data;
  }
  const pwd = 'unique-proxy-password-example-47';
  const newPwd = 'changed-proxy-password-example-96';
  const user = 'unique-proxy-user-example-23';
  try {
    start('deploy/session-proxy/controller.mjs', 'serve');
    const agent = join(dir, 'agent.json');
    write(agent, {
      id: 'test',
      url: base.replace('http:', 'ws:') + '/agent',
      token: 'device-token',
      dataDir,
      backends: entries,
    });
    start('dev/agent.mjs', agent);
    await api('login', { password: 'test' });
    const status = await until(async () => {
      const { data } = await api('device-proxy?device=test');
      return data.routes?.coding.ready && data;
    });
    replies.push(status);
    const key = createPublicKey({ key: status.credentialKey, format: 'jwk' });
    const encrypt = (text) =>
      publicEncrypt(
        {
          key,
          padding: constants.RSA_PKCS1_OAEP_PADDING,
          oaepHash: 'sha256',
        },
        Buffer.from(text),
      ).toString('base64');
    const credentials = (password) => ({ username: encrypt(user), password: encrypt(password) });
    const proxy = { name: 'Office proxy', type: 'http', host: '127.0.0.1', port: 12345 };
    const id = 'office';
    const added = await action('add', { id, proxy, credentials: credentials(pwd) });
    assert.equal(added.error, undefined);
    assert.equal(added.proxies[id].hasSecret, true);
    const bind = { id, backend: 'coding' };
    const warning = await action('use', bind);
    assert.equal(warning.confirmationRequired, true);
    assert.ok(warning.running > 0);
    assert.equal((await action('use', { ...bind, confirmed: true })).bindings.coding, id);
    assert.match((await action('delete', { id })).error, /coding/);
    const working = read(configPath);
    const secretPath = join(proxyDir, 'secrets.json');
    assert.equal(lstatSync(secretPath).mode & 0o777, 0o600);
    const previousSecrets = read(secretPath);
    assert.equal(previousSecrets[working.secretRefs[id]].password, pwd);

    // The candidate passes on the temporary listener. The fixed HTTP route
    // then fails its probe, so both the configuration and credentials revert.
    writeFileSync(fail, 'http://127.0.0.1:' + ports.http);
    const result = await action('edit', {
      id,
      proxy: { ...proxy, port: 12346 },
      confirmed: true,
      credentials: credentials(newPwd),
    });
    assert.match(result.code, /^proxySwitchRolledBack$/);
    assert.deepEqual(read(configPath), working);
    assert.deepEqual(read(secretPath), previousSecrets);

    assert.equal(hub.store.jobs().length, 0);
    assert.ok(!read(join(dataDir, 'requests.json')).length);
    for (const secret of [user, pwd, newPwd]) {
      assert.ok(!JSON.stringify(replies).includes(secret));
      assert.ok(!logs.includes(secret));
      assert.ok(!readFileSync(join(dataDir, 'requests.json')).includes(secret));
      for (const file of readdirSync(hubDir, { recursive: true, withFileTypes: true }))
        if (file.isFile())
          assert.ok(!readFileSync(join(file.parentPath, file.name)).includes(secret));
    }
  } finally {
    await Promise.all(
      children.map(async (child) => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const closed = once(child, 'close');
        child.kill();
        await closed;
      }),
    );
    await hub.close();
  }
});

test('setup copies the old proxy configuration once and migrates only the new copy', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'everysession-proxy-copy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const legacyConfig = join(dir, 'old-proxy.json');
  const original =
    '{"version":1,"servers":["relay"],"active":"relay","agents":{"claude":"direct"}}\n';
  writeFileSync(legacyConfig, original);
  const newDir = join(dir, 'new');
  const control = createController({
    directory: newDir,
    legacyConfig,
    binary: join(tools(dir), 'sing-box'),
  });
  const entries = [{ id: 'work', endpoint: 'claude' }];
  await control.setup(entries, 28118);
  const before = control.read();
  assert.equal(before.proxies.relay.sshAlias, 'relay');
  assert.equal(exitFor(before, 'work'), 'direct');
  assert.equal(readFileSync(legacyConfig, 'utf8'), original);
  assert.equal(readFileSync(join(newDir, 'proxy.json.v1'), 'utf8'), original);
  writeFileSync(legacyConfig, '{"version":1,"servers":[],"active":"direct"}\n');
  await control.setup(entries, 28118);
  assert.deepEqual(control.read(), before);
  assert.equal(readFileSync(join(newDir, 'proxy.json.v1'), 'utf8'), original);
});
