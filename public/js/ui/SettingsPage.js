import { html, useEffect, useRef, useState } from '../../vendor/preact-htm.mjs';
import { api } from '../api.js';
import { disconnectEvents } from '../events.js';
import { Icon } from '../icons.js';
import { locale, setLocale, t } from '../i18n/index.js';
import { UI_RELEASE } from '../release.js';
import { settingSections, settingsUrl } from '../router.js';
import { serviceTiers } from '../settings.js';
import { agentDetails, agentName, agentOptions } from '../agents.js';
import { deviceActivity } from '../selectors.js';
import { orderShortcuts, sidebarDefaults } from '../sidebar-preferences.js';
import {
  browserDefaults,
  changeTheme,
  guard,
  setBrowserSettings,
  setListBy,
  setSidebarPreferences,
  setState,
  toast,
  useStore,
} from '../store.js';
import { ProxyDevice } from './DeviceProxy.js';
import { AgentIcon } from './AgentIcon.js';

const repository = 'https://github.com/wllevy/everysession';
const icons = {
  general: 'settings',
  sidebar: 'sidebar',
  devices: 'monitor',
  models: 'quota',
  files: 'file',
  security: 'logout',
  about: 'info',
};
const nameOf = agentName;
const titleOf = (section) => t('settingsSection.' + section);
const permissionChoices = [
  ['default', 'permissionAsk'],
  ['auto-edit', 'permissionAutoEdit'],
  ['yolo', 'permissionFull'],
];
const resetTo = () => t('settingsRestore');

function Group({ title, help, children }) {
  return html`<section class="settings-group">
    <h2>${title}</h2>
    ${help && html`<p class="settings-group-help">${help}</p>`}
    <div class="settings-rows">${children}</div>
  </section>`;
}

function Row({ label, help, scope, children }) {
  return html`<div class="settings-row">
    <div class="setting-label">
      <strong>${label}</strong>
      ${scope && html`<span class="setting-scope">${scope}</span>`}
      ${help && html`<small>${help}</small>`}
    </div>
    <div class="setting-controls">${children}</div>
  </div>`;
}

function Select({ label, value, options, disabled, onChange }) {
  return html`<select
    aria-label=${label}
    value=${value}
    disabled=${disabled}
    onChange=${(e) => onChange(e.currentTarget.value)}
  >
    ${options.map(([id, name]) => html`<option key=${id} value=${id}>${name}</option>`)}
  </select>`;
}

function Toggle({ checked, label, onChange }) {
  return html`<button
    type="button"
    class="settings-switch"
    role="switch"
    aria-checked=${checked}
    aria-label=${label}
    onClick=${() => onChange(!checked)}
  ></button>`;
}

function Reset({ onClick, disabled, label }) {
  return html`<button
    type="button"
    class="text-button"
    aria-label=${t('settingsRestoreField', { name: label })}
    disabled=${disabled}
    onClick=${onClick}
  >
    ${resetTo()}
  </button>`;
}

function BrowserField({ label, help, value, initial, options, reset, set }) {
  return html`<${Row} label=${label} help=${help} scope=${t('settingsScopeBrowser')}>
    ${options
      ? html`<${Select} label=${label} value=${value} options=${options} onChange=${set} />`
      : html`<${Toggle} checked=${value} label=${label} onChange=${set} />`}
    <${Reset}
      disabled=${value === initial}
      label=${label}
      onClick=${reset || (() => set(initial))}
    />
  <//>`;
}

function NumberOrText({ label, value, number, min, max, datalist, disabled, save }) {
  const [draft, setDraft] = useState(value ?? '');
  useEffect(() => setDraft(value ?? ''), [value]);
  return html`<form
    class="setting-edit"
    onSubmit=${(e) => {
      e.preventDefault();
      if (draft !== '' && String(draft) !== String(value ?? ''))
        void save(number ? Number(draft) : draft.trim());
    }}
  >
    <input
      aria-label=${label}
      value=${draft}
      type=${number ? 'number' : 'text'}
      list=${datalist}
      min=${min}
      max=${max}
      step=${number ? 1 : undefined}
      required
      disabled=${disabled}
      onInput=${(e) => setDraft(e.currentTarget.value)}
    />
    ${String(draft) !== String(value ?? '') &&
    html`<button type="submit" disabled=${disabled || !draft}>${t('save')}</button>`}
  </form>`;
}

