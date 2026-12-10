import { join } from 'node:path';
import { homedir } from 'node:os';
import { LocalSessions } from '../local-sessions.mjs';
const sessionsRoot = (backend) =>
  backend.entry.sessionsDir ||
  backend.client.sessionsDir ||
  (backend.client.configDir && join(backend.client.configDir, 'projects')) ||
  (backend.kind === 'codex'
    ? join(
        backend.entry.env?.CODEX_HOME || process.env.CODEX_HOME || join(homedir(), '.codex'),
        'sessions',
      )
    : join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects'));
// Pushes index rows to the hub as sessions change, from adapter notifications
// and from local session files (which also reveal work by other processes).
export class IndexMonitor {
  constructor(backends, transmit, change) {
    this.backends = backends;
    this.transmit = transmit;
    this.change = change;
    this.pushing = new Set();
    this.again = new Set();
    this.heads = new Map();
    for (const b of backends.values()) {
      const notify = (m = {}) => {
        const session = m.params?.threadId || m.params?.thread?.id;
        change(b.id, { session });
        if (m.method === 'thread/deleted' && session)
          this.transmit({ type: 'index', backend: b.id, rows: [], removed: [session] });
        else if (['thread/archived', 'thread/unarchived'].includes(m.method) && session)
          void this.push(b, session);
        else if (m.method === 'thread/started' && m.params?.thread && b.client.shared)
          void this.push(b, session, m.params.thread);
        else if (session) b.monitor?.changed(session);
        else if (b.monitor) void b.monitor.poll();
      };
      b.client.on?.('notification', notify);
      b.client.on?.('serverRequest', notify);
    }
    for (const b of backends.values()) {
      if (!b.client.request && !b.client.list) continue;
      b.monitor = new LocalSessions({
        root: sessionsRoot(b),
        kind: b.kind,
        onChange: (id) => void this.push(b, id),
        onFallback: () => this.poll(b),
      });
    }
  }
  // The hub may rely on pushes instead of re-reading whole indexes on every change.
  get complete() {
    return [...this.backends.values()].every((b) => b.monitor);
  }
  // Fallback when files cannot be watched: compare recently updated threads.
  async poll(b) {
    const rows = await b.heads();
    for (const t of new Map(rows.map((t) => [t.id, t])).values()) {
      const thread = await b.threadState(t),
        key = b.id + '|' + t.id;
      const value = JSON.stringify([thread.updatedAt, thread.status]);
      if (this.heads.get(key) === value) continue;
      this.heads.set(key, value);
      await this.push(b, t.id, thread);
    }
  }
  // One push per session at a time; changes during a push trigger one more.
  async push(b, id, thread) {
    const key = b.id + '|' + id;
    if (this.pushing.has(key)) {
      this.again.add(key);
      return;
    }
    this.pushing.add(key);
    try {
      do {
        this.again.delete(key);
        const row = await b.row(id, thread);
        if (row) this.transmit({ type: 'index', backend: b.id, rows: [row] });
        this.change(b.id, { session: id, pushed: true });
        thread = undefined;
      } while (this.again.has(key));
    } catch {
      /* New rollouts can precede their metadata; the next write retries. */
    } finally {
      this.pushing.delete(key);
      this.again.delete(key);
    }
  }
  close() {
    for (const b of this.backends.values()) b.monitor?.close();
  }
}
