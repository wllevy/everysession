export const settingSections = [
  'general',
  'sidebar',
  'devices',
  'models',
  'files',
  'security',
  'about',
];
export const settingsUrl = (section, device) =>
  '/settings' + (section ? '/' + section : '') + (device ? '/' + encodeURIComponent(device) : '');

export function parseRoute(hash, pathname = '/') {
  try {
    const settings = /^\/settings(?:\/([^/]+))?(?:\/([^/]+))?\/?$/.exec(pathname);
    if (settings) {
      const section = settingSections.includes(settings[1]) ? settings[1] : 'index';
      return {
        settings: section,
        ...(section === 'devices' &&
          settings[2] && { settingsDevice: decodeURIComponent(settings[2]) }),
      };
    }
    const [path, query = ''] = (hash || '#/').replace(/^#/, '').split('?');
    if (path === '/inbox') return { inbox: true };
    const parts = path.split('/');
    if (parts[1] !== 's' || parts.length !== 5) return {};
    const [device, backend, session] = parts.slice(2).map(decodeURIComponent);
    const params = new URLSearchParams(query),
      panel = params.get('panel');
    return {
      device,
      backend,
      session,
      ...(params.get('from') === 'inbox' && { fromInbox: true }),
      ...(['files', 'queue', 'settings', 'quota', 'info'].includes(panel) ? { panel } : {}),
    };
  } catch {
    return {};
  }
}
export function routeTo(t, panel) {
  if (t?.inbox) return '#/inbox';
  const params = new URLSearchParams();
  if (panel) params.set('panel', panel);
  if (t?.fromInbox) params.set('from', 'inbox');
  return t?.session
    ? '#/s/' +
        [t.device, t.backend, t.session].map(encodeURIComponent).join('/') +
        (params.size ? '?' + params : '')
    : '#/';
}
export const targetKey = (t) => JSON.stringify([t.device, t.backend, t.session || t.id]);
