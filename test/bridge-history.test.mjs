import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detailTurn, recentTurns, taskTurn } from '../scripts/bridge-history.mjs';
import { CodexBackend } from '../backends/codex.mjs';

const item = (id) => ({ id, type: 'userMessage', text: id });

test('a folded input resolves to its host across history pages, despite missing timestamps', async () => {
  const turns = [
    { id: 'new', items: [item('new')] },
    { id: 'host', items: [item('first'), item('followup')] },
    { id: 'before', items: [], startedAt: 123 },
  ];
  const read = async (method, { cursor = 0 }) => {
    assert.equal(method, 'history');
    return { turns: [turns[cursor]], nextCursor: cursor + 1 < turns.length ? cursor + 1 : null };
  };
  const live = { turns: [turns[0]] };
  assert.equal(await taskTurn(read, live, 'followup'), turns[1]);
  assert.equal(await taskTurn(read, live, 'expired'), undefined);
  assert.equal(await taskTurn(read, live, undefined), undefined);
  assert.deepEqual(await recentTurns(read, live, 3), turns.toReversed());
});

test('all detail pages preserve order, drop duplicates and retain a summary-only answer', async () => {
  const initial = item('first'),
    extra = item('extra'),
    answer = { id: 'answer', type: 'agentMessage', text: 'both' };
  const read = async (method, { turnId, cursor }) => {
    assert.equal(method, 'items');
    assert.equal(turnId, 'shared');
    const list = cursor ? [extra, initial] : [extra];
    return { entries: list.map((item) => ({ turnId, item })), nextCursor: cursor ? null : 'next' };
  };
  const result = await detailTurn(read, { id: 'shared', items: [initial, answer] });
  assert.deepEqual(result.items, [initial, extra, answer]);
  await assert.rejects(
    detailTurn(async () => ({ entries: [], nextCursor: 'same' }), result),
    /Repeated/,
  );
});

test('older Codex clients can page through the entire fallback turn', async () => {
  const items = Array.from({ length: 73 }, (_, i) => item(String(i)));
  const backend = new CodexBackend(
    { id: 'codex' },
    {
      async request(method) {
        if (method === 'thread/items/list') throw Error('method not found');
        return { thread: { turns: [{ id: 'host', items }] } };
      },
    },
  );
  const read = (_method, { turnId, cursor }) => backend.items('session', turnId, cursor);
  const detailed = await detailTurn(read, { id: 'host', items: [items[0]] });
  assert.deepEqual(
    detailed.items.map((i) => i.id),
    items.map((i) => i.id),
  );
});
