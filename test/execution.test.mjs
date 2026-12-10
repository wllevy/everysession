import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClaudeCli } from '../backends/claude-cli.mjs';
import { AntigravityBackend } from '../backends/antigravity.mjs';
import { loadBackend } from '../backends/load.mjs';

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
      assert.deepEqual(
        args,
        execution === 'yolo' ? ['acp', '--dangerously-skip-permissions'] : ['acp'],
      );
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
    } finally {
      await backend.close();
    }
  }
});
