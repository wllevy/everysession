import { appError, errorPayload } from './shared/errors.mjs';
// Device connector: serves one device's agent sessions to the hub over protocol v2.
// Usage: node agent.mjs <agent.json>
import { readFileSync, mkdirSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { createChanges } from './shared/throttle.mjs';
import { loadBackend } from './backends/load.mjs';
import { Journal } from './connector/journal.mjs';
import { pruneTrash } from './connector/session-controls.mjs';
import { IndexMonitor } from './connector/monitor.mjs';
import { createProxyControl } from './connector/proxy.mjs';
import { createBridge } from './connector/bridge.mjs';
import { defaultAgentConfig, dataRoot } from './shared/paths.mjs';
import { UI_RELEASE } from './public/js/release.js';
import { defaults, validateSetting } from './shared/settings-policy.mjs';
export async function startConnector(
  config,
  backendLoader = loadBackend,
  makeProxy = createProxyControl,
) {
  config = { ...config, dataDir: config.dataDir || join(dataRoot, 'connector') };
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  let ws,
    closing = false;
  function transmit(value) {
    if (ws?.readyState === 1) ws.send(JSON.stringify(value));
  }
  const change = createChanges(transmit);
  const journal = new Journal(config.dataDir, transmit);
  const backends = new Map();
  const proxy = makeProxy({ hubUrl: config.url, backends });
  for (const entry of config.backends) {
    const backend = await backendLoader(proxy.backend(entry), config.dataDir);
    backend.configureControls(config.dataDir);
    backends.set(entry.id, backend);
  }
  await Promise.all([...backends.values()].map((backend) => backend.initialize?.()));
  const monitor = new IndexMonitor(backends, transmit, change);
  let trashDays = defaults.trashDays,
    configuredTrash = false,
    uploadMiB = defaults.uploadMiB,
    settingsRevision = -1;
  const bridge = createBridge({
    device: config.id,
    transmit,
    connected: () => ws?.readyState === 1,
  });

  // Mutations and the send queue run one at a time per backend.
  const locks = new Map();
  function serial(backend, fn) {
    const prior = locks.get(backend) || Promise.resolve();
    const next = prior.catch(() => {}).then(fn);
    locks.set(backend, next);
    void next
      .finally(() => {
        if (locks.get(backend) === next) locks.delete(backend);
      })
      .catch(() => {});
    return next;
  }

  // Hub request methods. Reads answer directly; mutations are journaled first.
  const methods = {
    index: (b) => b.index(),
    live: (b, a) => b.live(a.session),
    items: (b, a) => b.items(a.session, a.turnId, a.cursor),
    history: (b, a) =>
      a.limit !== undefined
        ? b.history(a.session, a.cursor, a.limit)
        : b.rawHistory(a.session, a.cursor),
    list: (b) => b.list(),
    snapshot: (b, a) => b.snapshot(a.session, { activity: true }),
    models: (b, a) => b.models(a.session),
    quota: (b) => {
      if (!b.canReadQuota) throw appError('quotaUnsupported');
      return b.quota();
    },
    queue: (b, a) => journal.queue(b.id, a.session),
    // Accepted into the journal; the queue submits it when the session allows.
    send: (b, a, id) => {
      if (a.execution !== undefined) b.validateExecution(a.execution);
      if (b.controls.get(a.session).deleted) throw appError('sessionDeleted');
      return { queued: true, id };
    },
    cancel: (b, a) => journal.cancel(b.id, a.id),
    stop: (b, a) => {
      journal.cancelQueued(b.id, a.session);
      return b.interruptRunning(a.session);
    },
    settings: (b, a) =>
      b.settings(a.session, {
        model: a.model,
        effort: a.effort,
        ...(Object.hasOwn(a, 'serviceTier') ? { serviceTier: a.serviceTier } : {}),
      }),
    create: async (b, a, id) => {
      const result = await b.createSession(a, id);
      const session = result.id || result.thread?.id;
      if (session) void monitor.push(b, session);
      return result;
    },
    permission: async (b, a) => {
      await b.changeExecution(a.session, a.execution);
      return { row: await b.row(a.session) };
    },
    archive: async (b, a) => ({ row: await b.archiveSession(a.session, true) }),
    unarchive: async (b, a) => ({ row: await b.archiveSession(a.session, false) }),
    delete: async (b, a) => {
      if (journal.sends(b.id).some((r) => r.args.session === a.session))
        throw appError('sessionDeleteActive');
      await b.deleteSession(a.session);
      return { removed: [a.session] };
    },
    respond: (b, a) => b.respond(a.session, a.actionId, a.answer),
    compact: (b, a) => b.compact(a.session),
    locate: (b, a) => b.locate(a.session, a.path),
    readFile: (b, a) => b.readFile(a.session, a.path),
    previewFile: (b, a) => b.previewFile(a.session, a.path),
    writeFile: (b, a, id) => b.writeFile(a.session, a.name, a.data, id, uploadMiB),
  };
  const mutations = new Set([
    'send',
    'cancel',
    'stop',
    'settings',
    'create',
    'respond',
    'compact',
    'permission',
    'archive',
    'unarchive',
    'delete',
    'writeFile',
  ]);
  async function execute(backend, method, args, id) {
    if (!Object.hasOwn(methods, method)) throw appError('actionUnknown');
    if (args.session && method !== 'delete' && backend.controls.get(args.session).deleted)
      throw appError('sessionDeleted');
    return methods[method](backend, args, id);
  }
  async function request(m) {
    if (m.backend === null && m.method === 'settings/apply') {
      try {
        const { revision, global, device, backends: policy } = m.args;
        if (revision >= settingsRevision) {
          const nextUpload = global.uploadMiB ?? defaults.uploadMiB;
          const nextTrash = device.trashDays ?? defaults.trashDays;
          validateSetting('global', 'uploadMiB', nextUpload);
          validateSetting('device', 'trashDays', nextTrash);
          uploadMiB = nextUpload;
          trashDays = nextTrash;
          for (const [id, backend] of backends)
            backend.applyHubSettings({ global, device, backend: policy[id] });
          settingsRevision = revision;
          if (!configuredTrash) {
            configuredTrash = true;
            void cleanTrash();
          }
        }
        transmit({ type: 'result', id: m.id, result: { revision } });
      } catch (error) {
        transmit({ type: 'result', id: m.id, ...errorPayload(error) });
      }
      return;
    }
    if (m.backend === null && m.method.startsWith('proxy/')) {
      try {
        transmit({ type: 'result', id: m.id, result: await proxy.request(m.method, m.args) });
      } catch (e) {
        transmit({ type: 'result', id: m.id, ...errorPayload(e) });
      }
      return;
    }
    const backend = backends.get(m.backend);
    if (!backend)
      return transmit({ type: 'result', id: m.id, ...errorPayload(appError('backendNotFound')) });
    if (!mutations.has(m.method)) {
      try {
        transmit({
          type: 'result',
          id: m.id,
          result: await execute(backend, m.method, m.args, m.id),
        });
      } catch (e) {
        transmit({ type: 'result', id: m.id, ...errorPayload(e) });
      }
      return;
    }
    // A repeated request ID returns the recorded outcome instead of running again.
    const prior = journal.find(m.id);
    if (prior)
      return transmit({
        type: 'result',
        id: m.id,
        ...(prior.error
          ? errorPayload(prior.error)
          : prior.state === 'uncertain' || prior.state === 'sending'
            ? { ...errorPayload(appError('submissionUncertain')) }
            : { result: prior.result }),
      });
    const r = journal.add(m);
    try {
      r.result =
        m.method === 'send'
          ? await execute(backend, m.method, m.args, m.id)
          : await serial(m.backend, () => execute(backend, m.method, m.args, m.id));
      if (m.method !== 'send') r.state = 'done';
      journal.save();
      transmit({ type: 'result', id: m.id, result: r.result });
    } catch (e) {
      r.state = e.outcome === 'uncertain' || e.uncertain ? 'uncertain' : 'error';
      r.error = errorPayload(e);
      journal.save();
      transmit({ type: 'result', id: m.id, ...errorPayload(e) });
    }
    change(m.backend, { session: m.args.session });
    void tick();
  }

  // A started turn that cannot be followed for a while (session gone, or the
  // turn no longer in it while nothing runs) is left for the user to check.
  function lost(backend, r, message) {
    if (Date.now() - (r.updated || r.created) < 10 * 60000) return;
    r.state = 'uncertain';
    r.error = errorPayload(message);
    journal.save();
    change(backend, { session: r.args.session });
  }
  // Submits queued requests in order once their session can take them, and
  // records when started turns finish.
  const busy = new Set();
  async function tick() {
    for (const [id, backend] of backends) {
      if (busy.has(id)) continue;
      busy.add(id);
      try {
        await serial(id, async () => {
          for (const r of journal.sends(id)) {
            let snap;
            try {
              snap = await backend.snapshot(r.args.session);
            } catch {
              if (r.state === 'started') lost(id, r, appError('sessionReadLost'));
              continue;
            }
            if (r.state === 'started') {
              // A send folded into a running turn finishes with that turn.
              const turn = snap.turns.find(
                (t) => t.id === r.turnId || t.items?.some((i) => i.id === r.turnId),
              );
              if (
                turn &&
                (['failed', 'interrupted'].includes(turn.status) ||
                  (turn.status === 'completed' && turn.items?.length))
              ) {
                r.state = turn.status;
                if (turn.error?.message) r.error = errorPayload(turn.error);
                journal.save();
                change(id, { session: r.args.session, status: r.state, turn: r.turnId });
              } else if (!turn && snap.thread.status.type !== 'active')
                lost(id, r, appError('turnLost'));
              continue;
            }
            if (journal.blocked(r)) continue;
            const running =
              backend.decorate(snap.thread).status.type === 'active' ||
              snap.turns[0]?.status === 'inProgress';
            // Native input joins the running turn; other backends wait for the next turn.
            if (
              running &&
              (r.args.execution !== undefined || !backend.canSendWhileRunning(r.args.session))
            )
              continue;
            r.state = 'sending';
            journal.save();
            try {
              const turn = await backend.send(
                r.args.session,
                r.args.text,
                r.id,
                // Adapters read each file's type; callers other than the web UI may omit it.
                (r.args.files || []).map((f) => ({
                  ...f,
                  mime: typeof f.mime === 'string' ? f.mime : 'application/octet-stream',
                })),
                r.args.execution,
                running,
              );
              if (r.args.execution !== undefined) void monitor.push(backend, r.args.session);
              r.turnId = turn.id;
              r.state = 'started';
            } catch (e) {
              r.state =
                e.outcome === 'retryable'
                  ? 'queued'
                  : e.outcome === 'rejected'
                    ? 'error'
                    : 'uncertain';
              r.error = errorPayload(e);
            }
            journal.save();
            change(id, { session: r.args.session });
          }
        });
      } catch (e) {
        console.error('EverySession connector:', id, e.message);
      } finally {
        busy.delete(id);
      }
    }
  }

  function connect() {
    if (closing) return;
    const socket = new WebSocket(config.url, {
      headers: { Authorization: 'Bearer ' + config.token, 'X-Device-Id': config.id },
      handshakeTimeout: 10000,
      maxPayload: 32 * 1024 * 1024,
    });
    ws = socket;
    let localAddress, lastPong, watchdog;
    socket.on('upgrade', (response) => {
      localAddress = response.socket.localAddress?.replace(/^::f{4}:/, '');
    });
    socket.on('open', () => {
      settingsRevision = -1;
      lastPong = performance.now();
      // A network switch can leave the old TCP connection open on this device.
      watchdog = setInterval(() => {
        if (socket.readyState !== WebSocket.OPEN) return;
        if (
          localAddress &&
          !Object.values(networkInterfaces())
            .flat()
            .some(({ address }) => address === localAddress)
        ) {
          console.log('EverySession connector local address changed, reconnecting');
          socket.terminate();
        } else if (performance.now() - lastPong >= 25000) {
          console.error('EverySession Hub heartbeat timed out, reconnecting');
          socket.terminate();
        } else {
          socket.ping();
        }
      }, 3000);
      console.log(new Date().toISOString(), 'EverySession connector connected', config.id);
      transmit({
        type: 'hello',
        protocol: 2,
        agentVersion: UI_RELEASE,
        settings: true,
        proxy: proxy.available(),
        push: monitor.complete ? ['index'] : [],
        backends: [...backends.values()].map((b) => b.capability),
      });
      transmit({ type: 'tasks', entries: journal.entries() });
      transmit({ type: 'receipts', entries: journal.receipts() });
    });
    socket.on('pong', () => (lastPong = performance.now()));
    socket.on('message', (raw) => {
      try {
        const m = JSON.parse(raw);
        if (m.type === 'request') void request(m);
        else if (m.type === 'bridge-result') bridge.result(m);
      } catch {}
    });
    socket.on('error', (e) => console.error('EverySession connector:', e.message));
    socket.on('close', () => {
      clearInterval(watchdog);
      bridge.disconnected();
      if (!closing) setTimeout(connect, 5000);
    });
  }
  connect();
  const timer = setInterval(() => void tick(), 3000);
  const cleanTrash = () =>
    configuredTrash &&
    pruneTrash(config.dataDir, Date.now(), trashDays).catch((e) =>
      console.error('EverySession trash:', e.message),
    );
  const trashTimer = setInterval(cleanTrash, 3600000);
  trashTimer.unref();
  journal.save();
  async function shutdown() {
    if (closing) return;
    closing = true;
    clearInterval(timer);
    clearInterval(trashTimer);
    change.close();
    monitor.close();
    bridge.close();
    ws?.close();
    journal.close();
    await Promise.allSettled([...backends.values()].map((b) => b.close()));
    process.exit(0);
  }
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
}

if (
  import.meta.main ??
  (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
)
  await startConnector(
    JSON.parse(
      readFileSync(
        process.env.EVERYSESSION_AGENT_CONFIG ||
          process.env.EVERYSESSION_CONFIG ||
          process.argv[2] ||
          defaultAgentConfig,
        'utf8',
      ),
    ),
  );
