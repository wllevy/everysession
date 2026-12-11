import { agentSupports } from '../agents.js';
import { html } from '../../vendor/preact-htm.mjs';
import { t } from '../i18n/index.js';
import { Icon } from '../icons.js';

const labels = {
  default: ['permissionAsk', 'permissionAskDetail'],
  'auto-edit': ['permissionAutoEdit', 'permissionAutoEditDetail'],
  yolo: ['permissionFull', 'permissionFullDetail'],
};

export function permissionDisplay(backend, selected, inheritedMode) {
  if (Object.hasOwn(labels, selected)) return { mode: selected, text: t(labels[selected][0]) };
  const mode = Object.hasOwn(labels, inheritedMode) ? inheritedMode : null;
  return {
    mode,
    text: t('permissionInherited', {
      mode: t(
        labels[mode]?.[0] ||
          (agentSupports(backend, 'preserveExecution')
            ? 'permissionCodexPolicy'
            : 'permissionAgentPolicy'),
      ),
    }),
  };
}

export function Permission({
  capability,
  value,
  activeValue,
  inheritedMode,
  isNewSession,
  onChange,
  running,
  disabled,
}) {
  if (!capability?.executionOptions?.length) return null;
  const shown = permissionDisplay(capability, running ? activeValue : value, inheritedMode);
  return html`<details
    class="permission-choice"
    onToggle=${({ currentTarget }) => {
      const options = currentTarget.querySelector('[popover]');
      if (!currentTarget.open) {
        options.hidePopover();
        return;
      }
      const anchor = currentTarget.querySelector('summary').getBoundingClientRect();
      const above = anchor.top >= 260;
      options.style.left = Math.max(8, Math.min(anchor.left, innerWidth - 296)) + 'px';
      options.style.top = above ? 'auto' : anchor.bottom + 6 + 'px';
      options.style.bottom = above ? innerHeight - anchor.top + 6 + 'px' : 'auto';
      options.showPopover();
    }}
    onKeyDown=${(event) => {
      if (event.key !== 'Escape' || !event.currentTarget.open) return;
      event.stopPropagation();
      event.currentTarget.open = false;
      event.currentTarget.querySelector('summary').focus();
    }}
  >
    <summary
      class=${'model-chip permission-chip' + (shown.mode === 'yolo' ? ' danger' : '')}
      aria-label=${t('permissionChipLabel', { mode: shown.text })}
      title=${running ? t('permissionNextTurn') : shown.text}
    >
      <span>${shown.text}</span>
      <${Icon} name="down" size=${14} />
    </summary>
    <div class="permission-options" popover="manual">
      ${!value &&
      html`<small
        >${t(isNewSession ? 'permissionNewInheritedHint' : 'permissionInheritedHint')}</small
      >`}
      ${running && html`<small>${t('permissionNextTurn')}</small>`}
      ${capability.executionOptions.map(
        (mode) =>
          html`<button
            key=${mode}
            type="button"
            class=${mode === 'yolo' ? 'danger' : ''}
            aria-pressed=${value === mode}
            disabled=${disabled}
            onClick=${(event) => {
              event.currentTarget.closest('details').open = false;
              if (
                (mode === value && !running) ||
                (mode === 'yolo' && !window.confirm(t('permissionConfirmFull')))
              )
                return;
              void onChange(mode);
            }}
          >
            <strong>${t(labels[mode][0])}</strong>
            <small>
              ${t(
                mode === 'auto-edit' && agentSupports(capability, 'preserveExecution')
                  ? 'permissionCodexAutoEditDetail'
                  : labels[mode][1],
              )}
            </small>
          </button>`,
      )}
    </div>
  </details>`;
}
