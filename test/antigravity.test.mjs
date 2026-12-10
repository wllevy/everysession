import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgyClient, AntigravityBackend, replayTurns, native } from '../backends/antigravity.mjs';
const fake = fileURLToPath(new URL('../dev/fake-agy.mjs', import.meta.url));
const until = async (check, ms = 10000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 25)))
    if (await check()) return;
  throw Error('condition timeout');
};
function workspace(language = 'en') {
  const dir = mkdtempSync(join(tmpdir(), 'agy-')),
    agent = join(dir, 'agent'),
    data = join(dir, 'data'),
    cwd = join(dir, 'project');
  for (const d of [agent, data, cwd]) mkdirSync(d, { recursive: true });
  const client = () =>
    new AgyClient(
      {
        id: 'agy',
        command: [process.execPath, fake, agent],
        appDataDir: agent,
        env: { EVERYSESSION_DEMO_LANG: language },
      },
      data,
    );
  return { dir, agent, data, cwd, client };
}
const settled = (cli, id) => until(() => cli.finished.get(id));

test('replays become turns: one per user message, with tools, plans and the answer last', () => {
  const text = (t) => ({ type: 'text', text: t });
  const turns = replayTurns('s', [
    { sessionUpdate: 'user_message_chunk', content: text('第一') },
    { sessionUpdate: 'user_message_chunk', content: text('问') },
    { sessionUpdate: 'agent_thought_chunk', content: text('想') },
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'c1',
      kind: 'execute',
      status: 'completed',
      rawInput: { CommandLine: 'ls' },
    },
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'c2',
      kind: 'other',
      name: 'update_steps',
      status: 'completed',
      rawInput: { steps: [{ title: '读稿', status: 'completed' }] },
    },
    { sessionUpdate: 'agent_message_chunk', content: text('答') },
    { sessionUpdate: 'agent_message_chunk', content: text('完') },
    { sessionUpdate: 'user_message_chunk', content: text('第二问') },
  ]);
  assert.equal(turns.length, 2);
  assert.equal(turns[0].items[0].text, '第一问');
  assert.deepEqual(
    turns[0].items.map((i) => i.type),
    ['userMessage', 'reasoning', 'commandExecution', 'plan', 'agentMessage'],
  );
  assert.equal(turns[0].items[2].command, 'ls');
  assert.equal(turns[0].items.at(-1).text, '答完');
  assert.equal(turns[0].items.at(-1).phase, 'final_answer');
  assert.equal(turns[1].status, 'interrupted');
});

