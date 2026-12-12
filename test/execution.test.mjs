import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClaudeCli } from '../backends/claude-cli.mjs';
import { AntigravityBackend } from '../backends/antigravity.mjs';
import { codexExecutionParams } from '../backends/transport.mjs';
import { loadBackend } from '../backends/load.mjs';
import { query as fakeClaudeQuery } from '../dev/fake-claude.mjs';

const fixture = (name) => fileURLToPath(new URL('./fixtures/' + name, import.meta.url));

test('stdio Codex lists, reads and submits using safe defaults unless explicitly configured', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-stdio-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const execution of [undefined, 'default', 'yolo']) {
    const log = join(dir, String(execution) + '.jsonl');
    const backend = loadBackend(
      {
        id: 'local-codex',
        transport: 'stdio',
        command: [process.execPath, fixture('codex-server.mjs')],
        env: { EVERYSESSION_FAKE_CODEX_LOG: log },
        execution,
      },
      dir,
    );
    try {
      assert.equal(backend.capability.executionMode, execution || 'default');
      assert.equal((await backend.index()).rows[0].id, 'existing');
      assert.equal((await backend.history('existing', null, 2)).turns[0].id, 'past');
      assert.equal((await backend.live('existing')).thread.id, 'existing');
      assert.equal((await backend.models())[0].model, 'example-model');
      assert.equal((await backend.items('existing', 'past')).entries[0].item.text, 'done');
      await backend.settings('existing', { effort: 'high' });
      await backend.create({ cwd: dir, settings: {} });
      const turn = await backend.client.send('existing', 'hello', 'message-1');
      assert.equal(turn.id, 'current');
      assert.equal((await backend.client.send('existing', 'follow up', 'message-2')).id, 'current');
      assert.equal((await backend.interruptRunning('existing')).interrupted, true);
      await backend.compact('existing');
      const calls = readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
      assert.deepEqual(
        calls.slice(0, 2).map((m) => m.method),
        ['initialize', 'initialized'],
      );
      assert.equal(calls[0].params.capabilities.experimentalApi, true);
      const permits = (name) => calls.find((m) => m.method === name).params;
      const yolo = execution === 'yolo';
      for (const method of ['thread/start', 'thread/resume', 'turn/start']) {
        const params = permits(method);
        assert.equal(params.approvalPolicy, yolo ? 'never' : 'on-request');
        assert.equal(
          params.sandbox || params.sandboxPolicy.type,
          method === 'turn/start'
            ? yolo
              ? 'dangerFullAccess'
              : 'workspaceWrite'
            : yolo
              ? 'danger-full-access'
              : 'workspace-write',
        );
      }
      assert.equal(permits('turn/steer').expectedTurnId, 'current');
      await backend.client.send(
        'existing',
        'use selected permissions',
        'message-3',
        [],
        'auto-edit',
      );
      const latest = readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map(JSON.parse)
        .findLast((m) => m.method === 'turn/start');
      assert.equal(latest.params.approvalPolicy, 'never');
      assert.equal(latest.params.sandboxPolicy.type, 'workspaceWrite');
    } finally {
      await backend.close();
    }
  }
  assert.throws(() => loadBackend({ id: 'bad-mode', execution: 'always' }, dir), /execution mode/);
});

test('Claude declines tools requiring approval by default and explicit yolo still waits for questions', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-permissions-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const execution of [undefined, 'default', 'yolo']) {
    const claude = new ClaudeCli({ id: 'claude', configDir: dir, execution }, dir);
    const proc = { notify() {} };
    try {
      const tool = await claude.permission(proc, 'Bash', { command: 'true' });
      assert.equal(tool.behavior, execution === 'yolo' ? 'allow' : 'deny');
      if (execution !== 'yolo') assert.match(tool.message, /agent.json/);
      assert.equal(
        (await claude.permission({ ...proc, closing: true }, 'Bash', {})).behavior,
        'deny',
      );
      const result = claude.permission(proc, 'AskUserQuestion', {
        questions: [{ question: 'Which?' }],
      });
      assert.equal(proc.pending.kind, 'input');
      proc.pending.resolve({ behavior: 'allow' });
      assert.equal((await result).behavior, 'allow');
    } finally {
      await claude.close();
    }
  }
});

test('Claude switches to native acceptEdits on the next idle turn', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-execution-switch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const modes = [];
  const query = (request) => {
    modes.push(request.options.permissionMode);
    const fake = fakeClaudeQuery(request);
    fake.setPermissionMode = async (mode) => modes.push(mode);
    return fake;
  };
  const claude = new ClaudeCli({ id: 'claude', configDir: dir }, dir, { query });
  try {
    const { id } = await claude.create({ cwd: dir }, 'create');
    await claude.send(id, 'ask me', 'ask', [], 'default');
    const proc = claude.live.get(id);
    for (let i = 0; !proc.pending && i < 100; i++) await delay(20);
    assert.equal(proc.pending?.kind, 'input');
    await claude.send(id, 'next edit', 'appended', [], 'auto-edit');
    assert.deepEqual(modes, ['default']);
    proc.pending.resolve({ behavior: 'allow', updatedInput: { answers: {} } });
    for (let i = 0; proc.busy && i < 100; i++) await delay(20);
    assert.equal(proc.busy, false);
    await claude.send(id, 'an edit', 'auto', [], 'auto-edit');
    assert.deepEqual(modes, ['default', 'acceptEdits']);
  } finally {
    await claude.close();
  }
});

