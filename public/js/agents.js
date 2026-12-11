const known = {
  codex: {
    name: 'Codex',
    short: 'C',
    hue: 166,
    readOnlyCode: 'codexDesktopReadOnly',
    features: { preserveExecution: true },
    efforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'],
    tiers: ['fast', 'flex'],
  },
  claude: {
    name: 'Claude Code',
    short: 'CC',
    icon: 'claude.svg',
    hue: 21,
    transport: 'SDK',
    compactSetting: 'compactWindow',
    features: { automaticEffort: true, quotaPerDevice: true, copySession: true },
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    tiers: ['fast'],
  },
  antigravity: {
    name: 'Antigravity',
    short: 'A',
    icon: 'google.svg',
    hue: 218,
    transport: 'ACP',
    features: { groupedQuota: true },
    efforts: ['low', 'medium', 'high', 'xhigh'],
  },
};
const knownKinds = Object.keys(known);

// "backend" is the kind field on existing connector hello messages. "id"
// identifies an individual backend for RPC and can differ across devices.
export const agentKind = (backend) =>
  typeof backend === 'string' ? backend : backend?.kind || backend?.backend || backend?.id || '';

export function agentDetails(backend) {
  const kind = agentKind(backend);
  const spec = Object.hasOwn(known, kind) ? known[kind] : {};
  const name = backend?.name || spec.name || kind || '?';
  let hue = 0;
  for (const char of kind) hue = (hue * 31 + char.codePointAt(0)) % 360;
  return {
    kind,
    ...spec,
    name,
    short: spec.short || Array.from(name.trim())[0]?.toUpperCase() || '?',
    hue: spec.hue ?? hue,
  };
}

export const agentName = (backend) => agentDetails(backend).name;
export const agentSupports = (backend, feature) =>
  backend?.[feature] ?? agentDetails(backend).features?.[feature] ?? false;

export function agentOptions(devices, deviceId = '') {
  const byKind = new Map();
  for (const d of devices) {
    if (deviceId && d.id !== deviceId) continue;
    for (const b of d.backends || []) {
      const kind = agentKind(b);
      if (!kind) continue;
      if (!byKind.has(kind)) byKind.set(kind, { ...agentDetails(b), ids: [] });
      const { ids } = byKind.get(kind);
      if (!ids.includes(b.id)) ids.push(b.id);
    }
  }
  return [
    ...knownKinds.flatMap((kind) => (byKind.has(kind) ? [byKind.get(kind)] : [])),
    ...[...byKind.values()].filter(({ kind }) => !Object.hasOwn(known, kind)),
  ];
}
