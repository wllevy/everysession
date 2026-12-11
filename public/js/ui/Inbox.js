import { agentName } from '../agents.js';
import { t } from '../i18n/index.js';
import { html } from '../../vendor/preact-htm.mjs';
import { useStore, setFilter, guard, markAllViewed } from '../store.js';
import { routeTo, targetKey } from '../router.js';
import { shortPath, ago, bytes, date, attentionReason, groupSessions } from '../format.js';
import { stateOf, stateLabel } from '../session-state.js';
// The overview answers "what needs me now": sessions waiting on a decision,
// running work, and turns that finished since they were last looked at.
function InboxRow({ row, devices, reason, when }) {
  const state = stateOf(row),
    device = devices.find((d) => d.id === row.device),
    offline = device && !device.online;
  return html`<li>
    <a
      class=${'inbox-row' + (offline ? ' offline' : '')}
      href=${routeTo({ ...row, session: row.id })}
    >
      <span class=${'state-dot ' + (row.unread && state === 'idle' ? 'unread' : state)}></span>
      <span class="inbox-row-main">
        <strong>${row.title}</strong>
        <small
          >${[device?.name || row.device, shortPath(row.cwd)].filter(Boolean).join(' · ')}</small
        >
      </span>
      <span class="inbox-row-side">
        ${reason &&
        html`<span class=${'reason ' + state}>${offline ? t('deviceOffline') : reason}</span>`}
        <time>${when}</time>
      </span>
    </a>
  </li>`;
}
function Section({ title, count, action, children }) {
  return html`<section class="inbox-section" aria-label=${title}>
    <header>
      <h2>${title}<span class="count">${count}</span></h2>
      ${action}
    </header>
    <ul class="inbox-list">
      ${children}
    </ul>
  </section>`;
}
export function Inbox() {
  const s = useStore((s) => ({
    rows: s.rows,
    archived: !!s.filter.archived,
    devices: s.devices,
    tasks: s.tasks,
    pins: s.pins,
    storage: s.storage,
    synced: s.synced,
  }));
  const visible = s.rows.filter((row) => !!row.archived === s.archived);
  const groups = groupSessions(visible, s.pins, s.tasks),
    needs = groups.find((g) => g.key === 'attention')?.rows || [],
    running = groups.find((g) => g.key === 'running')?.rows || [],
    finished = visible
      .filter((r) => r.unread && !needs.includes(r))
      .sort((a, b) => (b.finishedAt || 0) - (a.finishedAt || 0));
  const online = s.devices.filter((d) => d.online).length,
    quiet = !needs.length && !running.length && !finished.length;
  return html`<main class="inbox">
    <header class="inbox-header">
      <h1>${t('overview')}</h1>
      <p class="sub">
        ${t('overviewCounts', { online, total: s.devices.length, count: s.rows.length })}${s.synced
          ? ''
          : t('syncing')}
      </p>
    </header>
    <div class="device-strip" role="list" aria-label=${t('devices')}>
      ${s.devices.map(
        (d) =>
          html`<button
            type="button"
            role="listitem"
            class="device-pill"
            title=${d.online ? t('online') : t('lastConnected') + date(d.lastSeen)}
            onClick=${() => setFilter({ device: d.id, backends: [], query: '' })}
          >
            <span class=${'status-dot ' + (d.online ? 'online' : '')}></span>
            <strong>${d.name}</strong>
            <small>${d.online ? d.backends.map(agentName).join(' / ') : t('offline2')}</small>
          </button>`,
      )}
    </div>
    <button
      type="button"
      class="chip"
      aria-pressed=${s.archived}
      onClick=${() => setFilter({ archived: !s.archived })}
    >
      ${t('archivedSessions')}
    </button>
    ${s.archived
      ? html`<${Section} title=${t('archivedSessions')} count=${visible.length}>
          ${visible.map(
            (r) =>
              html`<${InboxRow}
                key=${targetKey(r)}
                row=${r}
                devices=${s.devices}
                when=${ago(r.updatedAt)}
              />`,
          )}
        <//>`
      : html`
          ${quiet && html`<p class="inbox-empty">${t('overviewEmpty')}</p>`}
          ${needs.length > 0 &&
          html`<${Section} title=${t('needsAttention')} count=${needs.length}>
            ${needs.map(
              (r) =>
                html`<${InboxRow}
                  key=${targetKey(r)}
                  row=${r}
                  devices=${s.devices}
                  reason=${attentionReason(r, s.tasks)}
                  when=${ago(r.updatedAt)}
                />`,
            )}
          <//>`}
          ${running.length > 0 &&
          html`<${Section} title=${t('running2')} count=${running.length}>
            ${running.map(
              (r) =>
                html`<${InboxRow}
                  key=${targetKey(r)}
                  row=${r}
                  devices=${s.devices}
                  reason=${stateLabel(stateOf(r))}
                  when=${t('lastActivity') + ago(r.updatedAt)}
                />`,
            )}
          <//>`}
          ${finished.length > 0 &&
          html`<${Section}
            title=${t('newlyCompleted')}
            count=${finished.length}
            action=${html`<button type="button" class="text-button" onClick=${guard(markAllViewed)}>
              ${t('markAllAsRead')}
            </button>`}
          >
            ${finished
              .slice(0, 30)
              .map(
                (r) =>
                  html`<${InboxRow}
                    key=${targetKey(r)}
                    row=${r}
                    devices=${s.devices}
                    when=${ago(r.finishedAt || r.updatedAt)}
                  />`,
              )}
          <//>`}
          <footer class="inbox-footer">
            <span><kbd>Ctrl K</kbd> ${t('search')}</span>
            <span><kbd>Alt ↑↓</kbd> ${t('switchSession')}</span>
            <span><kbd>Ctrl Enter</kbd> ${t('send')}</span>
            <span><kbd>Esc</kbd> ${t('closePanel')}</span>
            <span class="storage"
              >${t('hubStorage', {
                used: bytes(s.storage.used),
                limit: bytes(s.storage.limit),
              })}</span
            >
          </footer>
        `}
  </main>`;
}
