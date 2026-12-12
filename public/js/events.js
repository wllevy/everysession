import {
  getState,
  setState,
  syncAll,
  syncStatus,
  syncTasks,
  mergeIndex,
  mergeTask,
  loadLive,
  receiveRead,
  markViewed,
  guard,
} from './store.js';
import { targetKey } from './router.js';
import { trailingThrottle } from './rate-limit.js';
import { stateOf, isActive } from './session-state.js';
import { decisionChanged } from './inbox.js';
let source,
  poll,
  liveUpdates,
  lastEvent = 0,
  reconnect;
export async function connectEvents() {
  disconnectEvents();
  source = new EventSource('/api/events');
  liveUpdates = trailingThrottle((route) => {
    if (!document.hidden && targetKey(route) === targetKey(getState().route))
      return loadLive(route);
  }, 1500);
  source.addEventListener(
    'ready',
    guard(async () => {
      lastEvent = Date.now();
      setState({ connected: true });
      await syncAll();
    }),
  );
  source.addEventListener('devices', guard(syncStatus));
  source.addEventListener('settings', guard(syncStatus));
  source.addEventListener(
    'index',
    guard(async (e) => {
      await mergeIndex(JSON.parse(e.data));
      const s = getState(),
        row = s.rows.find((r) => targetKey(r) === targetKey(s.route)),
        view = s.views[targetKey(s.route)],
        live = view?.live;
      if (!s.route.session || document.hidden || !row) return;
      if (
        !live ||
        decisionChanged(row, live) ||
        row.updatedAt !== live.thread.updatedAt ||
        stateOf(row) !== stateOf(live.thread) ||
        (row.unread && row.finishedAt !== view.finishedAt)
      )
        liveUpdates(s.route);
    }),
  );
  source.addEventListener('task', (e) => mergeTask(JSON.parse(e.data)));
  source.addEventListener(
    'read',
    guard(async (e) => {
      const message = JSON.parse(e.data);
      receiveRead(message);
      if (message.method === 'live')
        await markViewed({ ...message, session: message.args.session });
    }),
  );
  const change = (e) => {
    const event = JSON.parse(e.data),
      route = getState().route;
    if (
      !route.session ||
      route.device !== event.device ||
      route.backend !== event.backend ||
      (event.session && event.session !== route.session)
    )
      return;
    lastEvent = Date.now();
    liveUpdates(route);
  };
  source.addEventListener('session', change);
  source.addEventListener('backend', change);
  source.onerror = () => {
    setState({ connected: false });
    clearTimeout(reconnect);
    reconnect = setTimeout(() => {
      void syncTasks().catch(() => {});
    }, 3000);
  };
  poll = setInterval(() => {
    const s = getState(),
      live = s.views[targetKey(s.route)]?.live;
    if (
      !document.hidden &&
      s.route.session &&
      live &&
      (live.thread.desktopOwned || isActive(stateOf({ ...live.thread, turns: live.turns }))) &&
      Date.now() - lastEvent >= 10000
    )
      liveUpdates(s.route);
  }, 10000);
}
export function disconnectEvents() {
  source?.close();
  source = null;
  clearInterval(poll);
  liveUpdates?.cancel();
  clearTimeout(reconnect);
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && getState().auth) guard(syncAll)();
});
// Release the stream when the page is hidden for navigation or the back/forward
// cache, and resume it if the page is restored.
window.addEventListener('pagehide', () => disconnectEvents());
window.addEventListener('pageshow', (e) => {
  if (e.persisted && getState().auth) void connectEvents();
});
