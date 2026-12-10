import { t } from '../i18n/index.js';
import { html, useEffect, useState } from '../../vendor/preact-htm.mjs';
import { api } from '../api.js';
import { IconButton } from '../icons.js';
import { setState, useStore } from '../store.js';

const proxyTypes = () => ({ direct: t('direct'), ssh: 'SSH', socks5: 'SOCKS5', http: 'HTTP' });

async function seal(credentials, key) {
  if (!globalThis.crypto?.subtle) throw Error(t('proxySecureContextRequired'));
  const publicKey = await crypto.subtle.importKey(
    'jwk',
    key,
    { name: 'RSA-OAEP', hash: 'SHA-256' },
    false,
    ['encrypt'],
  );
  const encrypt = async (value) => {
    const bytes = new TextEncoder().encode(value);
    if (bytes.length > 256) throw Error(t('proxyCredentialSize'));
    const encrypted = await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, publicKey, bytes);
    return btoa(String.fromCharCode(...new Uint8Array(encrypted)));
  };
  return {
    username: await encrypt(credentials.username),
    password: await encrypt(credentials.password),
  };
}

function ProxyDevice({ device }) {
  const types = proxyTypes();
  const [status, setStatus] = useState(null);
  const [backend, setBackend] = useState('');
  const [selection, setSelection] = useState('');
  const [editing, setEditing] = useState(null);
  const [type, setType] = useState('ssh');
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState(null);
  const [confirmation, setConfirmation] = useState(null);
  const path = 'device-proxy?device=' + encodeURIComponent(device.id);

  const assigned = (snapshot, id) => (id ? snapshot.bindings[id] : snapshot.default);
  function apply(next) {
    setStatus((previous) => ({
      ...next,
      credentialKey: next.credentialKey || previous?.credentialKey,
    }));
    setSelection(assigned(next, backend));
  }
  async function execute(action, args = {}) {
    setBusy(action);
    setMessage(null);
    setConfirmation(null);
    try {
      const data =
        action === 'status'
          ? await api(path)
          : await api('device-proxy', { device: device.id, action, ...args });
      if (data.confirmationRequired) {
        setConfirmation({ running: data.running, action, args });
        return;
      }
      if (action === 'test') {
        const text = data.results
          .map((row) => row.backend + ' · ' + row.region + ' · ' + row.ms + ' ms')
          .join(' / ');
        setMessage({ text });
      } else {
        apply(data);
        if (action !== 'status') {
          setEditing(null);
          setMessage({ text: action === 'delete' ? t('deleted') : t('saved') });
        }
      }
    } catch (error) {
      setMessage({ error: true, text: error.message });
    } finally {
      setBusy('');
    }
  }
  useEffect(() => {
    if (!device.online || !device.proxy) return;
    let active = true;
    setBusy('status');
    void api(path)
      .then((data) => {
        if (active) apply(data);
      })
      .catch((error) => {
        if (active) setMessage({ error: true, text: error.message });
      })
      .finally(() => {
        if (active) setBusy('');
      });
    return () => {
      active = false;
    };
  }, [device.online, device.proxy, path]);

  function edit(id) {
    setEditing(id);
    setType(id ? status.proxies[id].type : 'ssh');
    setMessage(null);
  }
  async function save(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const id = editing || form.get('id').trim();
    const proxy = { name: form.get('name').trim(), type };
    if (type === 'ssh') proxy.sshAlias = form.get('sshAlias').trim();
    if (type === 'http' || type === 'socks5') {
      proxy.host = form.get('host').trim();
      proxy.port = Number(form.get('port'));
    }
    let credentials;
    const username = form.get('username');
    const password = form.get('password');
    const clearSecret = form.get('clearSecret') === 'on';
    setBusy('encrypt');
    try {
      if (username || password) {
        if (!username || !password || clearSecret) throw Error(t('proxyCredentialsRequired'));
        credentials = await seal({ username, password }, status.credentialKey);
      }
    } catch (error) {
      setMessage({ error: true, text: error.message });
      setBusy('');
      return;
    }
    await execute(editing ? 'edit' : 'add', { id, proxy, credentials, clearSecret });
  }

  if (!device.online) return html`<p class="sub">${t('reconnectTheDeviceToManageItsProxy')}</p>`;
  if (!device.proxy) return html`<p class="sub">${t('setUpTheProxyOnThisDeviceFirst')}</p>`;
  const current = status && (backend ? status.routes[backend]?.active : status.default);
  const ready = backend
    ? status?.routes[backend]?.ready
    : status && Object.values(status.routes).every((route) => route.ready);
  const profile = editing && status?.proxies[editing];
  const controlsDisabled = !!busy || !!confirmation;
  const readOnly = status?.demo === true;
  return html`<div class="proxy-controls" aria-busy=${!!busy}>
    ${status &&
    html`
      <div class="proxy-current">
        <span
          >${t('currentRoute')}
          <strong
            >${current === 'direct'
              ? t('direct')
              : status.proxies[current]?.name || current}</strong
          ></span
        >
        <span class="sub">${ready ? t('listenerReady') : t('listenerUnavailable')}</span>
      </div>
      <label
        >${t('applyTo')}
        <select
          disabled=${controlsDisabled}
          value=${backend}
          onChange=${(event) => {
            const value = event.target.value;
            setBackend(value);
            setSelection(assigned(status, value));
          }}
        >
          <option value="">${t('deviceDefault')}</option>
          ${Object.keys(status.bindings).map(
            (id) =>
              html`<option key=${id} value=${id}>
                ${device.backends?.find((item) => item.id === id)?.name || id}
              </option>`,
          )}
        </select>
      </label>
      <label
        >${t('networkRoute')}
        <select
          disabled=${controlsDisabled}
          value=${selection}
          onChange=${(event) => setSelection(event.target.value)}
        >
          ${backend && html`<option value="inherit">${t('useDeviceDefault')}</option>`}
          ${Object.entries(status.proxies).map(
            ([id, proxy]) =>
              html` <option key=${id} value=${id}>
                ${id === 'direct' ? t('direct') : proxy.name}
              </option>`,
          )}
        </select>
      </label>
      <div class="proxy-actions">
        <button type="button" disabled=${controlsDisabled} onClick=${() => execute('status')}>
          ${t('refresh')}
        </button>
        <button
          type="button"
          class="primary"
          disabled=${readOnly || controlsDisabled || selection === assigned(status, backend)}
          onClick=${() => execute('use', { id: selection, backend: backend || undefined })}
        >
          ${t('switchRoute')}
        </button>
      </div>
      <ul class="proxy-results">
        ${Object.entries(status.proxies).map(
          ([id, proxy]) =>
            html`<li key=${id}>
              <strong>${id === 'direct' ? t('direct') : proxy.name}</strong>
              ${id !== 'direct' &&
              html`<span class="sub"
                >${types[proxy.type]}${proxy.hasSecret ? t('credentialsSaved') : ''}</span
              >`}
              <div class="proxy-actions">
                <button
                  type="button"
                  disabled=${readOnly || controlsDisabled}
                  onClick=${() => execute('test', { id })}
                >
                  ${t('test')}
                </button>
                ${id !== 'direct' &&
                html`
                  <button type="button" disabled=${controlsDisabled} onClick=${() => edit(id)}>
                    ${t('edit')}
                  </button>
                  <button
                    type="button"
                    disabled=${controlsDisabled}
                    onClick=${() => execute('delete', { id })}
                  >
                    ${t('delete')}
                  </button>
                `}
              </div>
            </li>`,
        )}
      </ul>
      ${editing === null &&
      html`<button type="button" disabled=${readOnly || controlsDisabled} onClick=${() => edit('')}>
        ${t('addProxy')}
      </button>`}
      ${editing !== null &&
      html`<form key=${editing} onSubmit=${save}>
        <fieldset disabled=${controlsDisabled}>
          <legend>${editing ? t('editProxy') : t('addProxy')}</legend>
          ${!editing &&
          html`<label>${t('proxyId')} <input name="id" required maxlength="64" /></label>`}
          <label
            >${t('name')}
            <input name="name" required maxlength="80" defaultValue=${profile?.name || ''}
          /></label>
          <label
            >${t('type')}
            <select value=${type} onChange=${(event) => setType(event.target.value)}>
              ${Object.entries(types).map(
                ([id, label]) => html`<option key=${id} value=${id}>${label}</option>`,
              )}
            </select></label
          >
          ${type === 'ssh' &&
          html`<label
            >${t('sshAlias')}
            <input name="sshAlias" required defaultValue=${profile?.sshAlias || ''}
          /></label>`}
          ${(type === 'http' || type === 'socks5') &&
          html`
            <label
              >${t('host')} <input name="host" required defaultValue=${profile?.host || ''}
            /></label>
            <label
              >${t('port')}
              <input
                name="port"
                type="number"
                min="1"
                max="65535"
                required
                defaultValue=${profile?.port || ''}
            /></label>
            <label>${t('username')} <input name="username" autocomplete="off" /></label>
            <label
              >${t('password')} <input name="password" type="password" autocomplete="new-password"
            /></label>
            ${profile?.hasSecret &&
            html`<label
              ><input name="clearSecret" type="checkbox" /> ${t('clearSavedCredentials')}</label
            >`}
          `}
          <div class="proxy-actions">
            <button type="submit" class="primary">${t('testAndSave')}</button>
            <button type="button" onClick=${() => setEditing(null)}>${t('cancel')}</button>
          </div>
        </fieldset>
      </form>`}
    `}
    ${confirmation &&
    html`<section class="pending-card">
      <p>${t('proxyActiveWarning', { count: confirmation.running })}</p>
      <div class="proxy-actions">
        <button
          type="button"
          class="primary"
          onClick=${() => execute(confirmation.action, { ...confirmation.args, confirmed: true })}
        >
          ${t('confirmSwitch')}
        </button>
        <button type="button" onClick=${() => setConfirmation(null)}>${t('cancel')}</button>
      </div>
    </section>`}
    ${busy && html`<p class="sub" role="status">${t('processingProxyRequest')}</p>`}
    ${message &&
    html`<p role=${message.error ? 'alert' : 'status'} class=${message.error ? 'error' : 'sub'}>
      ${message.text}
    </p>`}
  </div>`;
}

