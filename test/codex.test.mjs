import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, writeFile, appendFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { rolloutSettingsReader } from '../backends/codex-history.mjs';
import { CodexBackend } from '../backends/codex.mjs';
const wrap = (client) => new CodexBackend({ id: 'codex', name: 'Codex', endpoint: 'test' }, client);
import { serviceTiers, speedLabel } from '../public/js/settings.js';

class Fake extends EventEmitter {
  constructor(path) {
    super();
    this.path = path;
    this.calls = [];
  }
  async request(method, params) {
    this.calls.push([method, params]);
    if (method === 'thread/read' && !params.includeTurns)
      return {
        thread: { id: 't', path: this.path, model: 'm', cwd: '/tmp', status: { type: 'active' } },
      };
    if (method === 'config/read') return { config: { service_tier: 'fast' } };
    if (this.emptyHistory && method === 'thread/read')
      return { thread: { id: 't', path: this.path, turns: [] } };
    if (this.emptyHistory && method === 'thread/turns/list') return { data: [], nextCursor: null };
    if (method === 'thread/read' || method === 'thread/turns/list')
      throw Error('list_turns is not supported yet');
    throw Error('unexpected ' + method);
  }
  async snapshot() {
    return {
      thread: (await this.request('thread/read', { threadId: 't' })).thread,
      turns: (
        await this.request('thread/turns/list', { threadId: 't', sortDirection: 'desc', limit: 20 })
      ).data,
    };
  }
  async models() {
    return [{ model: 'm', serviceTiers: [{ id: 'priority', name: 'Fast' }] }];
  }
  async updateSettings(id, patch) {
    this.patch = patch;
    if (this.path)
      await appendFile(
        this.path,
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'thread_settings_applied',
            thread_settings: { service_tier: patch.serviceTier },
          },
        }) + '\n',
      );
  }
  async create() {
    return { id: 't' };
  }
}

test('unsupported history RPCs recover public turns, preserve pagination and do not resume', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sessions-history-'));
  try {
    const path = join(dir, 'rollout.jsonl');
    const events = [];
    for (let i = 1; i <= 3; i++)
      events.push(
        { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-' + i } },
        {
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'question-' + i }],
          },
        },
        {
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'answer-' + i }],
          },
        },
        { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-' + i } },
      );
    await writeFile(path, events.map(JSON.stringify).join('\n') + '\n');
    const c = new Fake(path);
    wrap(c);
    const first = await c.request('thread/turns/list', {
      threadId: 't',
      sortDirection: 'desc',
      limit: 2,
    });
    assert.deepEqual(
      first.data.map((t) => t.id),
      ['turn-3', 'turn-2'],
    );
    const next = await c.request('thread/turns/list', {
      threadId: 't',
      sortDirection: 'desc',
      limit: 2,
      cursor: first.nextCursor,
    });
    assert.equal(next.data[0].items[1].text, 'answer-1');
    assert.equal(next.nextCursor, null);
    assert.equal((await c.snapshot('t')).turns.length, 3);
    c.emptyHistory = true;
    assert.equal((await c.snapshot('t')).turns.length, 3);

    assert.ok(!c.calls.some(([method]) => method === 'thread/resume'));
    const broken = new Fake();
    broken.request = async () => {
      throw Object.assign(Error('timeout'), { uncertain: true });
    };
    wrap(broken);
    await assert.rejects(broken.request('thread/turns/list', {}), /timeout/);
    const empty = new Fake();
    wrap(empty);
    assert.deepEqual((await empty.request('thread/turns/list', { threadId: 't' })).data, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a normal Codex snapshot reuses the metadata from its first thread read', async () => {
  const client = new Fake();
  const read = client.request.bind(client);
  client.request = (method, params) =>
    method === 'thread/turns/list'
      ? { data: [{ id: 'one', status: 'completed', items: [] }] }
      : read(method, params);
  const snap = await wrap(client).snapshot('t');
  assert.equal(snap.turns[0].id, 'one');
  assert.equal(snap.thread.serviceTier, 'priority');
  assert.equal(client.calls.filter(([method]) => method === 'thread/read').length, 1);
});

