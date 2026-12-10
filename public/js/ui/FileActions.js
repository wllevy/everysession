import { t } from '../i18n/index.js';
// A file cited in a session: where it is on the device, and what to do with it.
// Clicking a cited file opens a small card beside it with the full path (as the
// device resolves it, the same way a download does) and two actions, download
// and copy path. The file panel uses the same actions per row.
import { html, useEffect, useRef, useState } from '../../vendor/preact-htm.mjs';
import { api, download } from '../api.js';
import { bytes } from '../format.js';
import { Icon, IconButton } from '../icons.js';
import { getState, guard, setState, toast, useStore } from '../store.js';

// A path that wraps after its separators rather than inside a name. <wbr> adds
// no text, so selecting and copying the path stays exact.
const breakable = (path) =>
  path.split(/(?<=[\\/])/).flatMap((part, i) => (i ? [html`<wbr />`, part] : [part]));
const nameOf = (path) => path.replaceAll('\\', '/').replace(/\/+$/, '').split('/').at(-1) || path;

function canLocate(target) {
  return !!getState()
    .devices.find((d) => d.id === target.device)
    ?.backends.find((b) => b.id === target.backend)
    ?.methods?.includes('locate');
}

// The device's answer for a path: { path, exists, size }. Older connectors
// cannot say, so the path stays as the agent wrote it.
export async function locateFile(target, path) {
  if (!canLocate(target)) return null;
  const r = await api('read', {
    device: target.device,
    backend: target.backend,
    method: 'locate',
    args: { session: target.session, path },
  });
  return r.data;
}

export async function copyPath(target, path) {
  const found = await locateFile(target, path).catch(() => null);
  await navigator.clipboard.writeText(found?.path || path);
  toast(t('pathCopied'));
}

export function openFile(target, path, anchor) {
  const s = getState();
  if (s.menu === 'file' && s.fileMenu?.path === path && s.fileMenu?.anchor === anchor)
    return setState({ menu: null });
  const r = anchor.getBoundingClientRect();
  setState({
    menu: 'file',
    fileMenu: {
      key: crypto.randomUUID(),
      target,
      path,
      anchor,
      rect: { left: r.left, top: r.top, bottom: r.bottom },
    },
  });
}

const close = () => setState({ menu: null });

function FileCard({ file }) {
  const { target, path, rect } = file;
  const [found, setFound] = useState(undefined); // undefined: asking; null: cannot ask
  const downloadButton = useRef(null);
  useEffect(() => {
    let active = true;
    locateFile(target, path).then(
      (value) => active && setFound(value),
      (error) => active && setFound({ error: error.message }),
    );
    downloadButton.current?.focus();
    // The card is placed against the link; it does not follow a scroll.
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      active = false;
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, []);
  const full = found?.path || path;
  const width = Math.min(340, window.innerWidth - 16);
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
  const below = rect.bottom + 190 < window.innerHeight;
  const style = {
    width: width + 'px',
    left: left + 'px',
    ...(below
      ? { top: rect.bottom + 6 + 'px' }
      : { bottom: window.innerHeight - rect.top + 6 + 'px' }),
  };
  const note =
    found === undefined
      ? t('checkingThePathOnTheDevice')
      : found === null
        ? t('locateRequiresUpdate')
        : found.error
          ? found.error
          : !found.exists
            ? t('theFileWasNotFoundOnTheDevice')
            : '';
  return html`<div
    class="file-card"
    role="dialog"
    aria-label=${t('file') + nameOf(full)}
    style=${style}
    onClick=${(e) => e.stopPropagation()}
  >
    <div class="file-card-head">
      <${Icon} name="file" size=${16} />
      <strong>${nameOf(full)}</strong>
      ${found?.size != null && html`<span class="sub">${bytes(found.size)}</span>`}
    </div>
    <code class="file-card-path" title=${t('clickToSelectTheFullPath')}>${breakable(full)}</code>
    ${note && html`<p class=${found?.error ? 'error' : 'sub'} role="status">${note}</p>`}
    <div class="file-card-actions">
      <button
        type="button"
        onClick=${guard(async () => {
          await navigator.clipboard.writeText(full);
          toast(t('pathCopied'));
          close();
        })}
      >
        <${Icon} name="copy" size=${15} />${t('copyPath')}
      </button>
      <button
        type="button"
        class="primary"
        ref=${downloadButton}
        disabled=${found?.exists === false || !!found?.error}
        onClick=${guard(async () => {
          close();
          await download(target, full);
        })}
      >
        <${Icon} name="download" size=${15} />${t('download')}
      </button>
    </div>
  </div>`;
}

export function FilePopover() {
  const { open, file } = useStore((s) => ({ open: s.menu === 'file', file: s.fileMenu }));
  return open && file ? html`<${FileCard} key=${file.key} file=${file} />` : null;
}

// One row of the file panel: the name, the path to select, copy and download.
export function FileRow({ target, path }) {
  return html`<div class="file-row">
    <${Icon} name="file" size=${16} />
    <span class="file-row-text">
      <span>${nameOf(path)}</span>
      <small>${breakable(path)}</small>
    </span>
    <${IconButton}
      name="copy"
      label=${t('copyPath')}
      onClick=${guard(() => copyPath(target, path))}
    />
    <${IconButton}
      name="download"
      label=${t('download')}
      onClick=${guard(() => download(target, path))}
    />
  </div>`;
}
