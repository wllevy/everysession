import { appError, errorPayload } from '../shared/errors.mjs';
// Antigravity (agy) sessions through the CLI's Agent Client Protocol server
// (`agy acp`). One long-lived agent process serves every session: reads
// replay a conversation into it (session/load) and close it again; a send
// loads the conversation, runs one prompt and closes it, so work done in a
// terminal between two sends is never overwritten by a stale copy.
//
// Replays carry no turn IDs or times. Turns are numbered by their position;
// sends made here record their request ID, time and outcome by position and
// prompt text, and the CLI's prompt history (history.jsonl) dates the rest.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, statSync } from 'node:fs';
import { mkdir, open, writeFile, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { homedir } from 'node:os';
import { AcpConnection } from './acp.mjs';
import { Backend } from './base.mjs';
import { markFinalAnswer } from './claude-transcript.mjs';
import { readAntigravityQuota } from './quotas.mjs';
const outcome = (message, value) =>
  Object.assign(message instanceof Error ? message : Error(message), { outcome: value });
const home = (path) => (path?.startsWith('~') ? join(homedir(), path.slice(1)) : path);
const exec = promisify(execFile);
const EFFORTS = ['low', 'medium', 'high', 'xhigh'];
const IMAGES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const approvalProfile = {
  toolPermission: 'request-review',
  permissions: {
    ask: [
      'command(*)',
      'write_file(*)',
      'unsandboxed(*)',
      'mcp(*)',
      'read_url(*)',
      'execute_url(*)',
      'download_url(*)',
    ],
  },
};
const status = (s) => (s === 'completed' ? 'completed' : s === 'failed' ? 'failed' : 'inProgress');
const same = (a, b) => (a || '').trim() === (b || '').trim();
// agy wraps Windows drive paths in a leading slash.
export const native = (path, platform = process.platform) =>
  platform === 'win32' && /^\/[A-Za-z]:\//.test(path || '')
    ? path.slice(1).replaceAll('/', '\\')
    : path;

// A tool call as the console's operation items.
function toolItem(u) {
  const input = u.rawInput || u.args || {};
  const base = { id: u.toolCallId, status: status(u.status) };
  if (u.kind === 'execute')
    return {
      ...base,
      type: 'commandExecution',
      command: input.CommandLine || input.command || u.title || '',
      hasDetails: false,
    };
  if (Array.isArray(input.steps))
    return {
      ...base,
      type: 'plan',
      plan: input.steps.map((s) => ({ step: s.title, status: s.status })),
    };
  if (u.kind === 'edit' || u.kind === 'delete' || u.kind === 'move')
    return {
      ...base,
      type: 'fileChange',
      changes: (u.locations || []).map((l) => ({ path: l.path, kind: u.kind })),
    };
  return { ...base, type: 'dynamicToolCall', tool: u.name || u.title || u.kind, arguments: input };
}
// Adds one session update to a turn's items; chunks of one message join.
export function applyUpdate(turn, u) {
  const last = turn.items.at(-1);
  const text = u.content?.type === 'text' ? u.content.text || '' : '';
  switch (u.sessionUpdate) {
    case 'user_message_chunk':
      if (last?.type === 'userMessage') last.text += text;
      else turn.items.push({ id: turn.id + ':u' + turn.items.length, type: 'userMessage', text });
      break;
    case 'agent_message_chunk':
      if (last?.type === 'agentMessage') last.text += text;
      else
        turn.items.push({
          id: turn.id + ':a' + turn.items.length,
          type: 'agentMessage',
          text,
          phase: 'commentary',
        });
      break;
    case 'agent_thought_chunk':
      if (last?.type === 'reasoning') last.summary[0] += text;
      else
        turn.items.push({
          id: turn.id + ':r' + turn.items.length,
          type: 'reasoning',
          summary: [text],
        });
      break;
    case 'tool_call': {
      const item = toolItem(u),
        at = turn.items.findIndex((i) => i.id === item.id);
      if (at >= 0) turn.items[at] = { ...turn.items[at], ...item };
      else turn.items.push(item);
      break;
    }
    case 'tool_call_update': {
      const item = turn.items.find((i) => i.id === u.toolCallId);
      if (!item) break;
      if (u.status) item.status = status(u.status);
      if (u.rawInput?.steps)
        Object.assign(item, toolItem({ ...u, kind: 'other' }), { id: item.id });
      break;
    }
    case 'plan':
      turn.items.push({
        id: turn.id + ':p' + turn.items.length,
        type: 'plan',
        plan: (u.entries || []).map((e) => ({ step: e.content, status: e.status })),
      });
      break;
  }
}
// A replayed conversation as turns in order: each user message opens one.
// Replays carry no message boundaries, and one prompt can arrive as several
// chunks (a slash command such as "/plan", then the text). Consecutive user
// chunks therefore join, except where the text so far is a whole prompt this
// conversation is known to have received and the next chunk does not extend
// it into another: a prompt that got no answer (interrupted at once) followed
// by the next prompt.
export function replayTurns(sessionId, updates, known = []) {
  const prompts = known.map((text) => (text || '').trim()).filter(Boolean);
  const ends = (text, next) =>
    prompts.includes(text.trim()) &&
    !prompts.some((p) => p !== text.trim() && p.startsWith((text + next).trim()));
  const turns = [];
  let turn = null;
  for (const u of updates) {
    const last = turn?.items.at(-1);
    if (
      u.sessionUpdate === 'user_message_chunk' &&
      (last?.type !== 'userMessage' ||
        (u.content?.type === 'text' && ends(last.text, u.content.text || '')))
    ) {
      turn = { id: `${sessionId}:${turns.length}`, index: turns.length, items: [] };
      turns.push(turn);
    }
    if (turn) applyUpdate(turn, u);
  }
  for (const t of turns) {
    compacted(t);
    t.status = t.items.length > 1 ? 'completed' : 'interrupted';
    markFinalAnswer(t);
  }
  return turns;
}
// The agent's /compact rewrites the context silently: no reply, no update.
// Without a marker the turn would read as a prompt that got no answer.
function compacted(turn) {
  if (turn.items.length === 1 && turn.items[0].text?.trim() === '/compact')
    turn.items.push({ id: turn.id + ':compact', type: 'contextCompaction' });
}

export class AgyClient extends EventEmitter {
  constructor(entry, dataDir) {
    super();
    this.id = entry.id;
    this.executable =
      home(entry.executable) ||
      (process.platform === 'win32'
        ? join(
            process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'),
            'agy',
            'bin',
            'agy.exe',
          )
        : join(homedir(), '.local', 'bin', 'agy'));
    this.command = entry.command ? [].concat(entry.command) : [this.executable];
    this.env = entry.env ? { ...process.env, ...entry.env } : process.env;
    this.appDir = home(entry.appDataDir) || join(homedir(), '.gemini', 'antigravity-cli');
    this.sessionsDir = join(this.appDir, 'conversations');
    this.authMethod = entry.authMethod || 'oauth-personal';
    this.connections = new Map();
    this.starting = new Map();
    // Replays in progress by agent session ID, collecting their updates.
    this.loading = new Map();
    // Prompts running here, by session ID.
    this.execution = entry.execution || 'default';
    this.yolo = this.execution === 'yolo';
    // ACP does not load the top-level CLI's --settings override. Its
    // CLI profile flag changes settings and logs while retaining native auth.
    const directory = join(dataDir, `antigravity-${entry.id}-review`);
    const base = join(homedir(), '.gemini', 'antigravity-cli');
    this.reviewProfile = relative(base, directory);
    if (isAbsolute(this.reviewProfile)) throw appError('agyReviewProfilePath');
    this.reviewDirectory = directory;

    this.runs = new Map();
    this.finished = new Map();
    this.cache = new Map();
    // One-off agent processes for conversations the main one holds stale.
    this.spares = new Set();
    this.reading = new Map();
    this.locks = new Map();
    this.meta = new Map();
    this.contexts = new Map();
    this.catalog = null;
    this.prompts = { stamp: null, value: new Map() };
    this.closed = false;
    this.stateFile = join(dataDir, `antigravity-${entry.id}.json`);
    this.state = existsSync(this.stateFile)
      ? JSON.parse(readFileSync(this.stateFile, 'utf8'))
      : { sessions: {}, requests: {} };
  }
  save() {
    writeFileSync(this.stateFile + '.tmp', JSON.stringify(this.state), { mode: 0o600 });
    renameSync(this.stateFile + '.tmp', this.stateFile);
  }
  notify(method, threadId) {
    this.emit('notification', { method, params: { threadId } });
  }
  // The agent's ID for a session: a session created here and restarted before
  // its first prompt continues under a new agent ID.
  agentId(id) {
    return this.state.sessions[id]?.agentId || id;
  }
  localId(agentId) {
    for (const [id, local] of Object.entries(this.state.sessions))
      if (local.agentId === agentId) return id;
    return agentId;
  }
  get conn() {
    return this.connections.get(this.yolo) || null;
  }
  async connection(fullAccess = this.yolo) {
    if (this.closed) throw outcome(appError('connectorStopping'), 'retryable');
    if (this.connections.has(fullAccess)) return this.connections.get(fullAccess);
    if (!this.starting.has(fullAccess)) {
      const start = this.start(fullAccess).finally(() => this.starting.delete(fullAccess));
      this.starting.set(fullAccess, start);
    }
    return this.starting.get(fullAccess);
  }
  async start(fullAccess) {
    const conn = await this.spawn(fullAccess);
    if (this.closed) {
      conn.close();
      throw outcome(appError('connectorStopping'), 'retryable');
    }
    this.connections.set(fullAccess, conn);
    return conn;
  }
  async spawn(fullAccess = this.yolo) {
    if (fullAccess === false) {
      mkdirSync(this.reviewDirectory, { recursive: true, mode: 0o700 });
      writeFileSync(join(this.reviewDirectory, 'settings.json'), JSON.stringify(approvalProfile), {
        mode: 0o600,
      });
    }
    const [command, ...prefix] = this.command;
    const conn = new AcpConnection({
      command,
      args: [
        ...prefix,
        'acp',
        ...(fullAccess === true
          ? ['--dangerously-skip-permissions']
          : fullAccess === false
            ? ['--cli_dir_name', this.reviewProfile]
            : []),
      ],
      env: this.env,
      cwd: homedir(),
      onRequest: (method, params) => this.agentRequest(method, params, fullAccess),
    });
    // Session ID → the conversation file as this process last loaded or ran it.
    conn.held = new Map();
    conn.on('notification', (method, params) => this.update(method, params));
    conn.on('exit', (error) => {
      if (this.connections.get(fullAccess) === conn) this.connections.delete(fullAccess);
      this.spares.delete(conn);
      for (const [id, run] of this.runs)
        if (run.conn === conn) this.finish(id, run, 'failed', error.message);
    });
    try {
      await conn.call('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      });
      await conn.call('authenticate', { methodId: this.authMethod }, 120000);
    } catch (e) {
      conn.close();
      throw outcome(appError('agySignIn', { detail: e.message }), 'rejected');
    }
    return conn;
  }
  // An agent process keeps each conversation it has loaded in memory: a later
  // session/load replays that copy, even after session/close, and a prompt
  // there would continue it, dropping turns another process (the agy CLI) has
  // added since. The process for a conversation is therefore the main one,
  // unless the main one holds an older copy; then it is replaced while idle,
  // or a one-off process serves this read or prompt.
  async connectionFor(id, fullAccess = this.yolo) {
    const conn = await this.connection(fullAccess);
    const held = conn.held.get(id);
    if (held === undefined || held === this.stamp(id)) return conn;
    if (!this.runs.size && !this.loading.size) {
      this.connections.delete(fullAccess);
      conn.close();
      return this.connection(fullAccess);
    }
    const spare = await this.spawn(fullAccess);
    this.spares.add(spare);
    return spare;
  }
  release(conn) {
    if (this.spares.delete(conn)) conn.close();
  }
  // Records that this process now holds the conversation as the file shows it.
  hold(id, conn) {
    conn.held.set(id, this.stamp(id));
  }
  agentRequest(method, params, fullAccess = this.yolo) {
    if (method !== 'session/request_permission')
      throw appError('agentRequestUnsupported', { method });
    const allow = params.options?.find((option) => option.kind === 'allow_once');
    const deny = params.options?.find((option) => option.kind === 'reject_once');
    const outcomeFor = (option) => ({
      outcome: option
        ? { outcome: 'selected', optionId: option.optionId }
        : { outcome: 'cancelled' },
    });
    if (fullAccess)
      return outcomeFor(allow || params.options?.find((option) => option.kind === 'allow_always'));
    const session = this.localId(params.sessionId);
    const run = this.runs.get(session);
    if (!run) return outcomeFor(deny);
    const id = randomUUID();
    return new Promise((resolve) => {
      run.approvals.set(id, {
        action: {
          id,
          kind: 'approval',
          titleKey: 'awaitingApproval',
          text: params.toolCall?.title || '',
          canApprove: !!allow,
        },
        allow,
        finish: (decision) => {
          run.approvals.delete(id);
          resolve(outcomeFor(decision === 'accept' ? allow : decision === 'decline' ? deny : null));
        },
      });
      this.notify('thread/status/changed', session);
    });
  }
  respond(session, id, answer) {
    const approval = this.runs.get(session)?.approvals.get(id);
    if (!approval) throw appError('approvalResolved');
    if (!['accept', 'decline'].includes(answer) || (answer === 'accept' && !approval.allow))
      throw appError('approvalDecisionInvalid');
    approval.finish(answer);
    this.notify('thread/status/changed', session);
    return { ok: true };
  }
  update(method, params) {
    if (method !== 'session/update') return;
    const agentId = params.sessionId,
      u = params.update,
      id = this.localId(agentId);
    if (u.sessionUpdate === 'usage_update') {
      this.contexts.set(id, { used: u.used, ...(u.size ? { window: u.size } : {}) });
      return;
    }
    if (u.sessionUpdate === 'session_info_update' && u.title)
      this.meta.set(id, { ...this.meta.get(id), title: u.title });
    const loading = this.loading.get(agentId);
    if (loading) return void loading.push(u);
    const run = this.runs.get(id);
    if (run && u.sessionUpdate !== 'user_message_chunk') {
      applyUpdate(run.turn, u);
      this.notify('item/updated', id);
    }
  }
  // One replay or prompt per session at a time.
  lock(id, fn) {
    const prior = this.locks.get(id) || Promise.resolve();
    const next = prior.catch(() => {}).then(fn);
    this.locks.set(id, next);
    void next.finally(() => this.locks.get(id) === next && this.locks.delete(id)).catch(() => {});
    return next;
  }
  // The conversation file's state, to reuse a replay until it changes.
  stamp(id) {
    const base = join(this.sessionsDir, this.agentId(id) + '.db');
    try {
      const db = statSync(base);
      let wal = '';
      try {
        const w = statSync(base + '-wal');
        wal = `${w.mtimeMs}:${w.size}`;
      } catch {}
      return `${db.mtimeMs}:${db.size}:${wal}`;
    } catch {
      return null;
    }
  }
  // Prompts typed in the CLI, with times, by conversation.
  typedPrompts() {
    const file = join(this.appDir, 'history.jsonl');
    let stamp;
    try {
      const st = statSync(file);
      stamp = `${st.mtimeMs}:${st.size}`;
    } catch {
      return new Map();
    }
    if (this.prompts.stamp === stamp) return this.prompts.value;
    const value = new Map();
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      try {
        const e = JSON.parse(line);
        if (!e.conversationId) continue;
        if (!value.has(e.conversationId)) value.set(e.conversationId, []);
        value.get(e.conversationId).push({ text: e.display, at: e.timestamp / 1000 });
      } catch {}
    }
    this.prompts = { stamp, value };
    return value;
  }
  async listed() {
    const conn = await this.connection();
    const r = await conn.call('session/list', {});
    for (const s of r.sessions || [])
      this.meta.set(this.localId(s.sessionId), {
        ...this.meta.get(this.localId(s.sessionId)),
        cwd: native(s.cwd),
        agentCwd: s.cwd,
        title: s.title,
        updatedAt: Date.parse(s.updatedAt) / 1000 || 0,
      });
    this.listedIds = new Set((r.sessions || []).map((s) => this.localId(s.sessionId)));
    return [...this.listedIds];
  }
  thread(id) {
    const local = this.state.sessions[id] || {},
      meta = this.meta.get(id) || {},
      cached = this.cache.get(id)?.data;
    const first = cached?.turns[0]?.items[0]?.text;
    return {
      id,
      name: (meta.title || first?.split('\n')[0] || '').slice(0, 120),
      preview: first || meta.title || '',
      cwd: meta.cwd || local.cwd || '',
      updatedAt: Math.max(meta.updatedAt || 0, (local.created || 0) / 1000, local.lastRun || 0),
      status: this.runs.has(id)
        ? { type: 'active', activeFlags: [] }
        : { type: 'idle', activeFlags: [] },
      model: local.model || cached?.model || null,
      reasoningEffort: local.effort || cached?.effort || null,
      reasoningEffortSource: local.effort ? 'session' : 'default',
      context: this.contexts.get(id),
    };
  }
  async list() {
    const ids = new Set(await this.listed());
    // Created here but without a prompt yet: the agent lists it after the first.
    for (const [id, local] of Object.entries(this.state.sessions)) if (!local.started) ids.add(id);
    return [...ids].map((id) => this.thread(id)).sort((a, b) => b.updatedAt - a.updatedAt);
  }
  // Replays a conversation and reads its settings. Keeps it open for a prompt.
  async replay(id, keepOpen = false, conn) {
    conn ??= await this.connectionFor(id);
    const agentId = this.agentId(id),
      local = this.state.sessions[id] || {};
    if (!this.meta.get(id)?.cwd && !local.cwd) await this.listed();
    const cwd = this.meta.get(id)?.agentCwd || local.cwd;
    const updates = [];
    this.loading.set(agentId, updates);
    let result;
    try {
      result = await conn.call('session/load', { sessionId: agentId, cwd, mcpServers: [] }, 120000);
    } finally {
      this.loading.delete(agentId);
    }
    this.hold(id, conn);
    if (!keepOpen) {
      void conn.call('session/close', { sessionId: agentId }).catch(() => {});
      this.release(conn);
    }
    this.remember(result);
    const options = result?.configOptions || [];
    return {
      turns: this.attribute(id, replayTurns(agentId, updates, this.knownPrompts(id))),
      model: options.find((o) => o.id === 'model')?.currentValue || null,
      effort: options.find((o) => o.id === 'thought_level')?.currentValue || null,
    };
  }
  // Prompts this conversation received: sends made here and typed ones.
  knownPrompts(id) {
    return [
      ...(this.state.sessions[id]?.turns || []).map((r) => r.text),
      ...(this.typedPrompts().get(this.agentId(id)) || []).map((p) => p.text),
    ];
  }
  // Request IDs, times and outcomes of sends made here, and typed prompt times.
  // Each turn takes at most one record: a prompt sent twice (the first try
  // interrupted) is two turns with the same text.
  attribute(id, turns) {
    const local = this.state.sessions[id],
      claimed = new Set();
    for (const record of local?.turns || []) {
      const free = (t) => t && !claimed.has(t);
      const turn =
        turns.find(
          (t) => free(t) && t.index >= record.index - 2 && same(t.items[0]?.text, record.text),
        ) || (free(turns[record.index]) ? turns[record.index] : null);
      if (!turn) continue;
      claimed.add(turn);
      Object.assign(turn, {
        id: record.id,
        startedAt: record.startedAt,
        completedAt: record.completedAt,
        // The prompt's own result outranks the replay's guess from its items.
        ...(record.status ? { status: record.status } : {}),
        ...(record.error ? { error: { message: record.error } } : {}),
      });
      turn.items[0].id = record.id;
    }
    const typed = [...(this.typedPrompts().get(this.agentId(id)) || [])];
    for (const turn of turns) {
      if (turn.startedAt) continue;
      const at = typed.findIndex((p) => same(p.text, turn.items[0]?.text));
      if (at >= 0) turn.startedAt = typed.splice(at, 1)[0].at;
    }
    return turns;
  }
  // The model catalog, from any session's options.
  remember(result) {
    const options = result?.configOptions,
      available = result?.models?.availableModels?.map((m) => m.modelId) || [];
    const model = options?.find((o) => o.id === 'model');
    if (!model) return;
    const levels = options.find((o) => o.id === 'thought_level');
    this.catalog = model.options.map((o) => {
      const efforts = EFFORTS.filter((e) => available.includes(`${o.value}-${e}`));
      return {
        id: o.value,
        model: o.value,
        displayName: o.name,
        defaultReasoningEffort: efforts.includes(levels?.currentValue)
          ? levels.currentValue
          : efforts.at(-1) || '',
        supportedReasoningEfforts: efforts.map((e) => ({ reasoningEffort: e })),
      };
    });
  }
  // The replayed turns, reused until the conversation file changes.
  async read(id) {
    const local = this.state.sessions[id],
      cached = this.cache.get(id);
    const empty = { turns: [], model: null, effort: null };
    if (local && !local.started) return empty;
    // A replay would take the running prompt's updates and close its session.
    if (this.runs.has(id)) return cached?.data || empty;
    const stamp = this.stamp(id);
    if (cached && cached.stamp === stamp && cached.version === local?.turns?.length)
      return cached.data;
    if (this.reading.has(id)) return this.reading.get(id);
    const p = this.lock(id, async () => {
      // A send queued ahead of this read may have started its prompt.
      if (this.runs.has(id)) return this.cache.get(id)?.data || empty;
      const data = await this.replay(id);
      this.cache.set(id, { stamp: this.stamp(id), version: local?.turns?.length, data });
      return data;
    }).finally(() => this.reading.delete(id));
    this.reading.set(id, p);
    return p;
  }
  // Newest first, with this connector's running and recently finished prompts.
  async turns(id) {
    const data = await this.read(id);
    const turns = data.turns.map((t) => ({ ...t, items: t.items.map((i) => ({ ...i })) }));
    const runs = [...this.finished.values()].filter((f) => f.session === id).map((f) => f.turn);
    if (this.runs.has(id)) runs.push(this.runs.get(id).turn);
    for (const run of runs) {
      const at = turns.findIndex((t) => t.id === run.id);
      // A replay without the answer yet (the run just ended) keeps the run's own.
      if (at < 0) turns.push({ ...run });
      else if (run.status === 'inProgress' || turns[at].items.length < run.items.length)
        turns[at] = { ...turns[at], ...run, items: run.items };
    }
    return turns.sort((a, b) => b.index - a.index);
  }
  async snapshot(id) {
    const turns = await this.turns(id);
    const snap = { thread: this.thread(id), turns: turns.slice(0, 20) };
    const pending = this.runs.get(id)?.approvals.values().next().value?.action;
    if (pending) {
      snap.pendingAction = pending;
      snap.thread.status = { type: 'active', activeFlags: ['waitingOnApproval'] };
    }
    const current = turns[0];
    if (current?.status === 'inProgress')
      snap.activity = {
        turnId: current.id,
        entries: current.items
          .slice(1)
          .slice(-30)
          .reverse()
          .map((item) => ({ turnId: current.id, item })),
      };
    return snap;
  }
  async history(id, cursor) {
    const offset = cursor ? Number(cursor) : 0;
    if (!Number.isSafeInteger(offset) || offset < 0) throw appError('historyCursorInvalid');
    const turns = await this.turns(id);
    return {
      turns: turns.slice(offset, offset + 10),
      nextCursor: offset + 10 < turns.length ? String(offset + 10) : null,
    };
  }
  async models(id) {
    if (!this.catalog) {
      if (id && this.state.sessions[id]?.started !== false) await this.read(id).catch(() => {});
      if (!this.catalog) {
        const conn = await this.connection();
        const r = await conn.call('session/new', { cwd: homedir(), mcpServers: [] });
        void conn.call('session/close', { sessionId: r.sessionId }).catch(() => {});
        this.remember(r);
      }
    }
    return this.catalog || [];
  }
  // Applies from the next prompt sent here.
  async updateSettings(id, settings) {
    const local = (this.state.sessions[id] ??= { started: true });
    if (settings.model) local.model = settings.model;
    if (settings.effort !== undefined)
      local.effort = !settings.effort || settings.effort === 'default' ? null : settings.effort;
    if (local.effort && !EFFORTS.includes(local.effort))
      throw appError('reasoningEffortUnsupported');
    this.save();
    return this.thread(id);
  }
  async configureModel(conn, sessionId, { model, effort }) {
    for (const [configId, value] of [
      ['model', model],
      ['thought_level', effort],
    ]) {
      if (value && value !== 'default')
        await conn.call('session/set_config_option', { sessionId, configId, value });
    }
  }
  async create({ cwd, settings = {} }, requestId) {
    const prior = this.state.requests[requestId];
    if (prior) return { id: prior, ...this.thread(prior) };
    const path = resolve(home(cwd) || '');
    if (!isAbsolute(path) || !(await stat(path).catch(() => null))?.isDirectory())
      throw appError('projectPathRequired');
    const conn = await this.connection((settings.execution ?? this.execution) === 'yolo');
    const r = await conn.call('session/new', { cwd: path, mcpServers: [] });
    this.remember(r);
    try {
      await this.configureModel(conn, r.sessionId, settings);
    } catch (error) {
      await conn.call('session/close', { sessionId: r.sessionId }).catch(() => {});
      throw outcome(appError('agySettingsFailed', { detail: errorPayload(error) }), 'rejected');
    }
    this.state.sessions[r.sessionId] = {
      cwd: path,
      created: Date.now(),
      started: false,
      ...(settings.model ? { model: settings.model } : {}),
      ...(settings.effort && settings.effort !== 'default' ? { effort: settings.effort } : {}),
    };
    this.state.requests[requestId] = r.sessionId;
    this.save();
    this.open = { conn, id: r.sessionId };
    return { id: r.sessionId, ...this.thread(r.sessionId) };
  }
  async prepare(id) {
    if (this.closed) throw outcome(appError('connectorStopping'), 'retryable');
    const cwd = this.thread(id).cwd || (await this.listed(), this.thread(id).cwd);
    if (!cwd || !(await stat(cwd).catch(() => null))?.isDirectory())
      throw outcome(appError('cwdMissing', { cwd }), 'rejected');
  }
  // Loads the conversation fresh, applies this session's settings and starts
  // one prompt; the result arrives through the prompt's response.
  async send(id, text, inputId, files = [], execution = this.execution) {
    if (execution === null && this.state.sessions[id]?.created) execution = this.execution;
    const fullAccess = execution === null ? null : execution === 'yolo';
    if (this.runs.has(id)) throw outcome(appError('previousTurnActive'), 'retryable');
    const content = [
      {
        type: 'text',
        text:
          text +
          (files.length
            ? '\n\nAttachments:\n' + files.map((f) => `${f.name}: ${f.path}`).join('\n')
            : ''),
      },
    ];
    for (const f of files.filter((f) => IMAGES.includes(f.mime)))
      content.push({
        type: 'image',
        mimeType: f.mime,
        data: (await this.readFile(id, f.path, 20 * 1024 * 1024)).toString('base64'),
      });
    return this.lock(id, async () => {
      const local = (this.state.sessions[id] ??= {});
      const conn =
        local.started === false
          ? await this.connection(fullAccess)
          : await this.connectionFor(id, fullAccess);
      let index = 0;
      if (local.started === false) {
        // Created in an earlier agent process: it ended before the first prompt.
        if (this.open?.conn !== conn || this.open.id !== id) {
          const r = await conn.call('session/new', { cwd: local.cwd, mcpServers: [] });
          local.agentId = r.sessionId;
        }
      } else {
        const data = await this.replay(id, true, conn);
        this.cache.set(id, { stamp: this.stamp(id), version: local.turns?.length, data });
        index = data.turns.length;
      }
      const agentId = this.agentId(id);
      try {
        if (fullAccess === false)
          await conn.call('session/set_mode', {
            sessionId: agentId,
            modeId: execution === 'auto-edit' ? 'accept-edits' : 'default',
          });
        await this.configureModel(conn, agentId, local);
      } catch (e) {
        void conn.call('session/close', { sessionId: agentId }).catch(() => {});
        this.release(conn);
        throw outcome(appError('agySettingsFailed', { detail: errorPayload(e) }), 'rejected');
      }
      const startedAt = Date.now() / 1000;
      local.started = true;
      local.lastRun = startedAt;
      (local.turns ??= []).push({ index, id: inputId, text, startedAt });
      this.save();
      const turn = {
        id: inputId,
        index,
        status: 'inProgress',
        startedAt,
        items: [{ id: inputId, type: 'userMessage', text }],
      };
      const run = { turn, conn, agentId, approvals: new Map() };
      this.runs.set(id, run);
      conn.call('session/prompt', { sessionId: agentId, prompt: content }, 0).then(
        (r) => this.finish(id, run, r?.stopReason === 'cancelled' ? 'interrupted' : 'completed'),
        (e) => this.finish(id, run, 'failed', e.message),
      );
      this.notify('turn/started', id);
      return { ...turn, items: [...turn.items] };
    });
  }
  finish(id, run, result, error) {
    if (this.runs.get(id) !== run) return;
    this.runs.delete(id);
    for (const approval of run.approvals.values()) approval.finish();
    const turn = run.turn;
    if (result === 'completed') {
      // Some agy versions send provider failures as a warning chunk followed by end_turn.
      const last = turn.items.at(-1);
      const providerError =
        last?.type === 'agentMessage' &&
        last.text.match(/^\n⚠ ([A-Z][A-Z_]+ \(code [45]\d\d\): [^\n]+)\n?$/)?.[1];
      error = providerError;
      if (error) result = 'failed';
    }
    turn.status = result;
    turn.completedAt = Date.now() / 1000;
    if (result === 'completed') compacted(turn);
    if (error)
      turn.error =
        error instanceof Error
          ? { message: error.message, code: error.code, params: error.params }
          : { message: error };
    markFinalAnswer(turn);
    const record = this.state.sessions[id]?.turns?.find((t) => t.id === turn.id);
    if (record)
      Object.assign(record, {
        status: result,
        completedAt: turn.completedAt,
        ...(error ? { error: turn.error.message } : {}),
      });
    this.save();
    this.finished.set(turn.id, { session: id, turn, at: Date.now() });
    for (const [key, done] of this.finished)
      if (Date.now() - done.at > 3600000) this.finished.delete(key);
    if (this.open?.id === id) this.open = null;
    this.hold(id, run.conn);
    void run.conn
      .call('session/close', { sessionId: run.agentId })
      .catch(() => {})
      .finally(() => this.release(run.conn));
    this.notify('turn/completed', id);
  }
  // The agent's own /compact, run as a turn of the session.
  async compact(id, execution) {
    if (this.runs.has(id)) throw outcome(appError('compactWhileRunning'), 'rejected');
    const turn = await this.send(id, '/compact', randomUUID(), [], execution);
    return { turnId: turn.id };
  }
  async interrupt(id, turnId) {
    const run = this.runs.get(id);
    if (run?.turn.id === turnId) {
      run.conn.notify('session/cancel', { sessionId: run.agentId });
      for (const approval of run.approvals.values()) approval.finish();
    }
  }
  async deletionPlan(id) {
    if (this.runs.has(id)) throw appError('sessionDeleteActive');
    const nativeId = this.agentId(id);
    if (!/^[\w-]+$/.test(nativeId)) throw appError('sessionDeleteUnsupported');
    if (this.open?.id === id) {
      await this.open.conn.call('session/close', { sessionId: nativeId });
      this.open = null;
    }
    const path = join(this.sessionsDir, nativeId + '.db');
    const files = ['', '-wal', '-shm', '-journal'].map((suffix) => ({
      path: path + suffix,
      copy: false,
    }));
    const native =
      existsSync(path) &&
      this.appDir === join(homedir(), '.gemini', 'antigravity-cli') &&
      (await this.supportsNativeDelete());
    for (const file of files) file.copy = !!native;
    return { files, state: { nativeId, record: this.state.sessions[id], native } };
  }
  async supportsNativeDelete() {
    const [program, ...prefix] = this.command;
    this.nativeDelete ??= exec(program, [...prefix, 'conversations', 'clean', '--help'], {
      env: this.env,
      timeout: 4000,
      windowsHide: true,
    }).then(
      ({ stdout, stderr }) => (stdout + stderr).includes('--yes'),
      () => false,
    );
    return this.nativeDelete;
  }
  async deleteSession(id, plan) {
    if (plan.state.native) {
      const [program, ...prefix] = this.command;
      await exec(program, [...prefix, 'conversations', 'clean', '--yes', plan.state.nativeId], {
        env: this.env,
        timeout: 12000,
        windowsHide: true,
      }).catch((error) => {
        throw outcome(error, 'uncertain');
      });
      if (existsSync(plan.files[0].path))
        throw outcome(appError('sessionDeleteUnsupported'), 'uncertain');
    }
    for (const conn of this.connections.values()) conn.held.delete(id);
    delete this.state.sessions[id];
    for (const [request, session] of Object.entries(this.state.requests))
      if (session === id) delete this.state.requests[request];
    this.cache.delete(id);
    this.meta.delete(id);
    this.contexts.delete(id);
    this.listedIds?.delete(id);
    for (const [turn, finished] of this.finished)
      if (finished.session === id) this.finished.delete(turn);
    this.save();
  }
  async readFile(_id, path, maxBytes) {
    const handle = await open(path, 'r');
    try {
      const meta = await handle.stat();
      if (!meta.isFile()) throw appError('regularFileRequired');
      if (meta.size > maxBytes) throw appError('fileSizeLimit');
      return await handle.readFile();
    } finally {
      await handle.close();
    }
  }
  async writeFile(_id, path, data) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, data);
  }
  async close() {
    this.closed = true;
    for (const conn of this.connections.values()) conn.close();
    for (const spare of this.spares) spare.close();
  }
}

export class AntigravityBackend extends Backend {
  get canReadQuota() {
    return process.platform !== 'win32';
  }
  quota() {
    return readAntigravityQuota(this.client.command, this.client.env);
  }
  constructor(entry, dataDir) {
    super(entry, new AgyClient(entry, dataDir), 'antigravity');
  }
  get capability() {
    return { ...super.capability, serviceTier: false };
  }
  get canRespond() {
    return true;
  }
  get canCompact() {
    return true;
  }
  compact(session) {
    return this.client.compact(session, this.executionFor(session));
  }
  // Index pushes follow every write of a conversation; they need its list entry,
  // not a replay of the whole conversation.
  // Conversation files the agent does not list (empty or just opened) wait
  // until it does.
  async readThread(id) {
    const client = this.client,
      known = () => client.listedIds?.has(id) || client.state.sessions[id];
    if (!known()) await client.listed();
    if (!known()) throw appError('agySessionNotListed');
    return client.thread(id);
  }
  create({ cwd, settings }, requestId) {
    return this.client.create({ cwd, settings }, requestId);
  }
}
