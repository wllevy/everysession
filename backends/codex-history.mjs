import { appError } from '../shared/errors.mjs';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';

export const unsupportedPagination = (error) =>
  !error.uncertain && /(?:list_turns|paginated_threads) is not supported/i.test(error.message);

export const unsupportedHistory = (error) =>
  unsupportedPagination(error) ||
  (!error.uncertain &&
    /no rollout found|ephemeral threads do not support|not materialized yet;.*unavailable before first user message|method not found|unknown method/i.test(
      error.message,
    ));
export const own = (object, key) => Object.prototype.hasOwnProperty.call(object || {}, key);
export const normalizeTier = (tier) =>
  tier === 'fast' ? 'priority' : tier === 'default' ? null : tier;

// Rollouts contain persisted thread settings, including changes made in the native UI.
// Read appended bytes only; neither browsing nor reconnecting resumes the thread.
export function rolloutSettingsReader() {
  const files = new Map();
  return async (path) => {
    if (!path) return undefined;
    let info;
    try {
      info = await stat(path);
    } catch (e) {
      if (e.code === 'ENOENT') return undefined;
      throw e;
    }
    let entry = files.get(path);
    if (entry?.size === info.size && entry.mtime === info.mtimeMs) return entry.tier;
    if (!entry || info.size <= entry.size) entry = { size: 0, tail: '', tier: undefined };
    let tail = entry.tail;
    let tier = entry.tier;
    if (info.size > entry.size) {
      for await (const chunk of createReadStream(path, {
        start: entry.size,
        end: info.size - 1,
        encoding: 'utf8',
      })) {
        tail += chunk;
        const lines = tail.split('\n');
        tail = lines.pop();
        for (const line of lines) {
          if (!line.includes('thread_settings_applied') && !line.includes('turn_context')) continue;
          try {
            const e = JSON.parse(line);
            const settings =
              e.type === 'event_msg' && e.payload?.type === 'thread_settings_applied'
                ? e.payload.thread_settings
                : e.type === 'turn_context'
                  ? e.payload
                  : null;
            if (own(settings, 'service_tier')) tier = normalizeTier(settings.service_tier);
          } catch {}
        }
      }
    }
    files.set(path, { size: info.size, mtime: info.mtimeMs, tail, tier });
    return tier;
  };
}

// Older/newly-created rollouts may reject both paginated and full-history RPCs.
// Reconstruct public messages only, using real turn IDs and terminal markers.
export async function rolloutTurns(path) {
  if (!path) return [];
  try {
    await stat(path);
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  const turns = [];
  let turn;
  const get = (id) => {
    if (!turn || (id && turn.id !== id)) {
      turn = turns.find((t) => t.id === id);
      if (!turn) {
        turn = { id: id || `legacy-${turns.length}`, status: 'completed', items: [] };
        turns.push(turn);
      }
    }
    return turn;
  };
  const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
  for await (const line of lines) {
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    const p = e.payload;
    if (e.type === 'event_msg' && p?.type === 'task_started') {
      const t = get(p.turn_id);
      t.status = 'inProgress';
      t.startedAt = Date.parse(e.timestamp) / 1000;
    } else if (e.type === 'turn_context' && p?.turn_id) get(p.turn_id);
    else if (e.type === 'event_msg' && ['task_complete', 'turn_aborted'].includes(p?.type)) {
      const t = get(p.turn_id);
      t.status = p.type === 'turn_aborted' ? 'interrupted' : 'completed';
      t.completedAt = Date.parse(e.timestamp) / 1000;
    } else if (
      e.type === 'response_item' &&
      p?.type === 'message' &&
      ['user', 'assistant'].includes(p.role)
    ) {
      const text = (p.content || [])
        .filter((c) => ['input_text', 'output_text', 'text'].includes(c.type))
        .map((c) => c.text || '')
        .join('\n');
      // Environment/instruction context is not a user-authored chat message.
      if (
        p.role === 'user' &&
        /^(?:# AGENTS\.md instructions|<environment_context>|<permissions instructions>)/.test(text)
      )
        continue;
      const t = get();
      t.items.push({
        id: p.id || `${t.id}-${t.items.length}`,
        type: p.role === 'user' ? 'userMessage' : 'agentMessage',
        text,
        phase: p.phase,
      });
    }
  }
  return turns;
}

// Codex.snapshot()/history() page through thread/turns/list, which older and
// newly-created rollouts may reject or answer with an empty page. Try the full
// history, then from the rollout file, without resuming the thread. Returns the
// adapter's original request function for callers that need plain reads.
export function installHistoryFallback(client) {
  const request = client.request.bind(client);
  const fullHistory = async (id) => {
    let thread;
    try {
      ({ thread } = await request('thread/read', { threadId: id, includeTurns: true }));
      if (thread.turns?.length) return thread;
    } catch (e) {
      if (!unsupportedHistory(e)) throw e;
    }
    thread ??= (await request('thread/read', { threadId: id })).thread;
    return { ...thread, turns: await rolloutTurns(thread.path) };
  };
  client.request = async (method, params = {}, execution) => {
    if (method === 'thread/turns/list') {
      const legacy = params.cursor?.startsWith('sessions-legacy:');
      if (!legacy) {
        try {
          const page = await request(method, params);
          if (page.data.length || page.nextCursor || params.cursor) return page;
        } catch (e) {
          if (!unsupportedHistory(e)) throw e;
        }
      }
      const thread = await fullHistory(params.threadId);
      const turns = [...(thread.turns || [])];
      if (params.sortDirection !== 'asc') turns.reverse();
      const offset = legacy ? Number(params.cursor.slice('sessions-legacy:'.length)) : 0;
      if (!Number.isSafeInteger(offset) || offset < 0) throw appError('historyCursorInvalid');
      const limit = params.limit || 20;
      return {
        data: turns.slice(offset, offset + limit),
        nextCursor: offset + limit < turns.length ? `sessions-legacy:${offset + limit}` : null,
      };
    }
    if (method === 'thread/read' && params.includeTurns)
      return { thread: await fullHistory(params.threadId) };
    return request(method, params, execution);
  };
  return request;
}
