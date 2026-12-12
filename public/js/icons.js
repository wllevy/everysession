import { html } from '../vendor/preact-htm.mjs';
// Paths adapted from Lucide (ISC); only the icons this UI uses.
const paths = {
  inbox: 'M3 13 6 4h12l3 9v7H3zM3 13h5l2 3h4l2-3h5',
  search: 'm21 21-4.3-4.3M19 11a8 8 0 1 1-16 0 8 8 0 0 1 16 0',
  filter: 'M4 5h16v2l-6 6v5l-4 2v-7L4 7Z',
  select: 'M10 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7M8 12l4 4L22 6',
  plus: 'M12 5v14M5 12h14',
  back: 'm15 18-6-6 6-6',
  close: 'm18 6-12 12M6 6l12 12',
  send: 'm22 2-7 20-4-9L2 9 22 2ZM22 2 11 13',
  file: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8ZM14 2v6h6',
  folder:
    'M3 6.5A2.5 2.5 0 0 1 5.5 4H9l2 2.5h7.5A2.5 2.5 0 0 1 21 9v8.5a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5Z',
  queue: 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01',
  settings: 'M4 7h10M18 7h2M4 17h4M12 17h8M16 5v4M10 15v4',
  quota: 'M4.9 18a9 9 0 1 1 14.2 0H4.9ZM12 14l3.5-4M12 14h.01',
  info: 'M12 16v-4M12 8h.01M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0',
  pin: 'm16 3 5 5-4 1-3 5-1 4-3-3-7 7 7-7-3-3 4-1 5-3Z',
  attach: 'm21 11-9 9a6 6 0 0 1-8.5-8.5l10-10a4 4 0 0 1 5.7 5.7l-10 10a2 2 0 0 1-2.8-2.8l9-9',
  refresh: 'M20 11a8 8 0 1 0-2 7M20 4v7h-7',
  stop: 'M6 6h12v12H6Z',
  chevron: 'm9 18 6-6-6-6',
  down: 'm6 9 6 6 6-6',
  up: 'm6 15 6-6 6 6',
  sidebar: 'M3 4h18v16H3ZM9 4v16',
  monitor: 'M2 3h20v14H2ZM8 21h8M12 17v4',
  logout: 'M9 21H5V3h4M16 17l5-5-5-5M9 12h12',
  download: 'M12 3v12m-5-5 5 5 5-5M5 17v4h14v-4',
  check: 'm20 6-11 11-5-5',
  copy: 'M9 9h11v11H9ZM5 15H4V4h11v1',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  sun: 'M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4',
  moon: 'M20.9 13a9 9 0 1 1-9.9-9.9A7 7 0 0 0 20.9 13Z',
  auto: 'M12 22a10 10 0 1 0 0-20Zm0-20v20',
  split:
    'M8 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h3M16 3h3a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-3M12 8v8M8 12h8',
};
// Dot glyphs need a heavier stroke to read as dots.
const heavy = new Set(['more']);
export function Icon({ name, size = 18 }) {
  return html`<svg
    width=${size}
    height=${size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width=${heavy.has(name) ? 3 : 1.7}
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
    focusable="false"
  >
    <path d=${paths[name] || paths.info} />
  </svg>`;
}
export function IconButton({
  name,
  label,
  onClick,
  active = false,
  disabled = false,
  className = '',
  size,
}) {
  return html`<button
    type="button"
    class=${'icon-button ' + (active ? 'selected ' : '') + className}
    aria-label=${label}
    aria-pressed=${active ? 'true' : undefined}
    title=${label}
    onClick=${onClick}
    disabled=${disabled}
  >
    <${Icon} name=${name} size=${size} />
  </button>`;
}