function PolicyField({
  label,
  scope,
  value,
  effective,
  source,
  note,
  choices,
  min,
  max,
  datalist,
  save,
  busy,
  disabled,
}) {
  const details = [
    source &&
      t('settingsEffective', {
        value: effective ?? t('settingsNativeDefault'),
        source: t('settingsSource.' + source),
      }),
    note,
  ]
    .filter(Boolean)
    .join(' · ');
  return html`<${Row} label=${label} help=${details} scope=${scope}>
    ${choices
      ? html`<${Select}
          label=${label}
          value=${value ?? ''}
          options=${[['', t('settingsInherit')], ...choices]}
          disabled=${disabled || busy}
          onChange=${(next) => save(next || null)}
        />`
      : html`<${NumberOrText}
          label=${label}
          value=${value ?? effective}
          number=${min !== undefined}
          min=${min}
          max=${max}
          datalist=${datalist}
          disabled=${disabled || busy}
          save=${save}
        />`}
    <${Reset} label=${label} disabled=${busy || value === undefined} onClick=${() => save(null)} />
  <//>`;
}

function DevicePicker({ snapshot, scopes = false, children }) {
  const devices = snapshot?.devices || [];
  const [deviceId, chooseDevice] = useState('');
  const [backendId, chooseBackend] = useState('');
  const device =
    devices.find((d) => d.id === deviceId) ||
    (!scopes && (devices.find((d) => d.online) || devices[0])) ||
    null;
  const backend =
    device?.backends.find((b) => b.id === backendId) || (!scopes && device?.backends[0]) || null;
  return html`<div class="device-setting-picker">
    <div class="settings-target">
      <label
        >${t('devices')}<${Select}
          label=${t('devices')}
          value=${device?.id || ''}
          options=${[
            ...(scopes ? [['', t('settingsScopeGlobal')]] : []),
            ...devices.map((d) => [d.id, d.name]),
          ]}
          onChange=${(id) => {
            chooseDevice(id);
            chooseBackend('');
          }}
        />
      </label>
      ${device &&
      html`<label
        >Agent<${Select}
          label="Agent"
          value=${backend?.id || ''}
          options=${[
            ...(scopes ? [['', t('settingsAllAgents')]] : []),
            ...device.backends.map((b) => [b.id, nameOf(b)]),
          ]}
          onChange=${chooseBackend}
        />
      </label>`}
      ${device &&
      html`<span class="settings-sync" role="status"
        >${t('settingsSync.' + device.settingsState)}</span
      >`}
    </div>
    ${children(device, backend)}
  </div>`;
}

function scopeOf(device, backend) {
  return backend
    ? device.name + ' · ' + nameOf(backend)
    : device
      ? device.name
      : t('settingsScopeGlobal');
}

function General({ snapshot, save, busy }) {
  const current = useStore((s) => ({
    listBy: s.listBy,
    theme: s.theme,
    browserSettings: s.browserSettings,
  }));
  const [language, setLanguage] = useState(
    () => localStorage.getItem('everysession.language') || 'auto',
  );
  const chooseLanguage = (next) => {
    setLocale(next);
    setLanguage(next);
    setState({ language: locale() });
  };
  return html`<${Group} title=${t('settingsBrowserPreferences')}>
      <${BrowserField}
        label=${t('language')}
        value=${language}
        initial="auto"
        set=${chooseLanguage}
        options=${[
          ['auto', t('system')],
          ['en', t('localeEnglish')],
          ['zh-CN', t('localeChinese')],
        ]}
      />
      <${BrowserField}
        label=${t('appearance')}
        value=${current.theme}
        initial="auto"
        set=${changeTheme}
        options=${['auto', 'light', 'dark'].map((x) => [x, t(x === 'auto' ? 'system' : x)])}
      />
      <${BrowserField}
        label=${t('settingsDefaultView')}
        value=${current.listBy}
        initial="time"
        set=${setListBy}
        options=${['time', 'project'].map((x) => [x, t(x)])}
      />
      <${BrowserField}
        label=${t('settingsConfirmStop')}
        help=${t('settingsConfirmStopHelp')}
        value=${current.browserSettings.confirmStop ?? browserDefaults.confirmStop}
        initial=${browserDefaults.confirmStop}
        set=${(confirmStop) => setBrowserSettings({ confirmStop })}
      />
    <//>
    <${Group} title=${t('settingsDefaultPermission')} help=${t('settingsPermissionHelp')}>
      <${DevicePicker} snapshot=${snapshot} scopes=${true}>
        ${(device, backend) => {
          const value = backend
            ? snapshot.backend[device.id]?.[backend.id]?.execution
            : device
              ? snapshot.device[device.id]?.execution
              : snapshot.global.execution;
          const effective =
            backend?.values.execution ?? value ?? snapshot.global.execution ?? 'default';
          const source =
            backend?.sources.execution ??
            (value !== undefined
              ? device
                ? 'device'
                : 'global'
              : snapshot.global.execution !== undefined
                ? 'global'
                : 'builtin');
          return html`<${PolicyField}
            label=${t('settingsExecution')}
            scope=${scopeOf(device, backend)}
            value=${value}
            effective=${permissionChoices.find(([x]) => x === effective)?.[1]
              ? t(permissionChoices.find(([x]) => x === effective)[1])
              : undefined}
            source=${source}
            note=${backend?.fileConfig
              ? t('settingsExecutionLimit', {
                  mode: t(
                    permissionChoices.find(([x]) => x === backend.fileConfig.maxExecution)?.[1] ||
                      'permissionAsk',
                  ),
                })
              : device
                ? t('settingsDevicePermissionHint')
                : ''}
            disabled=${(device && !device.settings) || backend?.fileConfig?.execution !== undefined}
            choices=${permissionChoices
              .filter(([x]) => !backend || backend.executionOptions?.includes(x))
              .map(([id, key]) => [id, t(key)])}
            busy=${busy}
            save=${(execution) => save('execution', execution, device, backend)}
          />`;
        }}
      <//>
    <//>`;
}

