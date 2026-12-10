import { t, errorText } from '../i18n/index.js';
import { html, useState, useRef } from '../../vendor/preact-htm.mjs';
import { api } from '../api.js';
import { guard } from '../store.js';
import { label } from '../format.js';
export function Activity({ item, details, onExpand, loading }) {
  const [open, setOpen] = useState(false),
    i = details || item;
  if (i.type === 'reasoning')
    return i.summary?.length ? html`<p class="reasoning">${i.summary.join(' ')}</p>` : null;
  if (i.type === 'contextCompaction') return html`<p class="sub">${t('contextCompacted')}</p>`;
  if (i.type === 'userMessage')
    return html`<div class="activity-user">
      <span class="sub">${t('youAdded')}</span>${i.text}
    </div>`;
  if (i.type === 'agentMessage') return html`<p class="activity-message">${i.text}</p>`;
  if (i.type === 'fileChange')
    return html`<div class="activity-file">
      ${(i.changes || []).map(
        (c) =>
          html`<div><span class="sub">${c.kind || t('change')}</span> <code>${c.path}</code></div>`,
      )}
    </div>`;
  if (i.type === 'plan')
    return html`<div class="plan">
      ${i.text}${(i.plan || []).map(
        (p) => html`<div>${p.status === 'completed' ? '✓' : '○'} ${p.step || p.text}</div>`,
      )}
    </div>`;
  const title =
    i.type === 'commandExecution'
      ? '$ ' + i.command
      : i.type === 'webSearch'
        ? t('search2') + i.query
        : [i.server, i.tool].filter(Boolean).join(' · ') || label(i.type);
  return html`<details
    class="activity"
    open=${open}
    onToggle=${(e) => {
      setOpen(e.currentTarget.open);
      if (e.currentTarget.open && item.hasDetails) onExpand?.();
    }}
  >
    <summary>
      <span class=${'operation-status ' + (i.status === 'inProgress' ? 'running' : '')}
        >${i.status === 'inProgress' ? '◌' : i.exitCode ? '!' : '✓'}</span
      ><code>${title}</code
      ><span class="operation-meta"
        >${[
          i.exitCode != null && 'exit ' + i.exitCode,
          i.durationMs && Math.round(i.durationMs) + 'ms',
        ]
          .filter(Boolean)
          .join(' · ')}</span
      >
    </summary>
    ${open &&
    html`<div class="operation-detail">
      ${i.aggregatedOutput != null
        ? html`<pre>${i.aggregatedOutput || t('noOutput')}</pre>
            ${i.outputTruncated && html`<small>${t('showingTheLast4000Characters')}</small>`}`
        : i.arguments != null
          ? html`<pre>${i.arguments}</pre>
              <pre>${i.result}</pre>`
          : html`<p class="sub">
              ${loading
                ? t('loadingOperationDetails')
                : i.hasDetails
                  ? onExpand
                    ? t('noOutputYetReopenToRefresh')
                    : t('operationDetailsUnsupported')
                  : t('noAdditionalDetails')}
            </p>`}
    </div>`}
  </details>`;
}
// A running turn shows only its latest operations, so the prompt and the
// agent's messages stay in view; the rest open on request.
const LIVE_TAIL = 3;
export function OperationDetails({ target, turn, activity, canItems, inline = [], shown: skip }) {
  // Live activity starts open, finished operations closed; a click overrides both.
  const [toggled, setToggled] = useState(null),
    expanded = toggled ?? !!activity,
    [all, setAll] = useState(false),
    [entries, setEntries] = useState([]),
    [loading, setLoading] = useState(false),
    [error, setError] = useState('');
  const shown =
    activity?.entries ||
    (inline.length ? inline.map((item) => ({ turnId: turn.id, item })).reverse() : entries);
  const pending = useRef();
  const load = () => {
    if (!canItems) return;
    if (pending.current) return pending.current;
    setLoading(true);
    pending.current = (async () => {
      try {
        const r = await api('read', {
          device: target.device,
          backend: target.backend,
          method: 'items',
          args: { session: target.session, turnId: turn.id },
        });
        setEntries(r.data.entries || []);
        setError('');
      } catch (e) {
        setError(e.message);
      } finally {
        setLoading(false);
        pending.current = null;
      }
    })();
    return pending.current;
  };
  const details = new Map(entries.map((e) => [e.item.id, e.item]));
  const list = [...shown].reverse().filter((e) => !skip?.has(e.item.id)),
    hidden = activity && !all ? Math.max(0, list.length - LIVE_TAIL) : 0;
  return html`<div class="operations">
    <button
      class="operation-heading"
      onClick=${() => {
        setToggled(!expanded);
        if (!expanded) void load();
      }}
    >
      ${expanded ? '⌄' : '›'}
      ${activity ? t('currentActivity') : t('operationDetails')}${loading ? t('loading') : ''}</button
    >${expanded &&
    html`<div>
      ${error && html`<p class="sub">${error}</p>`}${hidden > 0 &&
      html`<button type="button" class="operation-more" onClick=${() => setAll(true)}>
        ${t('showEarlierOperations', { count: hidden })}
      </button>`}${!hidden &&
      activity?.limited &&
      html`<small class="sub operation-limit"
        >${t('showingThe30MostRecentOperations')}</small
      >`}${list
        .slice(hidden)
        .map(
          (e) =>
            html`<${Activity}
              key=${e.item.id}
              item=${e.item}
              details=${details.get(e.item.id)}
              onExpand=${canItems ? load : undefined}
              loading=${loading}
            />`,
        )}${activity?.error && html`<p class="sub">${errorText(activity)}</p>`}
    </div>`}
  </div>`;
}
