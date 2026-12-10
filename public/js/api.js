import { t, errorText } from './i18n/index.js';
export async function api(path, data) {
  const res = await fetch(
    '/api/' + path,
    data
      ? {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(data),
        }
      : {},
  );
  const result = await res.json();
  if (res.status === 401 && path !== 'login') window.dispatchEvent(new Event('logged-out'));
  if (!res.ok) throw Error(errorText(result) || t('requestFailed'));
  return result;
}
export async function download(target, path) {
  const res = await fetch('/api/download', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...target, path }),
  });
  if (!res.ok) throw Error(errorText(await res.json()) || t('downloadFailed'));
  const blob = await res.blob(),
    url = URL.createObjectURL(blob),
    a = document.createElement('a');
  a.href = url;
  a.download = path.replaceAll('\\', '/').split('/').at(-1);
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export async function imageBlob(target, path, signal) {
  const response = await fetch('/api/preview', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...target, path }),
    signal,
  });
  if (!response.ok) throw Error(errorText(await response.json()) || t('requestFailed'));
  return response.blob();
}
export async function upload(target, file, limit = 20) {
  if (file.size > limit * 1024 * 1024) throw Error(t('settingsUploadExceeded', { limit }));
  const data = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(',')[1]);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
  return api('upload', { ...target, id: crypto.randomUUID(), name: file.name, data });
}
