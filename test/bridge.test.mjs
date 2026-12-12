import { testPort } from './ports.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createHub } from '../hub/app.mjs';

const repo = (path) => fileURLToPath(new URL('../' + path, import.meta.url));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function client(dir, env) {
  return (...args) =>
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
}

test('the CLI only offers files as message attachments', async () => {
  const cli = client(tmpdir(), process.env);
  const help = await cli('help', '--all');
  assert.equal(help.code, 0);
  assert.doesNotMatch(help.out, /\b(push|pull)\b/);
  for (const name of ['new', 'send'])
    assert.match(help.out, new RegExp('agent-bridge ' + name + ' .*--file'));
  for (const name of ['push', 'pull']) {
    const result = await cli(name);
    assert.equal(result.code, 1);
    assert.match(result.out, /agent-bridge help/);
  }
});

test('the CLI follows sessions through show and limits settings to a session', async () => {
  const cli = client(tmpdir(), { ...process.env, EVERYSESSION_BRIDGE_FILE: repo('test/missing') });
  const help = await cli('help', '--all');
  assert.match(help.out, /show <session> .*--follow/);
  assert.match(help.out, /stop <session> .*--task/);
  assert.match(help.out, /permission persists/);
  assert.doesNotMatch(help.out, /\bwatch\b|settings (get|set)/);
  assert.equal((await cli('watch', 'idle')).code, 1);
  for (const args of [['get'], ['set', 'execution', 'full', '--yes']]) {
    const result = await cli('settings', ...args);
    assert.equal(result.code, 1);
    assert.match(result.err, /web UI/);
  }
  for (const args of [['--task'], ['idle', '--task', 'one'], ['idle', 'two']]) {
    const result = await cli('stop', ...args);
    assert.equal(result.code, 1);
    assert.match(result.err, /Usage/);
  }
});

