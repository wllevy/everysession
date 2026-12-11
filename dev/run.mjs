import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createHub } from '../hub/app.mjs';
import { writeTranscript } from './fake-claude.mjs';
import { demoCopy } from './demo-copy.mjs';
const repo = (path) => fileURLToPath(new URL('../' + path, import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'everysession-dev-'));
const port = Number(process.env.EVERYSESSION_DEV_PORT || process.env.DEV_PORT || 18450);
const copy = demoCopy();
const devices = Object.fromEntries(
  ['demo', 'laptop', 'studio'].map((id) => [id, { name: copy.devices[id], token: 'dev-' + id }]),
);
const hub = createHub({
  origin: `http://127.0.0.1:${port}`,
  port,
  secureCookie: false,
  password: 'dev',
  dataDir: join(dir, 'hub'),
  devices,
});
await new Promise((r) => hub.server.listen(port, '127.0.0.1', r));
// Claude Code on the studio device: synthetic transcripts and a fake SDK.
const claudeConfig = join(dir, 'studio', 'claude'),
  claudeProject = join(dir, 'claude-project');
mkdirSync(claudeProject, { recursive: true });
writeTranscript(claudeConfig, {
  id: '0c1a0de0-0000-4000-8000-000000000001',
  cwd: claudeProject,
  title: copy.claude.title,
  turns: Array.from({ length: 14 }, (_, i) => ({
    prompt: copy.claude.prompts[i % copy.claude.prompts.length],
    answer: copy.claude.answers[i % copy.claude.answers.length],
    tool: i % 3 ? undefined : 'git status',
  })),
});
writeTranscript(claudeConfig, {
  id: '0c1a0de0-0000-4000-8000-000000000002',
  cwd: claudeProject,
  turns: [
    { prompt: copy.claude.releasePrompt, answer: copy.claude.releaseAnswer, tool: 'node --test' },
  ],
  start: Date.now() - 2 * 86400000,
});
const children = [];
for (const id of Object.keys(devices)) {
  const cfg = join(dir, id + '.json');
  writeFileSync(
    cfg,
    JSON.stringify({
      id,
      demoProxy: true,
      url: `ws://127.0.0.1:${port}/agent`,
      token: devices[id].token,
      dataDir: join(dir, id),
      backends: [
        {
          id: 'codex',
          name: 'Codex',
          module: repo('dev/fake-backend.mjs'),
          sessionsDir: join(dir, id, 'sessions'),
        },
        ...(id === 'laptop'
          ? [
              {
                id: 'antigravity',
                name: 'Antigravity',
                endpoint: 'antigravity',
                command: [process.execPath, repo('dev/fake-agy.mjs'), join(dir, id, 'agy')],
                appDataDir: join(dir, id, 'agy'),
              },
              { id: 'pi', name: 'Pi', demoKind: 'pi' },
            ]
          : []),
        ...(id === 'studio'
          ? [
              {
                id: 'claude',
                name: 'Claude Code',
                endpoint: 'claude',
                configDir: claudeConfig,
                sdkModule: repo('dev/fake-claude.mjs'),
              },
            ]
          : []),
      ],
    }),
  );
  const child = spawn(process.execPath, [repo('dev/agent.mjs'), cfg], {
    stdio: ['ignore', 'inherit', 'inherit'],
    env: {
      ...process.env,
      EVERYSESSION_PROXY_DIR: join(dir, id, 'proxy'),
      ...(process.env.EVERYSESSION_DEV_BRIDGE_PORT_START && {
        EVERYSESSION_BRIDGE_PORT:
          Number(process.env.EVERYSESSION_DEV_BRIDGE_PORT_START) + children.length,
      }),
      EVERYSESSION_BRIDGE_FILE: cfg + '.bridge.json',
      EVERYSESSION_DEV_SESSIONS: join(dir, id, 'sessions'),
    },
  });
  children.push(child);
  console.log(id, 'PID', child.pid);
}
console.log(`EverySession Demo: http://127.0.0.1:${port} password: dev (all data is synthetic)`);
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  await Promise.all([
    hub.close(),
    ...children.map(
      (child) =>
        new Promise((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) return resolve();
          child.once('exit', resolve);
          child.kill('SIGTERM');
        }),
    ),
  ]);
  rmSync(dir, { recursive: true, force: true });
  process.exit(0);
}
process.on('SIGINT', close);
process.on('SIGTERM', close);
