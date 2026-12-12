import { manageSessions } from '../session-actions.js';
import { t } from '../i18n/index.js';
import { html, useEffect, useRef, useState } from '../../vendor/preact-htm.mjs';
import {
  useStore,
  getState,
  setState,
  toggleGroup,
  openNewSession,
  setListBy,
  setSidebarWidth,
} from '../store.js';
import { routeTo, targetKey } from '../router.js';
import { listDate, projectOf } from '../format.js';
import { sessionGroups, isCollapsed, shownRows, PAGE } from '../selectors.js';
import { stateOf, needsYou, stateLabel } from '../session-state.js';
import { Icon, IconButton } from '../icons.js';
import { AppMenu } from './Chrome.js';
import { SidebarFilters } from './SidebarFilters.js';
import { agentName } from '../agents.js';
// Inside a project group the project is the heading, so rows leave it out.
export function SessionRow({ row, selected, device, showDevice, showProject = true }) {
  const state = stateOf(row),
    deviceName = device?.name || row.device,
    backendName =
      device?.backends.length > 1
        ? agentName(device.backends.find((b) => b.id === row.backend) || row.backend)
        : '';
  const meta = [showDevice && deviceName, backendName].filter(Boolean).join(' · ');
  return html`<a
    class=${'session-row' +
    (selected ? ' selected' : '') +
    (row.unread ? ' unread' : '') +
    (device && !device.online ? ' offline' : '')}
    href=${routeTo({ ...row, session: row.id })}
    aria-current=${selected ? 'page' : undefined}
    title=${row.title + '\n' + [deviceName, row.cwd].filter(Boolean).join(' · ')}
  >
    <span class="row-line">
      ${state !== 'idle' &&
      html`<span class=${'state-dot ' + state} title=${stateLabel(state)}></span>`}
      <span class="row-title">${row.title}</span>
      ${row.unread && html`<span class="unread-dot" title=${t('newCompletedResponse')}></span>`}
      <time>${listDate(row.updatedAt)}</time>
    </span>
    <span class="row-meta">
      ${needsYou(state) && html`<span class="row-flag">${stateLabel(state)}</span>`}
      ${showProject && html`<span class="row-project">${projectOf(row).name}</span>`}
      ${(meta || !showProject) && html`<span class="row-path">${meta || ' '}</span>`}
    </span>
  </a>`;
}
function Group({ group, collapsed, limit, route, devices, showDevice, bulk, checked, toggle }) {
  const byId = new Map(devices.map((d) => [d.id, d]));
  const where =
    group.project && showDevice
      ? group.devices.map((id) => byId.get(id)?.name || id).join(' · ')
      : '';
  return html`<section class="session-group">
    <button
      type="button"
      class=${'group-heading' + (group.project ? ' project' : '')}
      aria-expanded=${!collapsed}
      onClick=${() => toggleGroup(group, collapsed)}
    >
      <${Icon} name=${collapsed ? 'chevron' : 'down'} size=${14} />
      <span class="group-name">${group.name}</span>
      ${where && html`<span class="group-where">${where}</span>`}
      <span class="group-count">${group.rows.length}</span>
    </button>
    ${!collapsed &&
    group.rows.slice(0, limit).map(
      (r) =>
        html`<div class=${bulk ? 'session-select-row' : ''} key=${targetKey(r)}>
          ${bulk &&
          html`<input
            type="checkbox"
            aria-label=${r.title}
            checked=${checked.includes(targetKey(r))}
            onChange=${() => toggle(r)}
          />`}
          <${SessionRow}
            row=${r}
            selected=${targetKey(route) === targetKey(r)}
            device=${byId.get(r.device)}
            showDevice=${showDevice}
            showProject=${!group.project}
          />
        </div>`,
    )}
    ${!collapsed &&
    limit < group.rows.length &&
    html`<button
      type="button"
      class="load-more"
      onClick=${() => setState({ limits: { ...getState().limits, [group.key]: limit + PAGE } })}
    >
      ${t('showMoreSessions', { count: group.rows.length - limit })}
    </button>`}
  </section>`;
}
// Dragging the list's edge resizes it live and saves the width when released;
// a double click returns to the default.
function Resizer({ width }) {
  const resize = (aside, next) => {
    const max = Math.min(600, innerWidth / 2);
    next = Math.round(Math.min(Math.max(next, 240), max));
    aside.style.setProperty('--sidebar-width', next + 'px');
    return next;
  };
  const drag = (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const aside = e.currentTarget.parentElement,
      left = aside.getBoundingClientRect().left;
    let next = null;
    const move = (m) => (next = resize(aside, m.clientX - left));
    const end = () => {
      removeEventListener('pointermove', move);
      removeEventListener('pointerup', end);
      removeEventListener('pointercancel', end);
      document.body.classList.remove('resizing');
      if (next !== null) setSidebarWidth(next);
    };
    addEventListener('pointermove', move);
    addEventListener('pointerup', end);
    addEventListener('pointercancel', end);
    document.body.classList.add('resizing');
  };
  const step = (e) => {
    const delta = { ArrowLeft: -16, ArrowRight: 16 }[e.key];
    if (!delta) return;
    e.preventDefault();
    const aside = e.currentTarget.parentElement;
    setSidebarWidth(resize(aside, aside.offsetWidth + delta));
  };
  return html`<div
    class="sidebar-resizer desktop-only"
    role="separator"
    aria-orientation="vertical"
    aria-label=${t('sidebarWidth')}
    aria-valuenow=${width || undefined}
    tabindex="0"
    title=${t('dragToResizeDoubleClickToReset')}
    onPointerDown=${drag}
    onDblClick=${() => setSidebarWidth(null)}
    onKeyDown=${step}
  ></div>`;
}
export function Sidebar() {
  const s = useStore((s) => ({
    rows: s.rows,
    devices: s.devices,
    filter: s.filter,
    route: s.route,
    pins: s.pins,
    tasks: s.tasks,
    synced: s.synced,
    collapsed: s.collapsed,
    expanded: s.expanded,
    limits: s.limits,
    listBy: s.listBy,
    sidebarWidth: s.sidebarWidth,
    sidebarPreferences: s.sidebarPreferences,
  }));
  const [bulk, setBulk] = useState(false),
    [checked, setChecked] = useState([]),
    [working, setWorking] = useState(false);
  const selectButton = useRef(null);
  const groups = sessionGroups(s);
  const selected = groups.flatMap((group) =>
    group.rows.filter((row) => checked.includes(targetKey(row))),
  );
  useEffect(() => setChecked([]), [s.filter]);
  const toggleBulk = () => {
    setBulk(!bulk);
    setChecked([]);
    selectButton.current.focus();
  };
  const supported = (r, method) => {
    const device = s.devices.find((d) => d.id === r.device);
    const backend = device?.backends.find((b) => b.id === r.backend);
    return (
      device?.online &&
      (method === 'delete'
        ? backend?.deleteSession && stateOf(r) === 'idle'
        : backend?.archive && !!r.archived === !!s.filter.archived)
    );
  };
  const run = async (method) => {
    setWorking(true);
    try {
      if (
        await manageSessions(
          method,
          selected.map((r) => ({ ...r, session: r.id })),
        )
      )
        setChecked([]);
    } finally {
      setWorking(false);
    }
  };
  const total = groups.reduce((n, g) => n + g.rows.length, 0),
    online = s.devices.filter((d) => d.online).length;
  return html`<aside
    class="sidebar"
    style=${s.sidebarWidth ? `--sidebar-width:${s.sidebarWidth}px` : ''}
  >
    <header class="sidebar-header">
      <a class="brand" href="#/" aria-label=${t('overview')}>
        <span class="brand-mark" aria-hidden="true">›_</span><span>EverySession</span>
      </a>
      <div class="segmented list-by" role="group" aria-label=${t('sessionGrouping')}>
        ${[
          ['time', t('time')],
          ['project', t('project')],
        ].map(
          ([by, label]) =>
            html`<button
              type="button"
              class=${s.listBy === by ? 'selected' : ''}
              aria-pressed=${s.listBy === by}
              title=${t('groupBy', { name: label })}
              onClick=${() => setListBy(by)}
            >
              ${label}
            </button>`,
        )}
      </div>
      <div class="sidebar-actions">
        <button
          ref=${selectButton}
          type="button"
          class=${'icon-button' + (bulk ? ' selected' : '')}
          title=${t('selectSessions')}
          aria-label=${t('selectSessions')}
          aria-pressed=${bulk}
          onClick=${toggleBulk}
        >
          <${Icon} name="select" size=${16} />
        </button>
        <${IconButton} name="plus" label=${t('newSession')} onClick=${() => openNewSession()} />
      </div>
    </header>
    <${SidebarFilters}
      devices=${s.devices}
      rows=${s.rows}
      filter=${s.filter}
      preferences=${s.sidebarPreferences}
    />
    ${bulk &&
    html`<div class="selection-bar" role="group" aria-label=${t('selectSessions')}>
      <span role="status">${t('selectedSessions', { count: selected.length })}</span>
      <button
        type="button"
        class="text-button"
        disabled=${working || !selected.length || !selected.every((r) => supported(r, 'archive'))}
        onClick=${() => run(s.filter.archived ? 'unarchive' : 'archive')}
      >
        ${t(s.filter.archived ? 'unarchiveSession' : 'archiveSession')}
      </button>
      <button
        type="button"
        class="text-button danger"
        disabled=${working || !selected.length || !selected.every((r) => supported(r, 'delete'))}
        onClick=${() => run('delete')}
      >
        ${t('deleteSession')}
      </button>
      <button type="button" class="text-button" onClick=${toggleBulk}>${t('cancel')}</button>
    </div>`}
    <nav class="session-list" aria-label=${t('sessionList')}>
      ${groups.map(
        (g) =>
          html`<${Group}
            key=${g.key}
            group=${g}
            collapsed=${isCollapsed(s, g)}
            limit=${shownRows(s, g)}
            route=${s.route}
            bulk=${bulk}
            checked=${checked}
            toggle=${(r) => {
              const key = targetKey(r);
              setChecked((previous) =>
                previous.includes(key) ? previous.filter((id) => id !== key) : [...previous, key],
              );
            }}
            devices=${s.devices}
            showDevice=${!s.filter.device && s.devices.length > 1}
          />`,
      )}
      ${!total &&
      html`<p class="empty-small">
        ${s.synced || s.rows.length ? t('noMatchingSessions') : t('syncingSessions')}
      </p>`}
    </nav>
    <footer class="sidebar-footer">
      <a class="mobile-only inbox-link" href="#/inbox">
        <${Icon} name="inbox" size=${17} />${t('inbox')}
        ${s.rows.filter((r) => !r.archived && needsYou(stateOf(r))).length || ''}
      </a>
      <button type="button" class="device-summary" onClick=${() => setState({ devicePopup: true })}>
        <span class=${'status-dot ' + (online ? 'online' : '')}></span>
        ${t('onlineDevices', { online, total: s.devices.length })}
      </button>
      <${AppMenu} />
    </footer>
    <${Resizer} width=${s.sidebarWidth} />
  </aside>`;
}
