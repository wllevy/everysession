import { testPort } from './ports.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  appendFileSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import {
  readTurns,
  readSummary,
  sessionFiles,
  buildTurns,
} from '../backends/claude-transcript.mjs';
import { SessionProcess } from '../backends/claude-session.mjs';
import { ClaudeCli, loadCredentials, liveProcesses } from '../backends/claude-cli.mjs';
import { ClaudeBackend } from '../backends/claude.mjs';
import * as fake from '../dev/fake-claude.mjs';
const repo = (path) => fileURLToPath(new URL('../' + path, import.meta.url));
const until = async (check, ms = 8000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 25)))
    if (await check()) return;
  throw Error('condition timeout');
};
function workspace() {
  const dir = mkdtempSync(join(tmpdir(), 'claude-cli-'));
  const config = join(dir, 'config'),
    data = join(dir, 'data'),
    cwd = join(dir, 'project');
  for (const d of [config, data, cwd]) mkdirSync(d, { recursive: true });
  return { dir, config, data, cwd };
}

test('transcripts become turns: answers, tools, interrupts, slash commands and pages', async () => {
  const w = workspace();
  try {
    const turns = Array.from({ length: 24 }, (_, i) => ({
      prompt: 'question ' + i,
      answer: 'answer ' + i,
      tool: i % 2 ? 'ls' : undefined,
    }));
    const file = fake.writeTranscript(w.config, {
      id: '11111111-1111-4111-8111-111111111111',
      cwd: w.cwd,
      title: 'Titled',
      turns,
      open: 'still working',
    });
    appendFileSync(
      file,
      JSON.stringify({
        parentUuid: null,
        isSidechain: false,
        type: 'user',
        message: { role: 'user', content: '<command-name>/model</command-name>' },
        uuid: 'cmd',
        timestamp: new Date().toISOString(),
      }) + '\n',
    );
    // Claude's generated title, written after the user's /rename, does not replace it.
    appendFileSync(
      file,
      JSON.stringify({ type: 'ai-title', aiTitle: 'Generated', sessionId: 'x' }) + '\n',
    );
    const first = await readTurns(file, { limit: 10 });
    assert.equal(first.title, 'Titled');
    const untitled = fake.writeTranscript(w.config, {
      id: '11111111-1111-4111-8111-111111111112',
      cwd: w.cwd,
      turns: turns.slice(0, 1),
    });
    appendFileSync(
      untitled,
      JSON.stringify({ type: 'ai-title', aiTitle: 'Generated', sessionId: 'x' }) + '\n',
    );
    assert.equal((await readSummary(untitled)).title, 'Generated');
    assert.equal(first.turns.length, 10);
    const last = first.turns.at(-1);
    assert.equal(last.items[0].text, 'still working');
    assert.equal(last.status, 'open');
    const done = first.turns.at(-2);
    assert.equal(done.status, 'completed');
    assert.equal(done.items.at(-1).phase, 'final_answer');
    assert.equal(done.items.find((i) => i.type === 'commandExecution').status, 'completed');
    const second = await readTurns(file, { before: Number(first.nextCursor), limit: 10 });
    const third = await readTurns(file, { before: Number(second.nextCursor), limit: 10 });
    assert.equal(second.turns.length + third.turns.length, 15);
    assert.equal(third.turns[0].items[0].text, 'question 0');
    assert.equal(third.nextCursor, null);
    appendFileSync(
      file,
      JSON.stringify({
        parentUuid: null,
        isSidechain: false,
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'text', text: '[Request interrupted by user]' }],
        },
        uuid: 'x',
        timestamp: new Date().toISOString(),
      }) + '\n',
    );
    assert.equal((await readTurns(file, { limit: 1 })).turns[0].status, 'interrupted');
    assert.equal((await sessionFiles(join(w.config, 'projects'))).length, 2);
  } finally {
    rmSync(w.dir, { recursive: true, force: true });
  }
});

