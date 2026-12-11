import { agentSupports } from './agents.js';
import { errorText, legacyDefaultModel, t } from './i18n/index.js';
import { tokens } from './format.js';
export function effortLabel(thread, backend) {
  return (
    thread?.reasoningEffort || (agentSupports(backend, 'automaticEffort') ? t('automatic') : '')
  );
}

export function settingsSelection(thread, models, backend) {
  const value = thread?.model;
  const chosen =
    models.find((m) => m.model === value || m.id === value) ||
    (value === 'default' || value === legacyDefaultModel
      ? models.find((m) => m.id === 'default')
      : null) ||
    (!value ? models[0] : null);
  const inherited = thread?.reasoningEffortSource && thread.reasoningEffortSource !== 'session';
  return {
    model: chosen?.model || value || '',
    effort: agentSupports(backend, 'automaticEffort')
      ? inherited
        ? 'default'
        : thread?.reasoningEffort || 'default'
      : thread?.reasoningEffort || chosen?.defaultReasoningEffort || '',
  };
}

export function serviceTiers(model) {
  return (
    model?.serviceTiers?.filter((t) => !['default', 'standard'].includes(t.id)) ||
    (model?.additionalSpeedTiers || []).map((id) => ({
      id: id === 'fast' ? 'priority' : id,
      name: id === 'fast' ? 'Fast' : id,
    }))
  );
}
export function speedLabel(thread) {
  return ['fast', 'priority'].includes(thread?.serviceTier)
    ? 'Fast'
    : thread?.serviceTier && thread.serviceTier !== 'default'
      ? thread.serviceTier
      : '';
}
export function compactionControls(thread, capability) {
  if (!capability?.compact) return null;
  return thread?.desktopOwned
    ? { available: false, hint: errorText({ code: 'codexDesktopCompactUnsupported' }) }
    : { available: true, hint: t('contextCompactionHint') };
}
// Context in use against the model's window. `high` once the use reaches 80%
// of the point where the agent compacts (or of the window).
export function contextUsage(thread, warning = 80) {
  const c = thread?.context;
  if (!c) return null;
  if (c.compacted) return { short: t('compacted'), detail: t('compactionUsageHint') };
  const limit = c.autoCompact || c.window;
  return {
    short: tokens(c.used) + (c.window ? ' / ' + tokens(c.window) : ''),
    detail:
      t('used2') +
      tokens(c.used) +
      (c.window
        ? ' / ' + tokens(c.window) + '（' + Math.round((c.used / c.window) * 100) + '%）'
        : '') +
      (c.autoCompact ? t('compactionAt', { tokens: tokens(c.autoCompact) }) : ''),
    high: !!limit && c.used / limit >= warning / 100,
  };
}
