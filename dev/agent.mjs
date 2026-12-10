// In-process fixtures for the demo and connector integration tests.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { startConnector } from '../agent.mjs';
import { loadBackend } from '../backends/load.mjs';
import { CodexBackend } from '../backends/codex.mjs';
import { createProxyControl } from '../connector/proxy.mjs';
import { ClaudeBackend } from '../backends/claude.mjs';

const config = JSON.parse(readFileSync(process.argv[2], 'utf8'));
await startConnector(
  config,
  async (entry, dataDir) => {
    if (entry.module) {
      const { Codex } = await import(pathToFileURL(entry.module).href);
      return new CodexBackend(
        entry,
        new Codex(entry.endpoint, { device: config.demoProxy ? config.id : undefined }),
      );
    }
    if (entry.sdkModule) {
      const deps = await import(pathToFileURL(entry.sdkModule).href);
      return new ClaudeBackend(entry, dataDir, deps);
    }
    return loadBackend(entry, dataDir);
  },
  config.demoProxy
    ? () => ({
        available: () => true,
        backend: (entry) => entry,
        async request(method) {
          if (method !== 'proxy/status') throw Error('Demo proxy settings are read-only');
          const ids = config.backends.map((entry) => entry.id);
          return {
            demo: true,
            default: 'direct',
            proxies: { direct: { name: 'Direct', type: 'direct', hasSecret: false } },
            bindings: Object.fromEntries(ids.map((id) => [id, 'inherit'])),
            routes: Object.fromEntries(ids.map((id) => [id, { active: 'direct', ready: true }])),
          };
        },
      })
    : createProxyControl,
);
