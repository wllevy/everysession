import { appError } from '../shared/errors.mjs';
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const agyReader = fileURLToPath(new URL('./agy-quota.py', import.meta.url));
const percent = (n) => Math.max(0, Math.min(100, n));
const resetTime = (ms) => (Number.isFinite(ms) && ms > 0 ? ms : null);

export function codexQuota(snapshot) {
  const fallback = snapshot.rateLimits;
  const limits = Object.entries(snapshot.rateLimitsByLimitId || {});
  if (!limits.length && fallback) limits.push([fallback.limitId || 'codex', fallback]);
  const groups = limits.map(([id, quota]) => ({
    id,
    label: quota.limitName || (id === 'codex' ? 'Codex' : id),
    windows: [
      ['primary', quota.primary],
      ['secondary', quota.secondary],
    ]
      .filter(([, window]) => Number.isFinite(window?.usedPercent))
      .map(([id, window]) => ({
        id,
        minutes: window.windowDurationMins,
        remainingPercent: percent(100 - window.usedPercent),
        resetsAt: resetTime(window.resetsAt * 1000),
      })),
  }));
  const plan = fallback?.planType || limits.find(([, q]) => q.planType)?.[1].planType;
  return { plan: plan ? plan[0].toUpperCase() + plan.slice(1) : null, groups };
}

const googleGroups = { gemini: 'Gemini models', '3p': 'Third-party models (Claude / GPT)' };
const googleWindows = { '5h': 300, weekly: 10080 };

export function antigravityQuota(snapshot) {
  const groups = new Map();
  for (const [id, window] of Object.entries(snapshot.quota || {})) {
    const parts = /^(.*)-(5h|weekly)$/.exec(id),
      groupId = parts?.[1] || id,
      remainingPercent = Number.isFinite(window?.remaining_fraction)
        ? percent(window.remaining_fraction * 100)
        : null,
      remainingAmount = Number.isFinite(window?.remaining_amount) ? window.remaining_amount : null,
      disabled = window?.disabled === true;
    if (!disabled && remainingPercent === null && remainingAmount === null) continue;
    if (!groups.has(groupId))
      groups.set(groupId, { id: groupId, label: googleGroups[groupId] || groupId, windows: [] });
    groups.get(groupId).windows.push({
      id,
      minutes: googleWindows[parts?.[2]],
      remainingPercent,
      remainingAmount,
      disabled,
      resetsAt: resetTime(Date.parse(window.reset_time)),
    });
  }
  for (const group of groups.values()) group.windows.sort((a, b) => a.minutes - b.minutes);
  const ordered = [...groups.values()].sort((a, b) => (b.id === 'gemini') - (a.id === 'gemini'));
  return { plan: snapshot.plan_tier || null, groups: ordered };
}

export async function readAntigravityQuota(command, env) {
  try {
    const { stdout } = await execute('python3', [agyReader, ...command], {
      cwd: homedir(),
      env,
      timeout: 15000,
      maxBuffer: 65536,
    });
    return antigravityQuota(JSON.parse(stdout));
  } catch {
    throw appError('agyQuotaUnavailable');
  }
}

const claudeWindows = {
  five_hour: ['Subscription quota', 300],
  seven_day: ['Subscription quota', 10080],
  seven_day_opus: ['Opus', 10080],
  seven_day_sonnet: ['Sonnet', 10080],
};

export function claudeRateWindow(info, observedAt = Date.now()) {
  const id = info?.rateLimitType;
  if (!Object.hasOwn(claudeWindows, id)) return null;
  const used = info.utilization;
  const exhausted = info.status === 'rejected';
  if (!exhausted && (!Number.isFinite(used) || used < 0 || used > 1)) return null;
  const [label, minutes] = claudeWindows[id];
  const resetsAt = resetTime(info.resetsAt * 1000);
  if (resetsAt && resetsAt <= observedAt) return null;
  return {
    id,
    label,
    minutes,
    remainingPercent: exhausted ? 0 : percent(100 - used * 100),
    resetsAt,
    observedAt,
  };
}

// Windows from the CLI's /usage data (SDK usage_EXPERIMENTAL…), read on demand
// without a model call. Utilization there is a percentage (0–100), unlike the
// 0–1 fraction of rate_limit_event. Per-model weekly buckets come as a list.
export function claudeUsageWindows(limits, observedAt = Date.now()) {
  const windows = new Map();
  const add = (id, label, minutes, item) => {
    const used = Number.isFinite(item?.utilization_precise)
      ? item.utilization_precise
      : item?.utilization;
    if (!Number.isFinite(used)) return;
    const resetsAt = resetTime(Date.parse(item.resets_at));
    if (resetsAt && resetsAt <= observedAt) return;
    windows.set(id, {
      id,
      label,
      minutes,
      remainingPercent: percent(100 - used),
      resetsAt,
      observedAt,
    });
  };
  for (const [id, [label, minutes]] of Object.entries(claudeWindows))
    add(id, label, minutes, limits?.[id]);
  for (const item of Array.isArray(limits?.model_scoped) ? limits.model_scoped : [])
    if (typeof item?.display_name === 'string' && item.display_name)
      add('model:' + item.display_name, item.display_name, 10080, item);
  return windows;
}

export async function readClaudeAuth(command, env) {
  let raw;
  try {
    ({ stdout: raw } = await execute(command, ['auth', 'status', '--json'], {
      cwd: homedir(),
      env,
      timeout: 10000,
      maxBuffer: 65536,
      windowsHide: true,
    }));
  } catch (error) {
    raw = error.stdout;
  }
  try {
    const status = JSON.parse(raw);
    if (typeof status.loggedIn === 'boolean') return status;
  } catch {}
  throw appError('claudeAuthUnavailable');
}

const isClaudeSubscription = (auth) =>
  auth.loggedIn && auth.authMethod === 'claude.ai' && auth.apiProvider === 'firstParty';

// Keep readings bound to the login with which the native CLI process started.
// Neither field is included in the quota response.
export function claudeSubscriptionKey(auth) {
  if (!isClaudeSubscription(auth) || !(auth.email || auth.orgId)) return null;
  return JSON.stringify([auth.email || null, auth.orgId || auth.orgName || null]);
}

export function claudeSubscription(auth, readings, now = Date.now()) {
  const groups = new Map();
  const subscription = isClaudeSubscription(auth);
  const rawPlan = subscription && (auth.planTier || auth.subscriptionType);
  const plan =
    typeof rawPlan === 'string'
      ? rawPlan.replaceAll('_', ' ').replace(/\b[a-z]/g, (c) => c.toUpperCase())
      : null;
  let observedAt = null;
  for (const [id, window] of subscription ? readings || [] : []) {
    if (window.resetsAt && window.resetsAt <= now) continue;
    if (!window.resetsAt && now - window.observedAt > 5 * 60_000) continue;
    const key = window.label === 'Subscription quota' ? 'claude' : window.label.toLowerCase();
    if (!groups.has(key)) groups.set(key, { id: key, label: window.label, windows: [] });
    const { label, observedAt: at, ...item } = window;
    observedAt = Math.max(observedAt || 0, at);
    groups.get(key).windows.push({ ...item, id });
  }
  for (const group of groups.values()) group.windows.sort((a, b) => a.minutes - b.minutes);
  return {
    plan,
    groups: [...groups.values()],
    observedAt,
    note: !auth.loggedIn
      ? { key: 'claudeSignedOut' }
      : !subscription
        ? { key: 'claudeOtherSignIn' }
        : groups.size
          ? null
          : { key: 'claudeWaitingForQuota' },
  };
}
