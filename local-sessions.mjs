import { watch, readdirSync, statSync, openSync, readSync, closeSync } from 'node:fs';
import { basename, join, resolve, sep, toNamespacedPath } from 'node:path';

export function sessionId(path, kind = 'codex') {
  const name = basename(String(path).replaceAll('\\', '/'));
  const pattern =
    kind === 'claude'
      ? /^([\da-f-]{36})\.jsonl$/i
      : kind === 'antigravity'
        ? /^([\da-f-]{36})\.db(?:-wal)?$/i
        : /-([\da-f-]{36})(?:_[\da-f-]{36})?\.jsonl$/i;
  return pattern.exec(name)?.[1];
}
// A settings refresh can append records days after the last turn. Walk back
// to the latest activity and turn boundary, ignoring bookkeeping records.
export function rolloutMarker(text, previous = null) {
  let activityAt;
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i]) continue;
    try {
      const e = JSON.parse(lines[i]),
        p = e.payload;
      const boundary =
        e.type === 'event_msg' &&
        ['task_started', 'task_complete', 'turn_aborted'].includes(p?.type);
      if (
        !activityAt &&
        (boundary ||
          e.type === 'response_item' ||
          (e.type === 'event_msg' &&
            ['user_message', 'agent_message', 'item_completed'].includes(p?.type)))
      )
        activityAt = Date.parse(e.timestamp) || undefined;
      if (boundary)
        return {
          running: p.type === 'task_started',
          turnId: p.turn_id || p.turnId,
          type: p.type,
          activityAt,
        };
    } catch {}
  }
  return activityAt ? { ...previous, activityAt } : previous;
}

function readRolloutMarker(path, size, previous) {
  const fd = openSync(path, 'r');
  try {
    // task_complete may include the entire answer. Expand once if the normal
    // tail starts inside a large record or contains only settings updates.
    for (const limit of [64 * 1024, 512 * 1024]) {
      const data = Buffer.alloc(Math.min(size, limit));
      const bytes = readSync(fd, data, 0, data.length, size - data.length);
      const marker = rolloutMarker(data.toString('utf8', 0, bytes), previous);
      if (marker !== previous || size <= limit) return marker;
    }
    return previous;
  } finally {
    closeSync(fd);
  }
}

// Context use from a rollout: the latest token count gives the tokens of the
// last request and the model's window; a later compaction makes the use
// unknown until the next count. Reads backwards, at most `maxBytes`.
export function rolloutContext(path, size, maxBytes = 8 * 1024 * 1024) {
  const fd = openSync(path, 'r');
  try {
    let position = size,
      carry = Buffer.alloc(0);
    while (position > 0 && size - position < maxBytes) {
      const length = Math.min(256 * 1024, position);
      position -= length;
      const chunk = Buffer.alloc(length);
      readSync(fd, chunk, 0, length, position);
      const data = Buffer.concat([chunk, carry]);
      let end = data.length;
      for (let i = data.length - 1; i >= -1; i--) {
        if (i >= 0 && data[i] !== 0x0a) continue;
        if (i < 0 && position > 0) break;
        const line = data.subarray(i + 1, end).toString();
        end = i;
        if (!line.includes('"token_count"') && !line.includes('"compacted"')) continue;
        try {
          const e = JSON.parse(line),
            info = e.payload?.info;
          if (e.type === 'compacted') return { used: null, compacted: true };
          if (e.type === 'event_msg' && e.payload?.type === 'token_count' && info?.last_token_usage)
            return {
              used: info.last_token_usage.total_tokens,
              ...(info.model_context_window ? { window: info.model_context_window } : {}),
            };
        } catch {}
      }
      carry = data.subarray(0, end);
    }
    return null;
  } finally {
    closeSync(fd);
  }
}
export function rolloutStatus(status, marker, mtime, now = Date.now()) {
  if (status?.type === 'active') return status;
  if (marker?.running && now - (marker.activityAt ?? mtime) < 30 * 60 * 1000)
    return { type: 'active', activeFlags: [], derived: true };
  return status || { type: 'notLoaded' };
}
// Quiet writers settle for 500ms; a continuously written file is never postponed
// beyond 2s. Independent sessions cannot suppress each other's final change.
export function coalesceFiles(callback, { quietMs = 500, maxMs = 2000, clock = Date.now } = {}) {
  const slots = new Map();
  const enqueue = (id) => {
    let slot = slots.get(id);
    if (!slot) {
      slot = { at: clock() };
      slots.set(id, slot);
    }
    clearTimeout(slot.timer);
    slot.timer = setTimeout(
      () => {
        slots.delete(id);
        callback(id);
      },
      Math.max(0, Math.min(quietMs, maxMs - (clock() - slot.at))),
    );
    slot.timer.unref?.();
  };
  enqueue.close = () => {
    for (const slot of slots.values()) clearTimeout(slot.timer);
    slots.clear();
  };
  return enqueue;
}

