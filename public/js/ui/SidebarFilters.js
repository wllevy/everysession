import { html, useEffect, useRef, useState } from '../../vendor/preact-htm.mjs';
import { t } from '../i18n/index.js';
import { Icon } from '../icons.js';
import { backendOptions, clearSessionFilters, sessionFilterTags } from '../selectors.js';
import { getState, setFilter } from '../store.js';

function positionPanel(panel, trigger) {
  const row = trigger.parentElement.getBoundingClientRect();
  const width = Math.min(row.width, innerWidth - 24);
  const top = row.bottom + 6;
  panel.style.width = width + 'px';
  panel.style.left = Math.max(12, Math.min(row.right - width, innerWidth - width - 12)) + 'px';
  panel.style.top = top + 'px';
  panel.style.maxHeight = `calc(100dvh - ${top + 12}px)`;
}

export function SidebarFilters({ devices, filter }) {
  const panel = useRef(null);
  const trigger = useRef(null);
  const [open, setOpen] = useState(false);
  const backends = backendOptions(devices);
  const tags = sessionFilterTags(filter, devices, backends);
  const remove = (patch) => {
    setFilter(patch);
    trigger.current.focus();
  };
  useEffect(() => {
    if (!open) return;
    const reposition = () => positionPanel(panel.current, trigger.current);
    addEventListener('resize', reposition);
    return () => removeEventListener('resize', reposition);
  }, [open]);

  return html`<div class="sidebar-tools">
    <div class="search-row">
      <div class="search-field">
        <label class="search-icon" for="session-search"><${Icon} name="search" size=${16} /></label>
        <input
          id="session-search"
          type="search"
          aria-label=${t('searchSessions')}
          placeholder=${t('searchTitlesAndDirectories')}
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
          : html`<kbd aria-hidden="true">Ctrl K</kbd>`}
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
      <div
        id="sidebar-filters"
        ref=${panel}
        class="filter-panel"
        popover="auto"
        role="dialog"
        aria-label=${t('filterSessions')}
        onBeforeToggle=${(e) => {
          if (e.newState === 'open') positionPanel(panel.current, trigger.current);
        }}
        onToggle=${(e) => {
          const showing = e.newState === 'open';
          setOpen(showing);
          if (showing) panel.current.querySelector('input:checked')?.focus();
        }}
        onKeyDown=${(e) => {
          if (e.key !== 'Escape') return;
          e.preventDefault();
          e.stopPropagation();
          panel.current.hidePopover();
          trigger.current.focus();
        }}
      >
        <fieldset>
          <legend>${t('devices')}</legend>
          <div class="filter-devices">
            ${[{ id: '', name: t('all') }, ...devices].map(
              (device) =>
                html`<label class="filter-option" key=${device.id}>
                  <input
                    type="radio"
                    name="sidebar-device"
                    aria-label=${device.id
                      ? t('filterDeviceStatus', {
                          name: device.name || device.id,
                          status: t(device.online ? 'online' : 'offline'),
                        })
                      : undefined}
                    checked=${filter.device === device.id}
                    onChange=${() => setFilter({ device: device.id })}
                  />
                  ${device.id &&
                  html`<span
                    class=${'status-dot ' + (device.online ? 'online' : '')}
                    aria-hidden="true"
                  ></span>`}
                  <span>${device.name || device.id}</span>
                </label>`,
            )}
          </div>
        </fieldset>
        <fieldset>
          <legend>${t('filterAgent')}</legend>
          ${backends.map(({ id, name }) => {
            const checked = filter.backends.includes(id);
            return html`<label class="filter-option" key=${id}>
              <input
                type="checkbox"
                checked=${checked}
                onChange=${(e) => {
                  const { backends } = getState().filter;
                  setFilter({
                    backends: e.currentTarget.checked
                      ? [...backends, id]
                      : backends.filter((backend) => backend !== id),
                  });
                }}
              />
              <span>${name}</span>
            </label>`;
          })}
        </fieldset>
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
      </div>
    </div>
    ${tags.length > 0 &&
    html`<div class="filter-summary" role="group" aria-label=${t('filterSessions')}>
      <div class="filter-tags">
        ${tags.map(
          ({ key, labelKey, label = t(labelKey), clear }) =>
            html`<button
              type="button"
              class="filter-tag"
              key=${key}
              aria-label=${t('removeFilter', { name: label })}
              title=${label}
              onClick=${() => remove(clear)}
            >
              <span>${label}</span><${Icon} name="close" size=${12} />
            </button>`,
        )}
      </div>
      <button
        type="button"
        class="text-button clear-filters"
        onClick=${() => remove(clearSessionFilters)}
      >
        ${t('clearFilters')}
      </button>
    </div>`}
  </div>`;
}
