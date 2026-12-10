import { test } from 'node:test';
import assert from 'node:assert/strict';
import { projectLive, projectItem, indexRow } from '../shared/project.mjs';
import { createChanges } from '../shared/throttle.mjs';
import { Codex } from '../dev/fake-backend.mjs';
test('live preserves full answers while loading command output only on demand', async () => {
  const c = new Codex();
  try {
    const raw = await c.snapshot('running');
    const live = projectLive(raw);
    assert.equal(live.turns.length, 2);
    assert.equal(live.turns[0].items[1].text, raw.turns[0].items[1].text);
    assert.ok(Buffer.byteLength(JSON.stringify(live)) < 40000);
    assert.equal(
      live.activity.entries.find((e) => e.item.type === 'commandExecution').item.aggregatedOutput,
      undefined,
    );
    const detail = projectItem(
      raw.activity.entries.find((e) => e.item.type === 'commandExecution').item,
      true,
    );
    assert.equal(detail.aggregatedOutput.length, 4000);
    assert.equal(detail.outputTruncated, true);
    assert.ok(indexRow(raw.thread).title.length <= 120);
    const summary = projectItem({
      type: 'reasoning',
      id: 'r',
      summary: [{ text: '公开摘要' }],
      content: ['private'],
    });
    assert.deepEqual(summary.summary, ['公开摘要']);
    assert.equal(summary.content, undefined);
  } finally {
    await c.close();
  }
});
test('changes are isolated by session and include the final update', async () => {
  const sent = [];
  const change = createChanges((e) => sent.push(e), 25);
  change('c', { session: 'a', turn: '1' });
  change('c', { session: 'a', turn: '2' });
  change('c', { session: 'b' });
  await new Promise((r) => setTimeout(r, 40));
  change.close();
  assert.equal(sent.length, 3);
  assert.equal(sent.at(-1).turn, '2');
});
