import { appError } from './errors.mjs';
import { executions } from './execution.mjs';

export const MiB = 1024 * 1024;
export const DAY = 86400000;
export const defaults = { uploadMiB: 20, trashDays: 7, execution: 'default' };
const isInt = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
const valid = {
  uploadMiB: (v) => isInt(v, 1, defaults.uploadMiB),
  trashDays: (v) => isInt(v, 1, 365),
  execution: (v) => executions.includes(v),
  model: (v) => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:/@-]{0,119}$/.test(v),
  effort: (v) => ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(v),
  serviceTier: (v) => ['fast', 'flex'].includes(v),
  compactTokens: (v) => isInt(v, 1, 2000000),
  compactWindow: (v) => isInt(v, 100000, 1000000),
};
export const scopes = {
  global: ['execution', 'uploadMiB'],
  device: ['execution', 'trashDays'],
  backend: ['execution', 'model', 'effort', 'serviceTier', 'compactTokens', 'compactWindow'],
};

export function validateSetting(scope, key, value) {
  if (!scopes[scope]?.includes(key)) throw appError('settingUnknown');
  if (value !== null && !valid[key](value)) throw appError('globalSettingInvalid', { key });
}

export function settingsCapabilities(kind, device) {
  return [
    'execution',
    'model',
    'effort',
    ...(kind === 'codex' ? ['serviceTier', 'compactTokens'] : []),
    ...(kind === 'claude' && !device?.fastDisabled ? ['serviceTier'] : []),
    ...(kind === 'claude' && !device?.compactEnvironment ? ['compactWindow'] : []),
  ];
}

export function fileConfig(entry, defaultExecution) {
  return {
    execution: entry.execution,
    executionFallback: defaultExecution,
    maxExecution: entry.maxExecution || 'yolo',
    ...(entry.executable && { executable: entry.executable }),
    ...(entry.configDir && { configDir: entry.configDir }),
    ...(entry.appDataDir && { appDataDir: entry.appDataDir }),
    ...(entry.socketPath && { socketPath: entry.socketPath }),
    hasCommand: !!entry.command,
    hasCredentials: !!entry.credentials,
    compactEnvironment: !!(
      entry.env?.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE || entry.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW
    ),
    fastDisabled:
      !!entry.env?.CLAUDE_CODE_DISABLE_FAST_MODE && entry.env.CLAUDE_CODE_DISABLE_FAST_MODE !== '0',
  };
}

export function resolveBackendSettings(
  capability,
  { global = {}, device = {}, backend = {} } = {},
) {
  const values = {};
  const sources = {};
  const config = capability.fileConfig || {};
  for (const key of capability.settingsOptions || []) {
    const layers = [
      ['config', key === 'execution' ? config.execution : undefined],
      ['backend', backend[key]],
      ['device', device[key]],
      ['global', global[key]],
      [
        'builtin',
        key === 'execution' ? (config.executionFallback ?? defaults.execution) : undefined,
      ],
    ];
    const [source, value] =
      layers.find(([, value]) => value !== undefined && valid[key]?.(value)) || [];
    if (source) {
      sources[key] = source;
      values[key] = value;
    }
    if (key === 'execution' && !capability.executionOptions.includes(values[key])) {
      values[key] = capability.executionOptions.at(-1);
      sources[key] = 'config';
    }
  }
  return { values, sources };
}

export function assertUploadSize(data, megabytes = defaults.uploadMiB) {
  if (typeof data !== 'string') throw appError('uploadSizeLimit', { limit: megabytes });
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length > megabytes * MiB) throw appError('uploadSizeLimit', { limit: megabytes });
  return bytes;
}
