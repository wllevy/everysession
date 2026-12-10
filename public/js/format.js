import { t, locale } from './i18n/index.js';
import { taskState } from './task-state.js';
import { targetKey } from './router.js';
import { stateOf, needsYou, stateLabel } from './session-state.js';
// Device timestamps arrive in seconds, hub timestamps in milliseconds.
const ms = (t) => (t < 1e12 ? t * 1000 : t);
export const date = (value) =>
  value
    ? new Date(ms(value)).toLocaleString(locale(), {
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      })
    : t('notProvided');
export function listDate(value, now = Date.now()) {
  if (!value) return '—';
  const date = new Date(ms(value)),
    today = new Date(now);
  return date.getFullYear() === today.getFullYear() &&
    date.getMonth() === today.getMonth() &&
    date.getDate() === today.getDate()
    ? String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0')
    : date.getMonth() + 1 + '/' + date.getDate();
}
export function ago(value, now = Date.now()) {
  if (!value) return '';
  const elapsed = Math.max(0, now - ms(value));
  if (elapsed < 60000) return t('justNow');
  if (elapsed < 3600000) return Math.floor(elapsed / 60000) + t('minAgo');
  if (elapsed < 86400000) return Math.floor(elapsed / 3600000) + t('hrAgo');
  return listDate(value, now);
}
export function duration(seconds) {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return s + 's';
  if (s < 3600) return Math.floor(s / 60) + 'm' + (s % 60 ? ' ' + (s % 60) + 's' : '');
  return Math.floor(s / 3600) + 'h ' + Math.floor((s % 3600) / 60) + 'm';
}
export const shortPath = (p = '') =>
  p.replaceAll('\\', '/').split('/').filter(Boolean).slice(-2).join('/');
// Turn statuses and operation types. Session states use stateLabel().
export const label = (s) =>
  ({
    inProgress: t('running2'),
    completed: t('completed'),
    failed: t('failed'),
    interrupted: t('interrupted'),
    commandExecution: t('command'),
    mcpToolCall: t('mcpTool'),
    dynamicToolCall: t('toolCall'),
    webSearch: t('search'),
    fileChange: t('fileChanges'),
    reasoning: t('reasoningSummary'),
    plan: t('plan'),
    contextCompaction: t('contextCompacted'),
  })[s] ||
  s ||
  t('unknown');
// Token counts as the agents' own UIs show them: 860, 12.4K, 258K, 1M.
export function tokens(n = 0) {
  if (n < 1000) return String(n);
  if (n < 10000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'K';
  if (Math.round(n / 1000) < 1000) return Math.round(n / 1000) + 'K';
  return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
}
export const bytes = (n = 0) =>
  n >= 1e6 ? (n / 1e6).toFixed(1) + ' MB' : Math.round(n / 1000) + ' KB';
// Why a session is in the "needs you" group, or '' when it is not.
export function attentionReason(row, tasks = []) {
  const state = stateOf(row);
  if (needsYou(state)) return stateLabel(state);
  const key = targetKey(row);
  let reason = '';
  for (const task of tasks) {
    if (targetKey(task) !== key) continue;
    const code = taskState(task).code;
    if (code === 'uncertain') return t('submissionOutcomeNeedsVerification');
    if (code === 'error') reason = t('submissionFailed');
    else if (code === 'failed' && row.unread && !reason) reason = t('runFailed');
  }
  return reason;
}
// The project a session belongs to, named by its folder so a project checked
// out on several devices is one group. Home folders and the folders Codex makes
// for each chat (<...>/Codex/2026-11-18/name) are not projects.
export function projectOf(row) {
  const parts = (row.cwd || '').replaceAll('\\', '/').split('/').filter(Boolean),
    last = parts.at(-1);
  if (!last) return { key: 'none', name: t('unknownDirectory') };
  if (/^codex$/i.test(parts.at(-3)) && /^\d{4}-\d{2}-\d{2}$/.test(parts.at(-2)))
    return { key: 'codex-chat', name: t('temporaryChat') };
  const home = parts.slice(/^[a-z]:$/i.test(parts[0]) ? 1 : 0);
  if (
    (home.length === 2 && /^(home|users)$/i.test(home[0])) ||
    (home.length === 1 && home[0] === 'root')
  )
    return { key: 'home:' + row.device, name: t('homeDirectory') };
  return { key: 'dir:' + last.toLowerCase(), name: last };
}
export const GROUPS = [
  'attention',
  'running',
  'pinned',
  'today',
  'yesterday',
  'week',
  'month',
  'older',
];
// Sessions that need attention, run or are pinned stay on top; the rest are
// grouped by time, or by project with the most recently active first.
export function groupSessions(rows, pins = [], tasks = [], by = 'time', now = Date.now()) {
  const pinSet = new Set(pins.map((p) => JSON.stringify([p.device, p.backend, p.session])));
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const today = start.getTime() / 1000;
  const groups = new Map();
  const add = (key, name, row, extra) => {
    if (!groups.has(key)) groups.set(key, { key, name, rows: [], ...extra });
    groups.get(key).rows.push(row);
  };
  const byTarget = new Map();
  for (const task of tasks) {
    const key = targetKey(task);
    if (!byTarget.has(key)) byTarget.set(key, []);
    byTarget.get(key).push(task);
  }
  for (const r of rows) {
    const state = stateOf(r),
      updated = r.updatedAt < 1e12 ? r.updatedAt : r.updatedAt / 1000;
    const fixed = attentionReason(r, byTarget.get(targetKey(r)))
      ? 'attention'
      : state === 'running'
        ? 'running'
        : pinSet.has(JSON.stringify([r.device, r.backend, r.id]))
          ? 'pinned'
          : '';
    if (by === 'project' && !fixed) {
      const project = projectOf(r);
      add(project.key, project.name, r, { project: true });
    } else {
      const group =
        fixed ||
        (updated >= today
          ? 'today'
          : updated >= today - 86400
            ? 'yesterday'
            : updated >= today - 7 * 86400
              ? 'week'
              : updated >= today - 30 * 86400
                ? 'month'
                : 'older');
      add(group, t('group.' + group), r);
    }
  }
  for (const g of groups.values()) {
    g.rows.sort((a, b) => b.updatedAt - a.updatedAt);
    if (!g.project) continue;
    g.devices = [...new Set(g.rows.map((r) => r.device))];
    // Projects untouched for a month start folded, like the older time group.
    const latest = g.rows[0].updatedAt;
    g.folded = (latest < 1e12 ? latest : latest / 1000) < today - 30 * 86400;
  }
  const rank = (g) => (g.project ? GROUPS.length : GROUPS.indexOf(g.key));
  return [...groups.values()].sort(
    (a, b) => rank(a) - rank(b) || b.rows[0].updatedAt - a.rows[0].updatedAt,
  );
}

// The release number in the text of release.js, as served to a reloaded tab.
export const releaseIn = (text = '') =>
  /\bUI_RELEASE\s*=\s*['"`](\d+\.\d+(?:\.\d+)?)['"`]/.exec(text)?.[1] || null;
