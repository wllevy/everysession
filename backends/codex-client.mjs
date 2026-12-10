import { appError } from '../shared/errors.mjs';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, open, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { codexExecutionParams } from './transport.mjs';

const outcome = (message, value) =>
  Object.assign(message instanceof Error ? message : Error(message), { outcome: value });

export class CodexClient extends EventEmitter {
  constructor(entry) {
    super();
    this.command = entry.command || ['codex'];
    this.env = { ...process.env, ...entry.env };
    this.yolo = entry.execution === 'yolo';
    this.pending = new Map();
    this.running = new Map();
    this.loaded = new Set();
    this.sequence = 0;
  }
  async connect() {
    if (this.closed) throw outcome(appError('codexClientClosed'), 'retryable');
    this.connection ??= this.start();
    return this.connection;
  }
  async start() {
    const [program, ...args] = this.command;
    const child = spawn(program, [...args, 'app-server', '--listen', 'stdio://'], {
      cwd: homedir(),
      env: this.env,
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    this.child = child;
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const disconnect = (message) => {
      if (this.child !== child) return;
      this.child = this.connection = null;
      lines.close();
      this.running.clear();
      this.loaded.clear();
      for (const p of this.pending.values()) p.finish(outcome(message, 'uncertain'));
      this.emit('disconnected');
    };
    child.once('error', (e) => disconnect(appError('codexStartFailed', { detail: e.message })));
    child.once('close', () =>
      disconnect('Codex connection closed. Check the session before retrying.'),
    );
    child.stdin.on('error', () => child.kill());
    lines.on('line', (line) => this.receive(line));
    try {
      await this.call(child, 'initialize', {
        clientInfo: { name: 'everysession', title: 'EverySession', version: '0.2.0' },
        capabilities: { experimentalApi: true },
      });
      await this.write(child, { method: 'initialized' });
      return child;
    } catch (e) {
      disconnect(e.message);
      child.kill();
      throw outcome(e, 'retryable');
    }
  }
  receive(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!message || typeof message !== 'object') return;
    if (message.method) {
      const { method, params } = message;
      if (message.id !== undefined) this.emit('serverRequest', message);
      else {
        if (method === 'turn/started') this.running.set(params.threadId, params.turn.id);
        if (method === 'turn/completed' && this.running.get(params.threadId) === params.turn.id)
          this.running.delete(params.threadId);
        this.emit('notification', message);
      }
    } else {
      this.pending.get(message.id)?.finish(
        message.error &&
          Object.assign(outcome(message.error.message, 'rejected'), {
            code: message.error.code,
          }),
        message.result,
      );
    }
  }
  write(child, message) {
    return new Promise((resolve, reject) => {
      if (!child || this.child !== child || !child.stdin.writable)
        return reject(outcome(appError('codexConnectionClosed'), 'retryable'));
      child.stdin.write(JSON.stringify(message) + '\n', (error) =>
        error ? reject(outcome(appError('codexWriteUncertain'), 'uncertain')) : resolve(),
      );
    });
  }
  call(child, method, params) {
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const finish = (error, result) => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(result);
      };
      const timer = setTimeout(
        () => finish(outcome(appError('codexTimeout', { method }), 'uncertain')),
        15000,
      );
      this.pending.set(id, { finish });
      this.write(child, { id, method, params }).catch(finish);
    });
  }
  async request(method, params = {}) {
    return this.call(await this.connect(), method, codexExecutionParams(method, params, this.yolo));
  }
  reply(message) {
    return this.write(this.child, message);
  }
  async create(_backend, cwd, settings = {}) {
    if (cwd === '~' || cwd.startsWith('~/')) cwd = resolve(homedir(), cwd.slice(2));
    if (!isAbsolute(cwd)) throw outcome(appError('absoluteProjectPath'), 'rejected');
    if (!(await stat(cwd).catch(() => null))?.isDirectory())
      throw outcome(appError('projectDirectoryNotFound'), 'rejected');
    const response = await this.request('thread/start', {
      cwd,
      ...(settings.model ? { model: settings.model } : {}),
      ...(settings.effort ? { config: { model_reasoning_effort: settings.effort } } : {}),
    });
    this.loaded.add(response.thread.id);
    return { ...response.thread, model: response.model, reasoningEffort: response.reasoningEffort };
  }
  async snapshot(id) {
    const { thread } = await this.request('thread/read', { threadId: id });
    const { data } = await this.request('thread/turns/list', {
      threadId: id,
      limit: 20,
      itemsView: 'summary',
      sortDirection: 'desc',
    });
    return { thread, turns: data };
  }
  async history(id, cursor) {
    const page = await this.request('thread/turns/list', {
      threadId: id,
      limit: 2,
      itemsView: 'summary',
      sortDirection: 'desc',
      ...(cursor ? { cursor } : {}),
    });
    return { turns: page.data, nextCursor: page.nextCursor };
  }
  async models() {
    const models = [];
    let cursor;
    do {
      const page = await this.request('model/list', { limit: 100, ...(cursor ? { cursor } : {}) });
      models.push(...page.data);
      cursor = page.nextCursor;
    } while (cursor);
    return models;
  }
  async prepare(id) {
    await this.connect();
    if (this.loaded.has(id)) return;
    const { thread } = await this.request('thread/read', { threadId: id });
    if (thread.status.type !== 'notLoaded' && thread.status.type !== 'unloaded') {
      this.loaded.add(id);
      return;
    }
    try {
      await this.request('thread/resume', { threadId: id, excludeTurns: true });
      this.loaded.add(id);
    } catch (e) {
      // A failed resume cannot have submitted a prompt.
      if (e.outcome === 'uncertain') e.outcome = 'retryable';
      throw e;
    }
  }
  async updateSettings(id, settings) {
    const { thread } = await this.request('thread/read', { threadId: id });
    const patch = Object.fromEntries(
      Object.entries(settings).filter(([, value]) => value !== undefined),
    );
    if (patch.model || patch.effort) {
      const model = (await this.models()).find(
        (item) => item.model === (patch.model || thread.model),
      );
      if (!model) throw outcome(appError('modelUnavailable'), 'rejected');
      const efforts = model.supportedReasoningEfforts.map((item) => item.reasoningEffort);
      if (patch.effort && !efforts.includes(patch.effort))
        throw outcome('This model does not support that reasoning effort', 'rejected');
      if (patch.model && !patch.effort)
        patch.effort = efforts.includes(thread.reasoningEffort)
          ? thread.reasoningEffort
          : model.defaultReasoningEffort;
    }
    await this.prepare(id);
    await this.request('thread/settings/update', { threadId: id, ...patch });
  }
  async send(id, text, inputId, files = []) {
    const attachments = files.map((file) => file.name + ': ' + file.path).join('\n');
    const input = [
      {
        type: 'text',
        text: attachments ? text + '\n\nAttachments:\n' + attachments : text,
        text_elements: [],
      },
      ...files
        .filter((file) => file.mime.startsWith('image/'))
        .map(({ path }) => ({ type: 'localImage', path })),
    ];
    const params = { threadId: id, clientUserMessageId: inputId, input };
    const expectedTurnId = this.running.get(id);
    if (expectedTurnId) {
      const result = await this.request('turn/steer', { ...params, expectedTurnId });
      return { id: result.turnId };
    }
    await this.prepare(id);
    return (await this.request('turn/start', params)).turn;
  }
  interrupt(id, turnId) {
    return this.request('turn/interrupt', { threadId: id, turnId });
  }
  async readFile(_id, path, maxBytes) {
    const handle = await open(path, 'r');
    try {
      const meta = await handle.stat();
      if (!meta.isFile()) throw Error('Expected a regular file');
      if (meta.size > maxBytes) throw Error('File exceeds 20 MiB');
      const buffer = Buffer.alloc(meta.size + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length);
      if (bytesRead > maxBytes) throw Error('File exceeds 20 MiB');
      return buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  }
  async writeFile(_id, path, data) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, data);
  }
  close() {
    this.closed = true;
    const child = this.child;
    if (!child) return;
    return new Promise((resolve) => {
      const timer = setTimeout(() => child.kill('SIGKILL'), 1500);
      timer.unref();
      child.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
      child.kill();
    });
  }
}