test('sessions are created, answered, stopped and keep their request IDs across restarts', async () => {
  const w = workspace();
  let cli = w.client();
  try {
    const created = await cli.create({ cwd: w.cwd, settings: { effort: 'low' } }, 'create-1');
    assert.equal((await cli.list()).find((t) => t.id === created.id)?.cwd, w.cwd);
    // A created session is listed before its first prompt, then answers it.
    // Reads while it runs must not replay (and so close) the conversation.
    await cli.prepare(created.id);
    await cli.send(created.id, 'Check the working tree.', 'turn-1');
    await until(async () => (await cli.snapshot(created.id)).turns[0]?.items.length > 2);
    await settled(cli, 'turn-1');
    let snap = await cli.snapshot(created.id);
    assert.equal(snap.turns[0].id, 'turn-1');
    assert.equal(snap.turns[0].status, 'completed');
    assert.equal(
      snap.turns[0].items.at(-1).text,
      'I checked the workspace. The working tree is clean.',
    );
    assert.equal(snap.turns[0].items.at(-1).phase, 'final_answer');
    assert.equal(
      snap.turns[0].items.find((i) => i.type === 'commandExecution').status,
      'completed',
    );
    assert.equal(snap.thread.context.window, 1048576);
    const stored = JSON.parse(readFileSync(join(w.agent, 'sessions.json'), 'utf8'));
    assert.equal(stored[created.id].level, 'low');
    assert.equal(stored[created.id].mode, 'default');
    // Stop a slow prompt.
    await cli.send(created.id, 'Reply slowly', 'turn-2');
    await until(async () => (await cli.snapshot(created.id)).turns[0].items.length > 2);
    assert.equal((await cli.snapshot(created.id)).thread.status.type, 'active');
    await cli.interrupt(created.id, 'turn-2');
    await settled(cli, 'turn-2');
    assert.equal((await cli.snapshot(created.id)).turns[0].status, 'interrupted');
    // A failed prompt fails alone; the same words sent again answer.
    await cli.send(created.id, '失败', 'turn-3');
    await settled(cli, 'turn-3');
    await cli.send(created.id, '再试一次，说 OK', 'turn-4');
    await settled(cli, 'turn-4');
    await cli.close();
    // A new connector process reads the same session with the same IDs.
    cli = w.client();
    snap = await cli.snapshot(created.id);
    assert.deepEqual(
      snap.turns.map((t) => [t.id, t.status]),
      [
        ['turn-4', 'completed'],
        ['turn-3', 'failed'],
        ['turn-2', 'interrupted'],
        ['turn-1', 'completed'],
      ],
    );
    assert.equal(snap.turns[1].error.message, 'Resource exhausted');
    assert.equal((await cli.history(created.id)).turns.length, 4);
    const models = await cli.models(created.id);
    assert.deepEqual(
      models.map((m) => [
        m.model,
        m.supportedReasoningEfforts.map((e) => e.reasoningEffort).join(),
      ]),
      [
        ['gemini-4-neon', 'low,medium,high'],
        ['claude-opus-5-5', 'low,medium,high'],
      ],
    );
    await cli.updateSettings(created.id, { model: 'claude-opus-5-5', effort: 'medium' });
    await cli.send(created.id, '换个模型说 OK', 'turn-5');
    await settled(cli, 'turn-5');
    const after = JSON.parse(readFileSync(join(w.agent, 'sessions.json'), 'utf8'))[created.id];
    assert.deepEqual([after.model, after.level], ['claude-opus-5-5', 'medium']);
  } finally {
    await cli.close();
    rmSync(w.dir, { recursive: true, force: true });
  }
});

test('the fake ACP server streams a Chinese response when the demo language is Chinese', async () => {
  const w = workspace('zh-CN');
  const client = w.client();
  try {
    const { id } = await client.create({ cwd: w.cwd }, 'create');
    await client.send(id, '检查工作区', 'send');
    await settled(client, 'send');
    const [turn] = (await client.history(id)).turns;
    assert.equal(turn.items.at(-1).text, '我检查了工作区。没有未提交的改动。');
  } finally {
    await client.close();
    rmSync(w.dir, { recursive: true, force: true });
  }
});

test('a provider warning followed by end_turn remains a failure after replay', async () => {
  const w = workspace();
  let cli = w.client();
  try {
    const { id } = await cli.create({ cwd: w.cwd }, 'create');
    await cli.send(id, 'provider warning', 'send');
    await settled(cli, 'send');
    assert.equal((await cli.snapshot(id)).turns[0].status, 'failed');
    await cli.close();
    cli = w.client();
    const [turn] = (await cli.history(id)).turns;
    assert.equal(turn.status, 'failed');
    assert.match(turn.error.message, /FAILED_PRECONDITION \(code 400\).*location/);
  } finally {
    await cli.close();
    rmSync(w.dir, { recursive: true, force: true });
  }
});

test('terminal sessions are listed and dated from the CLI prompt history', async () => {
  const w = workspace();
  const id = '11111111-2222-4333-8444-555555555555';
  writeFileSync(
    join(w.agent, 'sessions.json'),
    JSON.stringify({
      [id]: {
        cwd: w.cwd,
        title: 'Terminal work',
        updatedAt: '2026-11-25T10:00:00Z',
        model: 'gemini-4-neon',
        level: 'high',
        updates: [
          { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '终端里问的' } },
          { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '终端里答的' } },
        ],
      },
    }),
  );
  writeFileSync(
    join(w.agent, 'history.jsonl'),
    JSON.stringify({ display: '终端里问的', timestamp: 1795600000000, conversationId: id }) + '\n',
  );
  const cli = w.client();
  try {
    const listed = await cli.list();
    assert.deepEqual(
      listed.map((t) => [t.id, t.name, t.cwd]),
      [[id, 'Terminal work', w.cwd]],
    );
    const snap = await cli.snapshot(id);
    assert.equal(snap.turns[0].startedAt, 1795600000);
    assert.equal(snap.turns[0].items.at(-1).text, '终端里答的');
  } finally {
    await cli.close();
    rmSync(w.dir, { recursive: true, force: true });
  }
});

