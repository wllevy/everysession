import { agentSupports } from '../agents.js';
import { Permission } from './Permission.js';
import { t } from '../i18n/index.js';
import { html, useState, useEffect, useRef } from '../../vendor/preact-htm.mjs';
import { upload } from '../api.js';
import {
  action,
  respond,
  guard,
  toast,
  saved,
  persist,
  getState,
  useStore,
  browserPreference,
} from '../store.js';
import { routeTo, targetKey } from '../router.js';
import { Icon, IconButton } from '../icons.js';
import { effortLabel, speedLabel, contextUsage } from '../settings.js';
import { delivery } from '../inbox.js';
import { pastedFiles } from '../paste.js';
export function useDraft(target) {
  const key = 'draft:' + targetKey(target),
    [draft, set] = useState(() => saved(key, { text: '', files: [] }));
  useEffect(() => {
    const receive = (e) => {
      if (e.detail.key === key) set(e.detail.value);
    };
    window.addEventListener('draft-change', receive);
    return () => window.removeEventListener('draft-change', receive);
  }, [key]);
  const change = (patch) => {
    const value = { ...saved(key, { text: '', files: [] }), ...patch };
    persist(key, value);
    set(value);
    window.dispatchEvent(new CustomEvent('draft-change', { detail: { key, value } }));
  };
  return [draft, change];
}
const touch = matchMedia('(hover: none)');
export function Composer({
  target,
  thread,
  online,
  running,
  stale,
  checking,
  responding,
  onRefresh,
  pending,
  capability,
}) {
  const warning = useStore((s) => browserPreference(s, 'contextWarning'));
  const [draft, change] = useDraft(target),
    [busy, setBusy] = useState(false),
    [uploading, setUploading] = useState(false),
    [confirm, setConfirm] = useState(0),
    [focused, setFocused] = useState(false),
    box = useRef(),
    file = useRef(),
    input = useRef();
  const hasContent = !!draft.text.trim() || draft.files.length > 0,
    // Phones show a single row (attach, input, stop, send) until there is a draft.
    expanded = focused || hasContent || uploading;
  useEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, window.innerHeight * 0.4) + 'px';
  }, [draft.text, expanded]);
  const { hint, question, blocked } = delivery({
    online,
    capability,
    thread,
    pending,
    stale,
    checking,
    running,
    files: draft.files.length,
  });
  const disabled = busy || uploading || !hasContent || blocked || !!(responding && question);
  const send = guard(async () => {
    if (disabled) return;
    setBusy(true);
    const id = draft.requestId || crypto.randomUUID();
    change({ requestId: id });
    try {
      if (question) await respond(target, pending, { [question.id]: draft.text.trim() }, id);
      else await action(target, 'send', { text: draft.text, files: draft.files }, id);
      change({ text: '', files: [], requestId: null });
    } finally {
      setBusy(false);
    }
  });
  const uploadFiles = guard(async (files) => {
    if (!files.length) return;
    setUploading(true);
    try {
      for (const f of files) {
        const result = await upload(target, f, getState().uploadMiB);
        const current = saved('draft:' + targetKey(target), { files: [] });
        change({ files: [...current.files, { ...result, mime: f.type }], requestId: null });
      }
    } finally {
      setUploading(false);
    }
  });
  const attach = (e) => {
    const files = [...e.target.files];
    e.target.value = '';
    void uploadFiles(files);
  };
  // A pasted screenshot or image file becomes an attachment, like one picked.
  const paste = (e) => {
    const files = pastedFiles(e.clipboardData);
    if (!files.length || !online || blocked) return;
    e.preventDefault();
    void uploadFiles(files);
  };
  const stop = guard(async () => {
    if (browserPreference(getState(), 'confirmStop') && Date.now() > confirm) {
      setConfirm(Date.now() + 3000);
      setTimeout(() => setConfirm(0), 3000);
      return;
    }
    setConfirm(0);
    await action(target, 'stop');
  });
  const placeholder = question ? t('enterAnAnswer2') : t('continueThisSession');
  const model = [
    thread?.model,
    effortLabel(thread, capability || target.backend),
    speedLabel(thread),
  ]
    .filter(Boolean)
    .join(' · ');
  const context = contextUsage(thread, warning);
  return html`<div class="composer-area">
    <div
      class=${'composer-hint' + (blocked || !online ? ' warning' : '')}
      role="status"
      id="delivery-hint"
    >
      <${Icon}
        name=${!online || hint === 'sendNextTurn' ? 'queue' : blocked ? 'info' : 'send'}
        size=${13}
      />
      <span>${t(hint)}</span>
      ${online &&
      stale &&
      !checking &&
      html`<button type="button" class="text-button" onClick=${onRefresh}>${t('refresh')}</button>`}
    </div>
    <div
      ref=${box}
      class=${'composer' + (expanded ? ' expanded' : '')}
      onfocusin=${() => setFocused(true)}
      onfocusout=${() =>
        // Let taps on the toolbar land before the layout collapses.
        setTimeout(() => setFocused(box.current?.contains(document.activeElement) || false), 200)}
    >
      ${draft.files.length > 0 &&
      html`<div class="attachment-chips">
        ${draft.files.map(
          (f) =>
            html`<span class="attachment" key=${f.path}>
              <${Icon} name="file" size=${14} />
              <span>${f.name}</span>
              <button
                type="button"
                aria-label=${t('removeAttachment') + f.name}
                onClick=${() =>
                  change({
                    files: draft.files.filter((v) => v.path !== f.path),
                    requestId: null,
                  })}
              >
                <${Icon} name="close" size=${12} />
              </button>
            </span>`,
        )}
      </div>`}
      <textarea
        ref=${input}
        id="prompt"
        aria-label=${t('sendAPrompt')}
        aria-describedby="delivery-hint"
        disabled=${hint === 'answerPrivately' || (blocked && pending?.kind === 'input')}
        placeholder=${placeholder}
        value=${draft.text}
        onInput=${(e) => change({ text: e.target.value, requestId: null })}
        onPaste=${paste}
        onKeyDown=${(e) => {
          // Phones insert a newline on Enter; desktops send with Ctrl/⌘+Enter.
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !touch.matches) {
            e.preventDefault();
            void send();
          }
        }}
        rows="1"
      ></textarea>
      <div class="composer-toolbar">
        <div class="tools-left">
          <input ref=${file} class="file-input" type="file" multiple onChange=${attach} />
          <${IconButton}
            name="attach"
            className="attach-button"
            label=${uploading ? t('uploading2') : t('attachFile')}
            disabled=${!online || uploading || blocked}
            onClick=${() => file.current.click()}
          />
          <a
            class="model-chip"
            href=${routeTo(target, 'settings')}
            title=${t('modelAndReasoningEffort')}
          >
            <span>${model || t('modelSettings')}</span><${Icon} name="down" size=${14} />
          </a>
          <${Permission}
            capability=${capability}
            value=${thread?.execution}
            activeValue=${thread?.runningExecution}
            inheritedMode=${!agentSupports(capability, 'preserveExecution') &&
            thread?.managed &&
            !thread.openInTerminal
              ? capability?.executionMode
              : null}
            running=${running}
            disabled=${!online || stale || checking || !thread}
            onChange=${guard(async (execution) => {
              await action(target, 'permission', { execution }, undefined, { quiet: true });
              if (running) toast(t('permissionNextTurn'));
            })}
          />
          ${context &&
          html`<a
            class=${'context-chip' + (context.high ? ' high' : '')}
            href=${routeTo(target, 'settings')}
            title=${t('context2') + context.detail}
            >${context.short}</a
          >`}
          ${uploading && html`<span class="composer-status">${t('uploading')}</span>`}
        </div>
        <div class="tools-right">
          ${running &&
          online &&
          !stale &&
          !checking &&
          !thread?.openInTerminal &&
          html`<button
            type="button"
            class=${'stop-button' + (confirm ? ' confirm' : '')}
            onClick=${stop}
          >
            <${Icon} name="stop" size=${14} />${confirm ? t('pressAgainToStop') : t('stop')}
          </button>`}
          <button
            type="button"
            class="send-button primary"
            aria-label=${t('send')}
            title=${t('sendCtrlEnter')}
            onClick=${send}
            disabled=${disabled}
            aria-describedby="delivery-hint"
          >
            <${Icon} name="send" size=${17} />
          </button>
        </div>
      </div>
    </div>
  </div>`;
}
