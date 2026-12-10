import { appError, errorPayload } from '../shared/errors.mjs';
const providers = ['codex', 'antigravity', 'claude'];
const maxAge = 5 * 60_000;
const retryAfter = 30_000;

export function createQuotas(devices, config) {
  const source = config.quotaDevice;
  const deviceName = config.devices[source]?.name;
  const entries = new Map();
  function scope(device) {
    const claudeSource =
      typeof device === 'string' && Object.hasOwn(config.devices, device) ? device : source;
    return providers.flatMap((id) => {
      const from = id === 'claude' ? claudeSource : source;
      if (!from || !Object.hasOwn(config.devices, from)) return [];
      const key = JSON.stringify([id, from]);
      if (!entries.has(key)) entries.set(key, {});
      return [{ id, from, entry: entries.get(key) }];
    });
  }
  const fresh = (entry) => {
    const { checkedAt, error } = entry;
    return Date.now() - checkedAt < (error ? retryAfter : maxAge);
  };

  function refresh({ id, from, entry }, force) {
    if (entry.pending) return entry.pending;
    if (!force && fresh(entry)) return;
    entry.pending = (async () => {
      try {
        const info = devices.peers.get(from)?.info;
        if (!info) throw appError('quotaDeviceOffline');
        const backend = info.backends.find(
          (item) => item.backend === id && item.methods?.includes('quota'),
        );
        if (!backend) throw appError('quotaSubscriptionUnsupported');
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
      providers: visible.map(({ id, from, entry }) => {
        const { data, updatedAt, error } = entry;
        return {
          id,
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
