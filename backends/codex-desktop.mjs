import { closeSync, existsSync, openSync, readSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { appError } from '../shared/errors.mjs';
import { CodexClient } from './codex-client.mjs';
import { CodexDesktopIpc } from './codex-desktop-ipc.mjs';
import { outcome } from './codex-rpc.mjs';
import { codexExecutionParams } from './transport.mjs';

export function windowsCodexCommand(entry) {
  const env = { ...process.env, ...entry.env };
  if (entry.command) return entry.command;
  if (env.EVERYSESSION_CODEX_EXECUTABLE) return [env.EVERYSESSION_CODEX_EXECUTABLE];
  if (entry.transport === 'daemon') {
    const packages = join(env.CODEX_HOME || join(homedir(), '.codex'), 'packages');
    for (const name of ['standalone', 'app-server-daemon']) {
      const native = join(packages, name, 'current', 'bin', 'codex.exe');
      if (existsSync(native)) return [native];
    }
  }
  if (env.LOCALAPPDATA) {
    const bin = join(env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin');
    if (existsSync(bin)) {
      const candidates = readdirSync(bin)
        .map((folder) => join(bin, folder, 'codex.exe'))
        .filter(existsSync);
      if (candidates.length)
        return [candidates.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0]];
    }
  }
  return ['codex'];
}

function desktopTurns(state) {
  const history = state.turnHistory?.kind === 'canonical' && state.turnHistory.history;
  const turns = history
    ? history.islands.flatMap((island) =>
        island.entries.map(({ value }) => history.entitiesByKey[value]),
      )
    : state.turns || [];
  return turns
    .filter((turn) => turn?.turnId)
    .slice(-20)
    .reverse()
    .map((turn) => ({
      id: turn.turnId,
      status: turn.status,
      error: turn.error,
      startedAt: turn.turnStartedAtMs == null ? null : turn.turnStartedAtMs / 1000,
      completedAt:
        turn.turnStartedAtMs == null || turn.durationMs == null
          ? null
          : (turn.turnStartedAtMs + turn.durationMs) / 1000,
      items: Array.isArray(turn.items) ? turn.items : [],
    }));
}

function runtimeThread(thread, state, turns = desktopTurns(state)) {
  return {
    ...thread,
    desktopOwned: true,
    name: state.title || thread.name,
    model: state.latestModel ?? thread.model,
    reasoningEffort:
      state.latestReasoningEffort ??
      state.latestCollaborationMode?.settings?.reasoning_effort ??
      thread.reasoningEffort,
    status: state.threadRuntimeStatus || {
      type: turns[0]?.status === 'inProgress' ? 'active' : 'idle',
    },
  };
}

const fromDesktop = (thread) => /^codex[ _-]desktop$/i.test(thread.originator || '');

// Windows enforces the writer's byte-range lock even on an empty file. A
// leftover file after an app exit is readable. Never create or remove a lock.
function writerFree(directory, id) {
  if (!directory || !/^[\da-f-]{36}$/i.test(id)) return false;
  if (!existsSync(join(directory, '.coordination.lock'))) return false;
  let fd;
  try {
    fd = openSync(join(directory, id + '.lock'), 'r');
    readSync(fd, Buffer.alloc(1), 0, 1, 0);
    return true;
  } catch (error) {
    return error.code === 'ENOENT';
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export class CodexDesktopClient extends CodexClient {
  constructor(entry, options = {}) {
    super({ ...entry, command: windowsCodexCommand(entry) }, options);
    this.desktop = new CodexDesktopIpc(entry.desktopPipe, options.ipc);
    if (this.shared && this.rpc.platform === 'win32' && !entry.socketPath)
      this.writerLocks = join(
        this.env.CODEX_HOME || join(homedir(), '.codex'),
        'thread-writer-locks',
      );
    this.states = new Map();
    this.following = new Map();
    this.desktop.on('disconnected', () => this.states.clear());
  }
  async detectDesktopIpc() {
    try {
      await this.desktop.connect();
    } catch {
      // The desktop transport is optional, even when the shared daemon exists.
    }
  }
  async desktopOwner(id) {
    try {
      return await this.desktop.owner(id);
    } catch (error) {
      if (!this.shared || this.desktop.clientId) throw error;
      // The optional pipe can appear or disappear independently of the daemon.
      this.desktop.pipeAbsentUntil = Date.now() + 1000;
      return undefined;
    }
  }
  desktopReadOnly(thread) {
    if (!this.shared || !fromDesktop(thread)) return false;
    // A loaded thread already belongs to this daemon, including its own lock.
    if (['idle', 'active'].includes(thread.status?.type)) return false;
    return (
      !['notLoaded', 'unloaded'].includes(thread.status?.type) ||
      !writerFree(this.writerLocks, thread.id)
    );
  }
  savedThread(thread) {
    return this.desktopReadOnly(thread) ? { ...thread, readOnly: true } : thread;
  }
  async ownerForWrite(id) {
    const owner = await this.desktopOwner(id);
    if (!owner && this.shared) {
      const { thread } = await this.request('thread/read', { threadId: id });
      if (this.desktopReadOnly(thread)) throw outcome(appError('codexDesktopReadOnly'), 'rejected');
    }
    return owner;
  }
  async desktopState(id, owner) {
    if (!owner) return;
    const recent = this.states.get(id);
    if (recent?.owner === owner && Date.now() - recent.at < 700) return recent.state;
    const key = JSON.stringify([id, owner]);
    const existing = this.following.get(key);
    if (existing) return existing;
    const work = (async () => {
      const socket = this.desktop.socket;
      let state;
      try {
        state = await this.desktop.snapshot(id, owner);
      } catch (error) {
        if (error.code !== 'codexDesktopStateTimeout') throw error;
        if (socket === this.desktop.socket) this.desktop.reset(socket);
        const current = await this.desktopOwner(id);
        if (!current) throw error;
        state = await this.desktop.snapshot(id, current);
        owner = current;
      }
      this.states.set(id, { owner, state, at: Date.now() });
      return state;
    })().finally(() => this.following.delete(key));
    this.following.set(key, work);
    return work;
  }
  async desktopThread(thread) {
    const owner = await this.desktopOwner(thread.id);
    if (!owner) return this.savedThread(thread);
    const state = await this.desktopState(thread.id, owner);
    return runtimeThread(thread, state);
  }
  async snapshot(id, options) {
    const owner = await this.desktopOwner(id);
    const snap = await super.snapshot(id, options);
    if (!owner) {
      this.states.delete(id);
      snap.thread = this.savedThread(snap.thread);
      return snap;
    }
    const state = await this.desktopState(id, owner);
    const live = desktopTurns(state);
    snap.thread = runtimeThread(snap.thread, state, live);
    snap.desktopState = state;
    const saved = new Map(snap.turns.map((turn) => [turn.id, turn]));
    snap.turns = [
      ...live.map((turn) =>
        turn.status === 'inProgress' || !saved.has(turn.id)
          ? turn
          : { ...saved.get(turn.id), status: turn.status, error: turn.error },
      ),
      ...snap.turns.filter((turn) => !live.some(({ id }) => id === turn.id)),
    ].slice(0, 20);
    if (options?.activity && live[0]?.status === 'inProgress') {
      const { id: turnId, items } = live[0];
      snap.activity = {
        turnId,
        entries: items
          .slice(-30)
          .reverse()
          .map((item) => ({ turnId, item })),
      };
    }
    return snap;
  }
  canSendWhileRunning(id) {
    return (
      this.states.get(id)?.state.threadRuntimeStatus?.type === 'active' ||
      this.running.has(id) ||
      (this.states.has(id) && desktopTurns(this.states.get(id).state)[0]?.status === 'inProgress')
    );
  }
  async prepare(id, preservePolicy = false) {
    if (await this.ownerForWrite(id)) return;
    try {
      await super.prepare(id, preservePolicy);
    } catch (error) {
      // The desktop can acquire the lock after our read. Codex arbitrates resume.
      if (this.shared && /already has an active writer/i.test(error.message))
        throw outcome(appError('codexDesktopReadOnly'), 'rejected');
      throw error;
    }
  }
  async send(id, text, inputId, files = [], execution = this.yolo || null) {
    let owner;
    try {
      owner = await this.ownerForWrite(id);
    } catch (error) {
      throw error.outcome ? error : outcome(error, 'retryable');
    }
    if (!owner) return super.send(id, text, inputId, files, execution);
    const input = this.turnInput(id, text, inputId, files);
    const policy =
      execution != null
        ? { useAppServerPermissionDefault: false, usePermissionSelection: false }
        : {};
    const result = await this.desktop.request(
      owner,
      'thread-follower-start-turn',
      {
        conversationId: id,
        turnStart: {
          request: codexExecutionParams('turn/start', input, execution),
          context: { inheritThreadSettings: true, ...policy },
        },
      },
      2,
    );
    if (!result?.result?.turn?.id) throw outcome(appError('codexDesktopTurnUnknown'), 'uncertain');
    return result.result.turn;
  }
  async updateSettings(id, settings) {
    const owner = await this.ownerForWrite(id);
    if (!owner) return super.updateSettings(id, settings);
    const { thread } = await this.snapshot(id);
    const patch = await this.settingsPatch(id, thread, settings);
    const result = await this.desktop.request(
      owner,
      'thread-follower-update-thread-settings',
      {
        conversationId: id,
        threadSettings: patch,
      },
      2,
    );
    if (!result?.applied) throw outcome(appError('codexDesktopSettingsNotApplied'), 'rejected');
    this.states.delete(id);
  }
  async interrupt(id, turnId) {
    const owner = await this.ownerForWrite(id);
    if (!owner) return super.interrupt(id, turnId);
    await this.desktop.request(
      owner,
      'thread-follower-interrupt-turn',
      {
        conversationId: id,
        mode: 'user-stop',
        expectedTurnId: turnId,
      },
      4,
    );
    this.states.delete(id);
  }
  async desktopQuestion(id, actionId) {
    const owner = await this.ownerForWrite(id);
    if (!owner) return null;
    this.states.delete(id);
    const state = await this.desktopState(id, owner);
    const request = state.requests?.find(
      (message) =>
        message.method === 'item/tool/requestUserInput' && String(message.id) === String(actionId),
    );
    return { request, owner: this.states.get(id)?.owner || owner };
  }
  async answerDesktop(id, owner, requestId, response) {
    await this.desktop.request(
      owner,
      'thread-follower-submit-user-input',
      {
        conversationId: id,
        requestId,
        response,
      },
      1,
    );
    this.states.delete(id);
  }
  async close() {
    this.desktop.close();
    await super.close();
  }
}