export function DeviceProxyPopup() {
  const { devices, filtered } = useStore((s) => ({
    devices: s.devices,
    filtered: s.filter.device,
  }));
  const [selected, setSelected] = useState('');
  const device =
    devices.find((d) => d.id === (selected || filtered)) ||
    devices.find((d) => d.online) ||
    devices[0];
  const close = () => setState({ proxyPopup: false });
  return html`<div class="modal-backdrop" onClick=${close}>
    <section
      class="modal"
      role="dialog"
      aria-modal="true"
      aria-label=${t('deviceProxy')}
      onClick=${(e) => e.stopPropagation()}
    >
      <header>
        <h2>${t('deviceProxy')}</h2>
        <${IconButton} name="close" label=${t('close')} onClick=${close} />
      </header>
      ${device
        ? html`<label>
              ${t('devices')}
              <select value=${device.id} onChange=${(e) => setSelected(e.target.value)} autofocus>
                ${devices.map(
                  (item) =>
                    html`<option key=${item.id} value=${item.id}>
                      ${item.name}${item.online ? '' : t('offline4')}
                    </option>`,
                )}
              </select>
            </label>
            <${ProxyDevice} key=${device.id} device=${device} />`
        : html`<p class="sub">${t('noDevices')}</p>`}
    </section>
  </div>`;
}
