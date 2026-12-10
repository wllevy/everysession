import legacyLabels from '../public/js/i18n/zh-CN.js';
import { appError } from '../shared/errors.mjs';
// Claude Code sessions of one CLI configuration directory, driven through the
// Claude Agent SDK with the host's own `claude` executable. Transcripts are the
// record of every session; this class only adds the runs it starts itself and
// a little per-session state (settings, sessions created but not yet started).
//
// The SDK forwards tools requiring approval and explicit questions to the connector.
import { approvalNeeded } from './transport.mjs';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, renameSync, watch, readdirSync } from 'node:fs';
import { mkdir, open, writeFile, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { readTurns, readSummary, sessionFiles } from './claude-transcript.mjs';
import { SessionProcess } from './claude-session.mjs';
import {
  claudeRateWindow,
  claudeSubscription,
  claudeSubscriptionKey,
  claudeUsageWindows,
  readClaudeAuth,
} from './quotas.mjs';
const run = promisify(execFile);
const AUTH = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_CUSTOM_HEADERS',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
];
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const outcome = (message, value) =>
  Object.assign(message instanceof Error ? message : Error(message), { outcome: value });
const home = (path) => (path?.startsWith('~') ? join(homedir(), path.slice(1)) : path);

// Credentials as the device's CLI launcher provides them.
//  - clixml: the desktop `cc` launcher's PowerShell-protected token plus api.json
//  - shell: `export NAME=value` lines; variables maps CLI names to source names.
//    The legacy names list keeps existing device profiles working unchanged.
export async function loadCredentials(spec) {
  if (!spec) return {};
  if (spec.type === 'clixml') {
    const endpoint = JSON.parse(readFileSync(home(spec.endpoint), 'utf8').replace(/^﻿/, ''));
    if (!['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'].includes(endpoint.authVariable))
      throw appError('credentialMethodInvalid');
    const { stdout } = await run('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `[Console]::Out.Write((Import-Clixml -LiteralPath '${home(spec.file).replaceAll("'", "''")}').GetNetworkCredential().Password)`,
    ]);
    if (!stdout) throw appError('claudeCredentialRead');
    return { [endpoint.authVariable]: stdout, ANTHROPIC_BASE_URL: endpoint.baseUrl };
  }
  if (spec.type === 'shell') {
    const variables = spec.variables || Object.fromEntries(spec.names.map((name) => [name, name]));
    const sourceNames = new Set(Object.values(variables));
    const values = {};
    for (const line of readFileSync(home(spec.file), 'utf8').split('\n')) {
      const m = /^\s*export\s+([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line);
      if (!m || !sourceNames.has(m[1])) continue;
      values[m[1]] = m[2].trim().replace(/^(['"])(.*)\1$/, '$2');
    }
    if (spec.variables) {
      for (const source of sourceNames)
        if (!values[source]) throw appError('claudeCredentialVariable', { name: source });
    }
    return Object.fromEntries(
      Object.entries(variables)
        .filter(([, source]) => Object.hasOwn(values, source))
        .map(([target, source]) => [target, values[source]]),
    );
  }
  throw appError('claudeCredentialType', { type: spec.type });
}
// Live CLI processes of this configuration (<config>/sessions/<pid>.json).
export function liveProcesses(configDir, now = Date.now()) {
  const dir = join(configDir, 'sessions'),
    sessions = new Map();
  let names = [];
  try {
    names = readdirSync(dir).filter((n) => /^\d+\.json$/.test(n));
  } catch {
    return sessions;
  }
  for (const name of names) {
    let entry;
    try {
      entry = JSON.parse(readFileSync(join(dir, name), 'utf8'));
      process.kill(entry.pid, 0);
    } catch (e) {
      if (e.code !== 'EPERM') continue;
    }
    if (!entry?.sessionId) continue;
    const busy =
      entry.status === 'busy' &&
      now - (entry.statusUpdatedAt || entry.updatedAt || 0) < 12 * 3600000;
    const known = sessions.get(entry.sessionId);
    sessions.set(entry.sessionId, { busy: busy || !!known?.busy, pid: entry.pid });
  }
  return sessions;
}

export class ClaudeCli extends EventEmitter {
  constructor(entry, dataDir, deps = {}) {
    super();
    this.id = entry.id;
    this.yolo = entry.execution === 'yolo';
    this.execution = entry.execution || 'default';
    this.configDir = home(entry.configDir) || join(homedir(), '.claude');
    this.executable =
      home(entry.executable) ||
      join(homedir(), '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude');
    this.extraEnv = entry.env || {};
    this.credentialSpec = entry.credentials;
    this.deps = deps;
    // Session ID → SessionProcess for processes this connector runs.
    this.live = new Map();
    this.quotaReadings = new Map();
    this.idleClose = entry.idleCloseMs ?? 10 * 60000;
    this.finished = new Map();
    this.summaries = new Map();
    this.catalog = null;
    this.windows = new Map();
    this.closed = false;
    this.stateFile = join(dataDir, `claude-${entry.id}.json`);
    this.state = existsSync(this.stateFile)
      ? JSON.parse(readFileSync(this.stateFile, 'utf8'))
      : { sessions: {}, requests: {} };
    // Earlier releases stored this placeholder name, which hid the first prompt.
    for (const local of Object.values(this.state.sessions))
      if (local.name === legacyLabels.newUntitledSession) delete local.name;
    // Busy/idle changes of terminal sessions arrive as registry file writes.
    try {
      this.watcher = watch(join(this.configDir, 'sessions'), (_event, name) => {
        const file = join(this.configDir, 'sessions', String(name || ''));
        if (!/^\d+\.json$/.test(String(name))) return;
        try {
          const threadId = JSON.parse(readFileSync(file, 'utf8')).sessionId;
          if (threadId)
            this.emit('notification', { method: 'thread/status/changed', params: { threadId } });
        } catch {}
      });
      this.watcher.on('error', () => {});
    } catch {}
  }
  save() {
    writeFileSync(this.stateFile + '.tmp', JSON.stringify(this.state), { mode: 0o600 });
    renameSync(this.stateFile + '.tmp', this.stateFile);
  }
  async sdk() {
    return this.deps.query ? this.deps : import('@anthropic-ai/claude-agent-sdk');
  }
  async env() {
    this.credentials ??= await loadCredentials(this.credentialSpec);
    const env = { ...process.env };
    if (this.credentialSpec) for (const name of AUTH) delete env[name];
    return { ...env, ...this.extraEnv, ...this.credentials, CLAUDE_CONFIG_DIR: this.configDir };
  }
  async options(cwd) {
    return {
      cwd,
      env: await this.env(),
      pathToClaudeCodeExecutable: this.executable,
      settingSources: ['user', 'project', 'local'],
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      spawnClaudeCodeProcess: ({ command, args, cwd, env, signal }) =>
        spawn(command, args, {
          cwd,
          env,
          signal,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        }),
    };
  }
  // Reads the plan windows on demand; rate_limit_event readings from web runs
  // remain the fallback when the experimental usage request is unavailable.
  async quota() {
    const env = await this.env();
    const [auth, usage] = await Promise.all([
      readClaudeAuth(this.executable, env),
      this.readUsage().catch(() => null),
    ]);
    const key = claudeSubscriptionKey(auth);
    if (key && usage?.rate_limits_available && usage.rate_limits)
      for (const window of claudeUsageWindows(usage.rate_limits).values())
        this.recordQuota(key, window);
    return claudeSubscription(auth, this.quotaReadings.get(key));
  }
  readUsage() {
    // settingSources [] keeps user hooks (SessionStart etc.) from running.
    return this.probe({ settingSources: [] }, (q) => {
      const read = q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
      if (typeof read !== 'function') return null;
      return read.call(q, { skipBehaviors: true });
    });
  }
  recordQuota(key, window) {
    if (!this.quotaReadings.has(key)) this.quotaReadings.set(key, new Map());
    const windows = this.quotaReadings.get(key);
    if ((windows.get(window.id)?.observedAt || 0) <= window.observedAt)
      windows.set(window.id, window);
  }
  async subscriptionKey(env) {
    return claudeSubscriptionKey(await readClaudeAuth(this.executable, env));
  }
  observeQuota(info, identity) {
    const window = claudeRateWindow(info);
    if (!window || !identity) return;
    void identity.then((key) => {
      if (key) this.recordQuota(key, window);
    });
  }
  async files() {
    return sessionFiles(join(this.configDir, 'projects'));
  }
  async file(id) {
    return (await this.files()).find((f) => f.id === id);
  }
  async summary(file) {
    const cached = this.summaries.get(file.id);
    if (cached?.size === file.size && cached.mtime === file.mtime) return cached.value;
    const value = await readSummary(file.path);
    this.summaries.set(file.id, { size: file.size, mtime: file.mtime, value });
    return value;
  }
  status(id, live = liveProcesses(this.configDir)) {
    const proc = this.live.get(id);
    if (proc?.pending)
      return {
        type: 'active',
        activeFlags: [proc.pending.kind === 'input' ? 'waitingOnUserInput' : 'waitingOnApproval'],
      };
    if (proc)
      return proc.busy ? { type: 'active', activeFlags: [] } : { type: 'idle', activeFlags: [] };
    return live.get(id)?.busy
      ? { type: 'active', activeFlags: [], derived: true }
      : { type: 'idle', activeFlags: [] };
  }
  thread(id, file, summary, live) {
    const local = this.state.sessions[id] || {};
    const name = summary?.title || local.name || summary?.firstPrompt?.split('\n')[0] || '';
    return {
      id,
      name: name.slice(0, 120),
      preview: summary?.firstPrompt || '',
      cwd: summary?.cwd || local.cwd || '',
      updatedAt: (summary?.lastAt || file?.mtime || local.created || Date.now()) / 1000,
      status: this.status(id, live),
      model: local.model || summary?.model || 'default',
      reasoningEffort: local.effort ?? null,
      reasoningEffortSource: local.effort ? 'session' : 'default',
      openInTerminal: !!live.get(id) && !this.live.has(id),
      backgroundTasks: this.live.get(id)?.tasks.map((t) => t.description) || [],
    };
  }
  async list() {
    const live = liveProcesses(this.configDir),
      files = await this.files(),
      seen = new Set();
    const threads = [];
    for (const file of files) {
      seen.add(file.id);
      let summary;
      try {
        summary = await this.summary(file);
      } catch {
        continue;
      }
      // Sessions opened without a single prompt (only /login, /effort, or empty)
      // are hidden, as in the CLI's own resume list; ones created here stay.
      if (!summary.firstPrompt && !summary.title && !this.state.sessions[file.id]) continue;
      threads.push(this.thread(file.id, file, summary, live));
    }
    // Created here but not started yet: no transcript exists before the first turn.
    for (const [id, local] of Object.entries(this.state.sessions))
      if (!seen.has(id) && !local.started) threads.push(this.thread(id, null, null, live));
    return threads.sort((a, b) => b.updatedAt - a.updatedAt);
  }
  // The newest turns, with this connector's runs layered over the transcript.
  async snapshot(id) {
    const file = await this.file(id),
      live = liveProcesses(this.configDir);
    if (!file && !this.state.sessions[id]) throw appError('claudeSessionNotFound');
    const page = file ? await readTurns(file.path, { limit: 20 }) : { turns: [] };
    const summary = file ? await this.summary(file) : null;
    const thread = this.thread(id, file, summary, live);
    if (page.title) thread.name = page.title.slice(0, 120);
    thread.context = page.context;
    const turns = page.turns.reverse();
    // Sends folded into another turn show inside it, not as turns of their own.
    for (const done of this.finished.values())
      if (done.session === id && !done.turn.folded) this.overlay(turns, done.turn);
    const runtime = this.live.get(id);
    // Output streams to the oldest unanswered send; later ones wait behind it.
    for (const t of runtime?.turns || [])
      if (!t.folded)
        this.overlay(
          turns,
          t === runtime.current ? { ...t, items: [...t.items, ...runtime.buffer] } : t,
        );
    // A turn without an end marker is live while a process works on it.
    if (turns[0]?.status === 'open')
      turns[0].status = thread.status.type === 'active' ? 'inProgress' : 'interrupted';
    for (const t of turns) if (t.status === 'open') t.status = 'interrupted';
    const snap = { thread, turns };
    if (runtime?.pending)
      snap.pendingAction = {
        id: runtime.pending.id,
        kind: runtime.pending.kind,
        titleKey: runtime.pending.kind === 'input' ? 'awaitingYourAnswer' : 'awaitingApproval',
        text: runtime.pending.text,
        ...(runtime.pending.questions ? { questions: runtime.pending.questions } : {}),
      };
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
  // Put a run's turn in place of the transcript's copy of it: the same id, or
  // the same prompt written while the run went on. A prompt written after the
  // run ended is a later send, such as the same message sent again.
  overlay(turns, turn) {
    if (!turn) return;
    let index = turns.findIndex((t) => t.id === turn.id);
    if (index < 0)
      index = turns.findIndex(
        (t) =>
          t.items[0]?.text === turn.items[0]?.text &&
          (t.startedAt || 0) >= turn.startedAt - 5 &&
          (t.startedAt || 0) <= (turn.completedAt ?? Infinity),
      );
    if (index >= 0) {
      const persisted = turns[index];
      turns[index] =
        turn.status === 'inProgress' || persisted.status === 'open'
          ? { ...turn }
          : { ...persisted, id: turn.id, status: turn.status, error: turn.error };
    } else if (!turns.length || turn.startedAt >= (turns[0].startedAt || 0))
      turns.unshift({ ...turn });
  }
  async history(id, cursor) {
    const file = await this.file(id);
    if (!file) return { turns: [], nextCursor: null };
    const offset = cursor ? Number(cursor) : undefined;
    if (cursor && (!Number.isSafeInteger(offset) || offset < 0))
      throw appError('historyCursorInvalid');
    const page = await readTurns(file.path, { before: offset, limit: 10 });
    const turns = page.turns.reverse();
    for (const t of turns)
      if (t.status === 'open')
        t.status = this.status(id).type === 'active' ? 'inProgress' : 'interrupted';
    return { turns, nextCursor: page.nextCursor };
  }
  // A CLI process without a session answers questions about the configuration
  // (models, context window) without a model call.
  async probe(extra, ask) {
    const { query } = await this.sdk();
    let release;
    const wait = new Promise((r) => (release = r));
    const q = query({
      prompt: (async function* () {
        await wait;
      })(),
      options: { ...(await this.options(homedir())), persistSession: false, ...extra },
    });
    const timer = setTimeout(() => {
      release();
      q.close();
    }, 30000);
    try {
      return await ask(q);
    } finally {
      clearTimeout(timer);
      release();
      q.close();
    }
  }
  // The CLI's aliases, plus the newest model of each family the API offers
  // that the CLI does not know yet (a CLI older than the API), named as the API
  // names them. Neither calls a model; refreshed hourly.
  async models(id) {
    if (this.catalog && Date.now() - this.catalog.at < 3600000) return this.catalog.models;
    const [aliases, offered] = await Promise.all([
      this.probe({}, (q) => q.supportedModels()),
      this.apiModels().catch(() => []),
    ]);
    const named = new Map(offered.map((m) => [m.id, m])),
      efforts = (levels) => levels.map((e) => ({ reasoningEffort: e }));
    const known = aliases
      .map((m) => {
        const model = m.resolvedModel || m.value,
          name = named.get(model)?.display_name;
        return {
          id: m.value,
          model,
          displayName: name ? name : m.displayName,
          defaultReasoningEffort: '',
          supportedReasoningEfforts: efforts(m.supportedEffortLevels || []),
          ...(m.supportsFastMode && { serviceTiers: [{ id: 'fast' }] }),
        };
      })
      .filter((m, i, all) => all.findIndex((o) => o.model === m.model) === i);
    const newest = new Map();
    for (const m of offered) {
      const family = m.id.replace(/^claude-/, '').split('-')[0];
      if ((newest.get(family)?.created_at || '') < (m.created_at || '')) newest.set(family, m);
    }
    const added = [...newest.values()]
      .filter((m) => !known.some((k) => k.model === m.id))
      .map((m) => ({
        id: m.id,
        model: m.id,
        displayName: m.display_name || m.id,
        defaultReasoningEffort: '',
        supportedReasoningEfforts: efforts(EFFORTS),
      }));
    const released = (m) => named.get(m.model)?.created_at || '';
    const models = [
      ...known.filter((m) => m.id === 'default'),
      ...[...added, ...known.filter((m) => m.id !== 'default')].sort((a, b) =>
        released(b).localeCompare(released(a)),
      ),
    ];
    this.catalog = { at: Date.now(), models };
    return models;
  }
  // Models the configured API offers. A subscription login has no key here,
  // so it keeps the CLI's list.
  async apiModels() {
    const env = await this.env(),
      key = env.ANTHROPIC_API_KEY,
      token = env.ANTHROPIC_AUTH_TOKEN;
    if (!key && !token) return [];
    const base = (env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/+$/, '');
    const res = await fetch(base + '/v1/models?limit=100', {
      headers: {
        'anthropic-version': '2023-06-01',
        ...(key ? { 'x-api-key': key } : { authorization: 'Bearer ' + token }),
      },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw appError('claudeModelsRequestFailed', { status: res.status });
    return (await res.json()).data || [];
  }
  // The window the CLI measures a model's context against, and where it
  // compacts automatically; cached per model, a failed probe retried later.
  contextWindow(model) {
    const name = ['default', legacyLabels['legacy.defaultModel']].includes(model)
      ? ''
      : model || '';
    const autoCompactWindow = this.compactWindow;
    const key = JSON.stringify([name, autoCompactWindow]);
    const cached = this.windows.get(key);
    if (cached && (cached.value || Date.now() - cached.at < 600000)) return cached.promise;
    const entry = { at: Date.now() };
    entry.promise = this.probe(
      {
        ...(name && { model: name }),
        ...(autoCompactWindow !== undefined && { settings: { autoCompactWindow } }),
      },
      (q) => q.getContextUsage({ detail: 'summary' }),
    )
      .then(
        (u) =>
          (entry.value = {
            window: u.rawMaxTokens || u.maxTokens,
            ...(u.isAutoCompactEnabled && u.autoCompactThreshold
              ? { autoCompact: u.autoCompactThreshold }
              : {}),
          }),
      )
      .catch(() => null);
    this.windows.set(key, entry);
    return entry.promise;
  }
  // Applies to the next turn started here; a running turn keeps its settings.
  async updateSettings(id, settings) {
    const local = (this.state.sessions[id] ??= { started: true });
    if (
      settings.model &&
      !['default', legacyLabels['legacy.defaultModel']].includes(settings.model)
    )
      local.model = settings.model;
    if (settings.effort !== undefined)
      local.effort = settings.effort === 'default' || !settings.effort ? null : settings.effort;
    if (local.effort && !EFFORTS.includes(local.effort))
      throw appError('reasoningEffortUnsupported');
    this.save();
    return (await this.snapshot(id)).thread;
  }
  async create({ cwd, settings = {}, sourceId }, requestId) {
    const prior = this.state.requests[requestId];
    if (prior) return { id: prior, ...(await this.snapshot(prior)).thread };
    const source = sourceId ? await this.file(sourceId) : null;
    if (sourceId && !source) throw appError('claudeSourceNotFound');
    const path = resolve(home(cwd || (source && (await this.summary(source)).cwd)) || '');
    if (!isAbsolute(path) || !(await stat(path).catch(() => null))?.isDirectory())
      throw appError('projectPathRequired');
    if (settings.serviceTier) {
      const models = await this.models();
      const selected = models.find(
        (m) => m.id === (settings.model || 'default') || m.model === settings.model,
      );
      if (
        settings.serviceTier !== 'fast' ||
        !selected?.serviceTiers?.some((tier) => tier.id === 'fast')
      )
        throw appError('speedUnsupported');
    }
    const id = randomUUID();
    this.state.sessions[id] = {
      cwd: path,
      created: Date.now(),
      ...(source ? { name: (await this.summary(source)).title || '' } : {}),
      ...(sourceId ? { forkFrom: sourceId } : {}),
      ...(settings.model &&
      !['default', legacyLabels['legacy.defaultModel']].includes(settings.model)
        ? { model: settings.model }
        : {}),
      ...(settings.effort && settings.effort !== 'default' ? { effort: settings.effort } : {}),
      ...(settings.serviceTier === 'fast' && { fast: true }),
    };
    this.state.requests[requestId] = id;
    this.save();
    return { id, ...(await this.snapshot(id)).thread };
  }
  async prepare(id) {
    if (this.closed) throw outcome(appError('connectorStopping'), 'retryable');
    const cwd = (await this.snapshot(id)).thread.cwd;
    if (!cwd || !(await stat(cwd).catch(() => null))?.isDirectory())
      throw outcome(appError('cwdMissing', { cwd }), 'rejected');
  }
  // Starts the session's process if needed; a running process takes the
  // message into its input, where the CLI folds it into the current turn or
  // runs it next.
  async send(id, text, inputId, files = [], execution = this.execution) {
    if (execution === null && this.state.sessions[id]?.created) execution = this.execution;
    const permissionMode = execution === 'auto-edit' ? 'acceptEdits' : 'default';
    const compactWindow = this.compactWindow;
    if (this.closed) throw outcome(appError('connectorStopping'), 'retryable');
    let proc = this.live.get(id);
    if (proc && !proc.busy && proc.compactWindow !== compactWindow) {
      await proc.close();
      proc = undefined;
    }
    if (!proc && liveProcesses(this.configDir).get(id)?.busy)
      throw outcome(appError('claudeTerminalActive'), 'retryable');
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
    for (const f of files.filter((f) =>
      ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(f.mime),
    ))
      content.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: f.mime,
          data: (await this.readFile(id, f.path, 20 * 1024 * 1024)).toString('base64'),
        },
      });
    const turn = {
      id: inputId,
      status: 'inProgress',
      startedAt: Date.now() / 1000,
      items: [{ id: inputId, type: 'userMessage', text }],
    };
    if (!proc) {
      const local = this.state.sessions[id] || {};
      const file = await this.file(id);
      const cwd = (await this.snapshot(id)).thread.cwd;
      // Continue the transcript in place; a copy forks its source under the ID
      // chosen here; a new session starts with that ID.
      const continuation = file
        ? { resume: id }
        : local.forkFrom
          ? { resume: local.forkFrom, forkSession: true, sessionId: id }
          : { sessionId: id };
      const created = new SessionProcess(this, id);
      created.execution = execution || 'default';
      created.compactWindow = compactWindow;
      const { query } = await this.sdk();
      try {
        created.start(query, {
          ...(await this.options(cwd)),
          ...((local.fast || compactWindow !== undefined) && {
            settings: {
              ...(local.fast && { fastMode: true }),
              ...(compactWindow !== undefined && { autoCompactWindow: compactWindow }),
            },
          }),
          ...continuation,
          ...(execution && { permissionMode }),
          ...(local.model ? { model: local.model } : {}),
          ...(local.effort ? { effort: local.effort } : {}),
          canUseTool: (name, input, context) =>
            this.permission(created, name, input, context?.signal),
        });
      } catch (error) {
        throw outcome(error.message, 'rejected');
      }
      proc = created;
      this.live.set(id, proc);
      local.started = true;
      this.state.sessions[id] = local;
      this.save();
    }
    if (execution && !proc.busy && proc.execution !== execution) {
      const previousMode = proc.execution === 'auto-edit' ? 'acceptEdits' : 'default';
      if (previousMode !== permissionMode) await proc.query.setPermissionMode(permissionMode);
      proc.execution = execution;
    }
    proc.send(turn, content);
    proc.notify('turn/started');
    return { ...turn };
  }
  // The CLI's own /compact, run as a turn of the session.
  async compact(id, execution) {
    if (this.status(id).type === 'active')
      throw outcome(appError('compactWhileRunning'), 'rejected');
    const turn = await this.send(id, '/compact', randomUUID(), [], execution);
    return { turnId: turn.id };
  }
  // Explicit questions remain interactive in both modes.
  async permission(proc, name, input, signal) {
    if (this.closed || proc.closing || signal?.aborted)
      return { behavior: 'deny', message: appError('taskStopped').message };
    if (name !== 'AskUserQuestion')
      return (proc.execution ?? this.execution) === 'yolo'
        ? { behavior: 'allow', updatedInput: input }
        : { behavior: 'deny', message: approvalNeeded().message };
    const questions = (input.questions || []).map((q, i) => ({
      id: String(i),
      question: q.question,
      header: q.header,
      multiSelect: !!q.multiSelect,
      options: (q.options || []).map((o) => ({ label: o.label, description: o.description })),
    }));
    return new Promise((resolve) => {
      const pending = {
        id: randomUUID(),
        kind: 'input',
        text: questions.map((q) => q.question).join('\n'),
        questions,
        input,
        resolve: (result) => {
          signal?.removeEventListener('abort', abort);
          if (proc.pending !== pending) return;
          proc.pending = null;
          proc.notify('thread/status/changed');
          resolve(result);
        },
      };
      const abort = () =>
        pending.resolve({ behavior: 'deny', message: appError('taskStopped').message });
      proc.pending = pending;
      signal?.addEventListener('abort', abort, { once: true });
      proc.notify('thread/status/changed');
    });
  }
  async respond(id, actionId, answer) {
    const pending = this.live.get(id)?.pending;
    if (!pending || pending.id !== actionId)
      throw outcome(appError('questionResolved'), 'rejected');
    const answers = {};
    pending.questions.forEach((q, i) => {
      const value = typeof answer === 'string' ? answer.split('|')[i] : answer?.[q.id];
      if (typeof value !== 'string' || !value.trim())
        throw outcome(appError('answerAllQuestions'), 'rejected');
      answers[q.question] = value.trim();
    });
    pending.resolve({ behavior: 'allow', updatedInput: { ...pending.input, answers } });
    return { ok: true };
  }
  async interrupt(id, turnId) {
    const proc = this.live.get(id);
    if (proc?.turns.some((t) => t.id === turnId)) await proc.interrupt();
  }
  async deletionPlan(id) {
    const proc = this.live.get(id);
    if (proc?.busy || liveProcesses(this.configDir).get(id)?.busy)
      throw appError('sessionDeleteActive');
    if (proc) await proc.close();
    const files = (await this.files()).filter((file) => file.id === id);
    return {
      files,
      state: this.state.sessions[id],
    };
  }
  deleteSession(id) {
    delete this.state.sessions[id];
    for (const [request, session] of Object.entries(this.state.requests))
      if (session === id) delete this.state.requests[request];
    this.summaries.delete(id);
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
    this.watcher?.close();
    await Promise.allSettled([...this.live.values()].map((p) => p.close()));
  }
}
