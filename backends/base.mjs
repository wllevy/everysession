import { appError, errorPayload } from '../shared/errors.mjs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { readdir, realpath, stat } from 'node:fs/promises';
import { allowedExecutions } from '../shared/execution.mjs';
import {
  assertUploadSize,
  fileConfig,
  resolveBackendSettings,
  settingsCapabilities,
} from '../shared/settings-policy.mjs';
import { imageType } from '../public/js/file-types.js';
import { SessionControls, trashSession } from '../connector/session-controls.mjs';
import {
  decisionFields,
  indexRow,
  projectLive,
  projectTurn,
  projectItem,
} from '../shared/project.mjs';
const MAX_FILE = 20 * 1024 * 1024;
const SKIP = new Set(['node_modules', '__pycache__', 'site-packages', 'dist-packages']);
// Agents write paths relative to the subdirectory they worked in. Finds the
// nearest files below `root` whose path ends with `relative`: all matches at
// the shallowest depth with any (more than one is ambiguous), within a bounded
// number of entries for large trees.
export async function findBelow(root, relative, limit = 50000) {
  const parts = relative.split(/[\\/]/).filter((p) => p && p !== '.');
  if (!parts.length || parts.includes('..')) return [];
  const found = [],
    queue = [[root, []]];
  let seen = 0,
    depth = Infinity;
  // Breadth first: once a level holds a match, deeper levels are not read.
  while (queue.length && seen < limit && queue[0][1].length < depth) {
    const [dir, path] = queue.shift();
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    seen += entries.length;
    for (const e of entries) {
      const next = [...path, e.name];
      if (e.isDirectory()) {
        if (!e.name.startsWith('.') && !SKIP.has(e.name)) queue.push([join(dir, e.name), next]);
      } else if (
        e.name === parts.at(-1) &&
        next.slice(-parts.length).join('/') === parts.join('/')
      ) {
        depth = next.length;
        found.push(join(dir, e.name));
      }
    }
  }
  return found;
}
// One configured backend on this device: a shared adapter (`client`) plus the
// connector behaviour the web console needs. Subclasses cover Codex and Claude.
// `client.snapshot()` is the adapter's own read; `this.snapshot()` adds what the
// console shows on top of it (speed, pending questions).
export class Backend {
  constructor(entry, client, kind) {
    this.id = entry.id;
    this.name = entry.name;
    this.entry = entry;
    this.client = client;
    this.kind = kind;
    this.monitor = null;
    this.yolo = entry.execution === 'yolo';
    this.nativeInput = false;
    this.controls = new SessionControls();
    this.runningExecutions = new Map();
    this.executionOptions = allowedExecutions(entry.maxExecution);
    this.defaultExecution = this.executionOptions.includes(entry.execution ?? 'default')
      ? (entry.execution ?? 'default')
      : this.executionOptions.at(-1);
    this.deviceConfig = fileConfig(entry, this.defaultExecution);
    this.hubDefaults = {};
  }
  // Advertised to the hub in the connector's hello message.
  get capability() {
    return {
      id: this.id,
      name: this.name,
      create: !!this.client.create,
      respond: this.canRespond,
      compact: this.canCompact,
      backend: this.kind,
      executionMode: this.defaultExecution,
      executionOptions: this.executionOptions,
      fileConfig: this.deviceConfig,
      settingsOptions: settingsCapabilities(this.kind, this.deviceConfig),
      archive: true,
      deleteSession: this.canDeleteSession,
      nativeInput: this.nativeInput,
      serviceTier: this.nativeInput,
      methods: [
        'index',
        'live',
        'history',
        ...(this.client.request ? ['items'] : []),
        'locate',
        'previewFile',
        ...(this.canReadQuota ? ['quota'] : []),
      ],
    };
  }
  configureControls(directory) {
    this.dataDir = directory;
    this.controls = new SessionControls(directory, this.id);
  }
  applyHubSettings(policy) {
    this.hubDefaults = resolveBackendSettings(this.capability, policy).values;
    if (this.kind === 'claude') this.client.compactWindow = this.hubDefaults.compactWindow;
  }
  get canDeleteSession() {
    return typeof this.client.deleteSession === 'function';
  }
  validateExecution(mode) {
    if (!this.executionOptions.includes(mode)) {
      const error = appError('executionNotAllowed', { mode });
      error.outcome = 'rejected';
      throw error;
    }
    return mode;
  }
  executionFor(id) {
    const mode = this.controls.get(id).execution;
    return mode ? (this.executionOptions.includes(mode) ? mode : this.defaultExecution) : null;
  }
  controlledThread(thread) {
    const flags = this.controls.get(thread.id);
    if (thread.status?.type !== 'active') this.runningExecutions.delete(thread.id);
    return {
      ...thread,
      execution: this.executionFor(thread.id),
      ...(thread.status?.type === 'active' &&
        this.runningExecutions.has(thread.id) && {
          runningExecution: this.runningExecutions.get(thread.id),
        }),
      archived: thread.archived ?? !!flags.archived,
    };
  }
  async changeExecution(id, mode) {
    this.validateExecution(mode);
    const thread = await this.threadState(await this.readThread(id));
    if (thread.readOnly) throw appError('sessionReadOnly');
    this.controls.update(id, { execution: mode });
    return this.controlledThread(thread);
  }
  async createSession(args, id) {
    const settings = { ...this.hubDefaults, ...args.settings };
    const execution = this.validateExecution(settings.execution ?? this.defaultExecution);
    const result = await this.create({ ...args, settings: { ...settings, execution } }, id);
    const threadId = result.id || result.thread?.id;
    if (threadId) this.controls.update(threadId, { execution });
    return { ...result, execution };
  }
  async send(session, text, id, files, requested, running) {
    if (this.controls.get(session).deleted) {
      throw Object.assign(appError('sessionDeleted'), { outcome: 'rejected' });
    }
    if (requested !== undefined) {
      this.validateExecution(requested);
      this.controls.update(session, { execution: requested });
    }
    if (!running) await this.client.prepare(session, true);
    const execution = running
      ? (this.runningExecutions.get(session) ?? null)
      : this.executionFor(session);
    const turn = await this.client.send(session, text, id, files, execution);
    if (!running) this.runningExecutions.set(session, execution);
    return turn;
  }
  async archiveSession(id, archived) {
    const thread = await this.threadState(await this.readThread(id));
    if (thread.readOnly) throw appError('sessionReadOnly');
    await this.client.archiveSession?.(id, archived);
    this.controls.update(id, { archived });
    return indexRow(this.controlledThread({ ...thread, archived }));
  }
  async deleteSession(id) {
    if (this.controls.get(id).deleted) return;
    if (!this.canDeleteSession) throw appError('sessionDeleteUnsupported');
    const snap = await this.liveSnapshot(id);
    if (snap.thread.readOnly) throw appError('sessionReadOnly');
    if (
      snap.thread.status.type === 'active' ||
      snap.turns.some((turn) => turn.status === 'inProgress')
    )
      throw appError('sessionDeleteActive');
    const plan = await this.client.deletionPlan(id);
    await trashSession(this.dataDir, this.id, id, plan, async () => {
      await this.client.deleteSession(id, plan);
    });
    this.controls.update(id, { deleted: true, execution: null, archived: false });
    this.runningExecutions.delete(id);
  }
  canSendWhileRunning() {
    return this.nativeInput;
  }
  get canRespond() {
    return !!this.client.respond;
  }
  get canCompact() {
    return false;
  }
  snapshot(id, options) {
    return this.client.snapshot(id, options);
  }
  // Status corrections from local rollout files (see local-sessions.mjs).
  decorate(thread) {
    return this.monitor?.decorate(thread) || thread;
  }
  async threadState(thread) {
    return this.decorate(thread);
  }
  // Backend defaults for a thread read on its own (pushes, live reads).
  prepareThread(thread) {
    return thread;
  }
  // A full index row: `listed` is the list entry the state was derived from.
  indexThread(thread, listed) {
    return thread;
  }
  async readThread(id) {
    return (await this.client.snapshot(id)).thread;
  }
  async index() {
    const threads = (await this.list()).filter((thread) => !this.controls.get(thread.id).deleted),
      rows = [];
    for (let offset = 0; offset < threads.length; offset += 32)
      rows.push(
        ...(await Promise.all(
          threads
            .slice(offset, offset + 32)
            .map(async (t) =>
              indexRow(this.controlledThread(this.indexThread(await this.threadState(t), t))),
            ),
        )),
      );
    if (this.canRespond) {
      // Keep the fallback probe for clients without flags. Explicit requests
      // must remain actionable even if they fall outside that small window.
      const active = rows.filter((r) => r.status.type === 'active' || r.attention);
      const check = active.filter((row, i) => i < 5 || row.attention);
      for (let i = 0; i < check.length; i += 4)
        await Promise.all(check.slice(i, i + 4).map((row) => this.addDecision(row)));
    }
    return { rows, complete: true };
  }
  async addDecision(row) {
    try {
      const { pendingAction } = await this.snapshot(row.id);
      Object.assign(row, decisionFields(pendingAction));
    } catch {
      // Keep the flag from the list even if details temporarily fail.
    }
    return row;
  }
  // A row for one session, pushed when its local files change.
  async row(id, thread) {
    if (this.controls.get(id).deleted) return null;
    thread ??= await this.readThread(id);
    const row = indexRow(this.controlledThread(await this.threadState(this.prepareThread(thread))));
    return this.canRespond && row.attention ? this.addDecision(row) : row;
  }
  async liveSnapshot(session) {
    const snap = await this.snapshot(session, { activity: true });
    snap.thread = await this.threadState(snap.thread, true);
    // Sessions run by another process may report activity only through items.
    if (
      snap.thread.status.type === 'active' &&
      !snap.activity?.entries?.length &&
      this.client.request
    ) {
      const marker = this.monitor?.marker(session);
      const turn =
        snap.turns.find((t) => t.status === 'inProgress') ||
        snap.turns.find((t) => t.id === marker?.turnId) ||
        snap.turns[0];
      if (turn) {
        try {
          const page = await this.client.request('thread/items/list', {
            threadId: session,
            turnId: turn.id,
            limit: 30,
            sortDirection: 'desc',
          });
          snap.activity = {
            turnId: turn.id,
            entries: page.data
              .filter((e) => !e.turnId || e.turnId === turn.id)
              .map((e) => (e.item ? e : { turnId: turn.id, item: e })),
          };
          if (snap.thread.status.derived && marker?.turnId === turn.id) turn.status = 'inProgress';
        } catch (e) {
          snap.activity = { turnId: turn.id, entries: [], ...errorPayload(e) };
        }
      }
    }
    return snap;
  }
  async live(session) {
    const snap = await this.liveSnapshot(session);
    snap.thread = this.controlledThread(this.prepareThread(snap.thread));
    return projectLive(snap);
  }
  async items(session, turnId, cursor, limit = 30) {
    if (!this.client.request) throw appError('itemsUnsupported');
    const page = await this.client.request('thread/items/list', {
      threadId: session,
      turnId,
      limit: Math.min(100, Math.max(1, Number(limit) || 30)),
      sortDirection: 'desc',
      ...(cursor ? { cursor } : {}),
    });
    return {
      entries: page.data
        .filter((e) => !e.turnId || e.turnId === turnId)
        .map((e) => ({ turnId, item: projectItem(e.item || e, true) })),
      nextCursor: page.nextCursor,
    };
  }
  async rawHistory(session, cursor) {
    return this.client.history
      ? this.client.history(session, cursor)
      : { turns: (await this.client.snapshot(session)).turns };
  }
  // Adapters return small pages; collect up to `limit` turns per request.
  async history(session, cursor, limit) {
    const turns = [],
      seen = new Set();
    do {
      const page = await this.rawHistory(session, cursor);
      for (const t of page.turns)
        if (!seen.has(t.id)) {
          seen.add(t.id);
          turns.push(projectTurn(t));
        }
      const next = page.nextCursor;
      if (!next || next === cursor) {
        cursor = null;
        break;
      }
      cursor = next;
    } while (turns.length < Math.min(50, Math.max(1, Number(limit) || 10)));
    return { turns, nextCursor: cursor };
  }
  list() {
    return this.client.list();
  }
  // Recently updated threads, for the polling fallback when files cannot be watched.
  heads() {
    return this.client.list();
  }
  models(session) {
    return this.client.models(session);
  }
  settings(session, patch) {
    return this.client.updateSettings(session, patch);
  }
  create({ cwd, settings }) {
    if (!this.client.create) throw appError('createUnsupported');
    return this.client.create(this.id, cwd, settings);
  }
  respond(session, actionId, answer) {
    if (!this.client.respond) throw appError('respondUnsupported');
    return this.client.respond(session, actionId, answer);
  }
  async interruptRunning(session) {
    const snap = await this.snapshot(session);
    const turn = snap.turns.find((t) => t.status === 'inProgress');
    if (turn) await this.client.interrupt(session, turn.id);
    return { interrupted: !!turn };
  }
  async compact() {
    throw appError('compactUnsupported');
  }
  // The file a path written in a session means: absolute, under the home
  // directory, relative to the session directory, or failing that the one file
  // of that relative path below it (agents often cite paths from a subdirectory).
  async resolveFile(session, path, cwd) {
    cwd ??= (await this.snapshot(session)).thread.cwd;
    const local = path.replace(/^(?:file:\/\/|sandbox:)/, '').replace(/^~(?=[\\/]|$)/, homedir());
    let target = resolve(cwd, local);
    if (!isAbsolute(local) && !(await stat(target).catch(() => null))) {
      const found = await findBelow(cwd, local);
      if (found.length > 1) throw appError('filePathAmbiguous', { path: local });
      target = found[0] || target;
    }
    return target;
  }
  // Where a cited file is, without reading it.
  async locate(session, path) {
    const target = await this.resolveFile(session, path);
    const st = await stat(target).catch(() => null);
    return { path: target, exists: !!st?.isFile(), size: st?.isFile() ? st.size : null };
  }
  async readFile(session, path) {
    const target = await this.resolveFile(session, path);
    const data = await this.client.readFile(session, target, MAX_FILE);
    return { name: basename(target), data: data.toString('base64') };
  }
  async previewFile(session, path) {
    if (!imageType(path)) throw appError('previewUnavailable');
    const { thread } = await this.snapshot(session);
    if (!thread.cwd || !isAbsolute(thread.cwd)) throw appError('previewUnavailable');
    const root = await realpath(thread.cwd);
    const target = await realpath(await this.resolveFile(session, path, thread.cwd));
    const relation = relative(root, target);
    if (isAbsolute(relation) || relation === '..' || relation.startsWith('..' + sep))
      throw appError('previewUnavailable');
    const data = await this.client.readFile(session, target, MAX_FILE);
    return { data: data.toString('base64') };
  }
  async writeFile(session, name, base64, id, uploadMiB) {
    const data = assertUploadSize(base64, uploadMiB);
    const snap = await this.snapshot(session);
    const safe = basename(name.replaceAll('\\', '/')).replace(/[\x00-\x1f]/g, '') || 'attachment';
    const path = join(snap.thread.cwd, '.agent-web-attachments', id, safe);
    await this.client.writeFile(session, path, data);
    return { path, name: safe };
  }
  close() {
    return this.client.close?.();
  }
}
