import { groupSessions } from './format.js';
import { taskState, activeTask } from './task-state.js';
import { targetKey } from './router.js';

export const clearSessionFilters = { device: '', backends: [], archived: false };

export function sessionFilter(saved = {}) {
  const {
    device = '',
    backend,
    backends = backend ? [backend] : [],
    archived = false,
    query = '',
  } = saved;
  return { device, backends, archived, query };
}

export function sessionFilterTags(filter, devices, backends) {
  const tags = [];
  if (filter.device)
    tags.push({
      key: 'device',
      label: devices.find((device) => device.id === filter.device)?.name || filter.device,
      clear: { device: '' },
    });
  for (const id of filter.backends)
    tags.push({
      key: 'backend-' + id,
      label: backends.find((backend) => backend.id === id)?.name || id,
      clear: { backends: filter.backends.filter((backend) => backend !== id) },
    });
  if (filter.archived)
    tags.push({ key: 'archived', labelKey: 'archivedSessions', clear: { archived: false } });
  return tags;
}

// Derived views shared by the sidebar, overview and keyboard navigation, so the
// order a user sees is the order Alt+↑/↓ follows.
export function filterRows(rows, filter) {
  const query = filter.query.trim().toLowerCase();
  return rows.filter(
    (r) =>
      !!r.archived === !!filter.archived &&
      (!filter.device || r.device === filter.device) &&
      (!filter.backends?.length || filter.backends.includes(r.backend)) &&
      (!query || [r.title, r.preview, r.cwd, r.id].some((v) => v?.toLowerCase().includes(query))),
  );
}
export const sessionGroups = (s) =>
  groupSessions(filterRows(s.rows, s.filter), s.pins, s.tasks, s.listBy);
// Searching expands every group so matches are never hidden.
export const isCollapsed = (s, g) =>
  !s.filter.query.trim() &&
  (s.collapsed.includes(g.key) || (!!g.folded && !s.expanded?.includes(g.key)));
// Rows shown before Show more: a project shows its latest few, and the open
// session is always among them.
export const PAGE = 50;
export function shownRows(s, g) {
  const open = s.route ? g.rows.findIndex((r) => targetKey(r) === targetKey(s.route)) + 1 : 0;
  return Math.max(s.limits?.[g.key] || (g.project && !s.filter.query.trim() ? 5 : PAGE), open);
}
export function navigationOrder(s) {
  return sessionGroups(s)
    .filter((g) => !isCollapsed(s, g))
    .flatMap((g) => g.rows.slice(0, shownRows(s, g)));
}
const sameSession = (t, target) =>
  t.device === target.device && t.backend === target.backend && t.session === target.session;
export const sessionTasks = (tasks, target) => tasks.filter((t) => sameSession(t, target));
// Web submissions waiting on the relay or device, or needing a decision.
export const pendingTasks = (tasks, target) =>
  sessionTasks(tasks, target).filter(
    (t) => activeTask(t) && !['started', 'sending'].includes(taskState(t).code),
  );
export function backendOptions(devices) {
  const seen = new Map();
  for (const d of devices) for (const b of d.backends) if (!seen.has(b.id)) seen.set(b.id, b.name);
  return [...seen].map(([id, name]) => ({ id, name: name || id }));
}