function Backends({ device }) {
  return html`<ul class="settings-backends">
    ${device.backends.map(
      (b) =>
        html`<li key=${b.id}>
          <div>
            <strong>${nameOf(b)}</strong
            ><span class="sub"
              >${[
                b.transport || agentDetails(b).transport,
                b.desktopIpc === true
                  ? t('codexDesktopIpcAvailable')
                  : b.desktopIpc === false
                    ? t('codexDesktopIpcUnavailable')
                    : '',
              ]
                .filter(Boolean)
                .join(' · ')}</span
            >
          </div>
          ${b.fileConfig &&
          html`<details>
            <summary>${t('settingsSource.config')}</summary>
            <dl>
              ${[
                'executable',
                'configDir',
                'appDataDir',
                'socketPath',
                'maxExecution',
                'hasCommand',
                'hasCredentials',
              ].flatMap((key) => {
                const v = b.fileConfig[key];
                return v == null || v === false
                  ? []
                  : html`<dt>${t('settingsConfig.' + key)}</dt>
                      <dd>${key.startsWith('has') ? t('settingsConfigured') : String(v)}</dd>`;
              })}
            </dl>
          </details>`}
        </li>`,
    )}
  </ul>`;
}

function Devices({ snapshot, id }) {
  const devices = snapshot?.devices || [];
  if (id) {
    const device = devices.find((x) => x.id === id);
    if (!device) return html`<p class="sub">${t('noDevices')}</p>`;
    return html`<a class="settings-back-link" href=${settingsUrl('devices')}
        ><${Icon} name="back" size=${16} />${t('devices')}</a
      >
      <${Group}
        title=${device.name}
        help=${[
          device.online ? t('online') : t('offline'),
          device.agentVersion,
          t('settingsSync.' + device.settingsState),
        ]
          .filter(Boolean)
          .join(' · ')}
      >
        <${Backends} device=${device} />
      <//>
      <${Group} title=${t('deviceProxy')} help=${t('settingsDeviceProxyHelp')}>
        <div class="settings-proxy"><${ProxyDevice} key=${device.id} device=${device} /></div>
      <//>`;
  }
  return html`<${Group} title=${t('devices')}>
    <ul class="settings-device-list">
      ${devices.map(
        (device) =>
          html`<li key=${device.id}>
            <a class="settings-device-link" href=${settingsUrl('devices', device.id)}>
              <span class=${'status-dot' + (device.online ? ' online' : '')}></span>
              <strong>${device.name}</strong
              ><small
                >${device.online ? t('online') : t('offline')} ·
                ${device.agentVersion || t('waitingForConnector')}</small
              >
              <${Icon} name="chevron" size=${16} />
            </a>
            <${Backends} device=${device} />
          </li>`,
      )}
    </ul>
  <//>`;
}

