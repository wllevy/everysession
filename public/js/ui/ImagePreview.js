import { html, useEffect, useRef, useState } from '../../vendor/preact-htm.mjs';
import { imageBlob } from '../api.js';
import { imageType } from '../file-types.js';
import { t } from '../i18n/index.js';
import { browserPreference, useStore } from '../store.js';

export function ImagePreview({ target, path }) {
  const { auto, supported } = useStore((s) => ({
    auto: browserPreference(s, 'imagePreview'),
    supported: s.devices
      .find((d) => d.id === target.device)
      ?.backends.find((b) => b.id === target.backend)
      ?.methods?.includes('previewFile'),
  }));
  const root = useRef(null);
  const [near, setNear] = useState(false),
    [manual, setManual] = useState(false);
  const [url, setUrl] = useState(''),
    [error, setError] = useState(false);
  useEffect(() => {
    if (!auto || !root.current || near) return;
    if (!window.IntersectionObserver) {
      setNear(true);
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setNear(true);
    });
    observer.observe(root.current);
    return () => observer.disconnect();
  }, [near, auto, supported]);

  useEffect(() => {
    if (!supported || !(manual || (near && auto))) return;
    const controller = new AbortController();
    let objectUrl;
    setError(false);
    imageBlob(target, path, controller.signal)
      .then((blob) => {
        if (!controller.signal.aborted) setUrl((objectUrl = URL.createObjectURL(blob)));
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      setUrl('');
    };
  }, [supported, manual, near && auto, target.device, target.backend, target.session, path]);
  if (!supported || !imageType(path)) return null;
  const show = manual || (auto && near);
  return html`<span class="image-preview" ref=${root}>
    ${error
      ? html`<small>${t('settingsPreviewUnavailable')}</small>`
      : show
        ? url
          ? html`<img
              src=${url}
              alt=${path.split(/[\\/]/).at(-1)}
              onError=${() => setError(true)}
            />`
          : html`<small role="status">${t('loading')}</small>`
        : html`<button type="button" class="text-button" onClick=${() => setManual(true)}>
            ${t('settingsLoadImage')}
          </button>`}
  </span>`;
}
