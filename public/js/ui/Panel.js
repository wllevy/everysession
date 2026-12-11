import { agentDetails, agentName, agentSupports } from '../agents.js';
import { errorText, t } from '../i18n/index.js';
import { html, useState, useEffect, useMemo, useRef } from '../../vendor/preact-htm.mjs';
import { api, download } from '../api.js';
import { useStore, guard, action, toast, closePanel, browserPreference } from '../store.js';
import { targetKey } from '../router.js';
import { date } from '../format.js';
import { stateOf, isActive, stateLabel } from '../session-state.js';
import { Icon } from '../icons.js';
import { markdown } from './Timeline.js';
import { useDraft } from './Composer.js';
import { TaskList } from './Tasks.js';
import { Quotas } from './Quotas.js';
import { FileRow } from './FileActions.js';
import { panels } from './Session.js';
import {
  settingsSelection,
  effortLabel,
  serviceTiers,
  contextUsage,
  compactionControls,
} from '../settings.js';
function Files({ target, view }) {
  const [path, setPath] = useState(''),
    [draft] = useDraft(target);
  const files = useMemo(
    () => [
      ...new Set(
        [...(view.history || []), ...(view.live?.turns || [])].flatMap((t) =>
          t.items
            .filter((i) => i.type === 'agentMessage' && i.phase !== 'commentary')
            .flatMap((i) => markdown().files(i.text)),
        ),
      ),
    ],
    [view.history, view.live?.turns],
  );
  return html`<div class="panel-section">
    <h3>${t('filesReferencedInResponses')}</h3>
    ${files.map((p) => html`<${FileRow} key=${p} target=${target} path=${p} />`)}${!files.length &&
    html`<p class="sub">${t('noFileReferencesInTheLoadedResponses')}</p>`}
    <h3>${t('getFileByPath')}</h3>
    <form
      class="path-form"
      onSubmit=${guard(async (e) => {
        e.preventDefault();
        await download(target, path);
      })}
    >
      <input
        aria-label=${t('filePath')}
        placeholder=${t('filePathPlaceholder')}
        value=${path}
        onInput=${(e) => setPath(e.target.value)}
      /><button disabled=${!path.trim()}>${t('getFile')}</button>
    </form>
    <p class="sub">${t('deviceFileSizeHint')}</p>
    <h3>${t('pendingAttachments')}</h3>
    ${draft.files.map(
      (f) => html`<p class="file-path">${f.name}<small>${f.path}</small></p>`,
    )}${!draft.files.length && html`<p class="sub">${t('attachFileHint')}</p>`}
  </div>`;
}
// Model, effort and speed apply as soon as they change; each change is one action.
function Settings({ target, thread, capability }) {
  const warning = useStore((s) => browserPreference(s, 'contextWarning'));
  const agent = capability || target.backend;
  const automaticEffort = agentSupports(agent, 'automaticEffort');
  const [models, setModels] = useState([]),
    [value, setValue] = useState({ model: '', effort: automaticEffort ? 'default' : '', tier: '' }),
    [error, setError] = useState(''),
    [status, setStatus] = useState('');
  const editing = useRef(false);
  useEffect(() => {
    void api('read', {
      device: target.device,
      backend: target.backend,
      method: 'models',
      args: { session: target.session },
    })
      .then((r) => setModels(r.data))
      .catch((e) => setError(e.message));
  }, [targetKey(target)]);
  useEffect(() => {
    if (editing.current) return;
    const selected = settingsSelection(thread, models, agent);
    setValue({
      ...selected,
      tier: thread?.serviceTier === 'fast' ? 'priority' : thread?.serviceTier || '',
    });
  }, [
    models,
    thread?.model,
    thread?.reasoningEffort,
    thread?.reasoningEffortSource,
    thread?.serviceTier,
    agent,
  ]);
  const chosen = models.find((m) => m.model === value.model),
    efforts = chosen?.supportedReasoningEfforts || [],
    tiers = serviceTiers(chosen),
    speed = capability?.serviceTier;
  // Keep effort and speed valid for the selected model.
  function normalize(next) {
    const model = models.find((m) => m.model === next.model);
    if (!model) return next;
    const supported = (model.supportedReasoningEfforts || []).some(
      (e) => e.reasoningEffort === next.effort,
    );
    return {
      ...next,
      effort:
        automaticEffort && next.effort === 'default'
          ? 'default'
          : supported
            ? next.effort
            : automaticEffort
              ? 'default'
              : model.defaultReasoningEffort || '',
      tier: next.tier && serviceTiers(model).some((t) => t.id === next.tier) ? next.tier : '',
    };
  }
  const apply = guard(async (patch) => {
    const next = normalize({ ...value, ...patch });
    editing.current = true;
    setValue(next);
    setStatus('applying');
    try {
      await action(
        target,
        'settings',
        {
          model: next.model,
          ...(next.effort ? { effort: next.effort } : {}),
          ...(speed ? { serviceTier: next.tier || null } : {}),
        },
        undefined,
        { quiet: true },
      );
      setStatus('appliedTakesEffectNextTurn');
    } catch (e) {
      setStatus('');
      throw e;
    } finally {
      editing.current = false;
    }
  });
  const busy = status === 'applying',
    context = contextUsage(thread, warning),
    compaction = compactionControls(thread, capability);
  return html`<div class="panel-section">
    <h3>${t('model')}</h3>
    ${error && html`<p class="error">${error}</p>`}
    <label
      >${t('model')}<select
        value=${value.model}
        disabled=${busy || !models.length}
        onChange=${(e) => apply({ model: e.target.value })}
      >
        ${!chosen &&
        html`<option value=${value.model}>${value.model || t('loadingModels')}</option>`}
        ${models.map((m) => html`<option value=${m.model}>${m.displayName || m.model}</option>`)}
      </select></label
    >
    <label
      >${t('reasoningEffort')}<select
        value=${value.effort}
        disabled=${busy || !chosen}
        onChange=${(e) => apply({ effort: e.target.value })}
      >
        ${automaticEffort &&
        html`<option value="default">${t('defaultAutomaticOrInherited')}</option>`}
        ${efforts.map(
          (e) => html`<option value=${e.reasoningEffort}>${e.reasoningEffort}</option>`,
        )}
      </select></label
    >
    ${speed &&
    html`<label
      >${t('speed')}<select
        aria-label=${t('speed')}
        value=${value.tier}
        disabled=${busy || !chosen}
        onChange=${(e) => apply({ tier: e.target.value })}
      >
        <option value="">${t('standard')}</option>
        ${tiers.map((t) => html`<option value=${t.id}>${t.name}</option>`)}
      </select></label
    >`}
    <p class="save-status" role="status">
      ${(status && t(status)) ||
      (speed && thread?.serviceTierSource === 'default' ? t('usingTheDeviceSDefaultSpeed') : '')}
    </p>
    ${automaticEffort &&
    html`<p class="sub">
      ${t('effectiveEffort', {
        effort: effortLabel(thread, agent),
      })}${thread?.reasoningEffortSource
        ? ' · ' +
          ({
            environment: t('fromTheDeviceEnvironment'),
            settings: t('fromDeviceOrProjectSettings'),
            session: t('fromSessionSettings'),
            default: t('usingTheDefaultPolicy'),
          }[thread.reasoningEffortSource] || thread.reasoningEffortSource)
        : ''}
      ${thread?.actualReasoningEffort !== undefined &&
      html`<br />${thread.actualReasoningEffortCurrent ? t('thisTurn') : t('previousTurn')} —
        ${t('actualEffort', { effort: thread.actualReasoningEffort ?? t('unspecified') })}`}
    </p>`}
    ${(context || compaction) && html`<h3>${t('context')}</h3>`}
    ${context &&
    html`<p class=${'context-usage' + (context.high ? ' high' : '')}>${context.detail}</p>`}
    ${compaction && html`<p class="sub">${compaction.hint}</p>`}
    ${compaction?.available &&
    html`<button
      type="button"
      disabled=${isActive(stateOf(thread || {}))}
      onClick=${guard(() => action(target, 'compact'))}
    >
      ${t('compactContext')}
    </button>`}
  </div>`;
}
function Info({ target, thread, row, capability }) {
  const state = stateOf(thread || row || {});
  return html`<dl class="panel-section info-panel">
    ${[
      [t('sessionId'), target.session],
      [t('deviceAgent'), target.device + ' / ' + agentName(capability || target.backend)],
      [t('workingDirectory'), thread?.cwd || row?.cwd],
      [t('lastUpdated'), date(thread?.updatedAt || row?.updatedAt)],
      [t('status'), stateLabel(state) || t('idle')],
    ].map(
      ([key, value]) =>
        html`<div>
          <dt>${key}</dt>
          <dd>${value || t('notProvided')}</dd>
          <button
            type="button"
            class="icon-button"
            aria-label=${t('copy') + key}
            title=${t('copy')}
            onClick=${guard(async () => {
              await navigator.clipboard.writeText(String(value || ''));
              toast(t('copied'));
            })}
          >
            <${Icon} name="copy" size=${15} />
          </button>
        </div>`,
    )}
  </dl>`;
}
export function Panel() {
  const s = useStore((s) => ({
      route: s.route,
      view: s.views[targetKey(s.route)],
      row: s.rows.find((r) => targetKey(r) === targetKey(s.route)),
      capability: s.devices
        .find((d) => d.id === s.route.device)
        ?.backends.find((b) => b.id === s.route.backend),
    })),
    target = s.route,
    view = s.view || {},
    title = panels().find(([id]) => id === target.panel)?.[2];
  return html`<div class="panel-shade" onClick=${closePanel}></div>
    <aside class="panel" role="dialog" aria-label=${title}>
      <header>
        <h2>${title}</h2>
        <button
          type="button"
          class="icon-button"
          aria-label=${t('closePanel')}
          title=${t('closeEsc')}
          onClick=${closePanel}
        >
          <${Icon} name="close" />
        </button>
      </header>
      <div class="panel-scroll">
        ${target.panel === 'files'
          ? html`<${Files} target=${target} view=${view} />`
          : target.panel === 'queue'
            ? html`<${TaskList} target=${target} all />`
            : target.panel === 'settings'
              ? view.live?.thread?.readOnly
                ? html`<p class="sub">
                    ${errorText({
                      code:
                        agentDetails(s.capability || target.backend).readOnlyCode ||
                        'sessionReadOnly',
                    })}
                  </p>`
                : html`<${Settings}
                    key=${targetKey(target)}
                    target=${target}
                    thread=${view.live?.thread}
                    capability=${s.capability}
                  />`
              : target.panel === 'quota'
                ? html`<${Quotas} key=${target.device} device=${target.device} />`
                : html`<${Info}
                    target=${target}
                    thread=${view.live?.thread}
                    row=${s.row}
                    capability=${s.capability}
                  />`}
      </div>
    </aside>`;
}