test('Antigravity grants permissions and adds the CLI skip flag only in yolo mode', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-permissions-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const execution of [undefined, 'yolo']) {
    const log = join(dir, String(execution));
    const entry = {
      id: 'agy',
      execution,
      appDataDir: dir,
      command: [process.execPath, fixture('agy-permissions.mjs'), log],
    };
    const backend = new AntigravityBackend(entry, dir);
    const cli = backend.client;
    try {
      await cli.connection();
      const args = JSON.parse(readFileSync(log, 'utf8'));
      if (execution === 'yolo') assert.deepEqual(args, ['acp', '--dangerously-skip-permissions']);
      else {
        assert.deepEqual(args, ['acp', '--cli_dir_name', cli.reviewProfile]);
        const settings = JSON.parse(
          readFileSync(join(dir, 'antigravity-agy-review', 'settings.json')),
        );
        assert.equal(settings.toolPermission, 'request-review');
        assert.ok(settings.permissions.ask.includes('command(*)'));
        assert.ok(settings.permissions.ask.includes('write_file(*)'));
      }
      const params = {
        options: [
          { kind: 'allow_once', optionId: 'yes' },
          { kind: 'reject_once', optionId: 'no' },
        ],
      };
      assert.equal(
        cli.agentRequest('session/request_permission', params).outcome.optionId,
        execution === 'yolo' ? 'yes' : 'no',
      );
      assert.equal(backend.capability.executionMode, execution || 'default');
      if (execution !== 'yolo') {
        const run = { turn: { id: 'turn' }, approvals: new Map(), conn: { notify() {} } };
        cli.runs.set('session', run);
        try {
          const permission = {
            ...params,
            sessionId: 'session',
            toolCall: { title: 'Write a file' },
          };
          const first = cli.agentRequest('session/request_permission', permission);
          cli.listedIds = new Set(['session']);
          assert.equal((await backend.row('session')).attention, 'approval');
          const [id] = run.approvals.keys();
          assert.equal(run.approvals.get(id).action.canApprove, true);
          assert.deepEqual(await backend.respond('session', id, 'decline'), { ok: true });
          assert.equal((await backend.row('session')).attention, null);
          assert.deepEqual(await first, { outcome: { outcome: 'selected', optionId: 'no' } });
          const second = cli.agentRequest('session/request_permission', permission);
          const [next] = run.approvals.keys();
          await backend.respond('session', next, 'accept');
          assert.deepEqual(await second, { outcome: { outcome: 'selected', optionId: 'yes' } });
          const third = cli.agentRequest('session/request_permission', permission);
          await cli.interrupt('session', 'turn');
          assert.deepEqual(await third, { outcome: { outcome: 'cancelled' } });
          assert.equal(run.approvals.size, 0);
        } finally {
          cli.runs.delete('session');
        }
      }
    } finally {
      await backend.close();
    }
  }
});

test('Codex maps explicit turn execution without overriding an inherited policy', () => {
  const turn = { threadId: 'existing' };
  assert.equal(codexExecutionParams('turn/start', turn, null, true), turn);
  for (const [mode, policy, sandbox] of [
    ['default', 'on-request', 'workspaceWrite'],
    ['auto-edit', 'never', 'workspaceWrite'],
    ['yolo', 'never', 'dangerFullAccess'],
  ]) {
    const params = codexExecutionParams('turn/start', turn, mode, true);
    assert.equal(params.approvalPolicy, policy);
    assert.equal(params.sandboxPolicy.type, sandbox);
  }
});

test('Antigravity selects accept-edits and uses a separate launcher for Full access', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-session-execution-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = fileURLToPath(new URL('../dev/fake-agy.mjs', import.meta.url));
  const backend = new AntigravityBackend(
    { id: 'agy', appDataDir: dir, command: [process.execPath, fake, dir] },
    dir,
  );
  const cli = backend.client;
  const captured = [];
  try {
    const review = await cli.connection(false);
    const call = review.call.bind(review);
    review.call = (method, params, ...rest) => {
      if (method === 'session/set_mode') captured.push(params.modeId);
      return call(method, params, ...rest);
    };
    const { id } = await cli.create({ cwd: dir }, 'request');
    for (const mode of ['default', 'auto-edit']) {
      await cli.send(id, 'Check workspace', mode, [], mode);
      for (let i = 0; cli.runs.has(id) && i < 100; i++) await delay(20);
      assert.equal(cli.runs.has(id), false);
    }
    assert.deepEqual(captured, ['default', 'accept-edits']);
    const full = await cli.connection(true);
    assert.notEqual(full, review);
    assert.equal(await cli.connection(false), review);
    assert.equal(await cli.connection(true), full);
    await cli.send(id, 'Check workspace', 'full', [], 'yolo');
    assert.equal(cli.runs.get(id)?.conn, full);
    for (let i = 0; cli.runs.has(id) && i < 100; i++) await delay(20);
    assert.equal(cli.runs.has(id), false);
  } finally {
    await backend.close();
  }
});
