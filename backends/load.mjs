import { appError } from '../shared/errors.mjs';
import { CodexBackend } from './codex.mjs';
import { CodexDesktopClient, windowsCodexCommand } from './codex-desktop.mjs';
import { CodexClient } from './codex-client.mjs';
import { ClaudeBackend } from './claude.mjs';
import { AntigravityBackend } from './antigravity.mjs';
import { cacheModels } from './transport.mjs';

export function loadBackend(entry, dataDir, platform = process.platform) {
  if (entry.execution !== undefined && !['default', 'yolo'].includes(entry.execution))
    throw appError('invalidExecutionMode', { backend: entry.id });
  const kind = entry.endpoint || 'codex';
  if (kind === 'antigravity') return new AntigravityBackend(entry, dataDir);
  if (kind === 'claude') return new ClaudeBackend(entry, dataDir);
  if (kind !== 'codex') throw appError('backendUnsupported', { backend: kind });
  const transport = entry.transport ?? 'daemon';
  if (!['daemon', 'desktop', 'stdio'].includes(transport))
    throw appError('codexTransportUnsupported', { transport });
  const Client =
    transport === 'desktop' || (transport === 'daemon' && platform === 'win32')
      ? CodexDesktopClient
      : CodexClient;
  const config = { ...entry, transport };
  if (platform === 'win32') config.command = windowsCodexCommand(config);
  const client = new Client(config, { platform });
  cacheModels(client);
  return new CodexBackend(entry, client);
}
