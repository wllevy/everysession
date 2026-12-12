import { t, errorText } from './i18n/index.js';
import { useEffect, useState, useRef } from '../vendor/preact-htm.mjs';
import { api } from './api.js';
import { parseRoute, routeTo, targetKey } from './router.js';
import { prependHistory, keepAgedTurns } from './timeline.js';
import { reviewItems, remainingReview, decisionChanged } from './inbox.js';
import { taskState, activeTask } from './task-state.js';
import { sessionFilter, selectedAgentKinds } from './selectors.js';
import { agentOptions } from './agents.js';
import { readSidebarPreferences, writeSidebarPreferences } from './sidebar-preferences.js';
export function saved(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem('everysession.' + key)) ?? fallback;
  } catch {
    return fallback;
  }
}
export function persist(key, value) {
  try {
    localStorage.setItem('everysession.' + key, JSON.stringify(value));
  } catch {}
}
// The index and the hub time it was synced at are stored together, so a delta
// request never skips changes the cached rows have not seen.
const cachedIndex = saved('sessions-index-v2', null);
let indexSince = cachedIndex?.since || 0,
  tasksSince = 0;
let state = {
  auth: null,
  connected: null,
  devices: [],
  storage: {},
  pins: [],
  rows: cachedIndex?.rows || [],
  synced: false,
  tasks: [],
  review: null,
  responding: {},
  route: parseRoute(location.hash, location.pathname),
  views: {},
  toasts: [],
  newSession: false,
  devicePopup: false,
  menu: null,
  fileMenu: null,
  limits: {},
  filter: sessionFilter(saved('session-filter', {})),
  collapsed: saved('collapsed-groups', ['older']),
  expanded: saved('expanded-groups', []),
  listBy: saved('list-by', 'time'),
  sidebarWidth: saved('sidebar-width', null),
  theme: saved('theme', 'auto'),
  browserSettings: saved('browser-settings', {}),
  sidebarPreferences: readSidebarPreferences(globalThis.localStorage),
  uploadMiB: 20,
};
export const browserDefaults = { imagePreview: true, confirmStop: true, contextWarning: 80 };
export function setBrowserSettings(patch) {
  const browserSettings = { ...state.browserSettings, ...patch };
  persist('browser-settings', browserSettings);
  setState({ browserSettings });
}
export const browserPreference = (s, key) => s.browserSettings[key] ?? browserDefaults[key];
const listeners = new Set();
export const getState = () => state;
export function setState(patch) {
  state = { ...state, ...patch };
  for (const fn of listeners) fn(state);
}
export function setFilter(patch) {
  const filter = { ...state.filter, ...patch };
  if (patch.device !== undefined && patch.backends === undefined && state.devices.length) {
    const selected = selectedAgentKinds(
      state.filter.backends,
      agentOptions(state.devices, state.filter.device),
    );
    filter.backends = selectedAgentKinds(selected, agentOptions(state.devices, patch.device));
  }
  persist('session-filter', filter);
  setState({ filter });
}
export function setSidebarPreferences(value) {
  const next = typeof value === 'function' ? value(state.sidebarPreferences) : value;
  setState({ sidebarPreferences: writeSidebarPreferences(globalThis.localStorage, next) });
}
// Groups that start folded (old projects) remember being opened instead.
export function toggleGroup(group, open) {
  const collapsed = state.collapsed.filter((k) => k !== group.key),
    expanded = state.expanded.filter((k) => k !== group.key);
  if (!open) collapsed.push(group.key);
  else if (group.folded) expanded.push(group.key);
  persist('collapsed-groups', collapsed);
  persist('expanded-groups', expanded);
  setState({ collapsed, expanded });
}
export function setListBy(listBy) {
  persist('list-by', listBy);
  setState({ listBy });
}
export function setSidebarWidth(sidebarWidth) {
  persist('sidebar-width', sidebarWidth);
  setState({ sidebarWidth });
}
export const openNewSession = (options = {}) => setState({ newSession: options, menu: null });
const identity = (s) => s;
export function shallowEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((k) => Object.hasOwn(b, k) && Object.is(a[k], b[k]))
  );
}
export function useStore(selector = identity, equal = shallowEqual) {
  const select = useRef(selector),
    compare = useRef(equal),
    value = useRef(selector(state));
  select.current = selector;
  compare.current = equal;
  const next = selector(state);
  if (!equal(value.current, next)) value.current = next;
  const [, render] = useState(0);
  useEffect(() => {
    const update = () => {
      const next = select.current(state);
      if (!compare.current(value.current, next)) {
        value.current = next;
        render((n) => n + 1);
      }
    };
    listeners.add(update);
    update();
    return () => listeners.delete(update);
  }, []);
  return value.current;
}
export function toast(text, error = false) {
  const id = crypto.randomUUID();
  setState({ toasts: [...state.toasts, { id, text, error }] });
  setTimeout(() => dismiss(id), error ? 8000 : 4000);
}
export function dismiss(id) {
  setState({ toasts: state.toasts.filter((t) => t.id !== id) });
}
export function guard(fn) {
  return (...args) => {
    try {
      return Promise.resolve(fn(...args)).catch((e) => toast(e.message, true));
    } catch (e) {
      toast(e.message, true);
    }
  };
}
export const currentView = () => state.views[targetKey(state.route)] || {};
function viewPatch(target, patch) {
  const key = targetKey(target);
  setState({ views: { ...state.views, [key]: { ...state.views[key], ...patch } } });
}
let indexTimer,
  lastIndexSave = 0,
  indexDirty = false;