// Waits until a send of this connector has its outcome.
const settled = (cli, turnId) => until(() => cli.finished.get(turnId)?.turn.completedAt, 15000);

test('a message sent again after a failed send is its own turn', async () => {
  const w = workspace();
  const cli = new ClaudeCli({ id: 'claude', configDir: w.config }, w.data, fake);
  try {
    const id = '33333333-3333-4333-8333-333333333333';
    const file = fake.writeTranscript(w.config, {
      id,
      cwd: w.cwd,
      turns: [
        { prompt: 'same words', answer: 'API Error: 503' },
        { prompt: 'same words', answer: 'real answer' },
      ],
    });
    const [first, second] = (await readTurns(file)).turns;
    const run = (turn, status, answer) => ({
      id: turn.id,
      status,
      startedAt: turn.startedAt,
      completedAt: turn.startedAt + 20,
      ...(status === 'failed' ? { error: { message: 'API Error: 503' } } : {}),
      items: [turn.items[0], { id: turn.id + ':a', type: 'agentMessage', text: answer }],
    });
    cli.finished.set(first.id, {
      session: id,
      at: Date.now(),
      turn: run(first, 'failed', 'API Error: 503'),
    });
    cli.finished.set(second.id, {
      session: id,
      at: Date.now(),
      turn: run(second, 'completed', 'real answer'),
    });
    const snap = await cli.snapshot(id);
    assert.deepEqual(
      snap.turns.map((t) => [t.id, t.status, t.items.at(-1).text]),
      [
        [second.id, 'completed', 'real answer'],
        [first.id, 'failed', 'API Error: 503'],
      ],
    );
  } finally {
    await cli.close();
    rmSync(w.dir, { recursive: true, force: true });
  }
});

test('runs continue sessions in place, ask questions, stop, fork and respect terminal use', async () => {
  const w = workspace();
  const cli = new ClaudeCli(
    {
      id: 'claude',
      configDir: w.config,
      idleCloseMs: 50,
      execution: 'yolo',
      env: { EVERYSESSION_DEMO_LANG: 'zh-CN' },
    },
    w.data,
    fake,
  );
  try {
    const id = '22222222-2222-4222-8222-222222222222';
    fake.writeTranscript(w.config, {
      id,
      cwd: w.cwd,
      turns: [{ prompt: 'earlier', answer: 'before' }],
    });
    assert.equal((await cli.list())[0].id, id);
    // Continue an existing transcript; the run's turn keeps the request ID.
    await cli.send(id, 'continue here', 'request-1');
    await settled(cli, 'request-1');
    let snap = await cli.snapshot(id);
    assert.equal(snap.turns[0].id, 'request-1');
    assert.equal(snap.turns[0].status, 'completed');
    assert.equal(snap.turns[0].items.at(-1).phase, 'final_answer');
    assert.equal(snap.turns.length, 2);
    assert.equal(
      snap.turns[0].items.find((i) => i.type === 'commandExecution').status,
      'completed',
    );
    // Questions wait for the user and carry structured options.
    await cli.send(id, '请提问', 'request-2');
    await until(() => cli.live.get(id)?.pending);
    snap = await cli.snapshot(id);
    assert.equal(snap.thread.status.activeFlags[0], 'waitingOnUserInput');
    assert.deepEqual(
      snap.pendingAction.questions[0].options.map((o) => o.label),
      ['界面', '后端'],
    );
    await assert.rejects(cli.respond(id, snap.pendingAction.id, {}), {
      code: 'answerAllQuestions',
    });
    await cli.respond(id, snap.pendingAction.id, { 0: '后端' });
    await settled(cli, 'request-2');
    assert.match((await cli.snapshot(id)).turns[0].items.at(-1).text, /后端/);
    // Stop interrupts only this connector's run.
    await cli.send(id, '慢一点', 'request-3');
    await cli.interrupt(id, 'request-3');
    assert.equal((await cli.snapshot(id)).turns[0].status, 'interrupted');
    // The idle process ends; a terminal working on the session holds new runs back.
    await until(() => !cli.live.has(id));
    mkdirSync(join(w.config, 'sessions'));
    writeFileSync(
      join(w.config, 'sessions', process.pid + '.json'),
      JSON.stringify({
        pid: process.pid,
        sessionId: id,
        status: 'busy',
        statusUpdatedAt: Date.now(),
      }),
    );
    assert.equal(liveProcesses(w.config).get(id).busy, true);
    assert.equal((await cli.snapshot(id)).thread.status.type, 'active');
    await assert.rejects(cli.send(id, 'again', 'request-4'), (e) => e.outcome === 'retryable');
    // New sessions exist before their first turn; copies fork the source.
    const created = await cli.create({ cwd: w.cwd, settings: { effort: 'high' } }, 'create-1');
    assert.equal((await cli.create({ cwd: w.cwd }, 'create-1')).id, created.id);
    assert.ok((await cli.list()).some((t) => t.id === created.id && t.reasoningEffort === 'high'));
    await cli.send(created.id, 'first', 'request-5');
    await settled(cli, 'request-5');
    assert.equal((await cli.snapshot(created.id)).turns.length, 1);
    await until(() => !cli.live.has(created.id));
    const copy = await cli.create({ sourceId: created.id }, 'create-2');
    await cli.send(copy.id, 'in the copy', 'request-6');
    await settled(cli, 'request-6');
    assert.equal((await cli.snapshot(copy.id)).turns.length, 2);
  } finally {
    await cli.close();
    rmSync(w.dir, { recursive: true, force: true });
  }
});

