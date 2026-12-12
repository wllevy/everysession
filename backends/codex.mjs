import { appError, errorPayload } from '../shared/errors.mjs';
import { projectItem } from '../shared/project.mjs';
import { Backend } from './base.mjs';
import {
  installHistoryFallback,
  rolloutSettingsReader,
  normalizeTier,
  own,
  unsupportedHistory,
} from './codex-history.mjs';
import { approvalNeeded } from './transport.mjs';
import { codexQuota } from './quotas.mjs';
const rejected = (message) =>
  Object.assign(message instanceof Error ? message : Error(message), { outcome: 'rejected' });
const approvalMethods = {
  'item/commandExecution/requestApproval': 'pendingCommandApproval',
  'item/fileChange/requestApproval': 'pendingFileApproval',
};
const inputMethod = 'item/tool/requestUserInput';

export class CodexBackend extends Backend {
  constructor(entry, client) {
    super(entry, client, 'codex');
    this.archived = new Set();
    this.nativeInput = typeof client.request === 'function';
    if (this.nativeInput) {
      this.read = installHistoryFallback(client);
      this.readTier = rolloutSettingsReader();
      // Pending requests from this connector’s app-server.
      this.requests = new Map();
      this.permissionNotices = new Map();
      this.externalRequests = new Map();
      // Speed changes made here that the rollout file has not recorded yet.
      this.tiers = new Map();
      client.on?.('serverRequest', (m) => {
        if (m.method === inputMethod || Object.hasOwn(approvalMethods, m.method)) {
          this.requests.set(String(m.id), m);
          return;
        }
        if (!client.ownsRequest?.(m.params || {}) && client.shared) {
          if (m.params?.threadId)
            this.permissionNotices.set(
              m.params.threadId,
              errorPayload(appError('codexOriginClient')),
            );
          return;
        }
        if (m.params?.threadId)
          this.permissionNotices.set(m.params.threadId, errorPayload(approvalNeeded()));
        void client
          .reply(
            { id: m.id, error: { code: -32601, message: approvalNeeded().message } },
            m.channel,
          )
          .catch(() => {});
      });
      client.on?.('notification', (m) => {
        if (m.method === 'thread/archived') this.archived.add(m.params.threadId);
        if (m.method === 'thread/unarchived' || m.method === 'thread/deleted')
          this.archived.delete(m.params.threadId);
        if (m.method === 'turn/started') this.permissionNotices.delete(m.params.threadId);
        if (m.method === 'serverRequest/resolved') this.requests.delete(String(m.params.requestId));
        if (m.method === 'thread/settings/updated' && own(m.params.threadSettings, 'serviceTier'))
          this.tiers.set(m.params.threadId, normalizeTier(m.params.threadSettings.serviceTier));
        if (m.method === 'turn/completed') {
          const ended = (p) => p.threadId === m.params.threadId && p.turnId === m.params.turn?.id;
          for (const [key, p] of this.requests) if (ended(p.params)) this.requests.delete(key);
          for (const [key, p] of this.externalRequests)
            if (ended(p)) this.externalRequests.delete(key);
        }
      });
      client.on?.('disconnected', () => {
        this.requests.clear();
        this.permissionNotices.clear();
        this.externalRequests.clear();
        this.tiers.clear();
      });
    }
  }
  get canRespond() {
    return this.nativeInput || !!this.client.respond;
  }
  get capability() {
    return {
      ...super.capability,
      transport: this.client.rpc?.entry.transport,
      ...(this.client.desktop && { desktopIpc: !!this.client.desktop.clientId }),
    };
  }
  initialize() {
    return this.client.detectDesktopIpc?.();
  }
  get canCompact() {
    return this.nativeInput;
  }
  get canReadQuota() {
    return this.nativeInput;
  }
  async quota() {
    return codexQuota(await this.client.request('account/rateLimits/read', {}));
  }
  async snapshot(id, options) {
    const snap = await this.client.snapshot(id, options);
    if (!this.nativeInput) return snap;
    const { thread } = snap;
    const desktopSettings = snap.desktopState?.latestThreadSettings;
    const hasDesktopTier = own(desktopSettings, 'serviceTier');
    const persisted = hasDesktopTier
      ? normalizeTier(desktopSettings.serviceTier)
      : this.client.serviceTiers?.has(id)
        ? normalizeTier(this.client.serviceTiers.get(id))
        : await this.readTier(thread.path);
    if (persisted !== undefined || this.tiers.has(id)) {
      snap.thread.serviceTier =
        hasDesktopTier || !this.tiers.has(id) ? persisted : this.tiers.get(id);
      if (persisted !== undefined && this.tiers.get(id) === persisted) this.tiers.delete(id);
      snap.thread.serviceTierSource = 'session';
    } else {
      const config = await this.read('config/read', { cwd: thread.cwd });
      snap.thread.serviceTier = normalizeTier(config.config?.service_tier ?? null);
      snap.thread.serviceTierSource = 'default';
    }
    snap.permissionNotice = this.permissionNotices.get(id);
    const p = snap.thread.desktopOwned
      ? snap.desktopState?.requests?.find((p) => p.method === inputMethod)
      : [...this.requests.values()].find((p) => p.params.threadId === id);
    if (p) {
      snap.pendingAction =
        p.method === inputMethod
          ? {
              id: String(p.id),
              kind: 'input',
              titleKey: 'awaitingYourAnswer',
              questions: p.params.questions,
              isBlocking: p.params.isBlocking !== false,
            }
          : {
              id: String(p.id),
              kind: 'approval',
              titleKey: approvalMethods[p.method],
              text: [p.params.command, p.params.cwd, p.params.reason].filter(Boolean).join('\n'),
              canApprove:
                !p.params.availableDecisions || p.params.availableDecisions.includes('accept'),
            };
    }
    if (p) {
      this.permissionNotices.delete(id);
      snap.permissionNotice = undefined;
    } else if ([...this.externalRequests.values()].some((params) => params.threadId === id)) {
      snap.permissionNotice = errorPayload(appError('codexOriginClient'));
    }
    if (!snap.pendingAction) {
      const flags = snap.thread.status.activeFlags || [];
      const kind = flags.includes('waitingOnUserInput')
        ? 'input'
        : flags.includes('waitingOnApproval') || snap.desktopState?.requests?.length
          ? 'approval'
          : null;
      if (kind) snap.pendingAction = { kind, originClientOnly: true };
    }
    return snap;
  }
  canSendWhileRunning(session) {
    return (
      this.client.canSendWhileRunning?.(session) ??
      this.client.running?.has(session) ??
      this.nativeInput
    );
  }
  decorate(thread) {
    const decorated = super.decorate(thread);
    return thread.desktopOwned ? { ...decorated, status: thread.status } : decorated;
  }
  async threadState(thread, fromSnapshot = false) {
    if (this.client.desktopThread && !fromSnapshot)
      thread = await this.client.desktopThread(thread);
    if (!thread.desktopOwned && this.requests?.size) {
      const pending = [...this.requests.values()].find((p) => p.params.threadId === thread.id);
      if (pending) {
        const flag = pending.method === inputMethod ? 'waitingOnUserInput' : 'waitingOnApproval';
        thread = { ...thread, status: { type: 'active', activeFlags: [flag] } };
      }
    }
    return this.decorate(thread);
  }
  async interruptRunning(session) {
    if (this.client.desktop) {
      const snap = await this.snapshot(session);
      if (snap.thread.readOnly) throw rejected(appError('codexDesktopReadOnly'));
      if (snap.thread.desktopOwned) {
        const turn = snap.turns.find((turn) => turn.status === 'inProgress');
        if (!turn && snap.thread.status.type === 'active') throw appError('codexActiveTurnUnknown');
        if (turn) await this.client.interrupt(session, turn.id);
        return { interrupted: !!turn };
      }
    }
    if (!this.client.running) return super.interruptRunning(session);
    if (this.client.shared) await this.snapshot(session);
    const turn = this.client.running.get(session);
    if (!turn) {
      if ((await this.liveSnapshot(session)).thread.status.type === 'active')
        throw rejected(appError('codexExternalTurn'));
      return { interrupted: false };
    }
    await this.client.interrupt(session, turn);
    return { interrupted: true };
  }
  async items(session, turnId, cursor, limit = 30) {
    const legacy = typeof cursor === 'string' && cursor.startsWith('legacy-items:');
    if (!legacy)
      try {
        const page = await super.items(session, turnId, cursor, limit);
        if (page.entries.length || page.nextCursor || cursor) return page;
      } catch (error) {
        if (!unsupportedHistory(error) || cursor) throw error;
      }
    const { thread } = await this.client.request('thread/read', {
      threadId: session,
      includeTurns: true,
    });
    const turn = thread.turns?.find((item) => item.id === turnId);
    const offset = legacy ? Number(cursor.slice('legacy-items:'.length)) : 0;
    if (!Number.isSafeInteger(offset) || offset < 0) throw appError('historyCursorInvalid');
    const end = Math.max(0, (turn?.items?.length || 0) - offset);
    const start = Math.max(0, end - Math.min(100, Math.max(1, Number(limit) || 30)));
    return {
      entries: (turn?.items || [])
        .slice(start, end)
        .reverse()
        .map((item) => ({
          turnId,
          item: projectItem(item, true),
        })),
      nextCursor: start ? 'legacy-items:' + (offset + end - start) : null,
    };
  }
  async liveSnapshot(session) {
    const snap = await super.liveSnapshot(session);
    snap.thread.context = this.monitor?.context(session) || undefined;
    snap.thread.canSteer = this.canSendWhileRunning(session);
    if (snap.thread.status.derived && !snap.pendingAction && !snap.permissionNotice)
      snap.permissionNotice = errorPayload(appError('codexExternalLive'));
    return snap;
  }
  async readThread(id) {
    return this.client.request
      ? (await this.client.request('thread/read', { threadId: id })).thread
      : super.readThread(id);
  }
  controlledThread(thread) {
    if (!this.client.archiveSession) return super.controlledThread(thread);
    return super.controlledThread({
      ...thread,
      archived: thread.archived ?? this.archived.has(thread.id),
    });
  }
  async archiveSession(id, archived) {
    const row = await super.archiveSession(id, archived);
    if (archived) this.archived.add(id);
    else this.archived.delete(id);
    return row;
  }
  async list() {
    if (!this.client.request) return super.list();
    const threads = [];
    for (const archived of [false, true]) {
      let cursor;
      do {
        const page = await this.client.request('thread/list', {
          limit: 100,
          sortKey: 'updated_at',
          sortDirection: 'desc',
          sourceKinds: ['cli', 'vscode', 'exec', 'appServer'],
          archived,
          ...(cursor ? { cursor } : {}),
        });
        threads.push(...page.data.map((thread) => ({ ...thread, archived })));
        cursor = page.nextCursor;
      } while (cursor);
    }
    // Older fixtures and servers may return the same thread in both lists.
    const byId = new Map();
    for (const thread of threads) if (!byId.has(thread.id)) byId.set(thread.id, thread);
    this.archived = new Set(
      [...byId.values()].filter((thread) => thread.archived).map((thread) => thread.id),
    );
    return [...byId.values()];
  }
  // Recently updated threads, for the polling fallback when files cannot be watched.
  async heads() {
    if (!this.client.request) return this.client.list();
    const pages = await Promise.all(
      ['updated_at', 'recency_at'].map((sortKey) =>
        this.client.request('thread/list', {
          limit: 20,
          sortKey,
          sortDirection: 'desc',
          useStateDbOnly: true,
          archived: false,
        }),
      ),
    );
    return pages.flatMap((p) => p.data.slice(0, 20));
  }
  async settings(id, patch) {
    if (!this.nativeInput) return this.client.updateSettings(id, patch);
    if (own(patch, 'serviceTier')) {
      const models = await this.client.models(id);
      const { thread: metadata } = await this.read('thread/read', { threadId: id });
      const thread = this.client.desktopThread
        ? await this.client.desktopThread(metadata)
        : metadata;
      const model = models.find((m) => m.model === (patch.model || thread.model));
      const tiers =
        model?.serviceTiers?.map((t) => t.id) ||
        (model?.additionalSpeedTiers || []).map(normalizeTier);
      if (
        patch.serviceTier !== null &&
        patch.serviceTier !== 'default' &&
        !tiers.includes(patch.serviceTier)
      )
        throw appError('speedUnsupported');
    }
    await this.client.updateSettings(id, patch);
    if (own(patch, 'serviceTier')) this.tiers.set(id, patch.serviceTier);
    return (await this.snapshot(id)).thread;
  }
  async create(args, id) {
    const result = await super.create(args, id);
    if (this.nativeInput && own(args.settings, 'serviceTier'))
      this.tiers.set(
        result.id || result.thread?.id,
        result.serviceTier ?? args.settings.serviceTier,
      );
    return result;
  }
  async respond(id, actionId, answer) {
    if (!this.nativeInput) return super.respond(id, actionId, answer);
    const desktop = await this.client.desktopQuestion?.(id, actionId);
    const p = desktop ? desktop.request : this.requests.get(String(actionId));
    if (!p || p.params.threadId !== id) {
      if (this.client.respond) return this.client.respond(id, actionId, answer);
      throw rejected(appError('approvalResolved'));
    }
    let result;
    if (p.method === inputMethod) {
      const answers = {};
      for (const q of p.params.questions) {
        const value =
          typeof answer === 'string' && p.params.questions.length === 1 ? answer : answer?.[q.id];
        if (typeof value !== 'string' || !value.trim())
          throw rejected(appError('answerAllQuestions'));
        answers[q.id] = { answers: [value] };
      }
      result = { answers };
    } else {
      const decision = answer;
      if (!['accept', 'decline'].includes(decision))
        throw rejected(appError('approvalDecisionInvalid'));
      if (
        decision === 'accept' &&
        p.params.availableDecisions &&
        !p.params.availableDecisions.includes('accept')
      )
        throw rejected(approvalNeeded());
      result = { decision };
    }
    if (desktop) await this.client.answerDesktop(id, desktop.owner, p.id, result);
    else {
      await this.client.reply({ id: p.id, result }, p.channel);
      this.requests.delete(String(actionId));
    }
    return { ok: true };
  }
  async compact(session) {
    if (!this.canCompact) return super.compact(session);
    const snap = await this.snapshot(session);
    if (snap.thread.desktopOwned) throw appError('codexDesktopCompactUnsupported');
    if (this.decorate(snap.thread).status.type === 'active') throw appError('compactWhileRunning');
    await this.client.prepare(session);
    return this.client.request('thread/compact/start', { threadId: session });
  }
}
