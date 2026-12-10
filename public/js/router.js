export function parseRoute(hash) {
  try {
    const [path, query = ''] = (hash || '#/').replace(/^#/, '').split('?');
    const parts = path.split('/');
    if (parts[1] !== 's' || parts.length !== 5) return {};
    const [device, backend, session] = parts.slice(2).map(decodeURIComponent);
    const panel = new URLSearchParams(query).get('panel');
    return {
      device,
      backend,
      session,
      ...(['files', 'queue', 'settings', 'quota', 'info'].includes(panel) ? { panel } : {}),
    };
  } catch {
    return {};
  }
}
export function routeTo(t, panel) {
  return t?.session
    ? '#/s/' +
        [t.device, t.backend, t.session].map(encodeURIComponent).join('/') +
        (panel ? '?panel=' + panel : '')
    : '#/';
}
export const targetKey = (t) => JSON.stringify([t.device, t.backend, t.session || t.id]);