test('the session process outlives its turn while background work runs, and answers each send', async () => {
  const w = workspace();
  const cli = new ClaudeCli(
    {
      id: 'claude',
      configDir: w.config,
      idleCloseMs: 50,
      execution: 'yolo',
      env: { EVERYSESSION_DEMO_LANG: 'en' },
    },
    w.data,
    fake,
  );
  try {
    const id = '44444444-4444-4444-8444-444444444444';
    fake.writeTranscript(w.config, { id, cwd: w.cwd, turns: [{ prompt: 'start', answer: 'ok' }] });
    // Background task: the turn ends, the task and its follow-up turn still run.
    await cli.send(id, 'Collect diagnostics in the background', 'bg-1');
    await settled(cli, 'bg-1');
    let snap = await cli.snapshot(id);
    assert.equal(snap.turns[0].status, 'completed');
    assert.match(snap.turns[0].items.at(-1).text, /started collecting build diagnostics/);
    assert.ok(cli.live.has(id), 'process kept for the background task');
    assert.equal(snap.thread.status.type, 'active');
    assert.deepEqual(snap.thread.backgroundTasks, ['Collect build diagnostics']);
    // The task finishes, the CLI runs its own turn, then the idle process closes.
    await until(() => !cli.live.has(id));
    // That turn shows on its own, after the send that started the task.
    const turns = (await cli.snapshot(id)).turns;
    assert.deepEqual(
      turns.slice(0, 2).map((t) => [t.id, t.status, t.items[0].origin]),
      [
        [turns[0].id, 'completed', 'notification'],
        ['bg-1', 'completed', undefined],
      ],
    );
    assert.ok(turns[0].items.some((i) => /background task finished/.test(i.text || '')));
    assert.ok(!turns.some((t) => /task-notification/.test(t.items[0].text)));
    // A stale notification turn before the prompt does not answer the send.
    await cli.send(id, 'Check after the stale notification', 'stale-1');
    await settled(cli, 'stale-1');
    snap = await cli.snapshot(id);
    assert.equal(snap.turns[0].id, 'stale-1');
    assert.match(snap.turns[0].items.at(-1).text, /Done: Check after the stale notification/);
    // A message sent while a turn runs is answered after it, as its own send.
    await cli.send(id, '慢的任务', 'busy-1');
    await new Promise((r) => setTimeout(r, 300));
    await cli.send(id, '追加的要求', 'busy-2');
    await settled(cli, 'busy-2');
    snap = await cli.snapshot(id);
    assert.equal(cli.finished.get('busy-1').turn.status, 'completed');
    assert.match(snap.turns[0].items.at(-1).text, /追加的要求/);
    assert.match(snap.turns[1].items.at(-1).text, /慢的任务/);
  } finally {
    await cli.close();
    rmSync(w.dir, { recursive: true, force: true });
  }
});

