import { agentKind, agentName, agentOptions } from '../agents.js';
import { selectedAgentKinds } from '../selectors.js';
import { Permission } from './Permission.js';
import { t } from '../i18n/index.js';
import { html, useState } from '../../vendor/preact-htm.mjs';
import { useStore, setState, guard, action } from '../store.js';
import { routeTo } from '../router.js';
import { IconButton } from '../icons.js';
export function NewSession() {
  const s = useStore((s) => ({
      route: s.route,
      views: s.views,
      devices: s.devices,
      rows: s.rows,
      filter: s.filter,
      newSession: s.newSession,
    })),
    current = s.route,
    thread =
      s.views[JSON.stringify([current.device, current.backend, current.session])]?.live?.thread;
  const [device, setDevice] = useState(
      current.device || s.filter.device || s.devices.find((d) => d.online)?.id || s.devices[0]?.id,
    ),
    [backend, setBackend] = useState(current.backend || ''),
    [mode, setMode] = useState(
      current.session && (s.newSession?.mode === 'same' || s.newSession?.restore)
        ? 'same'
        : 'other',
    ),
    [cwd, setCwd] = useState(mode === 'same' ? thread?.cwd || '' : ''),
    [query, setQuery] = useState(''),
    [busy, setBusy] = useState(false),
    [permission, setPermission] = useState(null);
  const backends = s.devices.find((d) => d.id === device)?.backends || [];
  const picked = selectedAgentKinds(s.filter.backends, agentOptions(s.devices, device));
  const selected =
      backends.find((b) => b.id === backend) ||
      (picked.length === 1 && backends.find((b) => agentKind(b) === picked[0])) ||
      backends.find((b) => b.create) ||
      backends[0],
    restoring = !!s.newSession?.restore;
  const chosen = permission?.device === device && permission?.id === selected?.id;
  const execution = chosen ? permission.mode : selected?.executionMode;
  const inherited = restoring && selected?.id === current.backend ? thread : null;
  const defaultModel = selected?.values?.model;
  const dirs = [
    ...new Set(
      s.rows
        .filter((r) => r.device === device && r.backend === selected?.id)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map((r) => r.cwd),
    ),
  ].filter((p) => p && p.toLowerCase().includes(query.toLowerCase()));
  return html`<div class="modal-backdrop" onClick=${() => setState({ newSession: false })}>
    <section
      class="modal new-session"
      role="dialog"
      aria-modal="true"
      aria-label=${restoring ? t('copySession') : t('newSession')}
      onClick=${(e) => e.stopPropagation()}
    >
      <header>
        <h2>${restoring ? t('copyToANewSession') : t('newSession')}</h2>
        <${IconButton}
          name="close"
          label=${t('close')}
          onClick=${() => setState({ newSession: false })}
        />
      </header>
      <form
        onSubmit=${guard(async (e) => {
          e.preventDefault();
          if (
            selected?.executionOptions &&
            execution === 'yolo' &&
            !chosen &&
            !window.confirm(t('permissionConfirmFull'))
          )
            return;
          setBusy(true);
          try {
            const result = await action({ device, backend: selected.id }, 'create', {
              cwd,
              ...(restoring ? { sourceId: current.session } : {}),
              settings: {
                ...(chosen && selected?.executionOptions && { execution }),
                ...(inherited?.model ? { model: inherited.model } : {}),
                ...(selected?.serviceTier && inherited?.serviceTier !== undefined
                  ? { serviceTier: inherited.serviceTier }
                  : {}),
                ...(inherited?.reasoningEffort ? { effort: inherited.reasoningEffort } : {}),
              },
            });
            const id = result.result?.thread?.id || result.result?.id;
            if (!id) throw Error(t('openCreatedSession'));
            setState({ newSession: false });
            location.hash = routeTo({ device, backend: selected.id, session: id });
          } finally {
            setBusy(false);
          }
        })}
      >
        <div class="form-row">
          <label
            >${t('devices')}<select
              value=${device}
              disabled=${restoring}
              onChange=${(e) => {
                setDevice(e.target.value);
                setBackend('');
                setMode('other');
                setCwd('');
              }}
            >
              ${s.devices.map(
                (d) =>
                  html`<option value=${d.id}>${d.name}${d.online ? '' : t('offline')}</option>`,
              )}
            </select></label
          ><label
            >Agent<select
              value=${selected?.id}
              disabled=${restoring}
              onChange=${(e) => setBackend(e.target.value)}
            >
              ${backends.map((b) => html`<option value=${b.id}>${agentName(b)}</option>`)}
            </select></label
          >
        </div>
        ${current.session &&
        html`<div class="segmented">
          <button
            type="button"
            class=${mode === 'same' ? 'selected' : ''}
            onClick=${() => {
              setMode('same');
              setDevice(current.device);
              setBackend(current.backend);
              setCwd(thread?.cwd || '');
            }}
          >
            ${t('sessionsInThisDirectory')}</button
          ><button
            type="button"
            class=${mode === 'other' ? 'selected' : ''}
            onClick=${() => setMode('other')}
          >
            ${t('otherDirectory')}
          </button>
        </div>`}
        ${mode === 'other' &&
        html`<input
            aria-label=${t('searchDirectories')}
            placeholder=${t('searchRecentDirectories')}
            value=${query}
            onInput=${(e) => setQuery(e.target.value)}
          />
          <div class="directory-list">
            ${dirs
              .slice(0, 30)
              .map(
                (path) =>
                  html`<button
                    type="button"
                    class=${cwd === path ? 'selected' : ''}
                    onClick=${() => setCwd(path)}
                  >
                    ${path}
                  </button>`,
              )}
          </div>`}
        <label
          >${t('workingDirectory')}<input
            aria-label=${t('workingDirectory')}
            placeholder=${t('enterTheFullPathOnTheTargetDevice')}
            value=${cwd}
            onInput=${(e) => setCwd(e.target.value)}
            required
        /></label>
        <p class="sub">
          ${inherited?.model
            ? t('keep') +
              inherited.model +
              (inherited.reasoningEffort ? ' · ' + inherited.reasoningEffort : '')
            : defaultModel
              ? t('settingsNewSessionModel', {
                  model: defaultModel,
                  effort: selected.values.effort ? ' · ' + selected.values.effort : '',
                })
              : t('useTheSelectedDeviceSDefaultModel')}
        </p>
        <${Permission}
          capability=${selected}
          value=${chosen ? execution : null}
          inheritedMode=${selected?.executionMode}
          isNewSession=${true}
          onChange=${(mode) => setPermission({ device, id: selected.id, mode })}
        />
        <button
          class="primary"
          disabled=${busy ||
          !selected?.create ||
          !s.devices.find((d) => d.id === device)?.online ||
          !cwd.trim()}
        >
          ${busy ? t('creating') : restoring ? t('copyAndOpen') : t('createAndOpen')}
        </button>
      </form>
    </section>
  </div>`;
}
