import { testPort } from './ports.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  appendFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { WebSocketServer } from 'ws';

const repo = (path) => fileURLToPath(new URL('../' + path, import.meta.url));
import { WATCHED_SESSION, appendDevEvent, devRolloutPath } from '../dev/fake-backend.mjs';
import { Journal } from '../connector/journal.mjs';
test('connector persists submission receipts, serializes stop with send, cancels queued work and transfers files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-connector-'));
  const wss = new WebSocketServer({ host: '127.0.0.1', port: testPort(import.meta.url) });
  await new Promise((r) => wss.on('listening', r));
  const fake = join(dir, 'fake.mjs'),
    count = join(dir, 'count');
  writeFileSync(
    fake,
    `import{EventEmitter}from'node:events';import{writeFileSync,readFileSync,existsSync}from'node:fs';export class Codex extends EventEmitter{constructor(){super();this.turn={id:'old',status:'completed',items:[{type:'agentMessage',id:'a',text:'old'}]};}async snapshot(){return{thread:{id:'t',cwd:${JSON.stringify(dir)},status:{type:this.turn.status==='inProgress'?'active':'idle'}},turns:[this.turn]};}async prepare(){}async send(_id,text,inputId){let n=existsSync(${JSON.stringify(count)})?Number(readFileSync(${JSON.stringify(count)},'utf8')):0;writeFileSync(${JSON.stringify(count)},String(n+1));this.turn={id:inputId,status:'inProgress',items:[{type:'userMessage',id:'u',text}]};return this.turn;}async interrupt(){this.turn.status='interrupted';}async writeFile(_id,path,data){this.file=data;}async readFile(){return this.file;}async close(){}}`,
  );
  const cfg = join(dir, 'agent.json');
  writeFileSync(
    cfg,
    JSON.stringify({
      id: 'test',
      url: `ws://127.0.0.1:${wss.address().port}/agent`,
      token: 'test',
      dataDir: join(dir, 'data'),
      backends: [{ id: 'codex', name: 'Codex', module: fake, sessionsDir: join(dir, 'sessions') }],
    }),
  );
  let child, ws;
  const results = new Map();
  const nextConnection = () =>
    new Promise((r) =>
      wss.once('connection', (socket) => {
        ws = socket;
        ws.on('message', (raw) => {
          const m = JSON.parse(raw);
          if (m.type === 'result') {
            results.get(m.id)?.(m);
            results.delete(m.id);
          }
        });
        r();
      }),
    );
  async function launch() {
    const connected = nextConnection();
    child = spawn(process.execPath, [repo('dev/agent.mjs'), cfg], {
      stdio: 'ignore',
      env: {
        ...process.env,
        EVERYSESSION_BRIDGE_FILE: cfg + '.bridge.json',
        EVERYSESSION_BRIDGE_PORT: testPort(import.meta.url),
      },
    });
    await connected;
  }
  const rpc = (id, method, args = { session: 't' }) =>
    new Promise((r, reject) => {
      const timer = setTimeout(() => reject(Error('timeout ' + method)), 5000);
      results.set(id, (m) => {
        clearTimeout(timer);
        m.error ? reject(Error(m.error)) : r(m.result);
      });
      ws.send(JSON.stringify({ type: 'request', backend: 'codex', id, method, args }));
    });
  const delay = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    await launch();
    assert.equal((await rpc('one', 'send', { session: 't', text: 'first' })).queued, true);
    await delay(3500);
    assert.equal(readFileSync(count, 'utf8'), '1');
    await rpc('one', 'send', { session: 't', text: 'first' });
    assert.equal(readFileSync(count, 'utf8'), '1');
    await rpc('two', 'send', { session: 't', text: 'second' });
    assert.equal((await rpc('stop', 'stop')).interrupted, true);
    assert.equal((await rpc('queue', 'queue')).find((r) => r.id === 'two').state, 'cancelled');
    const upload = await rpc('upload', 'writeFile', {
      session: 't',
      name: 'result.txt',
      data: Buffer.alloc(5 * 1024 * 1024, 65).toString('base64'),
    });
    const download = await rpc('download', 'readFile', { session: 't', path: upload.path });
    assert.equal(Buffer.from(download.data, 'base64').length, 5 * 1024 * 1024);
    // Where a cited path is, without reading it: the same resolution as a
    // download (relative to the session directory, else the one file below it).
    mkdirSync(join(dir, 'reports', 'final'), { recursive: true });
    writeFileSync(join(dir, 'reports', 'final', 'summary.md'), 'done');
    assert.deepEqual(await rpc('locate', 'locate', { session: 't', path: 'final/summary.md' }), {
      path: join(dir, 'reports', 'final', 'summary.md'),
      exists: true,
      size: 4,
    });
    const missing = await rpc('locate-missing', 'locate', { session: 't', path: 'no/such.txt' });
    assert.deepEqual(missing, { path: join(dir, 'no', 'such.txt'), exists: false, size: null });
    assert.ok(readFileSync(join(dir, 'data', 'requests.json')).length < 10000);
    assert.equal(
      (await rpc('upload', 'writeFile', { session: 't', name: 'result.txt', data: 'dA==' })).path,
      upload.path,
    );
    child.kill('SIGTERM');
    await new Promise((r) => child.once('exit', r));
    const journal = join(dir, 'data', 'requests.json'),
      prior = JSON.parse(readFileSync(journal, 'utf8'));
    prior.push({
      id: 'legacy-upload',
      backend: 'codex',
      method: 'writeFile',
      state: 'done',
      args: {
        session: 't',
        name: 'old.txt',
        data: Buffer.alloc(5 * 1024 * 1024).toString('base64'),
      },
      result: { path: '/old.txt' },
      created: Date.now(),
    });
    writeFileSync(journal, JSON.stringify(prior));
    await launch();
    assert.equal(
      (await rpc('legacy-upload', 'writeFile', { session: 't', name: 'old.txt', data: 'dA==' }))
        .path,
      '/old.txt',
    );
    assert.ok(readFileSync(journal).length < 10000);
    await rpc('one', 'send', { session: 't', text: 'first' });
    await delay(500);
    assert.equal(readFileSync(count, 'utf8'), '1');
  } finally {
    if (child && child.exitCode === null) {
      const exited = new Promise((r) => child.once('exit', r));
      child.kill('SIGTERM');
      await exited;
    }
    for (const s of wss.clients) s.terminate();
    await new Promise((r) => wss.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v2 connector advertises capabilities and merges history pages without transferring command output', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-v2-'));
  const wss = new WebSocketServer({ host: '127.0.0.1', port: testPort(import.meta.url) });
  await new Promise((r) => wss.on('listening', r));
  const cfg = join(dir, 'agent.json');
  writeFileSync(
    cfg,
    JSON.stringify({
      id: 'test',
      url: `ws://127.0.0.1:${wss.address().port}/agent`,
      token: 'test',
      dataDir: join(dir, 'data'),
      backends: [
        {
          id: 'codex',
          module: repo('dev/fake-backend.mjs'),
          sessionsDir: join(dir, 'sessions'),
        },
      ],
    }),
  );
  const results = new Map(),
    events = [];
  const connection = new Promise((r) =>
    wss.once('connection', (ws) => {
      ws.on('message', (raw) => {
        const m = JSON.parse(raw);
        events.push(m);
        results.get(m.id)?.(m);
        results.delete(m.id);
      });
      r(ws);
    }),
  );
  const child = spawn(process.execPath, [repo('dev/agent.mjs'), cfg], {
    stdio: 'ignore',
    env: {
      ...process.env,
      EVERYSESSION_BRIDGE_FILE: cfg + '.bridge.json',
      EVERYSESSION_BRIDGE_PORT: testPort(import.meta.url),
      EVERYSESSION_DEV_SESSIONS: join(dir, 'sessions'),
    },
  });
  try {
    const ws = await connection;
    const rpc = (id, method, args = {}) =>
      new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(Error('timeout')), 5000);
        results.set(id, (m) => {
          clearTimeout(timeout);
          m.error ? reject(Error(m.error)) : resolve(m.result);
        });
        ws.send(JSON.stringify({ type: 'request', id, backend: 'codex', method, args }));
      });
    const index = await rpc('index', 'index');
    assert.equal(index.rows.length, 200);
    assert.equal(index.complete, true);
    assert.equal(events.find((e) => e.type === 'hello').protocol, 2);
    assert.ok(events.some((e) => e.type === 'tasks'));
    const page = await rpc('history', 'history', { session: 'idle', limit: 10 });
    assert.equal(page.turns.length, 10);
    assert.equal(page.nextCursor, '10');
    const next = await rpc('next', 'history', {
      session: 'idle',
      cursor: page.nextCursor,
      limit: 10,
    });
    assert.equal(next.turns[0].id, 'idle-turn-10');
    const live = await rpc('live', 'live', { session: 'running' });
    assert.equal(live.turns.length, 2);
    assert.equal(
      live.activity.entries.find((e) => e.item.type === 'commandExecution').item.aggregatedOutput,
      undefined,
    );
    const items = await rpc('items', 'items', { session: 'running', turnId: 'running-turn-0' });
    assert.equal(
      items.entries.find((e) => e.item.type === 'commandExecution').item.aggregatedOutput.length,
      4000,
    );
    assert.deepEqual(events.find((e) => e.type === 'hello').push, ['index']);
    assert.equal(events.find((e) => e.type === 'hello').backends[0].nativeInput, true);
    await rpc('native-reply', 'send', { session: 'running', text: 'answer while running' });
    const start = Date.now();
    let queue;
    do {
      queue = await rpc('queue-native-' + Date.now(), 'queue', { session: 'running' });
      if (queue.find((r) => r.id === 'native-reply')?.state === 'started') break;
      await new Promise((r) => setTimeout(r, 25));
    } while (Date.now() - start < 2000);
    assert.equal(queue.find((r) => r.id === 'native-reply')?.state, 'started');
    await rpc('native-reply', 'send', { session: 'running', text: 'answer while running' });
    assert.equal(
      (await rpc('native-live', 'live', { session: 'running' })).turns.filter(
        (t) => t.id === 'native-reply',
      ).length,
      1,
    );

    const derived = await rpc('derived', 'live', { session: WATCHED_SESSION });
    assert.equal(derived.thread.status.derived, true);
    assert.equal(derived.activity.entries.length, 30);
    for (const [marker, expected] of [
      ['task_complete', 'notLoaded'],
      ['task_started', 'active'],
      ['turn_aborted', 'notLoaded'],
    ]) {
      const from = events.length,
        start = Date.now();
      appendDevEvent(join(dir, 'sessions'), marker);
      while (
        !events
          .slice(from)
          .some(
            (e) =>
              e.type === 'index' &&
              e.rows.some((r) => r.id === WATCHED_SESSION && r.status.type === expected),
          )
      ) {
        if (Date.now() - start > 2900) throw Error('Rollout push timeout ' + marker);
        await new Promise((r) => setTimeout(r, 25));
      }
      const all = await rpc('index-' + marker, 'index');
      assert.equal(all.rows.find((r) => r.id === WATCHED_SESSION).status.type, expected);
      assert.equal(
        (await rpc('live-' + marker, 'live', { session: WATCHED_SESSION })).thread.status.type,
        expected,
      );
    }
  } finally {
    const exited = new Promise((r) => child.once('exit', r));
    child.kill('SIGTERM');
    await exited;
    for (const ws of wss.clients) ws.terminate();
    await new Promise((r) => wss.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});