test('shell credentials are read from export lines only for the named variables', async () => {
  const w = workspace();
  try {
    const profile = join(w.dir, 'profile');
    writeFileSync(
      profile,
      'export ANTHROPIC_API_KEY="sk-test"\nexport OTHER=1\n# export ANTHROPIC_BASE_URL=x\n',
    );
    assert.deepEqual(
      await loadCredentials({
        type: 'shell',
        file: profile,
        names: ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL'],
      }),
      { ANTHROPIC_API_KEY: 'sk-test' },
    );
  } finally {
    rmSync(w.dir, { recursive: true, force: true });
  }
});

test('named API credentials reach the CLI without inherited subscription credentials', async () => {
  const w = workspace();
  const original = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  const profile = join(w.dir, 'api.env');
  writeFileSync(
    profile,
    'export NOVEL_ANTHROPIC_BASE_URL="https://api.example.test"\nexport NOVEL_ANTHROPIC_API_KEY="test-api-key"\nexport OTHER="ignored"\n',
  );
  process.env.CLAUDE_CODE_OAUTH_TOKEN = 'stale-subscription-token';
  const cli = new ClaudeCli(
    {
      id: 'claude',
      configDir: w.config,
      credentials: {
        type: 'shell',
        file: profile,
        variables: {
          ANTHROPIC_BASE_URL: 'NOVEL_ANTHROPIC_BASE_URL',
          ANTHROPIC_API_KEY: 'NOVEL_ANTHROPIC_API_KEY',
        },
      },
    },
    w.data,
    fake,
  );
  try {
    const { env } = await cli.options(w.cwd);
    assert.equal(env.ANTHROPIC_BASE_URL, 'https://api.example.test');
    assert.equal(env.ANTHROPIC_API_KEY, 'test-api-key');
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
    assert.equal(env.CLAUDE_CONFIG_DIR, w.config);
    assert.equal(env.NOVEL_ANTHROPIC_API_KEY, undefined);
    assert.equal(process.env.CLAUDE_CODE_OAUTH_TOKEN, 'stale-subscription-token');
    await assert.rejects(
      loadCredentials({
        type: 'shell',
        file: profile,
        variables: {
          ANTHROPIC_BASE_URL: 'MISSING_ENDPOINT',
        },
      }),
      { code: 'claudeCredentialVariable', params: { name: 'MISSING_ENDPOINT' } },
    );
  } finally {
    if (original === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    else process.env.CLAUDE_CODE_OAUTH_TOKEN = original;
    await cli.close();
    rmSync(w.dir, { recursive: true, force: true });
  }
});

test('the connector reports Claude submissions through to completion', async () => {
  const w = workspace();
  const wss = new WebSocketServer({ host: '127.0.0.1', port: testPort(import.meta.url) });
  await new Promise((r) => wss.on('listening', r));
  const id = '33333333-3333-4333-8333-333333333333';
  fake.writeTranscript(w.config, { id, cwd: w.cwd, turns: [{ prompt: 'hi', answer: 'hello' }] });
  const cfg = join(w.dir, 'agent.json');
  writeFileSync(
    cfg,
    JSON.stringify({
      id: 'test',
      url: `ws://127.0.0.1:${wss.address().port}/agent`,
      token: 't',
      dataDir: w.data,
      backends: [
        {
          id: 'claude',
          name: 'Claude Code',
          endpoint: 'claude',
          configDir: w.config,
          sdkModule: repo('dev/fake-claude.mjs'),
        },
      ],
    }),
  );
  const child = spawn(process.execPath, [repo('dev/agent.mjs'), cfg], {
    stdio: 'ignore',
    env: {
      ...process.env,
      EVERYSESSION_BRIDGE_FILE: cfg + '.bridge.json',
      EVERYSESSION_BRIDGE_PORT: testPort(import.meta.url),
    },
  });
  try {
    const socket = await new Promise((r) => wss.once('connection', r));
    const messages = [];
    socket.on('message', (raw) => messages.push(JSON.parse(raw)));
    await until(() => messages.some((m) => m.type === 'hello'));
    const hello = messages.find((m) => m.type === 'hello').backends[0];
    assert.equal(hello.respond, true);
    assert.equal(hello.executionMode, 'default');
    assert.deepEqual(hello.methods, ['index', 'live', 'history', 'locate', 'previewFile', 'quota']);
    const call = (method, args, rid = 'r-' + Math.random()) => {
      socket.send(JSON.stringify({ type: 'request', id: rid, backend: 'claude', method, args }));
      return until(() => messages.some((m) => m.type === 'result' && m.id === rid)).then(() =>
        messages.find((m) => m.type === 'result' && m.id === rid),
      );
    };
    const index = await call('index', {});
    assert.equal(index.result.rows[0].id, id);
    assert.equal(index.result.rows[0].status.type, 'idle');
    await call('send', { session: id, text: 'from the web' }, 'web-send');
    await until(() =>
      messages.some(
        (m) =>
          m.type === 'tasks' &&
          m.entries.some((e) => e.id === 'web-send' && e.state === 'completed'),
      ),
    );
    const live = await call('live', { session: id });
    assert.equal(live.result.turns[0].id, 'web-send');
    assert.equal(live.result.turns[0].items.at(-1).phase, 'final_answer');
  } finally {
    child.kill();
    wss.close();
    await new Promise((r) => child.once('exit', r));
    rmSync(w.dir, { recursive: true, force: true });
  }
});

test('Claude applies model and Fast defaults and reloads a compact threshold on the next turn', async () => {
  const w = workspace();
  const launches = [];
  const backend = new ClaudeBackend({ id: 'claude', configDir: w.config }, w.data, {
    ...fake,
    query(args) {
      const { options } = args;
      if (options.sessionId || options.resume)
        launches.push([
          options.sessionId || options.resume,
          options.model,
          options.effort,
          options.settings?.fastMode,
          options.settings?.autoCompactWindow,
        ]);
      return fake.query(args);
    },
  });
  try {
    backend.client.catalog = {
      at: Date.now(),
      models: [{ id: 'test-opus', serviceTiers: [{ id: 'fast' }] }],
    };
    backend.applyHubSettings({
      backend: { model: 'test-opus', effort: 'low', serviceTier: 'fast', compactWindow: 100000 },
    });
    const { id } = await backend.createSession({ cwd: w.cwd }, 'policy-create');
    await backend.client.send(id, 'first', 'policy-first');
    await settled(backend.client, 'policy-first');
    backend.applyHubSettings({ backend: { compactWindow: 200000 } });
    await backend.client.send(id, 'second', 'policy-second');
    await settled(backend.client, 'policy-second');
    assert.deepEqual(launches, [
      [id, 'test-opus', 'low', true, 100000],
      [id, 'test-opus', 'low', true, 200000],
    ]);
  } finally {
    await backend.close();
    rmSync(w.dir, { recursive: true, force: true });
  }
});

test('live reads show the context in use against the window the CLI reports', async () => {
  const w = workspace();
  const backend = new ClaudeBackend(
    { id: 'claude', configDir: w.config, idleCloseMs: 50 },
    w.data,
    fake,
  );
  try {
    const id = '55555555-5555-4555-8555-555555555555';
    fake.writeTranscript(w.config, {
      id,
      cwd: w.cwd,
      turns: [{ prompt: 'earlier', answer: 'before' }],
    });
    await backend.client.send(id, 'continue', 'request-ctx');
    await settled(backend.client, 'request-ctx');
    assert.deepEqual((await backend.live(id)).thread.context, {
      used: 41504,
      window: 200000,
      autoCompact: 167000,
    });
    // After a compaction the use is unknown until the next response.
    appendFileSync(
      fake.transcriptPath(w.config, w.cwd, id),
      JSON.stringify({
        parentUuid: null,
        isSidechain: false,
        type: 'system',
        subtype: 'compact_boundary',
      }) + '\n',
    );
    assert.equal((await backend.live(id)).thread.context.compacted, true);
  } finally {
    await backend.close();
    rmSync(w.dir, { recursive: true, force: true });
  }
});

test('a message sent while a turn runs shows inside that turn, live and from the transcript', async () => {
  // The CLI writes a folded message as a queued_command attachment.
  const at = (n) => new Date(Date.UTC(2026, 10, 15, 0, 0, n)).toISOString();
  const entries = [
    {
      type: 'user',
      uuid: 'turn-a',
      timestamp: at(0),
      message: { role: 'user', content: '慢命令' },
    },
    {
      type: 'assistant',
      uuid: 'x1',
      timestamp: at(1),
      message: {
        content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'sleep 4' } }],
      },
    },
    {
      type: 'user',
      uuid: 'x2',
      timestamp: at(5),
      message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
    },
    {
      type: 'attachment',
      uuid: 'x3',
      timestamp: at(5),
      attachment: {
        type: 'queued_command',
        commandMode: 'prompt',
        prompt: [{ type: 'text', text: '顺便看看日志' }],
        source_uuid: 'turn-b',
      },
    },
    {
      type: 'attachment',
      uuid: 'x4',
      timestamp: at(5),
      attachment: {
        type: 'queued_command',
        commandMode: 'task-notification',
        prompt: '<task-notification>',
      },
    },
    {
      type: 'attachment',
      uuid: 'x5',
      isMeta: true,
      timestamp: at(5),
      attachment: {
        type: 'queued_command',
        commandMode: 'prompt',
        prompt: '<cross-session-message>',
      },
    },
    {
      type: 'assistant',
      uuid: 'x6',
      timestamp: at(6),
      message: { stop_reason: 'end_turn', content: [{ type: 'text', text: '完成' }] },
    },
  ].map((entry, offset) => ({ entry, offset }));
  const [turn] = buildTurns(entries);
  assert.deepEqual(
    turn.items.map((i) => [i.type, i.id]),
    [
      ['userMessage', 'turn-a'],
      ['commandExecution', 't1'],
      ['userMessage', 'turn-b'],
      ['agentMessage', 'x6:0'],
    ],
  );
  assert.equal(turn.items.at(-1).phase, 'final_answer');

  // Live: the CLI reports the second send started while the first turn runs.
  const notices = [];
  const cli = {
    emit: (_e, m) => notices.push(m),
    live: new Map(),
    finished: new Map(),
    idleClose: 60000,
  };
  const proc = new SessionProcess(cli, 'session');
  const script = [];
  let wake;
  const query = () => ({
    async *[Symbol.asyncIterator]() {
      for (;;) {
        while (!script.length) await new Promise((r) => (wake = r));
        const m = script.shift();
        if (!m) return;
        yield m;
      }
    },
    close() {},
  });
  const push = (...m) => {
    script.push(...m);
    wake?.();
  };
  proc.start(query, {});
  const turn0 = (id, text) => ({
    id,
    status: 'inProgress',
    startedAt: 1,
    items: [{ id, type: 'userMessage', text }],
  });
  proc.send(turn0('turn-a', '慢命令'), []);
  push({
    type: 'assistant',
    uuid: 'a1',
    message: {
      content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'sleep 4' } }],
    },
  });
  proc.send(turn0('turn-b', '顺便看看日志'), []);
  push({ type: 'command_lifecycle', command_uuid: 'turn-b', state: 'started' });
  push({ type: 'assistant', uuid: 'a2', message: { content: [{ type: 'text', text: '完成' }] } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(proc.current.id, 'turn-a');
  assert.deepEqual(
    proc.buffer.map((i) => i.id),
    ['t1', 'turn-b', 'a2:0'],
  );
  push(
    {
      type: 'result',
      subtype: 'success',
      result: '完成',
      user_message_uuids: ['turn-a', 'turn-b'],
    },
    null,
  );
  await proc.done;
  const host = cli.finished.get('turn-a').turn;
  assert.deepEqual(
    host.items.map((i) => i.id),
    ['turn-a', 't1', 'turn-b', 'a2:0'],
  );
  assert.equal(cli.finished.get('turn-b').turn.folded, 'turn-a');
  assert.equal(cli.finished.get('turn-b').turn.status, 'completed');
});

