import { t } from './i18n/index.js';
import { html, render, useEffect } from '../vendor/preact-htm.mjs';
import { useStore, getState, setState, syncStatus, closePanel } from './store.js';
import { connectEvents, disconnectEvents } from './events.js';
import { navigationOrder } from './selectors.js';
import { Sidebar } from './ui/Sidebar.js';
import { Login, Toasts, DevicePopup, StatusNotices } from './ui/Chrome.js';
import { Inbox } from './ui/Inbox.js';
import { Session } from './ui/Session.js';
import { Panel } from './ui/Panel.js';
import { NewSession } from './ui/NewSession.js';
import { SettingsPage } from './ui/SettingsPage.js';
import { FilePopover } from './ui/FileActions.js';
import { routeTo, targetKey } from './router.js';
function App() {
  const s = useStore((s) => ({
    auth: s.auth,
    language: s.language,
    route: s.route,
    newSession: s.newSession,
    devicePopup: s.devicePopup,
  }));
  useEffect(() => {
    void syncStatus()
      .then(() => connectEvents())
      .catch(() => setState({ auth: false }));
    return disconnectEvents;
  }, []);
  useEffect(() => {
    if (s.auth === false) disconnectEvents();
  }, [s.auth]);
  if (s.auth === false) return html`<${Login} /><${Toasts} />`;
  if (s.auth === null) return html`<div class="loading-page">${t('connecting')}</div>`;
  if (s.route.settings)
    return html`<${SettingsPage} route=${s.route} /><${StatusNotices} /><${Toasts} />`;
  return html`<div
      class=${'app-shell ' +
      (s.route.session ? 'has-session' : s.route.inbox ? 'has-inbox' : 'is-overview') +
      (s.route.panel ? ' has-panel' : '')}
    >
      <${Sidebar} />
      <div class="workspace">
        ${s.route.session ? html`<${Session} key=${targetKey(s.route)} />` : html`<${Inbox} />`}
        ${s.route.session && s.route.panel && html`<${Panel} key=${s.route.panel} />`}
      </div>
    </div>
    ${s.newSession && html`<${NewSession} />`}${s.devicePopup && html`<${DevicePopup} />`}
    <${FilePopover} />
    <${StatusNotices} /><${Toasts} />`;
}
const narrow = matchMedia('(max-width: 699px)');
window.addEventListener('keydown', (e) => {
  const s = getState();
  if (!s.auth) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    if (narrow.matches) location.hash = '#/';
    setTimeout(() => document.getElementById('session-search')?.focus(), 0);
  }
  if (e.key === 'Escape') {
    if (document.getElementById('sidebar-filters')?.matches(':popover-open')) return;
    if (s.menu) setState({ menu: null });
    else if (s.newSession) setState({ newSession: false });
    else if (s.devicePopup) setState({ devicePopup: false });
    else if (s.route.panel) closePanel();
  }
  if (e.altKey && ['ArrowUp', 'ArrowDown'].includes(e.key)) {
    e.preventDefault();
    const rows = navigationOrder(s),
      i = rows.findIndex((r) => targetKey(r) === targetKey(s.route)),
      next = rows[i < 0 ? 0 : i + (e.key === 'ArrowDown' ? 1 : -1)];
    if (next) location.hash = routeTo({ ...next, session: next.id });
  }
});
// Any click outside an open menu closes it; menus stop their own clicks.
document.addEventListener('click', () => {
  if (getState().menu) setState({ menu: null });
});
render(html`<${App} />`, document.getElementById('app'));
