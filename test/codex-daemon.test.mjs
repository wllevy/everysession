import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { CodexClient } from '../backends/codex-client.mjs';
import { CodexBackend } from '../backends/codex.mjs';
import { loadBackend } from '../backends/load.mjs';

const turn = { id: 'active-turn', status: 'inProgress', items: [] };
const thread = (id, activeFlags = ['waitingOnUserInput']) => ({
  id,
  cwd: '/tmp',
  model: 'test',
  status: { type: 'active', activeFlags },
});
const question = (id) => ({
  method: 'item/tool/requestUserInput',
  id: 91,
  params: { threadId: id, turnId: turn.id, questions: [{ id: 'choice', question: 'Choose' }] },
});

test(
  'daemon attaches to a loaded thread without changing policy, obeys delivered requests and uses the origin fallback',
  { skip: process.platform === 'win32' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'everysession-ws-'));
    const socketPath = join(dir, 'server.sock');
    const server = createServer();
    const ws = new WebSocketServer({ server });
    let connections = 0;
    const calls = [];
    const replies = [];
    let active;
    ws.on('connection', (socket) => {
      connections += 1;
      active = socket;
      socket.on('message', (raw) => {
        const req = JSON.parse(raw);
        calls.push(req);
        const { id, method, params } = req;
        const send = (message) => socket.send(JSON.stringify(message));
        if (!method) {
          replies.push(req);
          return;
        }
        if (id === undefined) return;
        const t = thread(
          params?.threadId,
          params?.threadId === 'origin' ? ['waitingOnApproval'] : undefined,
        );
        if (['idle', 'no-rollout'].includes(params?.threadId)) t.status = { type: 'idle' };
        switch (method) {
          case 'thread/read':
            return send({ id, result: { thread: t } });
          case 'thread/turns/list':
            return send({ id, result: { data: [turn] } });
          case 'thread/items/list':
            return send({ id, result: { data: [] } });
          case 'thread/resume':
            if (params.threadId === 'no-rollout')
              return send({
                id,
                error: { code: -32600, message: 'no rollout found for thread id no-rollout' },
              });
            if (params.threadId === 'old-daemon' && params.excludeTurns)
              return send({
                id,
                error: { code: -32602, message: 'list_turns is not supported yet' },
              });
            send({ id, result: { thread: t, serviceTier: 'priority' } });
            return params.threadId === 'foreign' && send(question(params.threadId));
          case 'model/list':
            return send({
              id,
              result: { data: [{ model: 'test', serviceTiers: [{ id: 'priority' }] }] },
            });
          case 'turn/start':
            return send({ id, result: { turn } });
          case 'config/read':
            return send({ id, result: { config: {} } });
          case 'turn/steer':
            return send({ id, result: { turnId: turn.id } });
          case 'silent/write':
            return;
          case 'drop/write':
            return socket.terminate();
          default:
            return send({ id, result: {} });
        }
      });
    });
    server.listen(socketPath);
    await once(server, 'listening');
    const entry = { id: 'codex', transport: 'daemon', socketPath, daemonAutoStart: false };
    const client = new CodexClient(entry, { timeout: 150, reconnectDelay: 25 });
    const backend = new CodexBackend(entry, client);
    try {
      assert.equal((await backend.live('origin')).pendingAction.originClientOnly, true);
      assert.equal((await backend.live('foreign')).pendingAction.questions[0].id, 'choice');
      await client.prepare('old-daemon');
      assert.deepEqual(
        calls
          .filter((m) => m.method === 'thread/resume' && m.params.threadId === 'old-daemon')
          .map((m) => m.params),
        [{ threadId: 'old-daemon', excludeTurns: true }, { threadId: 'old-daemon' }],
      );
      const resumes = calls.filter((m) => m.method === 'thread/resume');
      assert.ok(resumes.every((m) => !('approvalPolicy' in m.params) && !('sandbox' in m.params)));
      assert.equal((await backend.live('foreign')).thread.serviceTier, 'priority');
      await assert.rejects(backend.settings('foreign', { serviceTier: 'unknown' }), {
        code: 'speedUnsupported',
      });
      await backend.settings('foreign', { serviceTier: 'priority' });
      assert.equal(
        calls.find((m) => m.method === 'thread/settings/update').params.serviceTier,
        'priority',
      );
      await client.send('idle', 'new turn fixture', 'idle-input');
      const start = calls.find((m) => m.method === 'turn/start');
      assert.equal(start.params.approvalPolicy, undefined);
      assert.equal(start.params.sandboxPolicy, undefined);
      await client.send('no-rollout', 'first turn from the web', 'no-rollout-input');
      assert.ok(calls.some((m) => m.method === 'turn/start' && m.params.threadId === 'no-rollout'));
      assert.equal((await client.send('foreign', 'steer', 'input')).id, turn.id);
      assert.equal((await backend.interruptRunning('foreign')).interrupted, true);
      await backend.respond('foreign', '91', { choice: 'A' });
      await client.request('sentinel');
      assert.deepEqual(replies[0], { id: 91, result: { answers: { choice: { answers: ['A'] } } } });

      const resolved = once(client, 'notification');
      active.send(JSON.stringify(question('foreign')));
      active.send(
        JSON.stringify({
          method: 'serverRequest/resolved',
          params: { threadId: 'foreign', requestId: 91 },
        }),
      );
      await resolved;
      assert.equal((await backend.snapshot('foreign')).pendingAction.originClientOnly, true);

      const delivered = once(client, 'serverRequest');
      active.send(
        JSON.stringify({
          id: 92,
          method: 'item/commandExecution/requestApproval',
          params: {
            threadId: 'origin',
            turnId: turn.id,
            command: 'test',
            availableDecisions: ['decline'],
          },
        }),
      );
      await delivered;
      assert.equal((await backend.live('origin')).pendingAction.canApprove, false);
      await backend.respond('origin', '92', 'decline');
      await client.request('sentinel');
      assert.deepEqual(replies[1], { id: 92, result: { decision: 'decline' } });

      await assert.rejects(client.request('silent/write'), {
        outcome: 'uncertain',
        code: 'codexTimeout',
      });
      await assert.rejects(client.request('drop/write'), {
        outcome: 'uncertain',
        code: 'codexDisconnected',
      });
      for (let i = 0; i < 30 && connections < 2; i++) await delay(10);
      assert.equal(connections, 2);
      await client.request('sentinel');
      assert.equal(calls.filter((m) => m.method === 'silent/write').length, 1);
      assert.equal(calls.filter((m) => m.method === 'drop/write').length, 1);
    } finally {
      await client.close();
      await new Promise((resolve) => ws.close(resolve));
      await new Promise((resolve) => server.close(resolve));
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test('daemon startup uses the configured backends environment and reports failures without exposing output', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'everysession-daemon-start-'));
  try {
    const socketPath = join(dir, 'missing.sock');
    const launch = join(dir, 'launch.mjs'),
      log = join(dir, 'launch.json');
    await writeFile(
      launch,
      "import { writeFileSync } from 'node:fs'; writeFileSync(process.env.LOG, JSON.stringify([process.argv.slice(2), process.env.HTTPS_PROXY])); process.exit(7);",
    );
    const entry = {
      transport: 'daemon',
      socketPath,
      command: [process.execPath, launch],
      env: { LOG: log, HTTPS_PROXY: 'http://127.0.0.1:28990' },
    };
    const client = new CodexClient(entry, { platform: 'linux' });
    const readonly = new CodexClient({ ...entry, daemonAutoStart: false }, { platform: 'linux' });
    try {
      await assert.rejects(readonly.request('thread/list'), { code: 'codexDaemonSocketMissing' });
      await assert.rejects(client.request('thread/list'), {
        code: 'codexDaemonStartFailed',
        params: { status: 7 },
      });
      assert.deepEqual(JSON.parse(await readFile(log, 'utf8')), [
        ['app-server', 'daemon', 'start'],
        'http://127.0.0.1:28990',
      ]);
    } finally {
      await client.close();
      await readonly.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test(
  'Windows daemon transport relays the WebSocket over the CLI pipe without stat or write replay',
  { skip: process.platform === 'win32' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'everysession-daemon-relay-'));
    const socketPath = join(dir, 'daemon.sock');
    const relay = join(dir, 'relay.mjs');
    const server = createServer();
    const ws = new WebSocketServer({ server });
    const calls = [];
    ws.on('connection', (connection) => {
      connection.on('message', (raw) => {
        const { id, method } = JSON.parse(raw);
        calls.push(method);
        if (method === 'drop/write') connection.terminate();
        else if (id !== undefined) connection.send(JSON.stringify({ id, result: { method } }));
      });
    });
    server.listen(socketPath);
    await once(server, 'listening');
    await writeFile(
      relay,
      `import { createConnection } from 'node:net';
       import assert from 'node:assert/strict';
       assert.deepEqual(process.argv.slice(2), ['app-server', 'proxy', '--sock', 'native-only']);
       const socket = createConnection(${JSON.stringify(socketPath)});
       process.stdin.pipe(socket).pipe(process.stdout);
       socket.on('close', () => process.exit());`,
    );
    const backend = loadBackend(
      {
        id: 'codex',
        daemonAutoStart: false,
        socketPath: 'native-only',
        command: [process.execPath, relay],
      },
      dir,
      'win32',
    );
    const client = backend.client;
    try {
      assert.equal(backend.capability.transport, 'daemon');
      assert.equal(backend.capability.desktopIpc, false);
      assert.deepEqual(await client.request('thread/list'), { method: 'thread/list' });
      await assert.rejects(client.request('drop/write'), {
        code: 'codexDisconnected',
        outcome: 'uncertain',
      });
      assert.deepEqual(await client.request('thread/list'), { method: 'thread/list' });
      assert.equal(calls.filter((method) => method === 'drop/write').length, 1);
    } finally {
      await backend.close();
      await new Promise((resolve) => ws.close(resolve));
      await new Promise((resolve) => server.close(resolve));
      await rm(dir, { recursive: true, force: true });
    }
  },
);