test('compactions show in the turn that ran them, manual or automatic', () => {
  const at = (n) => new Date(Date.UTC(2026, 10, 18, 0, 0, n)).toISOString();
  const entries = [
    { type: 'user', uuid: 'turn-1', timestamp: at(0), message: { role: 'user', content: '说 OK' } },
    {
      type: 'system',
      subtype: 'compact_boundary',
      uuid: 'auto',
      timestamp: at(1),
      compactMetadata: { trigger: 'auto' },
    },
    {
      type: 'assistant',
      uuid: 'a1',
      timestamp: at(2),
      message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'OK' }] },
    },
    // The CLI writes a manual compaction's marker before its /compact line.
    {
      type: 'system',
      subtype: 'compact_boundary',
      uuid: 'manual',
      timestamp: at(3),
      compactMetadata: { trigger: 'manual' },
    },
    {
      type: 'user',
      uuid: 's',
      timestamp: at(3),
      isCompactSummary: true,
      message: { role: 'user', content: 'This session is being continued' },
    },
    {
      type: 'user',
      uuid: 'turn-compact',
      timestamp: at(3),
      message: { role: 'user', content: '<command-name>/compact</command-name>' },
    },
    {
      type: 'user',
      uuid: 'o',
      timestamp: at(3),
      message: { role: 'user', content: '<local-command-stdout>Compacted </local-command-stdout>' },
    },
  ].map((entry, offset) => ({ entry, offset }));
  const turns = buildTurns(entries);
  assert.deepEqual(
    turns.map((t) => [t.id, t.status, t.items.map((i) => i.type).join(',')]),
    [
      ['turn-1', 'completed', 'userMessage,contextCompaction,agentMessage'],
      ['turn-compact', 'completed', 'userMessage,contextCompaction'],
    ],
  );
});