function flushIndex() {
  clearTimeout(indexTimer);
  indexTimer = null;
  if (indexDirty) {
    persist('sessions-index-v2', { rows: state.rows, since: indexSince });
    indexDirty = false;
    lastIndexSave = Date.now();
  }
}
function saveIndex() {
  indexDirty = true;
  if (Date.now() - lastIndexSave >= 2000) flushIndex();
  else if (!indexTimer) indexTimer = setTimeout(flushIndex, 2000 - (Date.now() - lastIndexSave));
}
window.addEventListener('pagehide', flushIndex);
let indexFlight;
function applyIndex(rows, removed = []) {
  const merged = new Map(state.rows.map((r) => [targetKey(r), r]));
  for (const r of rows) merged.set(targetKey(r), r);
  for (const r of removed) merged.delete(targetKey(r));
  return [...merged.values()];
}
export function mergeIndex(delta) {
  if (delta.reload) return syncIndex(true);
  if (!delta.rows?.length && !delta.removed?.length) return;
  if (indexFlight) {
    for (const row of delta.rows || []) indexFlight.changes.set(targetKey(row), row);
    for (const row of delta.removed || []) indexFlight.changes.set(targetKey(row), null);
  }
  setState({ rows: applyIndex(delta.rows || [], delta.removed) });
  saveIndex();
}
export async function syncStatus() {
  const { devices, storage, pins, version, uploadMiB } = await api('status');
  setState({ devices, storage, pins, version, uploadMiB: uploadMiB ?? 20, auth: true });
}
export async function syncIndex(full = false) {
  const flight = { full: full || indexFlight?.full, changes: new Map() };
  indexFlight = flight;
  try {
    const r = await api('sessions' + (indexSince && !flight.full ? '?since=' + indexSince : ''));
    if (indexFlight !== flight) return;
    const rows = r.delta ? applyIndex(r.rows, r.removed) : r.rows;
    // Pushes received during this HTTP request take precedence over its snapshot.
    const merged = new Map(rows.map((row) => [targetKey(row), row]));
    for (const [key, row] of flight.changes) {
      if (row) merged.set(key, row);
      else merged.delete(key);
    }
    indexSince = r.serverTime;
    setState({ rows: [...merged.values()], synced: true });
    saveIndex();
  } finally {
    if (indexFlight === flight) indexFlight = null;
  }
}
let taskRevision = 0,
  taskRequest = 0;
