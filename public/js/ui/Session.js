import { agentDetails, agentName, agentSupports } from '../agents.js';
import { manageSessions } from '../session-actions.js';
import { t, errorText } from '../i18n/index.js';
import { html } from '../../vendor/preact-htm.mjs';
import {
  useStore,
  guard,
  loadLive,
  syncStatus,
  syncIndex,
  togglePin,
  openNewSession,
  toast,
  showPanel,
  startReview,
  advanceReview,
} from '../store.js';
import { targetKey, routeTo } from '../router.js';
import { shortPath, listDate } from '../format.js';
import { pendingTasks, sessionTasks } from '../selectors.js';
import { stateOf, isActive, needsYou, stateLabel } from '../session-state.js';
import { reviewItems, remainingReview, decisionChanged } from '../inbox.js';
import { Icon, IconButton } from '../icons.js';
import { Menu, MenuItem, MenuSeparator } from './Menu.js';
import { Timeline } from './Timeline.js';
import { Composer } from './Composer.js';
import { TaskList } from './Tasks.js';
import { Pending } from './Pending.js';
export const panels = () => [
  ['files', 'folder', t('files')],
  ['queue', 'queue', t('queue')],
  ['settings', 'settings', t('settings')],
  ['quota', 'quota', t('quota')],
  ['info', 'info', t('info')],
];
function SessionMenu({
  target,
  pinned,
  pending,
  copySession,
  capability,
  archived,
  active,
  offline,
  readOnly,
}) {
  return html`<${Menu} id="session" label=${t('moreActions')} placement="down">
    ${panels().map(
      ([id, icon, title]) =>
        html`<${MenuItem}
          key=${id}
          className="mobile-only"
          icon=${icon}
          label=${title}
          detail=${id === 'queue' && pending ? pending : null}
          href=${routeTo(target, id)}
        />`,
    )}
    <${MenuSeparator} className="mobile-only" />
    <${MenuItem}
      icon="pin"
      label=${pinned ? t('unpinSession') : t('pinSession')}
      onClick=${guard(() => togglePin(target))}
    />
    <${MenuItem}
      icon="refresh"
      label=${t('refresh')}
      onClick=${guard(async () => {
        await loadLive(target, true);
        toast(t('refreshed'));
      })}
    />
    <${MenuItem}
      icon="plus"
      label=${t('newSessionInThisDirectory')}
      onClick=${() => openNewSession({ mode: 'same' })}
    />
    ${copySession &&
    html`<${MenuItem}
      icon="copy"
      label=${t('copyToANewSession')}
      onClick=${() => openNewSession({ restore: true })}
    />`}
    ${capability?.archive &&
    html`
      <${MenuSeparator} />
      <${MenuItem}
        label=${t(archived ? 'unarchiveSession' : 'archiveSession')}
        disabled=${offline || readOnly}
        onClick=${() => manageSessions(archived ? 'unarchive' : 'archive', [target])}
      />
      <${MenuItem}
        label=${t(capability.deleteSession ? 'deleteSession' : 'deleteUnsupported')}
        disabled=${offline || readOnly || active || !capability.deleteSession}
        onClick=${() => manageSessions('delete', [target])}
      />
    `}
  <//>`;
}
export function Session() {
  const s = useStore((s) => ({
      route: s.route,
      rows: s.rows,
      devices: s.devices,
      review: s.review,
      responding: !!s.responding[targetKey(s.route)],
      view: s.views[targetKey(s.route)],
      row: s.rows.find((r) => targetKey(r) === targetKey(s.route)),
      device: s.devices.find((d) => d.id === s.route.device),
      pins: s.pins,
      tasks: s.tasks,
    })),
    target = s.route,
    view = s.view || {},
    row = s.row,
    device = s.device;
  const capability = device?.backends.find((b) => b.id === target.backend),
    thread = view.live?.thread;
  const state = thread
    ? stateOf({ ...thread, turns: view.live.turns })
    : row
      ? stateOf(row)
      : 'idle';
  const pinned = s.pins.some((p) => targetKey(p) === targetKey(target)),
    pending = pendingTasks(s.tasks, target).length,
    offline = !device?.online,
    stale = offline || view.cached || view.error || decisionChanged(row, view.live),
    checking = view.checking || (!thread && !view.error && !offline),
    readOnly = thread?.readOnly || (!thread && row?.readOnly),
    unavailable = !offline && !capability,
    review = s.review && targetKey(s.review.current.target) === targetKey(target) ? s.review : null,
    remaining = review ? remainingReview(s).length : reviewItems(s).length,
    back = review?.origin || (target.fromInbox ? '#/inbox' : '#/'),
    hasDecision = needsYou(state) || !!view.live?.pendingAction;
  const cwd = thread?.cwd || row?.cwd;
  return html`<main class="session-main">
    <header class="session-header">
      <a
        class="icon-button mobile-only"
        href=${back}
        aria-label=${t(review ? 'returnToStart' : target.fromInbox ? 'inbox' : 'backToSessions')}
      >
        <${Icon} name="back" size=${20} />
      </a>
      <div class="session-heading">
        <h1>${thread?.name || row?.title || thread?.preview?.split('\n')[0] || t('session')}</h1>
        <div class="session-meta">
          ${state !== 'idle' &&
          html`<span class=${'state-badge ' + state}
            ><span class=${'state-dot ' + state}></span>${stateLabel(state)}</span
          >`}
          <span>${device?.name || target.device} · ${agentName(capability || target.backend)}</span>
          ${cwd && html`<span class="meta-path" title=${cwd}>${shortPath(cwd)}</span>`}
          ${thread?.backgroundTasks?.length > 0 &&
          html`<span class="task-badge" title=${thread.backgroundTasks.join('\n')}>
            ${t('backgroundTaskCount', { count: thread.backgroundTasks.length })}
          </span>`}
          ${stale &&
          html`<span class="stale-badge" title=${view.error || ''}>
            ${offline ? t('deviceOffline') : t('showingCachedData')}${view.syncedAt
              ? ' · ' + listDate(view.syncedAt) + t('synced')
              : ''}
          </span>`}
        </div>
      </div>
      <nav class="panel-tabs desktop-only" aria-label=${t('sessionPanels')}>
        ${panels().map(
          ([id, icon, title]) =>
            html`<a
              class=${'icon-button' + (target.panel === id ? ' selected' : '')}
              href=${routeTo(target, target.panel === id ? null : id)}
              onClick=${(e) => {
                e.preventDefault();
                showPanel(target, target.panel === id ? null : id);
              }}
              aria-label=${title}
              aria-current=${target.panel === id ? 'true' : undefined}
              title=${title}
            >
              <${Icon} name=${icon} />
              ${id === 'queue' && pending > 0 && html`<span class="badge">${pending}</span>`}
            </a>`,
        )}
      </nav>
      <${IconButton}
        name="pin"
        className="desktop-only"
        label=${pinned ? t('unpinSession') : t('pinSession')}
        active=${pinned}
        onClick=${guard(() => togglePin(target))}
      />
      ${!review &&
      remaining > 0 &&
      html`<button type="button" class="review-next" onClick=${startReview}>
        ${t('reviewNext')}<${Icon} name="chevron" size=${14} />
      </button>`}
      <${SessionMenu}
        target=${target}
        pinned=${pinned}
        pending=${pending}
        copySession=${agentSupports(capability || target.backend, 'copySession')}
        capability=${capability}
        archived=${thread?.archived ?? row?.archived}
        active=${isActive(state)}
        offline=${offline}
        readOnly=${readOnly}
      />
    </header>
    ${review &&
    html`<nav class="review-strip" aria-label=${t('reviewMode')}>
      <a href=${review.origin}
        ><${Icon} name="back" size=${15} />${t(
          review.origin.startsWith('#/s/') ? 'originalSession' : 'inbox',
        )}</a
      >
      <span role="status">${t('reviewRemaining', { count: remaining + 1 })}</span>
      <button type="button" disabled=${!!s.responding} onClick=${advanceReview}>
        ${t(remaining ? 'skipRequest' : 'endReview')}<${Icon} name="chevron" size=${14} />
      </button>
    </nav>`}
    <${Timeline}
      key=${targetKey(target)}
      target=${target}
      view=${view}
      canItems=${capability?.methods?.includes('items')}
      backendName=${agentName(capability || target.backend)}
      tasks=${sessionTasks(s.tasks, target)}
    />
    <div class="session-bottom">
      <${TaskList} target=${target} />
      ${view.live?.permissionNotice &&
      html`<p class="pending-card" role="status">${errorText(view.live.permissionNotice)}</p>`}
      ${!readOnly &&
      !unavailable &&
      !stale &&
      !checking &&
      hasDecision &&
      html`<${Pending}
        key=${view.live?.pendingAction?.id || 'pending'}
        target=${target}
        action=${view.live?.pendingAction}
        busy=${s.responding}
        kind=${state === 'input' ? 'input' : 'approval'}
        capability=${capability}
      />`}
      ${unavailable
        ? html`<p class="pending-card" role="status">
            ${t('agentMissing')}
            <button
              onClick=${guard(async () => {
                await syncStatus();
                await loadLive(target, true);
              })}
            >
              ${t('refresh')}
            </button>
          </p>`
        : readOnly
          ? html`<p class="pending-card" role="status">
              ${errorText({
                code: agentDetails(capability || target.backend).readOnlyCode || 'sessionReadOnly',
              })}
            </p>`
          : html`<${Composer}
              key=${targetKey(target)}
              target=${target}
              thread=${thread}
              online=${device?.online}
              running=${isActive(state)}
              stale=${!!stale}
              checking=${checking}
              responding=${s.responding}
              onRefresh=${guard(() => Promise.all([syncIndex(), loadLive(target, true)]))}
              pending=${view.live?.pendingAction}
              capability=${capability}
            />`}
    </div>
  </main>`;
}