test('a background task notification starts a turn of its own', () => {
  const at = (n) => new Date(Date.UTC(2026, 10, 27, 0, 0, n)).toISOString();
  const entries = [
    {
      type: 'user',
      uuid: 'web',
      timestamp: at(0),
      message: { role: 'user', content: '派给 Codex' },
    },
    {
      type: 'assistant',
      uuid: 'a1',
      timestamp: at(1),
      message: { stop_reason: 'end_turn', content: [{ type: 'text', text: '已派出，等它完成' }] },
    },
    {
      type: 'user',
      uuid: 'note',
      timestamp: at(9),
      promptSource: 'system',
      origin: { kind: 'task-notification' },
      message: {
        role: 'user',
        content:
          '<task-notification>\n<status>completed</status>\n<summary>Background command "Dispatch" completed</summary>\n</task-notification>',
      },
    },
    {
      type: 'assistant',
      uuid: 'a2',
      timestamp: at(10),
      message: {
        stop_reason: 'tool_use',
        content: [{ type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'git diff' } }],
      },
    },
  ].map((entry, offset) => ({ entry, offset }));
  const [web, note] = buildTurns(entries);
  assert.equal(web.status, 'completed');
  assert.deepEqual(
    web.items.map((i) => i.phase),
    [undefined, 'final_answer'],
  );
  assert.equal(note.status, 'open');
  assert.deepEqual(note.items[0], {
    id: 'note',
    type: 'userMessage',
    origin: 'notification',
    text: 'Background command "Dispatch" completed',
  });
  assert.equal(note.items[1].command, 'git diff');
});