test('agent-bridge reaches the hub through the local connector: create, send, wait, attachments, provenance', async () => {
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
  const cli = client(dir, env);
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

    const refIdle = 'test/codex/idle';
    const older = randomUUID(),
      also = randomUUID(),
      missingTurn = randomUUID();
    for (const id of [older, also, missingTurn]) {
      hub.store.job({
        id,
        device: 'test',
        backend: 'codex',
        session: 'idle',
        method: 'send',
        args: {
          text: 'follow-up',
          from: { device: 'test', backend: 'claude', session: 'caller-1' },
        },
      });
      hub.store.update(id, 'done', { queued: true });
      hub.store.deviceTask('test', {
        id,
        state: 'completed',
        turnId: id === missingTurn ? 'expired' : 'idle-turn-16',
        delivery: 'steered',
      });
    }
    // A busy unrelated session must not push our messages out of --session.
    hub.store.db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<210)
      INSERT INTO jobs(id,device,backend,session,method,args,state,created,updated,device_state)
      SELECT 'other-'||i,'test','codex','busy','send','{}','done',i,${Date.now()}+i,'completed' FROM n`);
    for (const ref of [refIdle, 'idle']) {
      const rows = await cli('tasks', '--session', ref, '--json');
      assert.equal(rows.code, 0, rows.err);
      assert.equal(JSON.parse(rows.out).length, 3);
    }
    for (const id of [older, also]) {
      const reply = await cli('wait', id, '--json', '--timeout', '10');
      assert.equal(reply.code, 0, reply.err);
      const result = JSON.parse(reply.out);
      assert.equal(result.turns[0].id, 'idle-turn-16');
      assert.equal(result.delivery, 'steered');
      assert.deepEqual(result.turns[0].sources, ['test/claude/caller-1']);
    }
    const lost = await cli('wait', missingTurn, '--timeout', '10');
    assert.equal(lost.code, 1, lost.err);
    assert.equal(lost.out, '');
    assert.match(lost.err, /could not be verified/);
    const done = await cli('stop', '--task', older);
    assert.equal(done.code, 1);
    assert.match(done.err, /completed/);
    assert.equal(hub.store.findJob(older).device_state, 'completed');
    assert.equal((await cli('stop', '--task', randomUUID())).code, 1);

    // Withdraw a single send before dispatch, without requiring a live session.
    const offline = randomUUID(),
      other = randomUUID();
    for (const id of [offline, other])
      hub.store.job({
        id,
        device: 'offline',
        backend: 'codex',
        session: 'absent',
        method: 'send',
        args: { text: id },
      });
    assert.equal((await cli('stop', '--task', offline)).code, 0);
    assert.equal(hub.store.findJob(offline).state, 'removed');
    assert.equal(hub.store.findJob(other).state, 'queued');
    assert.equal((await cli('stop', '--task', offline)).code, 0);

    // Explicit permission changes wait for the next turn on a running session.
    const queued = [];
    for (const message of ['first', 'second']) {
      const result = await cli('send', 'running', message, '--permission', 'ask', '--json');
      assert.equal(result.code, 0, result.err);
      queued.push(JSON.parse(result.out).task);
    }
    const cancelled = await cli('stop', '--task', queued[0]);
    assert.equal(cancelled.code, 0, cancelled.err);
    assert.equal(hub.store.findJob(queued[0]).device_state, 'cancelled');
    assert.equal(hub.store.findJob(queued[1]).device_state, 'queued');
    assert.equal(
      hub.store.jobs({ session: 'running' }).some((j) => j.method === 'stop'),
      false,
    );
    assert.equal((await cli('show', 'running', '--follow', '--timeout', '0.5')).code, 2);
    assert.equal((await cli('stop', 'running')).code, 0);
    assert.equal(hub.store.findJob(queued[1]).device_state, 'cancelled');

    const question = 'test/codex/question';
    const pending = await cli('show', question, '--json');
    assert.equal(pending.code, 3);
    assert.equal(JSON.parse(pending.out).pendingAction.questions.length, 2);
    assert.equal((await cli('send', question, 'not enough')).code, 3);
    assert.equal((await cli('send', 'test/codex/approval', 'accept')).code, 3);
    assert.equal(hub.store.jobs({ session: 'approval' }).length, 0);
    const answer = { choice: 'one', note: 'two' };
    const answered = await cli('send', question, JSON.stringify(answer), '--json');
    assert.equal(answered.code, 0, answered.err);
    const response = hub.store.findJob(JSON.parse(answered.out).task);
    assert.equal(response.method, 'respond');
    assert.equal(response.args.actionId, 'question-1');
    assert.deepEqual(response.args.answer, answer);
    assert.equal(hub.store.jobs({ session: 'question' }).length, 1);

    const local = join(dir, 'notes.txt');
    writeFileSync(local, 'bridge file\n');
    const created = await cli(
      'new',
      'test',
      'codex',
      '/work',
      '整理一下',
      '--file',
      local,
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
    assert.equal(job.delivery, 'new-turn');
    assert.deepEqual(job.args.from, { backend: 'claude', session: 'caller-1', device: 'test' });

    const ref = 'test/codex/' + session;
    const remote = job.args.files[0].path;
    assert.match(remote, /\.agent-web-attachments\/.+\/notes\.txt$/);
    assert.equal(job.args.files[0].mime, 'text/plain');
    const saved = await hub.devices.rpc('test', 'codex', 'readFile', { session, path: remote });
    assert.deepEqual(Buffer.from(saved.data, 'base64'), readFileSync(local));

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
      '--file',
      repo('docs/images/mobile.png'),
      '--json',
      '--wait',
      '--timeout',
      '30',
    );
    assert.equal(withFile.code, 0, withFile.err);
    const sent = hub.store.findJob(JSON.parse(withFile.out).task);
    assert.deepEqual(
      sent.args.files.map((f) => f.mime),
      ['text/plain', 'image/png'],
    );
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
    const updated = await cli('settings', refIdle, '--model', 'demo-fast', '--effort', 'medium');
    assert.equal(updated.code, 0, updated.err);
    assert.equal(JSON.parse((await cli('show', refIdle, '--json')).out).thread.model, 'demo-fast');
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

test('bridge waits reconnect after token rotation and never finish a session from cache', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-reconnect-')),
    file = join(dir, 'bridge.json');
  const cli = client(dir, { ...process.env, EVERYSESSION_BRIDGE_FILE: file });
  const target = { device: 'test', backend: 'codex', session: 'thread' };
  const id = randomUUID();
  let cached = false,
    pendingAction;
  const actions = [];
  const current = {
    id: 'latest',
    items: [{ id: 'last', type: 'agentMessage', text: 'unrelated' }],
    status: 'completed',
  };
  const turn = {
    id: 'wanted',
    items: [{ id: 'answered', type: 'agentMessage', text: 'right result' }],
    status: 'completed',
  };
  const register = (token) =>
    writeFileSync(file, JSON.stringify({ token, port: server.address().port }));
  const server = createServer(async (req, res) => {
    const json = (value, code = 200) =>
      res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (req.headers.authorization === 'Bearer old') {
      register('new');
      return json({ code: 'hubDisconnected' }, 503);
    }
    if (req.headers.authorization !== 'Bearer new') return json({ error: 'wrong token' }, 401);
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/status')
      return json({
        devices: [{ id: 'test', online: true, backends: [{ id: 'codex', respond: true }] }],
      });
    if (url.pathname === '/api/sessions')
      return json({ rows: [{ device: 'test', backend: 'codex', id: 'thread' }] });
    if (
      url.pathname === '/api/tasks' &&
      actions[0]?.id &&
      url.searchParams.get('id') === actions[0].id
    )
      return json({
        rows: [
          {
            ...target,
            id: actions[0].id,
            method: 'respond',
            hubState: 'done',
            turnId: actions[0].args.turnId,
          },
        ],
      });
    if (url.pathname === '/api/tasks')
      return json({
        rows: url.searchParams.has('id')
          ? [
              {
                ...target,
                id,
                method: 'send',
                hubState: 'done',
                text: 'follow up',
                deviceState: 'completed',
                turnId: turn.id,
              },
            ]
          : [],
      });
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text);
    if (url.pathname === '/api/action') {
      actions.push(body);
      pendingAction = undefined;
      current.status = 'completed';
      return json({ id: body.id });
    }
    if (body.method === 'live')
      return json({
        cached,
        syncedAt: 12345,
        data: {
          thread: { state: pendingAction ? 'input' : 'idle' },
          pendingAction,
          turns: [current, turn],
        },
      });
    return json({ error: 'unexpected API call' }, 400);
  });
  await new Promise((r) => server.listen(testPort(import.meta.url), '127.0.0.1', r));
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  register('old');
  const ref = 'test/codex/thread';
  pendingAction = {
    kind: 'input',
    id: 'later-question',
    questions: [{ id: 'q', question: 'one' }],
  };
  const result = await cli('wait', id, '--timeout', '5');
  assert.equal(result.code, 0, result.err);
  assert.match(result.err, /Reconnecting/);
  assert.match(result.out, /right result/);
  assert.match(result.out, /follow up/);
  assert.doesNotMatch(result.out, /unrelated|Waiting for an answer/);
  assert.equal(actions.length, 0);
  pendingAction = undefined;
  cached = true;
  const stale = await cli('show', ref, '--json');
  assert.equal(JSON.parse(stale.out).cached, true);
  assert.equal(JSON.parse(stale.out).syncedAt, 12345);
  assert.match((await cli('show', ref)).out, /CACHED/);
  assert.equal((await cli('wait', ref, '--timeout', '0.4')).code, 2);
  assert.equal((await cli('show', ref, '--follow', '--timeout', '0.4')).code, 2);
  assert.equal((await cli('send', ref, 'no')).code, 1);
  cached = false;
  const followed = await cli('show', ref, '--follow', '--timeout', '2');
  assert.equal(followed.code, 0, followed.err);
  assert.match(followed.out, /unrelated/);
  assert.match(followed.out, /\(idle\)/);
  pendingAction = {
    kind: 'input',
    id: 'private',
    questions: [{ id: 'key', question: 'sensitive', isSecret: true }],
  };
  assert.equal((await cli('send', ref, 'no')).code, 3);
  assert.doesNotMatch((await cli('show', ref, '--json')).out, /sensitive/);
  assert.equal(actions.length, 0);
  current.status = 'inProgress';
  pendingAction = { kind: 'input', id: 'single', questions: [{ id: 'q', question: 'one' }] };
  const answered = await cli('send', ref, 'a|b', '--wait', '--json', '--timeout', '3');
  assert.equal(answered.code, 0, answered.err);
  assert.equal(JSON.parse(answered.out).turnId, current.id);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].method, 'respond');
  assert.equal(actions[0].args.actionId, 'single');
  assert.deepEqual(actions[0].args.answer, { q: 'a|b' });
});
