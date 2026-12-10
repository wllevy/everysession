import { homedir } from 'node:os';
import { join } from 'node:path';
import { configRoot } from '../../shared/paths.mjs';

export const configDir = process.env.EVERYSESSION_PROXY_DIR || join(configRoot, 'proxy');
export const legacyConfigPath =
  !process.env.EVERYSESSION_PROXY_DIR &&
  join(homedir(), '.config', 'agent-sessions', 'proxy', 'proxy.json');
export const legacyPorts = {
  codex: { http: 18118, socks: 18119 },
  claude: { http: 18128, socks: 18129 },
  antigravity: { http: 18138, socks: 18139 },
};
export const probes = {
  codex: { trace: 'https://chatgpt.com/cdn-cgi/trace' },
  claude: { trace: 'https://claude.ai/cdn-cgi/trace' },
  antigravity: {
    trace: 'https://www.cloudflare.com/cdn-cgi/trace',
    reach: 'https://cloudcode-pa.googleapis.com/',
  },
};
export const blockedRegions = ['CN', 'HK', 'MO', 'RU', 'BY', 'IR', 'KP', 'SY', 'CU'];
export const traceRegion = (body) => /^loc=([A-Z]{2})\r?$/m.exec(body || '')?.[1] || null;
export const direct = { type: 'direct', name: 'Direct' };
export const backendKind = (entry) => entry.endpoint || 'codex';
export const exitFor = (config, id) => {
  const binding = config.bindings[id];
  return binding && binding !== 'inherit' ? binding : config.default;
};

export function proxyEnvironment(config, id, hubUrl) {
  const address = 'http://127.0.0.1:' + config.ports[id].http;
  const values = {
    HTTP_PROXY: address,
    HTTPS_PROXY: address,
    ALL_PROXY: address,
    NO_PROXY: [
      ...new Set([
        'localhost',
        '127.0.0.1',
        '::1',
        ...(config.noProxy || []),
        ...(hubUrl ? [new URL(hubUrl).hostname] : []),
      ]),
    ].join(','),
  };
  return Object.fromEntries(
    Object.entries(values).flatMap(([key, value]) => [
      [key, value],
      [key.toLowerCase(), value],
    ]),
  );
}

export function migrateConfig(old, entries, startPort = 18118) {
  const previous =
    old?.version === 2
      ? old
      : {
          version: 2,
          proxies: {
            direct,
            ...Object.fromEntries(
              (old?.servers || []).map((id) => [id, { type: 'ssh', name: id, sshAlias: id }]),
            ),
          },
          default: old?.active || 'direct',
          bindings: {},
          ports: {},
          kinds: {},
          ...(old?.blocked_regions ? { blocked_regions: old.blocked_regions } : {}),
        };
  const config = structuredClone(previous);
  config.bindings = {};
  config.ports = {};
  config.kinds = {};
  const used = new Set();
  const first = new Set();
  for (const { id } of entries) {
    const existing = previous.ports[id];
    if (existing) {
      config.ports[id] = existing;
      used.add(existing.http).add(existing.socks);
    }
  }
  // Reserve the three first-of-kind legacy pairs before allocating extra IDs.
  if (old && old.version !== 2) {
    for (const entry of entries) {
      const kind = backendKind(entry);
      if (first.has(kind) || !Object.hasOwn(legacyPorts, kind)) continue;
      first.add(kind);
      const { http, socks } = legacyPorts[kind];
      config.ports[entry.id] = { http: startPort + http - 18118, socks: startPort + socks - 18118 };
      used.add(config.ports[entry.id].http).add(config.ports[entry.id].socks);
    }
  }
  for (const entry of entries) {
    const { id } = entry;
    const kind = backendKind(entry);
    config.kinds[id] = kind;
    config.bindings[id] = previous.bindings[id] ?? old?.agents?.[kind] ?? 'inherit';
    if (Object.hasOwn(config.ports, id)) continue;
    let port = startPort;
    while (used.has(port) || used.has(port + 1)) port += 2;
    config.ports[id] = { http: port, socks: port + 1 };
    used.add(port).add(port + 1);
  }
  return config;
}

export function singConfig(inbounds, outbounds, rules) {
  return {
    log: { disabled: true },
    inbounds,
    outbounds,
    route: { final: outbounds[0].tag, ...(rules ? { rules } : {}) },
  };
}
export const inbound = (type, port, tag) => ({
  type,
  tag,
  listen: '127.0.0.1',
  listen_port: port,
});
export function outbound(proxy, auth, tag = 'exit') {
  if (proxy.type === 'direct') return { type: 'direct', tag };
  return {
    type: proxy.type === 'http' ? 'http' : 'socks',
    tag,
    server: proxy.host,
    server_port: proxy.port,
    ...(proxy.type === 'socks5' ? { version: '5' } : {}),
    ...(auth ? { username: auth.username, password: auth.password } : {}),
  };
}

export function transportConfig(config) {
  const pairs = Object.entries(config.ports);
  return singConfig(
    pairs.map(([id, ports]) => inbound('http', ports.http, id)),
    pairs.map(([id, ports]) =>
      outbound({ type: 'socks5', host: '127.0.0.1', port: ports.socks }, null, id),
    ),
    pairs.map(([id]) => ({ inbound: [id], action: 'route', outbound: id })),
  );
}
