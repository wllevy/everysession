import { t, locale, setLocale } from '../i18n/index.js';
import { html, useState, useEffect } from '../../vendor/preact-htm.mjs';
import { api } from '../api.js';
import { useStore, setState, setFilter, guard, dismiss, changeTheme } from '../store.js';
import { date, releaseIn } from '../format.js';
import { UI_RELEASE } from '../release.js';
import { IconButton } from '../icons.js';
import { connectEvents, disconnectEvents } from '../events.js';
import { Menu, MenuItem, MenuSeparator, MenuNote } from './Menu.js';
export function Login() {
  const [password, setPassword] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  return html`<main class="login-page">
    <form
      class="login-card"
      onSubmit=${async (e) => {
        e.preventDefault();
        setBusy(true);
        setError('');
        try {
          await api('login', { password });
          setState({ auth: true });
          await connectEvents();
        } catch (e) {
          setError(e.message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <span class="brand-mark large" aria-hidden="true">›_</span>
      <h1>EverySession</h1>
      <label for="password">${t('accessPassword')}</label>
      <input
        id="password"
        type="password"
        autocomplete="current-password"
        value=${password}
        onInput=${(e) => setPassword(e.target.value)}
        required
        autofocus
      />
      <button class="primary" disabled=${busy}>${busy ? t('connecting2') : t('signIn')}</button>
      ${error && html`<p class="error" role="alert">${error}</p>`}
    </form>
  </main>`;
}
export function Toasts() {
  const s = useStore((s) => ({ toasts: s.toasts }));
  return html`<div class="toasts" aria-live="polite">
    ${s.toasts.map(
      (notice) =>
        html`<div
          key=${notice.id}
          class=${'toast ' + (notice.error ? 'toast-error' : '')}
          role=${notice.error ? 'alert' : 'status'}
        >
          <span>${notice.text}</span>
          <${IconButton}
            name="close"
            label=${t('dismissNotification')}
            size=${16}
            onClick=${() => dismiss(notice.id)}
          />
        </div>`,
    )}
  </div>`;
}
// Problems with the page itself, shown only when they exist.
export function StatusNotices() {
  const connected = useStore((s) => s.connected),
    [lost, setLost] = useState(false),
    [outdated, setOutdated] = useState(false);
  // Brief reconnects are normal (proxies, sleep); only report sustained loss.
  useEffect(() => {
    if (connected !== false) return setLost(false);
    const timer = setTimeout(() => setLost(true), 4000);
    return () => clearTimeout(timer);
  }, [connected]);
  useEffect(() => {
    const controller = new AbortController();
    let checking = false;
    async function checkUpdate() {
      if (document.hidden || checking) return;
      checking = true;
      try {
        // The unversioned asset follows the frontend served to a reloaded tab.
        const response = await fetch('/js/release.js', {
          cache: 'no-store',
          signal: controller.signal,
        });
        if (!response.ok) return;
        const latest = releaseIn(await response.text());
        if (latest && !controller.signal.aborted) setOutdated(latest !== UI_RELEASE);
      } catch {
        // A failed check leaves the last confirmed frontend version in effect.
      } finally {
        checking = false;
      }
    }
    void checkUpdate();
    const timer = setInterval(checkUpdate, 60_000);
    document.addEventListener('visibilitychange', checkUpdate);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', checkUpdate);
      controller.abort();
    };
  }, []);
  if (!lost && !outdated) return null;
  return html`<div class="status-notices" role="status">
    ${lost && html`<div class="notice">${t('connectionToTheHubLostReconnecting')}</div>`}
    ${outdated &&
    html`<div class="notice">
      ${t('aWebUpdateIsAvailable')}<button type="button" onClick=${() => location.reload()}>
        ${t('refresh')}
      </button>
    </div>`}
  </div>`;
}
export function AppMenu({ placement = 'up' }) {
  const theme = useStore((s) => ({ theme: s.theme })).theme;
  return html`<${Menu} id="app" label=${t('settingsAndAccount')} placement=${placement}>
    <${MenuNote}>${t('language')}<//>
    ${[
      ['en', 'localeEnglish'],
      ['zh-CN', 'localeChinese'],
    ].map(
      ([id, label]) =>
        html`<${MenuItem}
          key=${id}
          label=${t(label)}
          checked=${locale() === id}
          onClick=${() => {
            setLocale(id);
            setState({ language: id });
          }}
        />`,
    )}
    <${MenuNote}>${t('appearance')}<//>
    ${[
      ['auto', t('system')],
      ['light', t('light')],
      ['dark', t('dark')],
    ].map(
      ([value, text]) =>
        html`<${MenuItem}
          key=${value}
          label=${text}
          checked=${theme === value}
          onClick=${() => changeTheme(value)}
        />`,
    )}
    <${MenuSeparator} />
    <${MenuItem}
      icon="monitor"
      label=${t('deviceProxy')}
      onClick=${() => setState({ proxyPopup: true })}
    />
    <${MenuItem}
      icon="logout"
      label=${t('signOut')}
      onClick=${guard(async () => {
        await api('logout', {});
        disconnectEvents();
        setState({ auth: false });
      })}
    />
    <${MenuNote}>${t('webVersion', { version: UI_RELEASE })}<//>
  <//>`;
}
export function DeviceList({ onPick }) {
  const s = useStore((s) => ({ devices: s.devices, filter: s.filter }));
  return html`<ul class="device-list">
    ${s.devices.map(
      (d) =>
        html`<li key=${d.id}>
          <button
            type="button"
            class=${'device-row' + (s.filter.device === d.id ? ' selected' : '')}
            onClick=${() => {
              setFilter({ device: s.filter.device === d.id ? '' : d.id, backends: [], query: '' });
              onPick?.();
            }}
          >
            <span class=${'status-dot ' + (d.online ? 'online' : '')}></span>
            <span class="device-row-main">
              <strong>${d.name}</strong>
              <small
                >${d.backends
                  .map((backend) =>
                    [
                      backend.name || backend.id,
                      backend.transport === 'daemon' && t('codexSharedDaemon'),
                      backend.desktopIpc === true && t('codexDesktopIpcAvailable'),
                      backend.desktopIpc === false && t('codexDesktopIpcUnavailable'),
                    ]
                      .filter(Boolean)
                      .join(' · '),
                  )
                  .join(' / ') || t('waitingForConnector')}</small
              >
            </span>
            <small class="device-row-seen"
              >${d.online ? t('online') : t('offline3') + date(d.lastSeen)}</small
            >
          </button>
        </li>`,
    )}
  </ul>`;
}
export function DevicePopup() {
  const closePopup = () => setState({ devicePopup: false });
  return html`<div class="modal-backdrop" onClick=${closePopup}>
    <section
      class="modal"
      role="dialog"
      aria-modal="true"
      aria-label=${t('devices')}
      onClick=${(e) => e.stopPropagation()}
    >
      <header>
        <h2>${t('devices')}</h2>
        <${IconButton} name="close" label=${t('close')} onClick=${closePopup} />
      </header>
      <p class="sub">${t('deviceFilterHint')}</p>
      <${DeviceList}
        onPick=${() => {
          closePopup();
          location.hash = '#/';
        }}
      />
    </section>
  </div>`;
}
