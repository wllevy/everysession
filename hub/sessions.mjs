import { indexRow, projectLive } from '../shared/project.mjs';
import { appError } from '../shared/errors.mjs';
import { sessionState } from '../public/js/session-state.js';
// Live snapshots carry the same canonical state as index rows, including cached ones.
function withState(value) {
  const data = value.data;
  if (!data?.thread) return value;
  const state = sessionState({
    ...data.thread,
    pendingAction: data.pendingAction,
    turns: data.turns,
  });
  return { ...value, data: { ...data, thread: { ...data.thread, state } } };
}
export function createSessions({ store, devices, emit, browsers }) {
  const refreshes = new Map(),
    last = new Map(),
    timers = new Map(),
    batches = new Map(),
    liveSlots = new Map(),
    reads = new Map(),
    deleted = new Map();
  const key = (d, b) => JSON.stringify([d, b]);
  const sessionKey = (d, b, id) => JSON.stringify([d, b, id]);
  const present = (d, b, row) => !deleted.has(sessionKey(d, b, row.id));
  const publish = (delta) => {
    if (delta.rows.length || delta.removed.length)
      emit('index', delta.rows.length + delta.removed.length > 200 ? { reload: true } : delta);
  };
  function flush(k) {
    const batch = batches.get(k);
    if (!batch) return;
    clearTimeout(batch.timer);
    batches.delete(k);
    try {
      applyPush(batch.device, batch.backend, [...batch.rows.values()]);
    } catch (e) {
      console.error('EverySession index:', batch.device, batch.backend, e.message);
      schedule(batch.device, batch.backend);
    }
  }
  function applyPush(device, backend, rows, removed = []) {
    const refresh = refreshes.get(key(device, backend));
    if (refresh) for (const row of rows) refresh.overrides.set(row.id, row);
    for (const id of removed) {
      // Protect against index and live reads that were already on the wire.
      deleted.set(sessionKey(device, backend, id), Date.now() + 5 * 60000);
      for (const [cacheKey, slot] of liveSlots) {
        const [d, b, , args] = JSON.parse(cacheKey);
        if (d === device && b === backend && args.session === id) {
          clearTimeout(slot.timer);
          liveSlots.delete(cacheKey);
        }
      }
      store.eraseSessionCache(device, backend, id);
    }
    const delta = store.saveSessions(
      device,
      backend,
      rows.filter((row) => present(device, backend, row)),
      false,
      removed,
    );
    invalidateReads(delta);
    publish(delta);
  }
  async function refresh(device, backend) {
    const k = key(device, backend);
    const peer = devices.peers.get(device);
    if (!peer) return;
    flush(k);
    const prior = refreshes.get(k);
    if (prior?.peer === peer) return prior.promise;
    // Keep changes made during a slow list RPC, including brand-new sessions.
    const pending = { peer, overrides: new Map() };
    refreshes.set(k, pending);
    last.set(k, Date.now());
    pending.promise = (async () => {
      const result = await devices.rpc(device, backend, 'index');
      if (devices.peers.get(device) !== peer) return;
      flush(k);
      const rows = new Map(result.rows.map((r) => [r.id, r]));
      for (const [id, row] of pending.overrides) rows.set(id, row);
      const delta = store.saveSessions(
        device,
        backend,
        [...rows.values()].filter((row) => present(device, backend, row)),
        result.complete,
      );
      invalidateReads(delta);
      publish(delta);
    })()
      .catch((e) => console.error('EverySession index:', device, backend, e.message))
      .finally(() => {
        if (refreshes.get(k) === pending) refreshes.delete(k);
      });
    return pending.promise;
  }
  function invalidateReads(delta) {
    if (!reads.size) return;
    for (const row of [...delta.rows, ...delta.removed]) {
      const id = sessionKey(row.device, row.backend, row.id);
      for (const read of reads.values()) if (read.liveKey === id) read.stale = true;
    }
  }
  function schedule(device, backend) {
    const k = key(device, backend);
    if (timers.has(k)) return;
    timers.set(
      k,
      setTimeout(
        () => {
          timers.delete(k);
          void refresh(device, backend);
        },
        Math.max(3000, 10000 - (Date.now() - (last.get(k) || 0))),
      ),
    );
  }
  function cacheLive(cacheKey, result) {
    let slot = liveSlots.get(cacheKey);
    const text = JSON.stringify(result.data);
    if (slot?.text === text) {
      slot.result = result;
      return;
    }
    if (!slot) {
      slot = { written: 0 };
      liveSlots.set(cacheKey, slot);
    }
    slot.text = text;
    slot.result = result;
    const urgent = result.data.pendingAction || result.data.thread.status.type !== 'active';
    const flush = () => {
      clearTimeout(slot.timer);
      slot.timer = null;
      try {
        store.put(cacheKey, slot.result);
        slot.written = Date.now();
      } catch (e) {
        console.error('EverySession live cache:', e.message);
      }
    };
    if (urgent || Date.now() - slot.written >= 30000) flush();
    else if (!slot.timer) slot.timer = setTimeout(flush, 30000 - (Date.now() - slot.written));
    // Bound memory independently of the durable LRU cache.
    if (liveSlots.size > 64) {
      const oldest = liveSlots.keys().next().value;
      clearTimeout(liveSlots.get(oldest).timer);
      liveSlots.delete(oldest);
    }
  }
  async function readFresh(device, backend, method, args, pending) {
    const cacheKey = JSON.stringify([device, backend, method, args]);
    try {
      if (method === 'live') flush(key(device, backend));
      let result;
      // A newer push or a short turn may have completed while a live RPC was
      // in flight. Retry once, without letting continuous writes starve reads.
      const completion = () =>
        method === 'live' ? store.completion?.(device, backend, args.session) : null;
      for (let attempt = 0; attempt < 2; attempt++) {
        const before = completion();
        pending.stale = false;
        result = await devices.rpc(device, backend, method, args);
        if (deleted.has(sessionKey(device, backend, args.session)))
          throw appError('sessionDeleted');
        if (method === 'live') flush(key(device, backend));
        if (before !== completion()) pending.stale = true;
        if (!pending.stale) break;
      }
      const data = method === 'live' ? projectLive(result) : result;
      const value = { data, syncedAt: Date.now() };
      if (method === 'live') {
        if (pending.stale) return { ...withState(value), cached: true };
        const row = {
          ...indexRow(data.thread),
          ...(data.pendingAction
            ? { attention: data.pendingAction.kind === 'input' ? 'input' : 'approval' }
            : {}),
        };
        refreshes.get(key(device, backend))?.overrides.set(row.id, row);
        const delta = store.saveSessions(device, backend, [row]);
        value.finishedAt = completion();
        publish(delta);
        cacheLive(cacheKey, value);
      } else {
        try {
          store.put(cacheKey, value);
        } catch {}
      }
      return { ...(method === 'live' ? withState(value) : value), cached: false };
    } catch (e) {
      if (e.code === 'sessionDeleted' || deleted.has(sessionKey(device, backend, args.session)))
        throw appError('sessionDeleted');
      const cached = pending.cached();
      if (cached)
        return {
          ...(method === 'live' ? withState(cached) : cached),
          cached: true,
          notice: e.message,
        };
      throw e;
    }
  }
  async function read(device, backend, method, args) {
    if (deleted.has(sessionKey(device, backend, args.session))) throw appError('sessionDeleted');
    const cacheKey = JSON.stringify([device, backend, method, args]);
    let pending = reads.get(cacheKey);
    if (!pending) {
      pending = {
        deferred: false,
        cached() {
          if (!Object.hasOwn(this, 'fallback'))
            this.fallback = liveSlots.get(cacheKey)?.result || store.get(cacheKey);
          return this.fallback;
        },
        liveKey: method === 'live' ? sessionKey(device, backend, args.session) : null,
      };
      pending.promise = readFresh(device, backend, method, args, pending)
        .then((value) => {
          if (pending.deferred && !value.cached)
            emit('read', { device, backend, method, args, value });
          return value;
        })
        .finally(() => reads.delete(cacheKey));
      reads.set(cacheKey, pending);
    }
    if (!['live', 'history'].includes(method)) return pending.promise;
    let timeout;
    try {
      const result = await Promise.race([
        pending.promise,
        new Promise((resolve) => {
          timeout = setTimeout(resolve, 1000);
        }),
      ]);
      if (result) return result;
      if (deleted.has(sessionKey(device, backend, args.session))) throw appError('sessionDeleted');
      const cached = pending.cached();
      if (!cached) return pending.promise;
      pending.deferred = true;
      return { ...(method === 'live' ? withState(cached) : cached), cached: true };
    } finally {
      clearTimeout(timeout);
    }
  }
  const timer = setInterval(() => {
    for (const [id, until] of deleted) if (Date.now() >= until) deleted.delete(id);
    for (const [d, p] of devices.peers)
      for (const b of p.info.backends) {
        if (Date.now() - (last.get(key(d, b.id)) || 0) >= 300000) void refresh(d, b.id);
      }
  }, 10000);
  timer.unref();
  return {
    refresh,
    schedule,
    read,
    push(device, backend, rows, removed = [], fromMonitor = false) {
      const k = key(device, backend);
      // Only existing idle rows can wait. Never collapse running -> idle,
      // an approval, an archive, a deletion, or the result of an explicit action.
      if (
        fromMonitor &&
        !removed.length &&
        rows.length &&
        rows.every((row) => store.canBatchSession(device, backend, row))
      ) {
        let batch = batches.get(k);
        if (!batch) {
          const timer = setTimeout(() => flush(k), 25);
          batch = { device, backend, rows: new Map(), timer };
          batches.set(k, batch);
        }
        for (const row of rows) batch.rows.set(row.id, row);
        if (batch.rows.size >= 100) flush(k);
        return;
      }
      flush(k);
      applyPush(device, backend, rows, removed);
    },
    refreshStale(age = 15000) {
      for (const [d, p] of devices.peers)
        for (const b of p.info.backends)
          if (Date.now() - (last.get(key(d, b.id)) || 0) > age) void refresh(d, b.id);
    },
    close() {
      clearInterval(timer);
      for (const k of batches.keys()) flush(k);
      for (const t of timers.values()) clearTimeout(t);
      for (const s of liveSlots.values()) clearTimeout(s.timer);
    },
  };
}