export class LocalSessions {
  constructor({ root, kind = 'codex', onChange, onFallback, quietMs, maxMs }) {
    this.root = resolve(root);
    this.kind = kind;
    this.files = new Map();
    this.tails = new Map();
    this.contexts = new Map();
    this.onFallback = onFallback;
    this.polling = false;
    this.closed = false;
    this.changed = coalesceFiles(onChange, { quietMs, maxMs });
    try {
      this.scan(this.root);
      this.watcher = watch(this.root, { recursive: true }, (_event, file) => {
        if (!file) return;
        const path = resolve(this.root, String(file));
        if (!path.startsWith(this.root + sep)) return;
        try {
          if (statSync(path).isDirectory()) {
            this.scan(path, true);
            return;
          }
        } catch {}
        this.remember(path, true);
      });
      this.watcher.on('error', () => {
        this.watcher?.close();
        this.watcher = null;
        void this.poll();
      });
    } catch {
      this.watcher = null;
    }
    this.timer = setInterval(() => {
      if (!this.watcher) void this.poll();
    }, 3000);
    this.timer.unref();
  }
  scan(directory, notify = false) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) this.scan(path, notify);
      else this.remember(path, notify);
    }
  }
  remember(path, notify = false) {
    const id = sessionId(path, this.kind);
    if (!id) return;
    this.selectFile(id, toNamespacedPath(path));
    if (notify) this.changed(id);
  }
  selectFile(id, path) {
    if (this.files.get(id) === path) return;
    this.files.set(id, path);
    this.tails.delete(id);
    this.contexts.delete(id);
  }
  async poll() {
    if (this.closed || this.polling || !this.onFallback) return;
    this.polling = true;
    try {
      await this.onFallback();
    } catch (e) {
      console.error('session fallback', e.message);
    } finally {
      this.polling = false;
    }
  }
  tail(id) {
    const path = this.files.get(id);
    if (!path) return null;
    try {
      const st = statSync(path),
        previous = this.tails.get(id);
      if (previous?.mtime === st.mtimeMs && previous.size === st.size) return previous;
      const prior = previous && st.size > previous.size ? previous.marker : null;
      const marker = this.kind === 'codex' ? readRolloutMarker(path, st.size, prior) : null;
      const value = { mtime: st.mtimeMs, size: st.size, marker };
      this.tails.set(id, value);
      return value;
    } catch {
      return null;
    }
  }
  // Both updatedAt and mtime include Codex settings changes. recencyAt tracks
  // prompts, while a real turn can finish hours later or run in another process.
  decorate(thread) {
    if (this.kind !== 'codex') return thread;
    // When several rollouts share a thread ID, follow the app-server's choice
    // within the monitored directory, regardless of scan or notification order.
    if (thread.path && sessionId(thread.path) === thread.id) {
      const path = toNamespacedPath(resolve(thread.path));
      if (path.startsWith(toNamespacedPath(this.root) + sep)) this.selectFile(thread.id, path);
    }
    const tail = this.tail(thread.id);
    const activity = Math.floor((tail?.marker?.activityAt || 0) / 1000);
    return {
      ...thread,
      updatedAt: Math.max(thread.recencyAt || 0, activity) || thread.updatedAt,
      status: tail ? rolloutStatus(thread.status, tail.marker, tail.mtime) : thread.status,
    };
  }
  context(id) {
    const path = this.files.get(id);
    if (this.kind !== 'codex' || !path) return null;
    try {
      const st = statSync(path),
        previous = this.contexts.get(id);
      if (previous?.mtime === st.mtimeMs && previous.size === st.size) return previous.value;
      const value = rolloutContext(path, st.size);
      this.contexts.set(id, { mtime: st.mtimeMs, size: st.size, value });
      return value;
    } catch {
      return null;
    }
  }
  marker(id) {
    return this.tail(id)?.marker;
  }
  close() {
    this.closed = true;
    clearInterval(this.timer);
    this.changed.close();
    this.watcher?.close();
  }
}
