import { html, useEffect, useLayoutEffect, useRef, useState } from '../../vendor/preact-htm.mjs';
import { t } from '../i18n/index.js';
import { Icon } from '../icons.js';
import { agentOptions } from '../agents.js';
import {
  clearPanelFilters,
  deviceActivity,
  selectedAgentKinds,
  sessionFilterTags,
} from '../selectors.js';
import { orderShortcuts, shortcutOverflow } from '../sidebar-preferences.js';
import { getState, persist, saved, setFilter } from '../store.js';
import { settingsUrl } from '../router.js';
import { AgentIcon } from './AgentIcon.js';

function FilterPopover({ id, label, trigger, onOpen, children }) {
  const panel = useRef(null);
  function reposition() {
    const row = trigger.current.parentElement.getBoundingClientRect();
    const width = Math.min(Math.max(row.width, 220), innerWidth - 24);
    const top = row.bottom + 6;
    Object.assign(panel.current.style, {
      width: width + 'px',
      left: Math.max(12, Math.min(row.right - width, innerWidth - width - 12)) + 'px',
      top: top + 'px',
      maxHeight: `calc(100dvh - ${top + 12}px)`,
    });
  }
  useEffect(() => {
    const resize = () => {
      if (panel.current?.matches(':popover-open')) reposition();
    };
    addEventListener('resize', resize);
    return () => removeEventListener('resize', resize);
  }, []);
  return html`<div
    id=${id}
    ref=${panel}
    class="filter-panel"
    popover="auto"
    role="dialog"
    aria-label=${label}
    onBeforeToggle=${(e) => {
      if (e.newState === 'open') reposition();
    }}
    onToggle=${(e) => {
      const open = e.newState === 'open';
      onOpen(open);
      if (open)
        (
          panel.current.querySelector('input:checked') || panel.current.querySelector('input')
        )?.focus();
    }}
    onKeyDown=${(e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      panel.current.hidePopover();
      trigger.current.focus();
    }}
  >
    ${children}
  </div>`;
}

function deviceLabel(device) {
  if (!device.id) return t('all');
  const name = t('filterDeviceStatus', {
    name: device.name || device.id,
    status: t(device.online ? 'online' : 'offline'),
  });
  return device.attentionCount
    ? name + ' · ' + t('deviceAttentionCount', { count: device.attentionCount })
    : name;
}

function DeviceIndicator({ device }) {
  return device.attentionCount
    ? html`<span class="device-attention" aria-hidden="true"
        >${device.attentionCount > 99 ? '99+' : device.attentionCount}</span
      >`
    : html`<span
        class=${'status-dot' + (device.online ? ' online' : '')}
        aria-hidden="true"
      ></span>`;
}

function toggleAgent(kind, agents) {
  const selected = selectedAgentKinds(getState().filter.backends, agents);
  setFilter({
    backends: selected.includes(kind) ? selected.filter((id) => id !== kind) : [...selected, kind],
  });
}

function DeviceOptions({ devices, filter, group }) {
  return html`<div class="filter-devices">
    ${devices.map(
      (device) =>
        html`<label class="filter-option" key=${device.id}>
          <input
            type="radio"
            name=${group}
            aria-label=${deviceLabel(device)}
            checked=${filter.device === device.id}
            onChange=${() => setFilter({ device: device.id })}
          />
          ${device.id && html`<${DeviceIndicator} device=${device} />`}
          <span>${device.name || device.id}</span>
        </label>`,
    )}
  </div>`;
}

function AgentOptions({ agents, all, selected }) {
  return agents.map(
    (agent) =>
      html`<label class="filter-option" key=${agent.kind}>
        <input
          type="checkbox"
          checked=${selected.includes(agent.kind)}
          onChange=${() => toggleAgent(agent.kind, all)}
        />
        <${AgentIcon} agent=${agent} />
        <span>${agent.name}</span>
      </label>`,
  );
}

function AgentShortcut({ agent, pressed, labels, onClick }) {
  const [tip, setTip] = useState(null);
  const timer = useRef(null),
    dismissal = useRef(null),
    touch = useRef(null);
  const cancel = () => {
    clearTimeout(timer.current);
    timer.current = null;
  };
  useEffect(
    () => () => {
      cancel();
      clearTimeout(dismissal.current);
    },
    [],
  );
  return html`<button
    type="button"
    class="shortcut-agent"
    data-shortcut=${agent.kind}
    aria-pressed=${pressed}
    aria-label=${agent.name}
    title=${agent.name}
    onPointerDown=${(e) => {
      if (e.pointerType !== 'touch') return;
      const { clientX: x, clientY: y, currentTarget } = e;
      touch.current = { x, y, held: false };
      cancel();
      timer.current = setTimeout(() => {
        touch.current.held = true;
        const rect = currentTarget.getBoundingClientRect();
        setTip({ left: Math.max(12, Math.min(rect.left, innerWidth - 160)), top: rect.bottom + 4 });
        clearTimeout(dismissal.current);
        dismissal.current = setTimeout(() => setTip(null), 1600);
      }, 480);
    }}
    onPointerMove=${(e) => {
      if (
        touch.current &&
        (Math.abs(e.clientX - touch.current.x) > 8 || Math.abs(e.clientY - touch.current.y) > 8)
      )
        cancel();
    }}
    onPointerCancel=${cancel}
    onPointerUp=${cancel}
    onContextMenu=${(e) => {
      if (e.pointerType === 'touch' || touch.current?.held) e.preventDefault();
    }}
    onClick=${(e) => {
      if (!touch.current?.held || e.detail === 0) onClick();
      touch.current = null;
      setTip(null);
    }}
  >
    <${AgentIcon} agent=${agent} />
    ${labels && html`<span class="shortcut-label">${agent.name}</span>`}
    ${tip &&
    html`<span
      class="shortcut-tooltip"
      role="tooltip"
      style=${{ left: tip.left + 'px', top: tip.top + 'px' }}
      >${agent.name}</span
    >`}
  </button>`;
}