test('models the API offers but the CLI does not know yet are listed, newest per family', async () => {
  const w = workspace();
  const server = createServer((req, res) => {
    assert.equal(req.headers['x-api-key'], 'test-key');
    res.end(
      JSON.stringify({
        data: [
          { id: 'claude-dev-2', display_name: 'Claude Dev 2', created_at: '2026-11-09T00:00:00Z' },
          { id: 'claude-dev', display_name: 'Claude Dev 1', created_at: '2026-09-01T00:00:00Z' },
          { id: 'claude-old-1', display_name: 'Claude Old 1', created_at: '2025-01-01T00:00:00Z' },
          { id: 'claude-old-2', display_name: 'Claude Old 2', created_at: '2025-06-01T00:00:00Z' },
        ],
      }),
    );
  });
  await new Promise((r) => server.listen(testPort(import.meta.url), '127.0.0.1', r));
  const cli = new ClaudeCli(
    {
      id: 'claude',
      configDir: w.config,
      env: {
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}/`,
        ANTHROPIC_API_KEY: 'test-key',
      },
    },
    w.data,
    fake,
  );
  try {
    assert.deepEqual(
      (await cli.models()).map((m) => [m.id, m.model, m.displayName]),
      [
        ['default', 'claude-dev', 'Claude Dev 1'],
        ['claude-dev-2', 'claude-dev-2', 'Claude Dev 2'],
        ['claude-old-2', 'claude-old-2', 'Claude Old 2'],
        ['fast', 'claude-dev-fast', 'Claude Dev Fast'],
      ],
    );
  } finally {
    await cli.close();
    server.close();
    rmSync(w.dir, { recursive: true, force: true });
  }
});

test('a session is dated by its last message, not by bookkeeping the CLI appends later', async () => {
  const { LocalSessions } = await import('../local-sessions.mjs');
  const { utimesSync } = await import('node:fs');
  const w = workspace();
  const id = '33333333-4444-4555-8666-777777777777';
  const start = Date.parse('2026-11-26T08:00:00Z');
  try {
    const file = fake.writeTranscript(w.config, {
      id,
      cwd: w.cwd,
      turns: [
        { prompt: '彩排前优化', answer: '好' },
        { prompt: '还有人练习吗', answer: '没有了' },
      ],
      start,
    });
    // Days later a terminal that had the session open exits and appends its state.
    for (const type of ['last-prompt', 'ai-title', 'mode', 'permission-mode', 'cost-state'])
      appendFileSync(file, JSON.stringify({ type, sessionId: id }) + '\n');
    const later = new Date('2026-12-07T14:54:28Z');
    utimesSync(file, later, later);
    const lastMessage =
      Math.max(
        ...readFileSync(file, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => Date.parse(JSON.parse(l).timestamp) || 0),
      ) / 1000;
    assert.ok(lastMessage > start / 1000 && lastMessage < later.getTime() / 1000);
    assert.equal((await readSummary(file)).lastAt, lastMessage * 1000);
    const cli = new ClaudeCli({ id: 'claude', configDir: w.config }, w.data);
    const listed = (await cli.list()).find((t) => t.id === id);
    assert.equal(listed.updatedAt, lastMessage);
    // The file monitor keeps that time for Claude; a Codex rollout's write is activity.
    for (const [kind, expected] of [
      ['claude', lastMessage],
      ['codex', Math.floor(later.getTime() / 1000)],
    ]) {
      const monitor = new LocalSessions({ root: join(w.config, 'projects'), kind });
      try {
        monitor.tail = () => ({ mtime: later.getTime(), size: 1, marker: null });
        assert.equal(monitor.decorate({ ...listed }).updatedAt, expected);
      } finally {
        monitor.close();
      }
    }
    await cli.close?.();
  } finally {
    rmSync(w.dir, { recursive: true, force: true });
  }
});
