import { t, locale, errorText, messageText } from '../i18n/index.js';
import { html, useEffect, useState } from '../../vendor/preact-htm.mjs';
import { api } from '../api.js';
import { date } from '../format.js';
import { Icon } from '../icons.js';
import { paceLabel, quotaPace, timeLeft } from '../quota-pace.js';

import { agentName, agentSupports } from '../agents.js';
import { AgentIcon } from './AgentIcon.js';
const formatNumber = {
  format: (n) => new Intl.NumberFormat(locale(), { maximumFractionDigits: 1 }).format(n),
};
const percent = (n) => formatNumber.format(n) + '%';

function windowTitle({ minutes, remainingAmount }) {
  if (minutes === 10080) return t('weekly');
  if (minutes) return minutes % 60 === 0 ? minutes / 60 + t('hr') : minutes + t('min');
  return remainingAmount != null ? t('balance') : t('quota');
}

// One window as a meter. On weekly windows a tick marks the time left, and the
// stretch between it and the end of the fill shows the pace: solid green where
// quota outlasts the clock, hollow amber hatching where usage has run ahead of
// it. Faint notches mark the days. Other windows show the quota alone.
function QuotaBar({ title, pace, low }) {
  const { remaining, time, difference, left, ticks } = pace;
  const base = time === null ? remaining : Math.min(remaining, time),
    span = time === null ? 0 : Math.abs(remaining - time);
  const summary = [
    t('quotaLeft') + percent(remaining),
    time !== null && t('timeLeft') + percent(time) + '（' + timeLeft(left) + '）',
    difference !== null && paceLabel(difference, true),
  ]
    .filter(Boolean)
    .join(' · ');
  return html`<div
    class="quota-bar"
    data-low=${low}
    data-paced=${time !== null}
    role="meter"
    aria-label=${title + t('remainingQuota')}
    aria-valuemin="0"
    aria-valuemax="100"
    aria-valuenow=${remaining}
    aria-valuetext=${summary}
    title=${summary}
  >
    <div class="quota-bar-track">
      ${base > 0 && html`<span class="quota-bar-fill" style=${{ width: base + '%' }}></span>`}
      ${span >= 0.5 &&
      html`<span
        class="quota-bar-pace"
        data-behind=${difference < 0}
        style=${{ left: base + '%', width: span + '%' }}
      ></span>`}
      ${ticks.map(
        (at) => html`<span key=${at} class="quota-bar-notch" style=${{ left: at + '%' }}></span>`,
      )}
    </div>
    ${time !== null && html`<span class="quota-bar-now" style=${{ left: time + '%' }}></span>`}
  </div>`;
}

function QuotaWindow({ window, now }) {
  const { remainingPercent, remainingAmount, minutes, resetsAt, disabled } = window;
  const title = windowTitle(window);
  const hasPercent = !disabled && remainingPercent != null;
  // Only weekly windows are long enough for pace to mean anything.
  const pace = hasPercent
    ? quotaPace(minutes === 10080 ? window : { remainingPercent }, now)
    : null;
  const low = hasPercent && remainingPercent < 10;
  const resetLeft = Number.isFinite(resetsAt) && resetsAt > now ? resetsAt - now : null;
  return html`<div class="quota-window">
    <div class="quota-line">
      <span>${title}</span>
      <strong class=${low ? 'quota-low' : ''}>
        ${disabled
          ? t('unavailable')
          : hasPercent
            ? t('remaining') + percent(remainingPercent)
            : t('remaining') + formatNumber.format(remainingAmount)}
      </strong>
    </div>
    ${pace && html`<${QuotaBar} title=${title} pace=${pace} low=${low} />`}
    ${!disabled &&
    resetsAt &&
    html`<div class="quota-line quota-window-note">
      <small title=${date(resetsAt) + t('reset')}>
        ${resetLeft ? timeLeft(resetLeft) + t('untilReset') : date(resetsAt) + t('reset')}
      </small>
      ${pace?.difference != null &&
      html`<small title=${paceLabel(pace.difference, true)}>${paceLabel(pace.difference)}</small>`}
    </div>`}
  </div>`;
}

