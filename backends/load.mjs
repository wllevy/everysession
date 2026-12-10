import { appError } from '../shared/errors.mjs';
import { CodexBackend } from './codex.mjs';
import { CodexClient } from './codex-client.mjs';
import { ClaudeBackend } from './claude.mjs';
import { AntigravityBackend } from './antigravity.mjs';
import { cacheModels } from './transport.mjs';

export function loadBackend(entry, dataDir) {
  if (entry.execution !== undefined && !['default', 'yolo'].includes(entry.execution))
    throw appError('invalidExecutionMode', { backend: entry.id });
  const kind = entry.endpoint || 'codex';
  if (kind === 'antigravity') return new AntigravityBackend(entry, dataDir);
  if (kind === 'claude') return new ClaudeBackend(entry, dataDir);
  if (kind !== 'codex') throw appError('backendUnsupported', { backend: kind });
  const client = new CodexClient(entry);
  cacheModels(client);
  return new CodexBackend(entry, client);
}