test('a new Codex thread has an empty live snapshot before the first send', async () => {
  const client = new Fake();
  const read = client.request.bind(client);
  let legacy = false;
  client.request = (method, params) => {
    if (method === 'thread/turns/list' && legacy)
      throw Error('paginated_threads is not supported yet');
    if (method === 'thread/turns/list' || (method === 'thread/read' && params.includeTurns))
      throw Error(
        `thread t is not materialized yet; ${method} is unavailable before first user message`,
      );
    return read(method, params);
  };
  const backend = wrap(client);
  assert.deepEqual((await backend.live('t')).turns, []);
  legacy = true;
  assert.deepEqual(await backend.history('t'), { turns: [], nextCursor: null });
});

test('Fast follows persisted native changes, supports clearing and new-session inheritance', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sessions-tier-'));
  try {
    const path = join(dir, 'rollout.jsonl');
    await writeFile(path, '');
    const c = new Fake(path);
    const b = wrap(c);
    assert.equal((await b.snapshot('t')).thread.serviceTier, 'priority');
    await b.settings('t', { serviceTier: 'priority' });
    assert.equal((await b.snapshot('t')).thread.serviceTierSource, 'session');
    await b.settings('t', { serviceTier: null });
    assert.equal((await b.snapshot('t')).thread.serviceTier, null);
    await appendFile(
      path,
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'thread_settings_applied', thread_settings: { service_tier: 'priority' } },
      }) + '\n',
    );
    assert.equal((await b.snapshot('t')).thread.serviceTier, 'priority');
    await b.create({ cwd: '/tmp', settings: { serviceTier: null } }, 'new');
    assert.equal((await b.snapshot('t')).thread.serviceTier, null);
    await assert.rejects(b.settings('t', { serviceTier: 'bogus' }), { code: 'speedUnsupported' });
    assert.equal(speedLabel({ serviceTier: 'priority' }), 'Fast');
    assert.equal(serviceTiers({ additionalSpeedTiers: ['fast'] })[0].id, 'priority');
    const read = rolloutSettingsReader();
    await writeFile(path, '{"type":"event_msg","payload":');
    assert.equal(await read(path), undefined);
    await appendFile(
      path,
      '{"type":"thread_settings_applied","thread_settings":{"service_tier":"fast"}}}\n',
    );
    assert.equal(await read(path), 'priority');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('native questions preserve question IDs, reject stale answers, and respond without starting a turn', async () => {
  const c = new Fake();
  const sent = [];
  c.reply = async (message) => sent.push(message);
  const b = wrap(c);
  c.emit('serverRequest', {
    id: 42,
    method: 'item/tool/requestUserInput',
    params: {
      threadId: 't',
      turnId: 'turn',
      questions: [
        { id: 'a', question: 'Which?' },
        { id: 'b', question: 'Why?' },
      ],
    },
  });
  assert.equal((await b.snapshot('t')).pendingAction.questions.length, 2);
  assert.equal((await b.row('t')).attention, 'input');
  await assert.rejects(b.respond('other', '42', { a: 'one', b: 'two' }), {
    code: 'approvalResolved',
  });
  await assert.rejects(b.respond('t', '42', { a: 'one' }), { code: 'answerAllQuestions' });
  await b.respond('t', '42', { a: 'one', b: 'two' });
  assert.deepEqual(sent, [
    { id: 42, result: { answers: { a: { answers: ['one'] }, b: { answers: ['two'] } } } },
  ]);
  await assert.rejects(b.respond('t', '42', { a: 'one', b: 'two' }), { code: 'approvalResolved' });
  assert.ok(!c.calls.some(([method]) => method === 'turn/start'));
});

test('web approvals answer with one-time decisions and other approvals fail explicitly', async () => {
  const c = new Fake();
  const messages = [];
  c.reply = async (message) => messages.push(message);
  const b = wrap(c);
  c.emit('serverRequest', {
    id: 1,
    method: 'item/commandExecution/requestApproval',
    params: { threadId: 't', command: 'echo example', availableDecisions: ['accept', 'decline'] },
  });
  assert.equal((await b.snapshot('t')).pendingAction.kind, 'approval');
  assert.equal((await b.row('t')).attention, 'approval');
  await b.respond('t', '1', 'accept');
  assert.equal((await b.row('t')).attention, null);
  assert.deepEqual(messages[0], { id: 1, result: { decision: 'accept' } });
  c.emit('serverRequest', {
    id: 2,
    method: 'item/permissions/requestApproval',
    params: { threadId: 't' },
  });
  assert.match(messages[1].error.message, /execution.*yolo/);
  assert.match((await b.live('t')).permissionNotice.error, /execution.*yolo/);
});
