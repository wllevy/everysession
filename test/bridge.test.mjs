import { testPort } from './ports.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createHub } from '../hub/app.mjs';

const repo = (path) => fileURLToPath(new URL('../' + path, import.meta.url));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

test('agent-bridge reaches the hub through the local connector: create, send, wait, files, provenance', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-bridge-'));
  const hub = createHub({
    dataDir: join(dir, 'hub'),
    password: 'secret',
    secureCookie: false,
    devices: { test: { name: 'Test', token: 'token' } },
  });
  await new Promise((r) => hub.server.listen(testPort(import.meta.url), '127.0.0.1', r));
  const cfg = join(dir, 'agent.json'),
    bridgeFile = join(dir, 'bridge.json');
  writeFileSync(
    cfg,
    JSON.stringify({
      id: 'test',
      url: `ws://127.0.0.1:${hub.server.address().port}/agent`,
      token: 'token',
      dataDir: join(dir, 'data'),
      backends: [
        { id: 'codex', module: repo('dev/fake-backend.mjs'), sessionsDir: join(dir, 'sessions') },
      ],
    }),
  );
  const connector = spawn(process.execPath, [repo('dev/agent.mjs'), cfg], {
    stdio: 'ignore',
    env: {
      ...process.env,
      EVERYSESSION_BRIDGE_FILE: bridgeFile,
      EVERYSESSION_BRIDGE_PORT: testPort(import.meta.url),
      EVERYSESSION_DEV_SESSIONS: join(dir, 'sessions'),
    },
  });
  const env = {
    ...process.env,
    EVERYSESSION_BRIDGE_FILE: bridgeFile,
    CLAUDE_CODE_SESSION_ID: 'caller-1',
  };
  delete env.CODEX_THREAD_ID;
  delete env.ANTIGRAVITY_CONVERSATION_ID;
  const cli = (...args) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [repo('scripts/agent-bridge.mjs'), ...args], {
        env,
        cwd: dir,
      });
      let out = '',
        err = '';
      child.stdout.on('data', (c) => (out += c));
      child.stderr.on('data', (c) => (err += c));
      child.on('exit', (code) => resolve({ code, out, err }));
    });
  try {
    for (let i = 0; i < 100 && !(existsSync(bridgeFile) && hub.devices.peers.has('test')); i++)
      await delay(50);
    const { port, device } = JSON.parse(readFileSync(bridgeFile, 'utf8'));
    assert.equal(device, 'test');
    // Only holders of the token, and never a web page.
    const bad = await fetch(`http://127.0.0.1:${port}/api/status`, {
      headers: { Authorization: 'Bearer wrong' },
    });
    assert.equal(bad.status, 401);

    const devices = await cli('devices');
    assert.equal(devices.code, 0, devices.err);
    assert.match(devices.out, /^test\tonline/m);
    assert.match(devices.out, /^ {2}codex/m);

    const created = await cli(
      'new',
      'test',
      'codex',
      '/work',
      '整理一下',
      '--permission',
      'auto-edit',
      '--wait',
      '--timeout',
      '30',
    );
    assert.equal(created.code, 0, created.err);
    assert.match(created.out, /Updated the session workspace/);
    const session = /test\/codex\/(created-\d+)/.exec(created.err)[1];
    const job = hub.store.jobs().find((j) => j.method === 'send' && j.session === session);
    assert.deepEqual(job.args.from, { backend: 'claude', session: 'caller-1', device: 'test' });

    const ref = 'test/codex/' + session;
    const local = join(dir, 'notes.txt');
    writeFileSync(local, 'bridge file\n');
    const pushed = await cli('push', ref, local);
    assert.equal(pushed.code, 0, pushed.err);
    const remote = pushed.out.trim();
    assert.match(remote, /\.agent-web-attachments\/.+\/notes\.txt$/);
    const pulled = await cli('pull', ref, remote, join(dir, 'back.txt'));
    assert.equal(pulled.code, 0, pulled.err);
    assert.equal(readFileSync(join(dir, 'back.txt'), 'utf8'), 'bridge file\n');

    // Files sent with a message: from the CLI (typed by extension) and from any
    // other caller that leaves the type out.
    const withFile = await cli(
      'send',
      ref,
      '看看附件',
      '--permission',
      'ask',
      '--file',
      local,
      '--wait',
      '--timeout',
      '30',
    );
    assert.equal(withFile.code, 0, withFile.err);
    const { token } = JSON.parse(readFileSync(bridgeFile, 'utf8'));
    const bare = await (
      await fetch(`http://127.0.0.1:${port}/api/action`, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          device: 'test',
          backend: 'codex',
          session,
          method: 'send',
          args: { text: '没有类型的附件', files: [{ path: remote, name: 'notes.txt' }] },
        }),
      })
    ).json();
    const waited = await cli('wait', bare.id, '--timeout', '30');
    assert.equal(waited.code, 0, waited.err);
    const failedId = randomUUID();
    hub.store.job({ ...job, id: failedId });
    hub.store.update(failedId, 'done', { queued: true });
    hub.store.deviceTask('test', {
      id: failedId,
      state: 'error',
      error: 'fixture rejected',
      updated: Date.now(),
    });
    const rejected = await cli('wait', failedId, '--timeout', '1');
    assert.equal(rejected.code, 1, rejected.err);
    assert.match(rejected.err, /fixture rejected/);

    const shown = await cli('show', ref);
    assert.equal(shown.code, 0, shown.err);
    assert.match(shown.out, /idle/);

    const shownJson = await cli('show', ref, '--json');
    assert.equal(JSON.parse(shownJson.out).permission, 'ask');
    const second = 'test/codex/idle';
    for (const method of ['archive', 'unarchive']) {
      const result = await cli(method, ref, second);
      assert.equal(result.code, 0, result.err);
      const list = await cli(
        'sessions',
        'test',
        'codex',
        '--json',
        ...(method === 'archive' ? ['--archived'] : []),
      );
      assert.ok(JSON.parse(list.out).some((row) => row.id === session && row.permission === 'ask'));
    }
    assert.equal((await cli('delete', ref, second)).code, 1);
    const deleted = await cli('delete', ref, second, '--yes');
    assert.equal(deleted.code, 0, deleted.err);
    assert.equal(
      hub.store.sessions('test', 'codex').some((row) => [session, 'idle'].includes(row.id)),
      false,
    );
    const missing = await cli('show', 'nosuchsession');
    assert.equal(missing.code, 1);
    assert.match(missing.err, /was not found/);
  } finally {
    connector.kill('SIGTERM');
    await new Promise((r) => connector.once('exit', r));
    assert.equal(existsSync(bridgeFile), false);
    await hub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
