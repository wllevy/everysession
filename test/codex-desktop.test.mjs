import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { CodexDesktopIpc, desktopFrame } from '../backends/codex-desktop-ipc.mjs';
import { CodexDesktopClient } from '../backends/codex-desktop.mjs';
import { CodexBackend } from '../backends/codex.mjs';

const desktopOwner = 'desktop-window';
const threadId = 'existing';
const idOfTurn = 'desktop-turn';
const nativeQuestion = {
  id: 74,
  method: 'item/tool/requestUserInput',
  params: { threadId, turnId: idOfTurn, questions: [{ id: 'option', question: 'Choose' }] },
};

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'everysession-pipe-'));
  const path =
    process.platform === 'win32'
      ? String.raw`\\.\pipe\everysession-${randomUUID()}`
      : join(dir, 'pipe.sock');
  const state = {
    title: 'Desktop runtime title',
    latestModel: 'example-model',
    latestThreadSettings: { serviceTier: 'fast' },
    threadRuntimeStatus: { type: 'active', activeFlags: ['waitingOnUserInput'] },
    requests: [nativeQuestion],
    turnHistory: {
      kind: 'canonical',
      history: {
        islands: [{ entries: [{ value: 'current' }] }],
        entitiesByKey: {
          current: {
            turnId: idOfTurn,
            status: 'inProgress',
            items: [{ type: 'agentMessage', id: 'live-data', text: 'Desktop live item' }],
          },
        },
      },
    },
  };
  const calls = [];
  const sockets = new Set();
  let mutationFailure,
    loseSnapshot = false;
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let bytes = Buffer.alloc(0);
    const reply = (id, result) => {
      const frame = desktopFrame({
        type: 'response',
        requestId: id,
        resultType: 'success',
        handledByClientId: desktopOwner,
        result,
      });
      socket.write(frame.subarray(0, 2));
      socket.write(frame.subarray(2));
    };
    socket.on('data', (data) => {
      bytes = Buffer.concat([bytes, data]);
      while (bytes.length >= 4 && bytes.length >= 4 + bytes.readUInt32LE(0)) {
        const length = bytes.readUInt32LE(0);
        const message = JSON.parse(bytes.subarray(4, 4 + length));
        bytes = bytes.subarray(4 + length);
        calls.push(message);
        const { method, params, requestId } = message;
        if (method === 'initialize') reply(requestId, { clientId: 'test-connector' });
        if (method === 'thread-owner-discovery') {
          if (params.conversationId === threadId) reply(requestId, {});
          else
            socket.write(
              desktopFrame({
                type: 'response',
                requestId,
                resultType: 'error',
                error: 'no-client-found',
              }),
            );
        }
        if (method === 'thread-stream-following-changed' && params.following) {
          if (loseSnapshot) {
            loseSnapshot = false;
            continue;
          }
          const view = {
            type: 'broadcast',
            method: 'thread-stream-state-changed',
            sourceClientId: desktopOwner,
            params: {
              hostId: 'local',
              conversationId: params.conversationId,
              change: { type: 'snapshot', conversationState: state },
            },
          };
          socket.write(
            Buffer.concat([
              desktopFrame({ ...view, sourceClientId: 'wrong-owner' }),
              desktopFrame(view),
            ]),
          );
        }
        if (method?.startsWith('thread-follower-')) {
          if (mutationFailure === 'disconnect') {
            socket.destroy();
            return;
          }
          if (mutationFailure === 'timeout') continue;
          if (method === 'thread-follower-start-turn')
            reply(requestId, { result: { turn: { id: idOfTurn } } });
          else if (method === 'thread-follower-update-thread-settings') {
            Object.assign(state.latestThreadSettings, params.threadSettings);
            reply(requestId, { applied: true });
          } else {
            if (method === 'thread-follower-submit-user-input') state.requests = [];
            reply(requestId, {});
          }
        }
      }
    });
  });
  server.listen(path);
  await once(server, 'listening');
  return {
    dir,
    path,
    calls,
    state,
    fail: (value) => {
      mutationFailure = value;
    },
    loseSnapshot: () => {
      loseSnapshot = true;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test('desktop owner status wins; the four follower operations use the owner and protocol versions', async () => {
  const f = await fixture();
  const entry = {
    id: 'codex',
    transport: 'desktop',
    desktopPipe: f.path,
    command: [
      process.execPath,
      fileURLToPath(new URL('./fixtures/codex-server.mjs', import.meta.url)),
    ],
    env: { EVERYSESSION_FAKE_CODEX_LOG: join(f.dir, 'app.log') },
  };
  const client = new CodexDesktopClient(entry, { ipc: { timeout: 1000, stateTimeout: 100 } });
  const backend = new CodexBackend(entry, client);
  try {
    assert.equal(await client.desktop.owner('no-owner'), undefined);
    assert.equal((await backend.index()).rows[0].status.type, 'active');
    const live = await backend.live(threadId);
    assert.equal(live.thread.name, 'Desktop runtime title');
    assert.equal(live.thread.serviceTier, 'priority');
    assert.equal(live.activity.entries[0].item.text, 'Desktop live item');
    assert.equal(live.pendingAction.questions[0].id, 'option');
    assert.equal((await backend.history(threadId)).turns[0].id, 'past');
    await assert.rejects(backend.settings(threadId, { serviceTier: 'bogus' }), {
      code: 'speedUnsupported',
    });
    await backend.settings(threadId, { serviceTier: 'priority', effort: 'high' });
    assert.equal((await client.send(threadId, 'probe input', 'request-1')).id, idOfTurn);
    assert.equal((await backend.interruptRunning(threadId)).interrupted, true);
    await backend.respond(threadId, '74', { option: 'A' });
    assert.equal((await backend.live(threadId)).pendingAction.originClientOnly, true);
    await assert.rejects(backend.compact(threadId), { code: 'codexDesktopCompactUnsupported' });
    assert.deepEqual(
      f.calls
        .filter((m) => m.method?.startsWith('thread-follower-'))
        .map((m) => [m.method, m.version, m.targetClientId]),
      [
        ['thread-follower-update-thread-settings', 2, desktopOwner],
        ['thread-follower-start-turn', 2, desktopOwner],
        ['thread-follower-interrupt-turn', 4, desktopOwner],
        ['thread-follower-submit-user-input', 1, desktopOwner],
      ],
    );
    const send = f.calls.find((m) => m.method === 'thread-follower-start-turn');
    assert.equal(send.params.turnStart.request.approvalPolicy, undefined);
    assert.deepEqual(send.params.turnStart.context, { inheritThreadSettings: true });
    const answer = f.calls.find((m) => m.method === 'thread-follower-submit-user-input');
    assert.deepEqual(answer.params.response.answers, { option: { answers: ['A'] } });

    client.states.clear();
    f.loseSnapshot();
    assert.equal((await backend.live(threadId)).thread.status.type, 'active');
    assert.equal(f.calls.filter((m) => m.method === 'initialize').length, 2);
  } finally {
    await backend.close();
    await f.close();
  }
});

test('desktop writes are never replayed after disconnect or timeout; only yolo injects override flags', async () => {
  const f = await fixture();
  const client = new CodexDesktopClient(
    { transport: 'desktop', desktopPipe: f.path, execution: 'yolo' },
    { ipc: { timeout: 80 } },
  );
  const absent = new CodexDesktopIpc(f.path + '-absent');
  try {
    assert.equal(await absent.owner(threadId), undefined);
    f.fail('disconnect');
    await assert.rejects(client.send(threadId, 'one', 'one'), {
      code: 'codexDesktopDisconnected',
      outcome: 'uncertain',
    });
    f.fail('timeout');
    await assert.rejects(client.send(threadId, 'two', 'two'), {
      code: 'codexDesktopTimeout',
      outcome: 'uncertain',
    });
    f.fail(null);
    assert.equal((await client.send(threadId, 'three', 'three')).id, idOfTurn);
    const starts = f.calls.filter((m) => m.method === 'thread-follower-start-turn');
    assert.deepEqual(
      starts.map((m) => m.params.turnStart.request.clientUserMessageId),
      ['one', 'two', 'three'],
    );
    for (const call of starts) {
      assert.equal(call.params.turnStart.request.approvalPolicy, 'never');
      assert.deepEqual(call.params.turnStart.request.sandboxPolicy, { type: 'dangerFullAccess' });
      assert.deepEqual(call.params.turnStart.context, {
        inheritThreadSettings: true,
        useAppServerPermissionDefault: false,
        usePermissionSelection: false,
      });
    }
  } finally {
    absent.close();
    await client.close();
    await f.close();
  }
});
test('a Desktop origin stays read-only when the Windows shared daemon cannot discover its owner', async () => {
  const client = new CodexDesktopClient({ transport: 'daemon' });
  const thread = { id: 'desktop', originator: 'Codex Desktop', status: { type: 'notLoaded' } };
  client.desktop.owner = async () => undefined;
  client.request = async (method) => {
    assert.equal(method, 'thread/read');
    return { thread };
  };
  try {
    assert.equal((await client.desktopThread(thread)).readOnly, true);
    await assert.rejects(client.prepare(thread.id), { code: 'codexDesktopReadOnly' });
    await assert.rejects(client.send(thread.id, 'test', 'input'), {
      code: 'codexDesktopReadOnly',
      outcome: 'rejected',
    });
    await assert.rejects(client.updateSettings(thread.id, {}), { code: 'codexDesktopReadOnly' });
    await assert.rejects(client.interrupt(thread.id, 'turn'), { code: 'codexDesktopReadOnly' });
  } finally {
    await client.close();
  }
});
