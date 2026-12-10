import { appError } from '../shared/errors.mjs';
import { EventEmitter } from 'node:events';
import { mkdir, open, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, resolve } from 'node:path';
import { codexExecutionParams } from './transport.mjs';
import { normalizeTier, unsupportedHistory, unsupportedPagination } from './codex-history.mjs';

import { CodexRpc, outcome } from './codex-rpc.mjs';

export class CodexClient extends EventEmitter {
  constructor(entry, options) {
    super();
    this.command = entry.command || ['codex'];
    this.env = { ...process.env, ...entry.env };
    this.yolo = entry.execution === 'yolo';
    this.shared = entry.transport === 'daemon';
    this.rpc = new CodexRpc(entry, this.command, this.env, options);
    this.running = new Map();
    this.ownTurns = new Map();
    this.starting = new Set();
    this.attached = new Set();
    this.attaching = new Map();
    this.serviceTiers = new Map();
    this.rpc.on('notification', (message) => {
      const { method, params } = message;
      const id = params?.threadId;
      if (method === 'turn/started') this.running.set(id, params.turn.id);
      if (method === 'turn/completed' && this.running.get(id) === params.turn.id)
        this.running.delete(id);
      if (method === 'turn/completed' && this.ownTurns.get(id) === params.turn.id)
        this.ownTurns.delete(id);
      if (
        method === 'thread/closed' ||
        (method === 'thread/status/changed' && params.status?.type === 'notLoaded')
      ) {
        this.attached.delete(id);
        this.running.delete(id);
        this.serviceTiers.delete(id);
      }
      this.emit('notification', message);
    });
    this.rpc.on('serverRequest', (message) => this.emit('serverRequest', message));
    this.rpc.on('disconnected', () => {
      this.running.clear();
      this.attached.clear();
      this.ownTurns.clear();
      this.serviceTiers.clear();
      this.emit('disconnected');
    });
  }
  request(method, params = {}, execution = this.yolo) {
    return this.rpc.request(method, codexExecutionParams(method, params, execution, this.shared));
  }
  reply(message, channel) {
    return this.rpc.reply(message, channel);
  }
  ownsRequest(params) {
    return (
      !this.shared ||
      this.starting.has(params.threadId) ||
      (this.ownTurns.has(params.threadId) && this.ownTurns.get(params.threadId) === params.turnId)
    );
  }
  async attach(id) {
    if (this.attached.has(id)) return;
    let work = this.attaching.get(id);
    if (!work) {
      // A loaded shared thread can add us as a listener without policy overrides.
      work = this.resume(id, true)
        .then((resumed) => {
          this.attached.add(id);
          if (Object.hasOwn(resumed, 'serviceTier')) this.serviceTiers.set(id, resumed.serviceTier);
        })
        .finally(() => this.attaching.delete(id));
      this.attaching.set(id, work);
    }
    await work;
  }
  async resume(id, preservePolicy = false) {
    const client = preservePolicy ? this.rpc : this;
    try {
      return await client.request('thread/resume', { threadId: id, excludeTurns: true });
    } catch (error) {
      if (!unsupportedPagination(error)) throw error;
      return client.request('thread/resume', { threadId: id });
    }
  }
  async create(_backend, cwd, settings = {}) {
    if (cwd === '~' || /^~[\\/]/.test(cwd)) cwd = resolve(homedir(), cwd.slice(2));
    if (!isAbsolute(cwd)) throw outcome(appError('absoluteProjectPath'), 'rejected');
    if (!(await stat(cwd).catch(() => null))?.isDirectory())
      throw outcome(appError('projectDirectoryNotFound'), 'rejected');
    const config = {
      ...(settings.effort && { model_reasoning_effort: settings.effort }),
      ...(settings.compactTokens !== undefined && {
        model_auto_compact_token_limit: settings.compactTokens,
      }),
    };
    const response = await this.request(
      'thread/start',
      {
        cwd,
        ...(settings.model ? { model: settings.model } : {}),
        ...(Object.keys(config).length && { config }),
        ...(Object.hasOwn(settings, 'serviceTier') && {
          serviceTier: normalizeTier(settings.serviceTier),
        }),
      },
      settings.execution,
    );
    this.attached.add(response.thread.id);
    return {
      ...response.thread,
      model: response.model,
      reasoningEffort: response.reasoningEffort,
      serviceTier: response.serviceTier,
    };
  }
  async snapshot(id, options) {
    const { thread } = await this.request('thread/read', { threadId: id });
    if (this.shared && options?.activity && thread.status.type === 'active')
      await this.attach(id).catch(() => {});
    const { data } = await this.request('thread/turns/list', {
      threadId: id,
      limit: 20,
      itemsView: 'summary',
      sortDirection: 'desc',
    });
    const active = data.find((turn) => turn.status === 'inProgress');
    if (this.shared) {
      if (thread.status.type !== 'active') this.running.delete(id);
      else if (active) this.running.set(id, active.id);
    }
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
  async prepare(id, preservePolicy = false) {
    await this.rpc.connect();
    if (this.attached.has(id)) return;
    const { thread } = await this.request('thread/read', { threadId: id });
    if (this.shared && !['notLoaded', 'unloaded'].includes(thread.status.type)) {
      try {
        await this.attach(id);
      } catch (error) {
        // A thread opened by another client can be loaded before it has a rollout to resume.
        if (!unsupportedHistory(error)) throw error;
      }
      return;
    }
    if (['notLoaded', 'unloaded'].includes(thread.status.type))
      await this.resume(id, preservePolicy);
    this.attached.add(id);
  }
  async settingsPatch(id, thread, settings) {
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
    return patch;
  }
  async updateSettings(id, settings) {
    const { thread } = await this.request('thread/read', { threadId: id });
    const patch = await this.settingsPatch(id, thread, settings);
    await this.prepare(id);
    await this.request('thread/settings/update', { threadId: id, ...patch });
  }
  turnInput(id, text, inputId, files) {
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
    return { threadId: id, clientUserMessageId: inputId, input };
  }
  async send(id, text, inputId, files = [], execution) {
    const params = this.turnInput(id, text, inputId, files);
    if (!this.running.has(id)) await this.prepare(id, execution !== undefined);
    const expectedTurnId = this.running.get(id);
    if (expectedTurnId) {
      const result = await this.request('turn/steer', { ...params, expectedTurnId });
      return { id: result.turnId };
    }
    this.starting.add(id);
    try {
      const { turn } = await this.request('turn/start', params, execution);
      this.ownTurns.set(id, turn.id);
      return turn;
    } finally {
      this.starting.delete(id);
    }
  }
  archiveSession(id, archived) {
    return this.request(archived ? 'thread/archive' : 'thread/unarchive', { threadId: id });
  }
  async deletionPlan(id) {
    const { thread } = await this.request('thread/read', { threadId: id });
    // The native delete can cascade to spawned subagents. Save their rollouts as well.
    const children = new Map();
    for (const archived of [false, true]) {
      let cursor;
      do {
        const page = await this.request('thread/list', {
          limit: 100,
          archived,
          sourceKinds: [
            'subAgent',
            'subAgentThreadSpawn',
            'subAgentReview',
            'subAgentCompact',
            'subAgentOther',
          ],
          ...(cursor && { cursor }),
        });
        for (const child of page.data) {
          if (!child.parentThreadId) continue;
          const group = children.get(child.parentThreadId) || [];
          group.push(child);
          children.set(child.parentThreadId, group);
        }
        cursor = page.nextCursor;
      } while (cursor);
    }
    const threads = new Map([[id, thread]]);
    for (const [parent] of threads)
      for (const child of children.get(parent) || [])
        if (!threads.has(child.id)) threads.set(child.id, child);
    return {
      files: [...new Set([...threads.values()].map((item) => item.path).filter(Boolean))].map(
        (path) => ({ path, copy: true }),
      ),
      state: { thread, descendants: [...threads.keys()].filter((key) => key !== id) },
    };
  }
  deleteSession(id) {
    return this.request('thread/delete', { threadId: id });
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
    return this.rpc.close();
  }
}