const taskVersions = new Map();
function taskSnapshot(rows) {
  const all = [...rows].sort((a, b) => b.updated - a.updated);
  const keep = [...all.filter(activeTask), ...all.filter((t) => !activeTask(t)).slice(0, 200)].sort(
    (a, b) => b.created - a.created,
  );
  const ids = new Set(keep.map((t) => t.id));
  for (const id of taskVersions.keys()) if (!ids.has(id)) taskVersions.delete(id);
  return keep;
}
export function mergeTask(task) {
  taskVersions.set(task.id, ++taskRevision);
  const rows = new Map(state.tasks.map((t) => [t.id, t]));
  rows.set(task.id, task);
  setState({ tasks: taskSnapshot(rows.values()) });
}
export async function syncTasks() {
  const request = ++taskRequest,
    revision = taskRevision,
    since = tasksSince,
    r = await api('tasks' + (since ? '?since=' + since : ''));
  if (request !== taskRequest) return;
  const rows = new Map(since && !r.reset ? state.tasks.map((t) => [t.id, t]) : []);
  for (const t of r.rows) rows.set(t.id, t);
  // Task events that arrived while the request was in flight are newer.
  for (const t of state.tasks) if ((taskVersions.get(t.id) || 0) > revision) rows.set(t.id, t);
  tasksSince = r.serverTime;
  setState({ tasks: taskSnapshot(rows.values()) });
}
export async function syncAll() {
  await syncStatus();
  await Promise.all([syncIndex(), syncTasks()]);
  if (state.route.session)
    await Promise.all([
      loadLive(state.route),
      ...(state.views[targetKey(state.route)]?.history ? [] : [loadHistory(state.route)]),
    ]);
}
const loading = new Map();
// A slow device read can finish over SSE after the cached HTTP response.
// Older responses must not overwrite that newer result or another history page.
export function receiveRead({ device, backend, method, args, value }) {
  const target = { device, backend, session: args.session },
    previous = state.views[targetKey(target)] || {};
  if (method === 'live') {
    if ((previous.syncedAt || 0) > value.syncedAt) return;
    if (previous.live && JSON.stringify(previous.live.turns) === JSON.stringify(value.data.turns))
      value.data.turns = previous.live.turns;
    const { history, gap } = keepAgedTurns(
      previous.history,
      previous.live?.turns,
      value.data.turns,
    );
    viewPatch(target, {
      live: value.data,
      ...(history !== previous.history ? { history } : {}),
      cached: value.cached,
      finishedAt: value.finishedAt,
      syncedAt: value.syncedAt,
      error: null,
    });
    // Turns came and went between two reads: the history page is reread.
    if (gap && previous.history && !previous.historyLoading) void loadHistory(target);
  } else if (method === 'history') {
    if (
      previous.historyRequest !== JSON.stringify(args) ||
      (previous.historySyncedAt || 0) > value.syncedAt
    )
      return;
    viewPatch(target, {
      history: args.cursor ? prependHistory(previous.history, value.data.turns) : value.data.turns,
      cursor: value.data.nextCursor,
      historySyncedAt: value.syncedAt,
      historyLoading: false,
    });
  }
}
export async function loadLive(target, force = false) {
  const key = targetKey(target);
  if (loading.has(key)) return loading.get(key);
  const p = (async () => {
    try {
      const r = await api('read', {
        device: target.device,
        backend: target.backend,
        method: 'live',
        args: { session: target.session },
      });
      receiveRead({ ...target, method: 'live', args: { session: target.session }, value: r });
      await markViewed(target);
    } catch (e) {
      viewPatch(target, { error: e.message });
      if (force) toast(e.message, true);
    }
  })().finally(() => loading.delete(key));
  loading.set(key, p);
  return p;
}
// A finished turn counts as seen once its session is on screen.
export async function markViewed(target) {
  const key = targetKey(target),
    row = state.rows.find((r) => targetKey(r) === key);
  const view = state.views[key];
  if (
    !document.hidden &&
    targetKey(state.route) === key &&
    row?.unread &&
    !view?.cached &&
    !view?.error &&
    view?.live?.thread?.state === 'idle' &&
    row.finishedAt != null &&
    view.finishedAt === row.finishedAt
  )
    await api('viewed', {
      device: target.device,
      backend: target.backend,
      session: target.session,
      finishedAt: view.finishedAt,
    });
}
export async function markAllViewed() {
  await api('viewed', { all: true });
}
export async function loadHistory(target, more = false) {
  const v = state.views[targetKey(target)] || {};
  if (v.historyLoading || (more && !v.cursor)) return;
  const args = { session: target.session, limit: 10, ...(more ? { cursor: v.cursor } : {}) };
  viewPatch(target, {
    historyLoading: true,
    historyRequest: JSON.stringify(args),
    historySyncedAt: 0,
  });
  try {
    const r = await api('read', {
      device: target.device,
      backend: target.backend,
      method: 'history',
      args,
    });
    receiveRead({ ...target, method: 'history', args, value: r });
  } catch (e) {
    viewPatch(target, { historyLoading: false });
    toast(e.message, true);
  }
}
async function verifyLive(target) {
  viewPatch(target, { checking: true });
  try {
    await loadLive(target);
  } finally {
    viewPatch(target, { checking: false });
  }
}
export async function openSession(target) {
  await Promise.all([verifyLive(target), loadHistory(target)]);
}
export function startReview() {
  const [current, ...rest] = reviewItems(state);
  if (!current) return;
  setState({ review: { origin: routeTo(state.route), current, rest } });
  location.hash = routeTo(current.target);
}
export function advanceReview() {
  if (!state.review) return;
  const [current, ...rest] = remainingReview(state);
  const origin = state.review.origin;
  setState({ review: current ? { origin, current, rest } : null });
  location.replace(current ? routeTo(current.target) : origin);
}