function ShortcutRow({ label, id, items, itemKey, selected, render, menu }) {
  const row = useRef(null),
    list = useRef(null),
    sizing = useRef(null),
    trigger = useRef(null);
  const [overflow, setOverflow] = useState([]),
    [open, setOpen] = useState(false);
  const pinned = items.filter((item) => item.pinned);
  const unpinned = items.filter((item) => !item.pinned).map((item) => item[itemKey]);
  const measure = () => {
    if (!list.current || !row.current || !sizing.current) return;
    const left = list.current.getBoundingClientRect().left;
    const scrollLeft = list.current.scrollLeft;
    const widths = [...list.current.children].map((el) => {
      const rect = el.getBoundingClientRect();
      return {
        id: el.dataset.shortcut,
        start: rect.left - left + scrollLeft,
        end: rect.right - left + scrollLeft,
      };
    });
    const next = shortcutOverflow({
      widths,
      scrollLeft,
      space: row.current.clientWidth,
      menuWidth: sizing.current.offsetWidth + 4,
      unpinned,
    });
    for (const el of list.current.children)
      el.dataset.clipped = String(next.includes(el.dataset.shortcut));
    setOverflow((last) =>
      last.length === next.length && last.every((item, i) => item === next[i]) ? last : next,
    );
  };
  useLayoutEffect(() => {
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(row.current);
    for (const el of list.current.children) observer.observe(el);
    return () => observer.disconnect();
  });
  const hidden = overflow.map((key) => items.find((item) => item[itemKey] === key)).filter(Boolean);
  const isAgents = id === 'agents';
  const popoverId = 'shortcut-overflow-' + id;
  const moreLabel = t(isAgents ? 'moreAgents' : 'moreDevices', { count: hidden.length });
  const mark = hidden.some((item) => selected.includes(item[itemKey]));
  return html`<div class=${'shortcut-row shortcut-' + id} ref=${row}>
    <div ref=${list} class="shortcut-strip" role="group" aria-label=${label} onScroll=${measure}>
      ${pinned.map(render)}
    </div>
    <span ref=${sizing} class="shortcut-more shortcut-sizing" aria-hidden="true"></span>
    ${hidden.length > 0 &&
    html` <button
        type="button"
        ref=${trigger}
        class="shortcut-more"
        popovertarget=${popoverId}
        aria-label=${moreLabel}
        title=${moreLabel}
        aria-haspopup="dialog"
        aria-controls=${popoverId}
        aria-expanded=${open}
        data-selected=${mark}
      >
        ${isAgents ? '+' + hidden.length : html`<${Icon} name="more" size=${17} />`}
        ${isAgents && html`<${Icon} name="down" size=${12} />`}
      </button>
      <${FilterPopover} id=${popoverId} label=${moreLabel} trigger=${trigger} onOpen=${setOpen}>
        <fieldset>
          <legend>${label}</legend>
          ${menu(hidden)}
        </fieldset>
      <//>`}
  </div>`;
}

export function SidebarFilters({ devices, rows, filter, preferences }) {
  const trigger = useRef(null);
  const [open, setOpen] = useState(false);
  const [hint, setHint] = useState(() => !saved('sidebar-agent-hint', false));
  const allDevices = [
    { id: '', name: t('all'), pinned: true },
    ...orderShortcuts(deviceActivity(devices, rows), preferences.devices),
  ];
  const agents = orderShortcuts(agentOptions(devices, filter.device), preferences.agents, 'kind');
  const selected = selectedAgentKinds(filter.backends, agents);
  const tags = sessionFilterTags(filter);
  const remove = (patch) => {
    setFilter(patch);
    trigger.current.focus();
  };
  const dismissHint = () => {
    persist('sidebar-agent-hint', true);
    setHint(false);
  };

  return html`<div class="sidebar-tools">
    <div class="search-row">
      <div class="search-field">
        <label class="search-icon" for="session-search"><${Icon} name="search" size=${16} /></label>
        <input
          id="session-search"
          type="search"
          aria-label=${t('searchSessions')}
          placeholder=${t('sidebarSearchPlaceholder')}
          value=${filter.query}
          onInput=${(e) => setFilter({ query: e.currentTarget.value })}
        />
        ${filter.query
          ? html`<button
              type="button"
              class="clear-search"
              aria-label=${t('clearSearch')}
              onClick=${() => {
                setFilter({ query: '' });
                document.getElementById('session-search')?.focus();
              }}
            >
              <${Icon} name="close" size=${14} />
            </button>`
          : html`<kbd aria-hidden="true"
              >${navigator.platform?.includes('Mac') ? '⌘K' : 'Ctrl K'}</kbd
            >`}
      </div>
      <button
        ref=${trigger}
        type="button"
        class="icon-button filter-trigger"
        popovertarget="sidebar-filters"
        aria-haspopup="dialog"
        aria-controls="sidebar-filters"
        aria-expanded=${open}
        aria-label=${tags.length
          ? t('activeFilterCount', { count: tags.length })
          : t('filterSessions')}
        title=${t('filterSessions')}
      >
        <${Icon} name="filter" size=${16} />
        ${tags.length > 0 && html`<span class="filter-indicator" aria-hidden="true"></span>`}
      </button>
      <${FilterPopover}
        id="sidebar-filters"
        label=${t('filterSessions')}
        trigger=${trigger}
        onOpen=${setOpen}
      >
        <fieldset>
          <legend>${t('filterDisplay')}</legend>
          <label class="filter-option">
            <input
              type="checkbox"
              role="switch"
              checked=${filter.archived}
              onChange=${(e) => setFilter({ archived: e.currentTarget.checked })}
            />
            <span>${t('showArchivedSessions')}</span>
          </label>
        </fieldset>
        <fieldset>
          <legend>${t('devices')}</legend>
          <${DeviceOptions} devices=${allDevices} filter=${filter} group="sidebar-device" />
        </fieldset>
        ${agents.length > 0 &&
        html`<fieldset>
          <legend>${t('filterAgent')}</legend>
          <${AgentOptions} agents=${agents} all=${agents} selected=${selected} />
        </fieldset>`}
      <//>
    </div>
    ${tags.length > 0 &&
    html`<div class="filter-summary" role="group" aria-label=${t('filterSessions')}>
      <div class="filter-tags">
        ${tags.map(
          ({ key, labelKey, clear }) =>
            html`<button
              type="button"
              class="filter-tag"
              key=${key}
              aria-label=${t('removeFilter', { name: t(labelKey) })}
              onClick=${() => remove(clear)}
            >
              <span>${t(labelKey)}</span><${Icon} name="close" size=${12} />
            </button>`,
        )}
      </div>
      <button
        type="button"
        class="text-button clear-filters"
        onClick=${() => remove(clearPanelFilters)}
      >
        ${t('clearFilters')}
      </button>
    </div>`}
    ${devices.length > 0 &&
    html`<${ShortcutRow}
      label=${t('devices')}
      id="devices"
      items=${allDevices}
      itemKey="id"
      selected=${[filter.device]}
      render=${(device) =>
        html`<button
          type="button"
          class="shortcut-device"
          key=${device.id}
          data-shortcut=${device.id}
          data-offline=${!!device.id && !device.online}
          aria-label=${deviceLabel(device)}
          title=${deviceLabel(device)}
          aria-pressed=${filter.device === device.id}
          onClick=${() => setFilter({ device: device.id })}
        >
          <span class="shortcut-label">${device.name || device.id}</span>
          ${device.id && html`<${DeviceIndicator} device=${device} />`}
        </button>`}
      menu=${(hidden) =>
        html`<${DeviceOptions} devices=${hidden} filter=${filter} group="overflow-device" />`}
    />`}
    ${agents.length > 0 &&
    html`<${ShortcutRow}
      label=${t('filterAgent')}
      id="agents"
      items=${agents}
      itemKey="kind"
      selected=${selected}
      render=${(agent) =>
        html`<${AgentShortcut}
          key=${agent.kind}
          agent=${agent}
          labels=${preferences.agentDisplay === 'labels'}
          pressed=${selected.includes(agent.kind)}
          onClick=${() => {
            toggleAgent(agent.kind, agents);
            if (hint) dismissHint();
          }}
        />`}
      menu=${(hidden) =>
        html`<${AgentOptions} agents=${hidden} all=${agents} selected=${selected} />`}
    />`}
    ${hint &&
    agents.length > 0 &&
    html`<div class="shortcut-hint">
      <span>${t('sidebarAgentHint')}</span>
      <a href=${settingsUrl('sidebar')} onClick=${dismissHint}>${t('settingsTitle')}</a>
      <button type="button" class="clear-search" aria-label=${t('close')} onClick=${dismissHint}>
        <${Icon} name="close" size=${14} />
      </button>
    </div>`}
  </div>`;
}
