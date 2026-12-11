// In-process fixtures for the demo and connector integration tests.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { startConnector } from '../agent.mjs';
import { loadBackend } from '../backends/load.mjs';
import { CodexBackend } from '../backends/codex.mjs';
import { createProxyControl } from '../connector/proxy.mjs';
import { ClaudeBackend } from '../backends/claude.mjs';
import { Backend } from '../backends/base.mjs';
import { demoCopy } from './demo-copy.mjs';

const config = JSON.parse(readFileSync(process.argv[2], 'utf8'));
await startConnector(
  config,
  async (entry, dataDir) => {
    if (entry.demoKind === 'pi') {
      const copy = demoCopy().pi;
      const thread = {
        id: 'review',
        name: copy.title,
        preview: copy.answer,
        cwd: '/workspace/catalog',
        updatedAt: Math.floor(Date.now() / 1000),
        status: { type: 'idle' },
        model: 'demo-local',
        readOnly: true,
      };
      return new Backend(
        entry,
        {
          list: () => [thread],
          models: () => [{ model: 'demo-local', displayName: 'Demo Local' }],
          snapshot: () => ({
            thread,
            turns: [
              {
                id: 'review-turn',
                status: 'completed',
                items: [
                  { id: 'prompt', type: 'userMessage', text: copy.prompt },
                  { id: 'answer', type: 'agentMessage', text: copy.answer, phase: 'final_answer' },
                ],
              },
            ],
          }),
        },
        entry.demoKind,
      );
    }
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
