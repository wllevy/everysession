import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Storage } from '../storage.mjs';
import { Backend } from '../backends/base.mjs';
import { indexRow, decisionFields } from '../shared/project.mjs';
import { parseRoute, routeTo } from '../public/js/router.js';
import { decisionBlock, delivery, reviewItems, remainingReview } from '../public/js/inbox.js';
import { answerableQuestion } from '../public/js/session-state.js';

const backend = { id: 'b', backend: 'codex', respond: true, nativeInput: true };
const device = { id: 'd', online: true, backends: [backend] };
const row = {
  device: 'd',
  backend: 'b',
  id: 'same',
  state: 'input',
  decision: { id: 'r' },
  waitingSince: 100,
};
test('inbox summaries are bounded and omit commands, answers, options and secret questions', () => {
  const thread = {
    id: 's',
    name: 'Session',
    openInTerminal: true,
    readOnly: true,
    status: { type: 'active' },
  };
  const pending = {
    id: 123,
    kind: 'input',
    questions: [{ question: 'Question '.repeat(100), options: [{ label: 'sensitive' }] }],
    text: 'sensitive',
  };
  const r = indexRow(thread, pending);
  assert.equal(r.openInTerminal, true);
  assert.equal(r.readOnly, true);
  assert.equal(r.decision.id, '123');
  assert.ok(r.decision.summary.length <= 120);
  assert.doesNotMatch(JSON.stringify(r), /sensitive/);
  pending.questions.push({ isSecret: true, question: 'secret' });
  const secret = indexRow(thread, pending);
  assert.equal(secret.decision.secret, true);
  assert.equal(secret.decision.summary, undefined);
  assert.equal(secret.decision.questionCount, 2);
  const command = decisionFields({
    kind: 'approval',
    titleKey: 'pendingCommandApproval',
    text: 'secret',
    originClientOnly: true,
  });
  assert.equal(command.decision.titleKey, 'pendingCommandApproval');
  assert.equal(command.decision.originClientOnly, true);
  assert.doesNotMatch(JSON.stringify(command), /secret/);
});
test('flagged requests beyond the first five active sessions have matching list and push details', async () => {
  const threads = Array.from({ length: 12 }, (_, i) => ({
    id: String(i + 1),
    status: { type: 'active', activeFlags: i === 5 ? ['waitingOnApproval'] : [] },
  }));
  const reads = [];
  const client = {
    list: () => threads,
    respond() {},
    async snapshot(id) {
      reads.push(id);
      if (id !== '6') return {};
      return {
        pendingAction: { kind: 'approval', id: 'r', titleKey: 'awaitingApproval', text: 'private' },
      };
    },
  };
  const adapter = new Backend({ id: 'b' }, client, 'antigravity');
  const { rows } = await adapter.index();
  assert.deepEqual(reads, ['1', '2', '3', '4', '5', '6']);
  assert.deepEqual(rows[5].decision, { id: 'r', titleKey: 'toolCall' });
  assert.deepEqual(await adapter.row('6', threads[5]), rows[5]);
  client.snapshot = async () => {
    throw Error('temporarily unavailable');
  };
  const fallback = await adapter.row('6', threads[5]);
  assert.equal(fallback.attention, 'approval');
  assert.equal(fallback.decision, undefined);
});
test('Hub preserves the observed wait across refresh and restart, resets on replacement and clears on completion', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'decision-index-'));
  let s = new Storage(dir);
  try {
    const start = Date.now();
    t.mock.timers.enable({ apis: ['Date'], now: start });
    const thread = { id: 's', name: 'Title', updatedAt: 10, status: { type: 'active' } };
    const pending = { kind: 'input', id: 'one', questions: [{ question: 'Why?' }] };
    const put = () => s.saveSessions('d', 'b', [indexRow(thread, pending)]).rows;
    assert.equal(put()[0].waitingSince, start);
    t.mock.timers.tick(60000);
    assert.deepEqual(put(), []);
    thread.updatedAt++;
    assert.equal(put()[0].waitingSince, start);
    s.close();
    s = new Storage(dir);
    assert.equal(s.sessions()[0].waitingSince, start);
    pending.id = 'next';
    assert.equal(put()[0].waitingSince, start + 60000);
    const [done] = s.saveSessions('d', 'b', [
      indexRow({ ...thread, status: { type: 'idle' } }),
    ]).rows;
    assert.equal(done.waitingSince, undefined);
    assert.equal(done.decision, undefined);
    assert.equal(done.unread, true);
  } finally {
    s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test('review follows oldest actionable requests across devices and skips requests changed mid-review', () => {
  const second = { ...row, device: 'other', waitingSince: 1 };
  const rows = [
    row,
    second,
    { ...row, id: 'a', archived: true },
    { ...row, id: 'b', readOnly: true },
    { ...row, id: 'c', openInTerminal: true },
    { ...row, id: 'd', decision: { originClientOnly: true } },
    { ...row, id: 'e', decision: undefined },
    { ...row, id: 'f', backend: 'missing' },
  ];
  const s = { rows, route: { inbox: true }, devices: [device, { ...device, id: 'other' }] };
  const [current, ...rest] = reviewItems(s);
  assert.equal(current.target.device, 'other');
  assert.equal(rest.length, 1);
  s.route = current.target;
  s.review = { current, rest };
  assert.equal(remainingReview(s)[0].target.device, 'd');
  for (const patch of [
    { archived: true },
    { waitingSince: 200 },
    { decision: { id: 'changed' } },
    { state: 'idle' },
  ]) {
    assert.deepEqual(remainingReview({ ...s, rows: [{ ...row, ...patch }] }), []);
  }
  assert.deepEqual(remainingReview({ ...s, devices: [{ ...device, online: false }] }), []);
  assert.equal(decisionBlock(row, device, undefined), 'agentMissing');
  assert.equal(decisionBlock({ ...row, readOnly: true }, device, backend), 'desktopOnly');
  assert.equal(decisionBlock(row, device, { respond: false }), 'originalClient');
  assert.deepEqual(parseRoute(routeTo({ inbox: true })), { inbox: true });
  const target = { ...current.target, fromInbox: true };
  assert.deepEqual(parseRoute(routeTo(target, 'queue')), { ...target, panel: 'queue' });
});
test('the send hint and the action agree for live, queued, blocked and private requests', () => {
  const flags = { online: true, capability: backend, thread: {}, running: true };
  const mode = (patch) => delivery({ ...flags, ...patch });
  assert.equal(mode({}).hint, 'sendCurrentTurn');
  assert.equal(mode({ thread: { canSteer: false } }).hint, 'sendNextTurn');
  assert.equal(mode({ thread: { openInTerminal: true } }).hint, 'terminalQueue');
  assert.equal(mode({ online: false }).hint, 'offlineMessageQueue');
  assert.equal(mode({ capability: null }).blocked, true);
  assert.equal(mode({ stale: true }).blocked, true);
  const pending = { id: 'q', kind: 'input', questions: [{ id: 'one', question: 'What?' }] };
  assert.equal(mode({ pending }).question.id, 'one');
  assert.equal(mode({ pending, stale: true }).question, undefined);
  assert.equal(mode({ pending, online: false }).question, undefined);
  assert.equal(mode({ pending, files: 1 }).hint, 'answerFirst');
  assert.equal(mode({ pending, checking: true }).blocked, true);
  assert.equal(
    mode({ pending: { ...pending, questions: [...pending.questions, { id: 'two' }] } }).hint,
    'answerFirst',
  );
  pending.questions[0].isSecret = true;
  assert.equal(mode({ pending }).blocked, true);
  assert.equal(answerableQuestion(pending, backend), null);
});
