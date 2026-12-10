import { html } from '../../vendor/preact-htm.mjs';
import { useStore, setState } from '../store.js';
import { Icon } from '../icons.js';
// One menu is open at a time (state.menu). A document click closes it, see main.js.
export function Menu({ id, label, icon = 'more', placement = 'down', className = '', children }) {
  const open = useStore((s) => ({ open: s.menu === id })).open;
  return html`<div class=${'menu-anchor ' + className}>
    <button
      type="button"
      class=${'icon-button' + (open ? ' selected' : '')}
      aria-haspopup="menu"
      aria-expanded=${open}
      aria-label=${label}
      title=${label}
      onClick=${(e) => {
        e.stopPropagation();
        setState({ menu: open ? null : id });
      }}
    >
      <${Icon} name=${icon} />
    </button>
    ${open &&
    html`<div class=${'menu menu-' + placement} role="menu" onClick=${(e) => e.stopPropagation()}>
      ${children}
    </div>`}
  </div>`;
}
const close = () => setState({ menu: null });
export function MenuItem({
  icon,
  label,
  detail,
  href,
  onClick,
  checked,
  disabled,
  className = '',
}) {
  const body = html`<span class="menu-icon"
      >${checked !== undefined
        ? checked && html`<${Icon} name="check" size=${16} />`
        : icon && html`<${Icon} name=${icon} size=${16} />`}</span
    ><span class="menu-label">${label}</span>${detail != null &&
    html`<span class="menu-detail">${detail}</span>`}`;
  return href
    ? html`<a role="menuitem" class=${'menu-item ' + className} href=${href} onClick=${close}
        >${body}</a
      >`
    : html`<button
        type="button"
        role=${checked !== undefined ? 'menuitemradio' : 'menuitem'}
        aria-checked=${checked}
        disabled=${disabled}
        class=${'menu-item ' + className}
        onClick=${() => {
          close();
          onClick?.();
        }}
      >
        ${body}
      </button>`;
}
export const MenuSeparator = ({ className = '' }) =>
  html`<div class=${'menu-separator ' + className} role="separator"></div>`;
export const MenuNote = ({ children }) => html`<div class="menu-note">${children}</div>`;