export async function respond(target, pending, answer, id) {
  const key = targetKey(target);
  if (state.responding[key]) throw Error(t('stillProcessingCheckTheQueue'));
  const review = state.review,
    view = state.views[key],
    row = state.rows.find((r) => targetKey(r) === key);
  if (
    pending.id == null ||
    pending.id !== view?.live?.pendingAction?.id ||
    view.checking ||
    view.cached ||
    view.error ||
    decisionChanged(row, view.live)
  )
    throw Error(t('verifySession'));
  setState({ responding: { ...state.responding, [key]: true } });
  try {
    await action(target, 'respond', { actionId: pending.id, answer }, id);
    if (
      review &&
      state.review === review &&
      targetKey(state.route) === key &&
      !state.route.panel &&
      targetKey(review.current.target) === key &&
      review.current.id === String(pending.id)
    )
      advanceReview();
  } finally {
    const responding = { ...state.responding };
    delete responding[key];
    setState({ responding });
  }
}
export async function action(
  target,
  method,
  args = {},
  id = crypto.randomUUID(),
  { quiet = false } = {},
) {
  await api('action', {
    id,
    device: target.device,
    backend: target.backend,
    session: target.session,
    method,
    args,
  });
  if (method === 'send') {
    if (!quiet) toast(t('submittedTrackProgressInTheQueue'));
    return { id };
  }
  // SSE may arrive before the POST response; always consult the store first.
  const result = await new Promise((resolve, reject) => {
    let timer;
    const check = () => {
      const t = state.tasks.find((t) => t.id === id);
      if (!t) return;
      if (t.hubState === 'done' && !['error', 'uncertain', 'cancelled'].includes(t.deviceState)) {
        cleanup();
        resolve(t);
      } else if (
        ['error', 'uncertain', 'removed'].includes(t.hubState) ||
        ['error', 'uncertain', 'cancelled'].includes(t.deviceState)
      ) {
        cleanup();
        reject(Error(errorText(t) || taskState(t).label));
      }
    };
    const cleanup = () => {
      clearTimeout(timer);
      listeners.delete(check);
    };
    timer = setTimeout(() => {
      cleanup();
      reject(Error(t('stillProcessingCheckTheQueue')));
    }, 60000);
    listeners.add(check);
    check();
  });
  if (!quiet) toast(t('actionCompleted'));
  if (method === 'delete') {
    const views = { ...state.views };
    delete views[targetKey(target)];
    setState({ views });
    if (targetKey(state.route) === targetKey(target)) location.hash = '#/';
  } else if (method === 'respond') void verifyLive(target);
  else if (target.session) void loadLive(target);
  void guard(syncIndex)();
  return result;
}
export async function togglePin(target) {
  const key = targetKey(target),
    pins = state.pins.some((p) => targetKey(p) === key)
      ? state.pins.filter((p) => targetKey(p) !== key)
      : [
          ...state.pins,
          { device: target.device, backend: target.backend, session: target.session },
        ];
  await api('prefs', { key: 'pins', value: pins });
  setState({ pins });
}
export function changeTheme(theme) {
  persist('theme', theme);
  window.applyTheme(theme);
  setState({ theme });
}
window.addEventListener('logged-out', () => setState({ auth: false }));
// At most one history entry holds an open panel: opening pushes it, switching
// panels replaces it and closing goes back, so the back button closes panels.
let panelPushed = false;
export function showPanel(target, panel) {
  if (state.route.panel && panel) location.replace(routeTo(target, panel));
  else if (panel) location.hash = routeTo(target, panel);
  else closePanel();
}
export function closePanel() {
  if (!state.route.panel) return;
  if (panelPushed) history.back();
  else location.replace(routeTo(state.route));
}
window.addEventListener('hashchange', () => {
  const route = parseRoute(location.hash, location.pathname),
    changed = targetKey(route) !== targetKey(state.route);
  if (!route.panel || changed) panelPushed = false;
  else if (!state.route.panel) panelPushed = true;
  const review =
    state.review && targetKey(state.review.current.target) === targetKey(route)
      ? state.review
      : null;
  setState({ route, menu: null, review });
  if (route.session && changed) void openSession(route);
});