test('a signed-out CLI says how to sign in', async () => {
  const w = workspace();
  process.env.EVERYSESSION_FAKE_AGY_LOGGED_OUT = '1';
  const cli = w.client();
  try {
    await assert.rejects(cli.list(), /agy acp --login/);
  } finally {
    delete process.env.EVERYSESSION_FAKE_AGY_LOGGED_OUT;
    await cli.close();
    rmSync(w.dir, { recursive: true, force: true });
  }
});

test('Windows directories read natively; files the agent does not list stay out', async () => {
  assert.equal(native('/D:/github_project/game-lab', 'win32'), 'D:\\github_project\\game-lab');
  assert.equal(native('/home/developer', 'linux'), '/home/developer');
  const w = workspace();
  const backend = new AntigravityBackend(
    { id: 'agy', command: [process.execPath, fake, w.agent], appDataDir: w.agent },
    w.data,
  );
  try {
    mkdirSync(join(w.agent, 'conversations'));
    writeFileSync(join(w.agent, 'conversations', '99999999-0000-4000-8000-000000000000.db'), '');
    await assert.rejects(backend.readThread('99999999-0000-4000-8000-000000000000'), {
      code: 'agySessionNotListed',
    });
  } finally {
    await backend.close();
    rmSync(w.dir, { recursive: true, force: true });
  }
});

