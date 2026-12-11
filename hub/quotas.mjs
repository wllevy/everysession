import { appError, errorPayload } from '../shared/errors.mjs';
import { agentKind, agentName, agentSupports } from '../public/js/agents.js';
const maxAge = 5 * 60_000;
const retryAfter = 30_000;

export function createQuotas(devices, config) {
  const source = config.quotaDevice;
  const deviceName = config.devices[source]?.name;
  const entries = new Map();
  function scope(device) {
    const selected =
      typeof device === 'string' && Object.hasOwn(config.devices, device) ? device : source;
    const saved = devices.status?.() || [];
    const available = (from) =>
      (
        devices.peers.get(from)?.info.backends ||
        saved.find((d) => d.id === from)?.backends ||
        []
      ).filter((b) => b.methods?.includes('quota'));
    const options = new Map();
    for (const backend of available(source)) {
      const id = agentKind(backend);
      if (!agentSupports(backend, 'quotaPerDevice') && !options.has(id))
        options.set(id, { id, from: source, backend });
    }
    for (const backend of available(selected)) {
      const id = agentKind(backend);
      if (!options.has(id)) options.set(id, { id, from: selected, backend });
    }
    return [...options.values()].map((target) => {
      const key = JSON.stringify([target.from, target.backend.id]);
      if (!entries.has(key)) entries.set(key, {});
      return { ...target, entry: entries.get(key) };
    });
  }
  const fresh = (entry) => {
    const { checkedAt, error } = entry;
    return Date.now() - checkedAt < (error ? retryAfter : maxAge);
  };

  function refresh({ from, backend, entry }, force) {
    if (entry.pending) return entry.pending;
    if (!force && fresh(entry)) return;
    entry.pending = (async () => {
      try {
        const info = devices.peers.get(from)?.info;
        if (!info) throw appError('quotaDeviceOffline');
        entry.data = await devices.rpc(from, backend.id, 'quota');
        entry.updatedAt = Date.now();
        entry.error = null;
      } catch (error) {
        entry.error = errorPayload(error);
      }
      entry.checkedAt = Date.now();
    })().finally(() => delete entry.pending);
    return entry.pending;
  }

  function current(device) {
    const visible = scope(device);
    return {
      source: deviceName || null,
      needsRefresh: visible.some(({ entry }) => !fresh(entry)),
      providers: visible.map(({ id, from, backend, entry }) => {
        const { data, updatedAt, error } = entry;
        return {
          id,
          name: agentName(backend),
          source: config.devices[from].name,
          data,
          updatedAt,
          ...(error || { error: null }),
        };
      }),
    };
  }

  return {
    current,
    async refresh(force, device) {
      await Promise.all(scope(device).map((item) => refresh(item, force)));
      return current(device);
    },
  };
}
