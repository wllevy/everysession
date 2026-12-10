import { appError, errorPayload, wireError } from '../shared/errors.mjs';
import { randomUUID } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { equal } from './auth.mjs';
import { activeTask } from '../public/js/task-state.js';
export function taskRow(j) {
  return {
    id: j.id,
    device: j.device,
    backend: j.backend,
    session: j.session,
    method: j.method,
    text: (j.args?.text || '').slice(0, 2000),
    files: j.args?.files || [],
    hubState: j.state,
    deviceState: j.device_state,
    turnId: j.turn_id,
    ...(j.device_error || j.result?.error ? errorPayload(j.device_error || j.result) : {}),
    from: j.args?.from,
    result: j.method === 'create' ? j.result : undefined,
    created: j.created,
    updated: Math.max(j.updated, j.device_updated || 0),
  };
}
export function createDevices({
  config,
  store,
  server,
  emit,
  onHello,
  onChange,
  onIndex,
  onBridge,
}) {
  const peers = new Map(),
    pending = new Map();
  const task = (id) => {
    const j = store.findJob(id);
    if (j) emit('task', taskRow(j));
  };
  const rpc = (device, backend, method, args = {}, id = randomUUID()) => {
    const peer = peers.get(device);
    if (!peer) return Promise.reject(appError('deviceOffline'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(appError('deviceTimeout'));
      }, config.rpcTimeout || 60000);
      pending.set(id, { device, resolve, reject, timer });
      peer.ws.send(JSON.stringify({ type: 'request', id, backend, method, args }));
    });
  };
  function applySessionResult(job, result) {
    if (!['permission', 'archive', 'unarchive', 'delete'].includes(job.method)) return;
    if (result?.row) onIndex(job.device, job.backend, [result.row], []);
    else if (result?.removed) onIndex(job.device, job.backend, [], result.removed);
  }
  async function dispatch(job) {
    if (!peers.has(job.device) || store.findJob(job.id)?.state !== 'queued') return;
    store.update(job.id, 'sending');
    task(job.id);
    try {
      const result = await rpc(
        job.device,
        job.backend,
        job.method,
        { ...job.args, session: job.session },
        job.id,
      );
      applySessionResult(job, result);
      store.update(job.id, 'done', result);
    } catch (e) {
      const uncertain = ['deviceTimeout', 'deviceDisconnected', 'hubRestarting'].includes(e.code);
      store.update(job.id, uncertain ? 'uncertain' : 'error', errorPayload(e));
    }
    task(job.id);
  }
  const wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    const id = req.headers['x-device-id'];
    if (
      req.url !== '/agent' ||
      !config.devices[id] ||
      !equal(req.headers.authorization, 'Bearer ' + config.devices[id].token)
    ) {
      socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      peers.get(id)?.ws.close();
      const peer = {
        ws,
        lastSeen: Date.now(),
        info: { name: config.devices[id].name, backends: [] },
      };
      peers.set(id, peer);
      ws.on('pong', () => (peer.lastSeen = Date.now()));
      ws.on('message', (raw) => {
        try {
          const m = JSON.parse(raw);
          if (m.type === 'hello') {
            if (m.protocol !== 2) {
              ws.close(1008, 'Connector protocol 2 required');
              return;
            }
            peer.info = {
              name: config.devices[id].name,
              protocol: m.protocol,
              agentVersion: m.agentVersion,
              ...(m.settings === true && { settings: true }),
              proxy: m.proxy === true,
              backends: m.backends || [],
              push: m.push || [],
            };
            const registry = store.prefs().deviceRegistry || {};
            registry[id] = { ...peer.info, lastSeen: peer.lastSeen };
            store.pref('deviceRegistry', registry);
            onHello(id, peer.info);
            for (const j of store.jobs().filter((j) => j.device === id && j.state === 'queued'))
              void dispatch(j);
            emit('devices', {});
          } else if (m.type === 'result') {
            const p = pending.get(m.id);
            if (p?.device === id) {
              clearTimeout(p.timer);
              pending.delete(m.id);
              m.error ? p.reject(wireError(m)) : p.resolve(m.result);
              return;
            }
            // Arrived after the hub stopped waiting: it settles the uncertain task.
            const j = store.findJob(m.id);
            if (j?.device === id && j.state === 'uncertain') {
              if (!m.error) applySessionResult(j, m.result);
              store.update(j.id, m.error ? 'error' : 'done', m.error ? errorPayload(m) : m.result);
              task(j.id);
            }
          } else if (m.type === 'tasks') {
            for (const e of m.entries || []) {
              const before = store.findJob(e.id)?.device_state;
              if (!store.deviceTask(id, e)) continue;
              task(e.id);
              // A turn sent from here finished, even if the index never saw it run.
              const j = store.findJob(e.id);
              if (
                j.method === 'send' &&
                before !== e.state &&
                ['completed', 'failed'].includes(e.state)
              ) {
                const rows = store.turnFinished(id, j.backend, j.session);
                if (rows.length) emit('index', { rows, removed: [] });
              }
            }
          } else if (m.type === 'receipts') {
            for (const e of m.entries || []) {
              const j = store.findJob(e.id);
              if (j?.device === id && j.state === 'uncertain') {
                applySessionResult(j, e.result);
                store.update(j.id, 'done', e.result);
                task(j.id);
              }
            }
          } else if (m.type === 'index' && peer.info.push?.includes('index')) {
            if (peer.info.backends.some((b) => b.id === m.backend) && Array.isArray(m.rows))
              onIndex(id, m.backend, m.rows, Array.isArray(m.removed) ? m.removed : []);
          } else if (m.type === 'bridge' && onBridge) {
            // A hub API call made by a program on that device (agent-bridge).
            void onBridge(id, m).then((r) =>
              ws.readyState === 1
                ? ws.send(JSON.stringify({ type: 'bridge-result', id: m.id, ...r }))
                : 0,
            );
          } else if (m.type === 'change') {
            emit(m.session ? 'session' : 'backend', { device: id, ...m });
            onChange(id, m);
          }
        } catch (e) {
          console.error('EverySession device:', id, e.message);
        }
      });
      ws.on('error', () => {});
      ws.on('close', () => {
        if (peers.get(id) !== peer) return;
        peers.delete(id);
        for (const [key, p] of pending)
          if (p.device === id) {
            clearTimeout(p.timer);
            pending.delete(key);
            p.reject(appError('deviceDisconnected'));
          }
        emit('devices', {});
      });
    });
  });
  return {
    peers,
    rpc,
    dispatch,
    task,
    status() {
      const saved = store.prefs().deviceRegistry || {};
      return Object.entries(config.devices).map(([id, d]) => ({
        id,
        name: d.name,
        backends: [],
        ...saved[id],
        ...(peers.get(id)?.info || {}),
        lastSeen: peers.get(id)?.lastSeen || saved[id]?.lastSeen,
        online: peers.has(id),
      }));
    },
    tasks(filters = {}) {
      return store
        .jobs(filters)
        .map(taskRow)
        .filter(
          (t) =>
            ['device', 'backend', 'session'].every((k) => !filters[k] || filters[k] === t[k]) &&
            (!filters.active || activeTask(t)),
        );
    },
    heartbeat() {
      for (const p of peers.values()) {
        if (Date.now() - p.lastSeen > 75000) p.ws.terminate();
        else p.ws.ping();
      }
    },
    close() {
      for (const p of peers.values()) p.ws.terminate();
      for (const p of pending.values()) {
        clearTimeout(p.timer);
        p.reject(appError('hubRestarting'));
      }
      pending.clear();
      wss.close();
    },
  };
}
