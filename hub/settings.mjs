import { appError } from '../shared/errors.mjs';
import { defaults, resolveBackendSettings, validateSetting } from '../shared/settings-policy.mjs';

export function hubSettings(store, getDevices, emit) {
  const read = () => store.getSettings();
  const uploadMiB = () => read().global.uploadMiB ?? defaults.uploadMiB;

  function sync(id) {
    const devices = getDevices();
    const peer = devices.peers.get(id);
    if (!peer?.info.settings) return;
    const { revision, global, device, backend } = read();
    if (peer.settingsRevision === revision || peer.settingsSending === revision) return;
    peer.settingsSending = revision;
    void devices
      .rpc(id, null, 'settings/apply', {
        revision,
        global,
        device: device[id] || {},
        backends: backend[id] || {},
      })
      .then((ack) => {
        if (getDevices().peers.get(id) === peer && ack.revision === revision) {
          peer.settingsRevision = Math.max(peer.settingsRevision ?? -1, revision);
          emit('settings', {});
        }
      })
      .catch(() => {
        // Reconnect and the heartbeat retry the current snapshot.
      })
      .finally(() => {
        if (peer.settingsSending === revision) peer.settingsSending = undefined;
      });
  }

  function snapshot() {
    const saved = read();
    const devices = getDevices();
    return {
      ...saved,
      uploadMiB: saved.global.uploadMiB ?? defaults.uploadMiB,
      devices: devices.status().map((device) => ({
        ...device,
        settingsState: !device.settings
          ? 'upgrade'
          : devices.peers.get(device.id)?.settingsRevision === saved.revision
            ? 'synced'
            : 'pending',
        trashDays: saved.device[device.id]?.trashDays ?? defaults.trashDays,
        backends: device.backends.map((backend) => {
          const resolved = resolveBackendSettings(backend, {
            global: saved.global,
            device: saved.device[device.id],
            backend: saved.backend[device.id]?.[backend.id],
          });
          return {
            ...backend,
            ...resolved,
            executionMode: resolved.values.execution ?? backend.executionMode,
          };
        }),
      })),
    };
  }

  function save({ device, backend, key, value, confirm }) {
    if (backend !== undefined && !device) throw appError('backendUnknown');
    const scope = backend ? 'backend' : device ? 'device' : 'global';
    validateSetting(scope, key, value);
    if (scope !== 'global') {
      const info = getDevices()
        .status()
        .find((d) => d.id === device);
      if (!info) throw appError('deviceUnknown');
      if (scope === 'backend') {
        const entry = info.backends.find((b) => b.id === backend);
        if (!entry) throw appError('backendUnknown');
        if (value !== null && !entry.settingsOptions?.includes(key))
          throw appError('globalSettingUnsupported');
        if (key === 'serviceTier' && value === 'flex' && entry.backend !== 'codex')
          throw appError('globalSettingUnsupported');
        if (key === 'execution' && value !== null && !entry.executionOptions.includes(value))
          throw appError('executionNotAllowed', { mode: value });
      }
    }
    if (key === 'execution' && value === 'yolo' && confirm !== true)
      throw appError('globalSettingConfirmation');
    store.setSetting(device || '', backend || '', key, value);
    for (const id of getDevices().peers.keys()) sync(id);
    emit('settings', {});
    return snapshot();
  }
  return { sync, snapshot, uploadMiB, save };
}