test('a prompt interrupted before any answer and sent again replays as two turns, in order', () => {
  const text = (t) => ({ type: 'text', text: t });
  const user = (t) => ({ sessionUpdate: 'user_message_chunk', content: text(t) });
  const answer = (t) => ({ sessionUpdate: 'agent_message_chunk', content: text(t) });
  const updates = [
    user('看看目录'),
    answer('好'),
    user('酸汤选哪个'),
    user('酸汤选哪个'),
    answer('玉梦'),
    user('换蘑菇'),
  ];
  const known = ['看看目录', '酸汤选哪个', '酸汤选哪个', '换蘑菇'];
  const turns = replayTurns('s', updates, known);
  assert.deepEqual(
    turns.map((t) => [t.items[0].text, t.status]),
    [
      ['看看目录', 'completed'],
      ['酸汤选哪个', 'interrupted'],
      ['酸汤选哪个', 'completed'],
      ['换蘑菇', 'interrupted'],
    ],
  );
  // Without the prompts known, consecutive chunks still read as one message.
  assert.equal(replayTurns('s', updates).length, 3);
  // A slash command arrives as its own chunk ahead of the text: one prompt.
  const plan = replayTurns(
    's',
    [user('/plan'), user(' 补充：方向'), answer('计划')],
    ['/plan 补充：方向'],
  );
  assert.deepEqual(
    plan.map((t) => t.items[0].text),
    ['/plan 补充：方向'],
  );

  // Records as the desktop connector kept them: the resent prompt and the next
  // send share index 2, numbered while the replay still merged the two tries.
  const dir = mkdtempSync(join(tmpdir(), 'agy-attr-'));
  try {
    const cli = new AgyClient({ id: 'agy', command: ['agy'], appDataDir: dir }, dir);
    cli.state.sessions.s = {
      started: true,
      turns: [
        { index: 0, id: 'cd7', text: '看看目录', startedAt: 1, completedAt: 2 },
        {
          index: 1,
          id: 'f57',
          text: '酸汤选哪个',
          startedAt: 3,
          completedAt: 4,
          status: 'interrupted',
        },
        { index: 2, id: 'b2c', text: '酸汤选哪个', startedAt: 5, completedAt: 6 },
        { index: 2, id: 'ede', text: '换蘑菇', startedAt: 7 },
      ],
    };
    const attributed = cli.attribute('s', replayTurns('s', updates, cli.knownPrompts('s')));
    assert.deepEqual(
      attributed.map((t) => [t.index, t.id, t.startedAt]),
      [
        [0, 'cd7', 1],
        [1, 'f57', 3],
        [2, 'b2c', 5],
        [3, 'ede', 7],
      ],
    );
    assert.equal(attributed[1].status, 'interrupted');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('turns the agy CLI adds are read, and a web prompt continues after them', async () => {
  const w = workspace();
  const id = '22222222-3333-4444-8555-666666666666';
  const user = (text) => ({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text } });
  const answer = (text) => ({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text },
  });
  writeFileSync(
    join(w.agent, 'sessions.json'),
    JSON.stringify({
      [id]: {
        cwd: w.cwd,
        title: 'CLI',
        updatedAt: '2026-12-06T10:00:00Z',
        updates: [user('一'), answer('答一')],
      },
    }),
  );
  // Another agy process, standing in for the CLI: it loads the store when it starts.
  const terminal = new AgyClient(
    { id: 'agy', command: [process.execPath, fake, w.agent], appDataDir: w.agent },
    mkdtempSync(join(w.dir, 'terminal-')),
  );
  const cli = w.client();
  const texts = async () => (await cli.snapshot(id)).turns.map((t) => t.items[0].text).reverse();
  try {
    assert.deepEqual(await texts(), ['一']);
    const main = cli.conn;
    await terminal.send(id, '二，说 OK', 'cli-2');
    await settled(terminal, 'cli-2');
    // The main process holds the old copy; a fresh one reads the CLI's turn.
    assert.deepEqual(await texts(), ['一', '二，说 OK']);
    assert.notEqual(cli.conn, main);
    // A web prompt continues the conversation as the CLI left it.
    await cli.send(id, '三，说 OK', 'web-3');
    await settled(cli, 'web-3');
    const stored = JSON.parse(readFileSync(join(w.agent, 'sessions.json'), 'utf8'))[id];
    assert.deepEqual(
      stored.updates
        .filter((u) => u.sessionUpdate === 'user_message_chunk')
        .map((u) => u.content.text),
      ['一', '二，说 OK', '三，说 OK'],
    );

    // While another session's prompt runs on the main process, a conversation
    // it holds stale is read through a one-off process, and that run goes on.
    const other = await cli.create({ cwd: w.cwd }, 'create-other');
    await cli.prepare(other.id);
    await cli.send(other.id, '慢慢说 OK', 'web-slow');
    const busy = cli.conn;
    await terminal.send(id, '四，说 OK', 'cli-4');
    await settled(terminal, 'cli-4');
    assert.deepEqual(await texts(), ['一', '二，说 OK', '三，说 OK', '四，说 OK']);
    assert.equal(cli.conn, busy);
    assert.equal(cli.spares.size, 0);
    await settled(cli, 'web-slow');
    assert.equal((await cli.snapshot(other.id)).turns[0].status, 'completed');
  } finally {
    await cli.close();
    await terminal.close();
    rmSync(w.dir, { recursive: true, force: true });
  }
});

test('a /compact turn reads as a compaction, not as a prompt that got no answer', () => {
  const text = (t) => ({ type: 'text', text: t });
  const turns = replayTurns(
    's',
    [
      { sessionUpdate: 'user_message_chunk', content: text('记住暗号') },
      { sessionUpdate: 'agent_message_chunk', content: text('好的') },
      { sessionUpdate: 'user_message_chunk', content: text('/compact') },
      { sessionUpdate: 'user_message_chunk', content: text('暗号是什么？') },
      { sessionUpdate: 'agent_message_chunk', content: text('蓝鲸 42') },
    ],
    ['记住暗号', '/compact', '暗号是什么？'],
  );
  assert.equal(turns.length, 3);
  assert.equal(turns[1].status, 'completed');
  assert.deepEqual(
    turns[1].items.map((i) => i.type),
    ['userMessage', 'contextCompaction'],
  );
  assert.equal(turns[2].items.at(-1).text, '蓝鲸 42');
});
