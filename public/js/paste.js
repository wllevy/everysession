import { t } from './i18n/index.js';
// Files pasted into the composer, typically a screenshot. Pasting text that
// also carries a picture (a copied document, a spreadsheet range) stays a text
// paste. Screenshots all arrive as "image.png", so they get a name with the
// time of the paste.
export function pastedFiles(clipboard, now = new Date()) {
  const files = [...(clipboard?.files || [])];
  if (!files.length || clipboard.types?.includes('text/plain')) return [];
  const p = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  return files.map((f, i) => {
    if (f.name && f.name !== 'image.png') return f;
    const ext = (f.type.split('/')[1] || 'png').replace('jpeg', 'jpg').replace(/\+.*/, '');
    return new File(
      [f],
      `${t('pastedImagePrefix')}${stamp}${files.length > 1 ? '-' + (i + 1) : ''}.${ext}`,
      {
        type: f.type,
      },
    );
  });
}
