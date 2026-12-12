import { agentName } from '../agents.js';
import { t } from '../i18n/index.js';
import { html, useState, useEffect } from '../../vendor/preact-htm.mjs';
import { useStore, setFilter, guard, markAllViewed, startReview } from '../store.js';
import { routeTo, targetKey } from '../router.js';
import {
  shortPath,
  ago,
  bytes,
  date,
  attentionReason,
  groupSessions,
  projectOf,
} from '../format.js';
import { Icon } from '../icons.js';
import { decisionBlock, reviewItems, byWait } from '../inbox.js';
import { stateOf, stateLabel, needsYou } from '../session-state.js';
function summary(decision) {
  if (!decision) return '';
  if (decision.secret) return t('privateQuestion');
  if (decision.summary) return decision.summary;
  if (decision.titleKey) return t(decision.titleKey);
  return '';
}
function waiting(since, now) {
  const minutes = Math.floor(Math.max(0, now - since) / 60000);
  if (!minutes) return t('justNow');
  if (minutes < 60) return t('waitingMinutes', { count: minutes });
  if (minutes < 1440) return t('waitingHours', { count: Math.floor(minutes / 60) });
  return t('waitingDays', { count: Math.floor(minutes / 1440) });
}
// The overview answers "what needs me now": sessions waiting on a decision,
// running work, and turns that finished since they were last looked at.
function InboxRow({ row, devices, reason, when, now }) {
  const state = stateOf(row),
    device = devices.find((d) => d.id === row.device),
    offline = device && !device.online,
    backend = device?.backends.find((b) => b.id === row.backend),
    decision = needsYou(state) && !row.archived,
    block = decision && decisionBlock(row, device, backend),
    prompt = decision && summary(row.decision),
    details = [
      device?.name || row.device,
      agentName(backend || row.backend),
      decision ? projectOf(row).name : shortPath(row.cwd),
    ]
      .filter(Boolean)
      .join(' · ');
  return html`<li>
    <a
      class=${'inbox-row' + (offline ? ' offline' : '') + (decision ? ' decision-row' : '')}
      href=${routeTo({ ...row, session: row.id, fromInbox: true })}
    >
      <span class=${'state-dot ' + (row.unread && state === 'idle' ? 'unread' : state)}></span>
      <span class="inbox-row-main">
        <strong>${prompt || row.title}</strong>
        ${prompt &&
        prompt !== row.title &&
        html`<span class="decision-session">${row.title}</span>`}
        <small title=${row.cwd}>${details}</small>
        ${decision &&
        (block || row.decision?.declineOnly) &&
        html`<span class="decision-note">${t(block || 'declineOnly')}</span>`}
      </span>
      <span class="inbox-row-side">
        ${reason &&
        html`<span class=${'reason ' + state}
          >${offline && !decision ? t('deviceOffline') : reason}</span
        >`}
        <time title=${date(row.waitingSince || row.updatedAt)}
          >${decision && row.waitingSince ? waiting(row.waitingSince, now) : when}</time
        >
        ${decision &&
        row.decision?.questionCount > 1 &&
        html`<small>${t('questionCount', { count: row.decision.questionCount })}</small>`}
      </span>
      ${decision && html`<${Icon} name="chevron" size=${16} />`}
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
    route: s.route,
    archived: !s.route.inbox && !!s.filter.archived,
    devices: s.devices,
    tasks: s.tasks,
    pins: s.pins,
    storage: s.storage,
    synced: s.synced,
  }));
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(timer);
  }, []);
  const available = reviewItems(s).length;
  const visible = s.rows.filter((row) => !!row.archived === s.archived);
  const groups = groupSessions(visible, s.pins, s.tasks),
    needs = groups.find((g) => g.key === 'attention')?.rows.sort(byWait) || [],
    running = groups.find((g) => g.key === 'running')?.rows || [],
    finished = visible
      .filter((r) => r.unread && !needs.includes(r))
      .sort((a, b) => (b.finishedAt || 0) - (a.finishedAt || 0));
  const online = s.devices.filter((d) => d.online).length,
    quiet = !needs.length && !running.length && !finished.length;
  return html`<main class="inbox">
    <header class="inbox-header">
      <a class="mobile-only inbox-back" href="#/"><${Icon} name="back" />${t('sessionList')}</a>
      <div class="inbox-title">
        <h1>${t('inbox')}</h1>
        <button
          type="button"
          class="chip desktop-only"
          aria-pressed=${s.archived}
          onClick=${() => {
            setFilter({ archived: !s.archived });
            if (s.route.inbox) location.hash = '#/';
          }}
        >
          ${t('archivedSessions')}
        </button>
      </div>
      <p class="sub">
        ${t('overviewCounts', { online, total: s.devices.length, count: s.rows.length })}${s.synced
          ? ''
          : t('syncing')}
      </p>
    </header>
    <div class="device-strip desktop-only" role="list" aria-label=${t('devices')}>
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
          html`<${Section}
            title=${t('needsAttention')}
            count=${needs.length}
            action=${available > 0 &&
            html`<button type="button" class="primary review-start" onClick=${startReview}>
              ${t('startReview', { count: available })}<${Icon} name="chevron" size=${15} />
            </button>`}
          >
            ${needs.map(
              (r) =>
                html`<${InboxRow}
                  key=${targetKey(r)}
                  row=${r}
                  devices=${s.devices}
                  now=${now}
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
          <footer class="inbox-footer desktop-only">
            <span><kbd>Ctrl K</kbd> ${t('search')}</span>
            <span><kbd>Alt ↑↓</kbd> ${t('switchSession')}</span>
            <span><kbd>Enter</kbd> ${t('send')}</span>
            <span><kbd>Shift Enter</kbd> ${t('newLine')}</span>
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