function ModelFields({ device, backend, snapshot, busy, save }) {
  const [catalog, setCatalog] = useState([]);
  useEffect(() => {
    let current = true;
    api('read', {
      device: device.id,
      backend: backend.id,
      method: 'models',
      args: {},
    })
      .then((r) => {
        if (current) setCatalog(r.data || []);
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [device.online, device.id, backend.id]);
  const stored = snapshot.backend[device.id]?.[backend.id] || {};
  const selected =
    catalog.find((m) => m.model === backend.values.model || m.id === backend.values.model) ||
    catalog.find((m) => m.isDefault || m.id === 'default');
  const agent = agentDetails(backend);
  const efforts =
    selected?.supportedReasoningEfforts?.map((entry) => entry.reasoningEffort) ||
    agent.efforts ||
    [];
  const scope = scopeOf(device, backend);
  const can = (key) => backend.settingsOptions?.includes(key);
  const field = (key, props) =>
    html`<${PolicyField}
      label=${t('settingsModel.' + key)}
      scope=${scope}
      value=${stored[key]}
      effective=${backend.values[key]}
      source=${backend.sources[key] || 'builtin'}
      note=${!device.settings
        ? t('settingsSync.upgrade')
        : !can(key)
          ? t('settingsUnsupported.' + key)
          : props?.note}
      busy=${busy}
      disabled=${!can(key) || props?.disabled}
      save=${(value) => save(key, value, device, backend)}
      ...${props}
    />`;
  const tiers = selected
    ? serviceTiers(selected)
        .map((tier) => (tier.id === 'priority' ? 'fast' : tier.id))
        .filter((tier) => ['fast', 'flex'].includes(tier))
    : agent.tiers || [];
  const compact = backend.settingsOptions?.includes('compactWindow')
    ? 'compactWindow'
    : agent.compactSetting || 'compactTokens';
  return html`
    <datalist id="settings-model-list">
      ${catalog.map(
        (m) =>
          html`<option key=${m.id || m.model} value=${m.model || m.id}>
            ${m.displayName || m.name}
          </option>`,
      )}
    </datalist>
    ${field('model', { datalist: 'settings-model-list' })}
    ${field('effort', { choices: efforts.map((v) => [v, v]) })}
    ${field('serviceTier', {
      choices: tiers.map((v) => [v, v]),
      ...(can('serviceTier') &&
        !tiers.length && { disabled: true, note: t('settingsNoModelSpeed') }),
    })}
    ${field(compact, {
      min: compact === 'compactWindow' ? 100000 : 1,
      max: compact === 'compactWindow' ? 1000000 : 2000000,
      ...(can(compact) && { note: t('settingsCompaction.' + compact) }),
    })}
  `;
}

function Models({ snapshot, save, busy }) {
  const warning = useStore(
    (s) => s.browserSettings.contextWarning ?? browserDefaults.contextWarning,
  );
  return html`<${Group} title=${t('settingsSection.models')} help=${t('settingsModelHelp')}>
      <${DevicePicker} snapshot=${snapshot}>
        ${(device, backend) =>
          backend
            ? html`<${ModelFields}
                key=${device.id + '/' + backend.id}
                device=${device}
                backend=${backend}
                snapshot=${snapshot}
                save=${save}
                busy=${busy}
              />`
            : html`<p class="settings-group-help">${t('waitingForConnector')}</p>`}
      <//>
    <//>
    <${Group} title=${t('settingsContext')}>
      <${Row}
        label=${t('settingsContextWarning')}
        help=${t('settingsContextHelp')}
        scope=${t('settingsScopeBrowser')}
      >
        <${NumberOrText}
          label=${t('settingsContextWarning')}
          value=${warning}
          number=${true}
          min=${1}
          max=${100}
          save=${(contextWarning) => setBrowserSettings({ contextWarning })}
        />
        <${Reset}
          label=${t('settingsContextWarning')}
          disabled=${warning === browserDefaults.contextWarning}
          onClick=${() => setBrowserSettings({ contextWarning: browserDefaults.contextWarning })}
        />
      <//>
    <//>`;
}

function Files({ snapshot, save, busy }) {
  const preview = useStore((s) => s.browserSettings.imagePreview ?? browserDefaults.imagePreview);
  return html`<${Group} title=${t('settingsSection.files')}>
      <${BrowserField}
        label=${t('settingsPreviewImages')}
        help=${t('settingsPreviewHelp')}
        value=${preview}
        initial=${browserDefaults.imagePreview}
        set=${(imagePreview) => setBrowserSettings({ imagePreview })}
      />
      <${PolicyField}
        label=${t('settingsUploadLimit')}
        note=${t('settingsUploadHelp')}
        scope=${t('settingsScopeGlobal')}
        min=${1}
        max=${20}
        source=${snapshot.global.uploadMiB === undefined ? 'builtin' : 'global'}
        value=${snapshot.global.uploadMiB}
        effective=${snapshot.uploadMiB}
        busy=${busy}
        save=${(value) => save('uploadMiB', value)}
      />
    <//>
    <${Group} title=${t('settingsTrash')} help=${t('settingsTrashHelp')}>
      ${snapshot.devices.map(
        (device) =>
          html`<${PolicyField}
            key=${device.id}
            label=${t('settingsTrashDays')}
            scope=${device.name}
            min=${1}
            max=${365}
            value=${snapshot.device[device.id]?.trashDays}
            effective=${device.trashDays}
            source=${snapshot.device[device.id]?.trashDays === undefined ? 'builtin' : 'device'}
            note=${t('settingsSync.' + device.settingsState)}
            disabled=${!device.settings}
            busy=${busy}
            save=${(value) => save('trashDays', value, device)}
          />`,
      )}
    <//>`;
}

function Security() {
  const logout = guard(async (all) => {
    if (all && !window.confirm(t('settingsSignOutAllConfirm'))) return;
    await api(all ? 'logout-all' : 'logout', { confirm: all });
    disconnectEvents();
    setState({ auth: false });
  });
  return html`<${Group} title=${t('settingsSection.security')}>
    <${Row} label=${t('settingsLogin')} scope=${t('settingsScopeBrowser')}>
      <button type="button" onClick=${() => logout(false)}>${t('signOut')}</button>
    <//>
    <${Row}
      label=${t('settingsSignOutAll')}
      help=${t('settingsSignOutAllHelp')}
      scope=${t('settingsScopeGlobal')}
    >
      <button class="danger" type="button" onClick=${() => logout(true)}>
        ${t('settingsSignOutAll')}
      </button>
    <//>
    <${Row}
      label=${t('settingsCredentials')}
      help=${t('settingsCredentialsHelp')}
      scope=${t('settingsSource.config')}
    />
    <${Row} label=${t('settingsSecurityInfo')} help=${t('settingsSecurityHelp')}>
      <a href=${repository + '/blob/main/SECURITY.md'} target="_blank" rel="noopener noreferrer"
        >SECURITY.md</a
      >
    <//>
  <//>`;
}

function About({ snapshot }) {
  const version = useStore((s) => s.version);
  return html`<${Group} title="EverySession">
    <${Row} label="Hub">${version || t('waitingForConnector')}<//>
    <${Row} label=${t('settingsWebVersion')}>${UI_RELEASE}<//>
    ${snapshot.devices.map(
      (device) =>
        html`<${Row}
          key=${device.id}
          label=${device.name}
          help=${device.online ? t('online') : t('offline')}
          >${device.agentVersion || t('waitingForConnector')}<//
        >`,
    )}
    <${Row} label=${t('settingsProject')}>
      <a href=${repository} target="_blank" rel="noopener noreferrer">GitHub</a><//
    >
  <//>`;
}

function ShortcutOrder({ title, entries, items, alternateKey, save }) {
  const key = alternateKey || 'id';
  const hidden = entries.filter((entry) => !items.some((item) => item[key] === entry.id));
  const store = (next) =>
    save([...next.map((item) => ({ id: item[key], pinned: item.pinned })), ...hidden]);
  const move = (index, delta) => {
    const next = [...items];
    [next[index], next[index + delta]] = [next[index + delta], next[index]];
    store(next);
  };
  const pin = (id, pinned) => {
    const prior = entries.find((entry) => entry.id === id);
    save(
      prior
        ? entries.map((entry) => (entry.id === id ? { ...entry, pinned } : entry))
        : [...entries, { id, pinned, ordered: false }],
    );
  };
  return html`<${Group} title=${title}>
    <${Row} label=${t('sidebarShowInShortcuts')} scope=${t('settingsScopeBrowser')}>
      <${Reset} label=${title} disabled=${!entries.length} onClick=${() => save([])} />
    <//>
    ${items.length
      ? html`<ul class="settings-shortcut-list">
          ${items.map(
            (item, index) =>
              html`<li key=${item[key]}>
                <label>
                  <input
                    type="checkbox"
                    checked=${item.pinned}
                    onChange=${(e) => pin(item[key], e.currentTarget.checked)}
                  />
                  ${alternateKey && html`<${AgentIcon} agent=${item} />`}
                  <span>${item.name || item[key]}</span>
                </label>
                <button
                  type="button"
                  class="icon-button"
                  aria-label=${t('sidebarMoveUp', { name: item.name })}
                  disabled=${index === 0}
                  onClick=${() => move(index, -1)}
                >
                  <${Icon} name="up" size=${16} />
                </button>
                <button
                  type="button"
                  class="icon-button"
                  aria-label=${t('sidebarMoveDown', { name: item.name })}
                  disabled=${index === items.length - 1}
                  onClick=${() => move(index, 1)}
                >
                  <${Icon} name="down" size=${16} />
                </button>
              </li>`,
          )}
        </ul>`
      : html`<p class="settings-group-help">${t('waitingForConnector')}</p>`}
  <//>`;
}

function SidebarSettings({ snapshot }) {
  const { pref, rows } = useStore((s) => ({ pref: s.sidebarPreferences, rows: s.rows }));
  const choose = (key, value) => setSidebarPreferences((current) => ({ ...current, [key]: value }));
  const devices = orderShortcuts(deviceActivity(snapshot.devices, rows), pref.devices);
  const agents = orderShortcuts(agentOptions(snapshot.devices), pref.agents, 'kind');
  return html`<${Group} title=${t('sidebarAppearance')}>
      <${BrowserField}
        label=${t('sidebarAgentDisplay')}
        value=${pref.agentDisplay}
        initial=${sidebarDefaults.agentDisplay}
        options=${[
          ['icons', t('sidebarIcons')],
          ['labels', t('sidebarIconsAndNames')],
        ]}
        set=${(value) => choose('agentDisplay', value)}
      />
    <//>
    <${ShortcutOrder}
      title=${t('devices')}
      entries=${pref.devices}
      items=${devices}
      save=${(v) => choose('devices', v)}
    />
    <${ShortcutOrder}
      title=${t('filterAgent')}
      entries=${pref.agents}
      items=${agents}
      alternateKey="kind"
      save=${(v) => choose('agents', v)}
    />`;
}

export function SettingsPage({ route }) {
  const [snapshot, setSnapshot] = useState(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const devices = useStore((s) => s.devices);
  const title = useRef(null);
  useEffect(() => {
    let current = true;
    api('settings')
      .then((next) => {
        if (current) setSnapshot((prev) => (!prev || next.revision >= prev.revision ? next : prev));
      })
      .catch((e) => {
        if (current) setError(e.message);
      });
    return () => {
      current = false;
    };
  }, [devices]);
  useEffect(() => {
    title.current?.focus();
  }, [route.settings, route.settingsDevice]);
  const save = guard(async (key, value, device, backend) => {
    const confirm = key === 'execution' && value === 'yolo';
    if (confirm && !window.confirm(t('permissionConfirmFull'))) return;
    setBusy(true);
    try {
      const next = await api('settings', {
        key,
        value,
        device: device?.id,
        backend: backend?.id,
        confirm,
      });
      setSnapshot(next);
      toast(t('settingsSaved'));
    } finally {
      setBusy(false);
    }
  });
  const section = route.settings === 'index' ? 'general' : route.settings;
  const views = {
    general: General,
    sidebar: SidebarSettings,
    devices: Devices,
    models: Models,
    files: Files,
    security: Security,
    about: About,
  };
  const View = views[section];
  return html`<div
    class=${'settings-shell' + (route.settings === 'index' ? ' settings-index' : '')}
  >
    <nav class="settings-nav" aria-label=${t('settingsTitle')}>
      <a class="settings-home" href="/"><${Icon} name="back" size=${17} /> EverySession</a>
      <h1>${t('settingsTitle')}</h1>
      ${settingSections.map(
        (id) =>
          html`<a
            key=${id}
            href=${settingsUrl(id)}
            aria-current=${section === id ? 'page' : undefined}
          >
            <${Icon} name=${icons[id]} size=${17} /><span>${titleOf(id)}</span
            ><${Icon} name="chevron" size=${15} />
          </a>`,
      )}
    </nav>
    <main class="settings-main">
      <a class="settings-mobile-back" href=${settingsUrl()}
        ><${Icon} name="back" size=${17} />${t('settingsTitle')}</a
      >
      <div class="settings-content">
        <h1 ref=${title} tabindex="-1">${titleOf(section)}</h1>
        ${error && html`<p role="alert" class="error">${error}</p>`}
        ${snapshot
          ? html`<${View}
              snapshot=${snapshot}
              id=${route.settingsDevice}
              busy=${busy}
              save=${save}
            />`
          : !error && html`<p role="status" class="sub">${t('loading')}</p>`}
      </div>
    </main>
  </div>`;
}