function QuotaProvider({ provider, loading, now }) {
  const { id, data, updatedAt, error, source } = provider;
  const scoped = agentSupports(provider, 'quotaPerDevice');
  return html`<section class="quota-provider">
    <div class="quota-line">
      <h3 class="quota-agent"><${AgentIcon} agent=${provider} />${agentName(provider)}</h3>
      ${data?.plan && html`<span class="quota-plan">${data.plan}</span>`}
    </div>
    ${scoped && source && html`<p class="sub">${t('quotaSource')} ${source}</p>`}
    ${data?.groups.map(
      (group) =>
        html`<div class="quota-group" key=${group.id}>
          ${group.id !== id &&
          html`<h4>
            ${{ gemini: t('quotaGemini'), '3p': t('quotaThirdParty') }[group.id] || group.label}
          </h4>`}
          ${group.windows.map(
            (window) => html`<${QuotaWindow} key=${window.id} window=${window} now=${now} />`,
          )}
          ${!group.windows.length && html`<p class="sub">${t('noQuotaToDisplay')}</p>`}
        </div>`,
    )}
    ${!error &&
    !data?.groups.length &&
    html`<p class="sub">
      ${messageText(data?.note) || (loading ? t('loadingQuota') : t('noQuotaToDisplay'))}
    </p>`}
    ${agentSupports(provider, 'groupedQuota') &&
    data?.groups.length > 0 &&
    html`<p class="sub">${t('groupQuotaHint')}</p>`}
    ${updatedAt &&
    html`<p class="sub">
      ${scoped && !data?.observedAt ? t('signInStatusCheckedAt') : t('checkedAt')}
      ${date(data?.observedAt || updatedAt)}
    </p>`}
    ${error &&
    html`<p class="error" role="status">
      ${updatedAt ? t('refreshFailed') : ''}${errorText(provider)}
    </p>`}
  </section>`;
}

export function Quotas({ device }) {
  const [data, setData] = useState(null),
    [error, setError] = useState(''),
    [loading, setLoading] = useState(true),
    [request, setRequest] = useState(0),
    [now, setNow] = useState(Date.now);

  useEffect(() => {
    const interval = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(interval);
  }, []);

  useEffect(() => {
    let active = true;
    async function load() {
      try {
        if (request === 0) {
          const cached = await api('quotas?device=' + encodeURIComponent(device));
          if (!active) return;
          setData(cached);
          if (!cached.needsRefresh) return;
        }
        const updated = await api('quotas', { force: request > 0, device });
        if (active) setData(updated);
      } catch (e) {
        if (active) setError(e.message);
      } finally {
        if (active) setLoading(false);
      }
    }
    void load();
    return () => {
      active = false;
    };
  }, [request, device]);

  return html`<div class="panel-section quota-panel" aria-busy=${loading}>
    <div class="quota-line quota-toolbar">
      <span class="sub">${data?.source ? t('quotaSource2') + data.source : ''}</span>
      <button
        type="button"
        disabled=${loading || (data && !data.providers.length)}
        onClick=${() => {
          setError('');
          setLoading(true);
          setRequest(request + 1);
        }}
      >
        <${Icon} name="refresh" size=${14} /> ${loading ? t('loading2') : t('refresh')}
      </button>
    </div>
    ${error && html`<p class="error" role="status">${error}</p>`}
    ${data &&
    !data.providers.length &&
    html`<p class="sub">${t('noQuotaSourceDeviceIsConfigured')}</p>`}
    ${data?.providers.map(
      (provider) =>
        html`<${QuotaProvider}
          key=${provider.id}
          provider=${provider}
          loading=${loading}
          now=${now}
        />`,
    )}
  </div>`;
}
