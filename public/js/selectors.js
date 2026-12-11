import { groupSessions } from './format.js';
import { taskState, activeTask } from './task-state.js';
import { targetKey } from './router.js';
import { agentKind, agentOptions } from './agents.js';
import { needsYou, stateOf } from './session-state.js';

export const clearPanelFilters = { archived: false };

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

export function sessionFilterTags(filter) {
  return filter.archived
    ? [{ key: 'archived', labelKey: 'archivedSessions', clear: clearPanelFilters }]
    : [];
}

// Browser preferences saved by the old sidebar contain individual backend IDs.
export function selectedAgentKinds(backends, options) {
  const kinds = new Set(options.map((agent) => agent.kind));
  return options
    .filter(
      (agent) =>
        backends.includes(agent.kind) ||
        agent.ids.some((id) => !kinds.has(id) && backends.includes(id)),
    )
    .map((agent) => agent.kind);
}

export function deviceActivity(devices, rows) {
  const activity = new Map(
    devices.map((d) => [d.id, { ...d, attentionCount: 0, lastActivity: 0 }]),
  );
  for (const row of rows) {
    const device = activity.get(row.device);
    if (!device) continue;
    const updated = row.updatedAt || 0;
    device.lastActivity = Math.max(device.lastActivity, updated < 1e12 ? updated * 1000 : updated);
    if (!row.archived && needsYou(stateOf(row))) device.attentionCount++;
  }
  return [...activity.values()].sort(
    (a, b) =>
      b.lastActivity - a.lastActivity ||
      (!a.lastActivity ? (b.lastSeen || 0) - (a.lastSeen || 0) : 0),
  );
}

// Derived views shared by the sidebar, overview and keyboard navigation, so the
// order a user sees is the order Alt+↑/↓ follows.
export function filterRows(rows, filter, devices = []) {
  const query = filter.query.trim().toLowerCase();
  const byDevice = new Map(
    devices.map((d) => [d.id, new Map(d.backends.map((b) => [b.id, agentKind(b)]))]),
  );
  const selected = selectedAgentKinds(filter.backends || [], agentOptions(devices, filter.device));
  // Until discovery completes, the index can still be used with saved IDs.
  const kinds = selected.length || devices.length ? selected : filter.backends || [];
  return rows.filter(
    (r) =>
      !!r.archived === !!filter.archived &&
      (!filter.device || r.device === filter.device) &&
      (!kinds.length || kinds.includes(byDevice.get(r.device)?.get(r.backend) || r.backend)) &&
      (!query || [r.title, r.preview, r.cwd, r.id].some((v) => v?.toLowerCase().includes(query))),
  );
}
export const sessionGroups = (s) =>
  groupSessions(filterRows(s.rows, s.filter, s.devices), s.pins, s.tasks, s.listBy);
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
