import { appError, errorPayload } from './shared/errors.mjs';
// Device connector: serves one device's agent sessions to the hub over protocol v2.
// Usage: node agent.mjs <agent.json>
import { readFileSync, mkdirSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { createChanges } from './shared/throttle.mjs';
import { loadBackend } from './backends/load.mjs';
import { SendQueue } from './connector/send-queue.mjs';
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
    // Service managers often omit the user's npm bin directory. Only alter
    // the environment inherited by the agents this connector launches.
    const env = { ...entry.env, EVERYSESSION_NODE: process.execPath };
    env.PATH = [
      join(import.meta.dirname, 'scripts', 'bin'),
      env.PATH ?? env.Path ?? process.env.PATH,
    ]
      .filter(Boolean)
      .join(delimiter);
    const backend = await backendLoader(proxy.backend({ ...entry, env }), config.dataDir);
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

  const queues = new Map(
    [...backends].map(([id, backend]) => [id, new SendQueue(backend, journal, change, monitor)]),
  );

  const methods = {
    index: (b) => b.index(),
    live: (b, a) => b.live(a.session),
    items: (b, a) => b.items(a.session, a.turnId, a.cursor, a.limit),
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
    cancel: (b, a) => journal.cancel(b.id, a.id, a.session),
    stop: (b, a, id) => {
      journal.cancelQueued(b.id, a.session, id);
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
        ...(prior.error && prior.state !== 'queued'
          ? errorPayload(prior.error)
          : prior.state === 'uncertain' || prior.state === 'sending'
            ? { ...errorPayload(appError('submissionUncertain')) }
            : { result: prior.result }),
      });
    const r = journal.add(m);
    const session =
      m.method === 'cancel'
        ? journal.find(m.args.id)?.args.session
        : m.args.session || m.args.sourceId;
    const queue = queues.get(m.backend);
    try {
      const run = () => execute(backend, m.method, m.args, m.id);
      r.result = m.method === 'send' ? await run() : await queue.mutate(session, run);
      if (m.method !== 'send') r.state = 'done';
      journal.save();
      transmit({ type: 'result', id: m.id, result: r.result });
    } catch (e) {
      r.state = e.outcome === 'uncertain' || e.uncertain ? 'uncertain' : 'error';
      r.error = errorPayload(e);
      journal.save();
      transmit({ type: 'result', id: m.id, ...errorPayload(e) });
    }
    change(m.backend, { session });
    if (session) queue.tick(session);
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
  const timer = setInterval(() => {
    for (const queue of queues.values()) queue.tick();
  }, 3000);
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
    for (const queue of queues.values()) queue.close();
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
