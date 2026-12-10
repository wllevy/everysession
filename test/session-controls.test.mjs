import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Backend } from '../backends/base.mjs';
import { pruneTrash, trashRetention } from '../connector/session-controls.mjs';

function fixture(t, maximum = 'yolo') {
  const directory = mkdtempSync(join(tmpdir(), 'session-controls-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const transcript = join(directory, 'transcript.jsonl');
  writeFileSync(transcript, 'saved transcript');
  const thread = { id: 'sample', status: { type: 'idle' } };
  const calls = [];
  const client = {
    async snapshot() {
      return { thread, turns: [] };
    },
    async list() {
      return [thread];
    },
    async prepare() {
      calls.push('prepare');
    },
    async send(_session, _text, _id, _files, execution) {
      calls.push(execution);
    },
    async create(_id, _cwd, settings) {
      return { id: 'created', settings };
    },
    deletionPlan() {
      return { files: [{ path: transcript }], state: { title: 'Saved' } };
    },
    deleteSession() {
      calls.push('delete');
    },
  };
  const backend = new Backend({ id: 'test', maxExecution: maximum }, client, 'fixture');
  backend.configureControls(directory);
  return { directory, transcript, thread, calls, backend };
}

test('session permissions persist independently and are bounded by the configured maximum', async (t) => {
  const { directory, backend, calls } = fixture(t, 'auto-edit');
  assert.deepEqual(backend.capability.executionOptions, ['default', 'auto-edit']);
  assert.equal(backend.executionFor('sample'), null);
  await assert.rejects(backend.changeExecution('sample', 'yolo'), { code: 'executionNotAllowed' });
  await assert.rejects(backend.createSession({ settings: { execution: 'yolo' } }), {
    code: 'executionNotAllowed',
  });
  await backend.createSession({ settings: {} });
  assert.equal(backend.executionFor('created'), 'default');
  await backend.changeExecution('sample', 'auto-edit');
  backend.configureControls(directory);
  assert.equal((await backend.live('sample')).thread.execution, 'auto-edit');
  assert.equal(backend.executionFor('created'), 'default');
  await backend.send('sample', 'hello', 'input', [], undefined, false);
  assert.deepEqual(calls, ['prepare', 'auto-edit']);
  // A choice saved during a running turn is applied to its next new turn.
  const active = await backend.readThread('sample');
  active.status.type = 'active';
  await backend.changeExecution('sample', 'default');
  assert.equal((await backend.live('sample')).thread.runningExecution, 'auto-edit');
  await backend.send('sample', 'more', 'followup', [], undefined, true);
  assert.equal(calls.at(-1), 'auto-edit');
  active.status.type = 'idle';
  await backend.send('sample', 'next', 'next', [], undefined, false);
  assert.equal(calls.at(-1), 'default');
});

test('archive can be undone, active sessions are protected and deleted files expire after one week', async (t) => {
  const { directory, transcript, thread, backend } = fixture(t);
  assert.equal((await backend.archiveSession('sample', true)).archived, true);
  assert.equal((await backend.index()).rows[0].archived, true);
  assert.equal((await backend.archiveSession('sample', false)).archived, false);
  thread.status.type = 'active';
  await assert.rejects(backend.deleteSession('sample'), { code: 'sessionDeleteActive' });
  assert.equal(existsSync(transcript), true);
  thread.status.type = 'idle';
  await backend.deleteSession('sample');
  assert.equal(existsSync(transcript), false);
  assert.deepEqual((await backend.index()).rows, []);
  const trash = join(directory, 'trash');
  const [record] = readdirSync(trash);
  assert.equal(readFileSync(join(trash, record, '0-transcript.jsonl'), 'utf8'), 'saved transcript');
  const created = Number(record.split('-')[0]);
  await pruneTrash(directory, created + trashRetention, 14);
  assert.deepEqual(readdirSync(trash), [record]);
  await pruneTrash(directory, created + trashRetention - 1);
  assert.deepEqual(readdirSync(trash), [record]);
  await pruneTrash(directory, created + trashRetention);
  assert.deepEqual(readdirSync(trash), []);
});

test('a failed delete restores files already moved into trash', async (t) => {
  const { transcript, backend } = fixture(t);
  backend.client.deleteSession = () => {
    throw new Error('backend failed');
  };
  await assert.rejects(backend.deleteSession('sample'), /backend failed/);
  assert.equal(readFileSync(transcript, 'utf8'), 'saved transcript');
  assert.equal((await backend.index()).rows.length, 1);
});
