// A stand-in for `agy acp`: an ACP server over stdio keeping conversations in
// <dir>/sessions.json and touching <dir>/conversations/<id>.db as agy does.
//   node dev/fake-agy.mjs <dir> acp [flags]
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { demoCopy } from './demo-copy.mjs';
const copy = demoCopy().agy;
const dir = process.argv[2];
mkdirSync(join(dir, 'conversations'), { recursive: true });
const file = join(dir, 'sessions.json');
const stored = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
const open = new Map();
const MODELS = ['gemini-4-neon', 'claude-opus-5-5'];
const LEVELS = ['low', 'medium', 'high'];
const save = (id) => {
  writeFileSync(file, JSON.stringify(stored));
  writeFileSync(join(dir, 'conversations', id + '.db'), String(stored[id].updates.length));
};
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
const update = (sessionId, u) =>
  send({ method: 'session/update', params: { sessionId, update: u } });
function options(s) {
  return {
    models: {
      currentModelId: `${s.model}-${s.level}`,
      availableModels: MODELS.flatMap((m) =>
        LEVELS.map((l) => ({ modelId: `${m}-${l}`, name: `${m} (${l})` })),
      ),
    },
    configOptions: [
      {
        id: 'model',
        type: 'select',
        currentValue: s.model,
        options: MODELS.map((m) => ({ value: m, name: m.toUpperCase() })),
      },
      {
        id: 'thought_level',
        type: 'select',
        currentValue: s.level,
        options: LEVELS.map((l) => ({ value: l, name: l })),
      },
    ],
  };
}
const delay = (ms, signal) =>
  new Promise((r) => {
    const t = setTimeout(r, ms);
    signal?.addEventListener('abort', () => (clearTimeout(t), r()));
  });
async function prompt(id, params) {
  const s = open.get(id);
  if (!s) throw Error('Session not found');
  const text = params.prompt.find((c) => c.type === 'text')?.text || '';
  const stop = new AbortController();
  s.cancel = () => stop.abort();
  const record = (u) => (update(id, u), s.updates.push(u));
  s.updates.push({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text } });
  stored[id] = s;
  if (text === 'provider warning') {
    for (const part of [
      '\n⚠ FAILED_PRECONDITION (code 400): ',
      'User location is not supported for the API use.\n',
    ])
      record({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: part } });
    save(id);
    return { stopReason: 'end_turn' };
  }
  record({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: copy.thought } });
  const call = 'call_' + randomUUID().slice(0, 8);
  record({
    sessionUpdate: 'tool_call',
    toolCallId: call,
    kind: 'execute',
    name: 'run_command',
    status: 'in_progress',
    title: 'ls',
    rawInput: { CommandLine: 'ls' },
  });
  if (/\bslow(?:ly)?\b|慢/i.test(text)) await delay(3000, stop.signal);
  record({ sessionUpdate: 'tool_call_update', toolCallId: call, status: 'completed' });
  if (stop.signal.aborted) {
    save(id);
    return { stopReason: 'cancelled' };
  }
  if (/\bfail(?:ure)?\b|失败/i.test(text)) {
    save(id);
    throw Object.assign(Error('Resource exhausted'), { code: -32603 });
  }
  for (const part of copy.reply)
    record({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: part } });
  update(id, { sessionUpdate: 'usage_update', used: 1000 * s.updates.length, size: 1048576 });
  s.title ??= text.slice(0, 30);
  s.updatedAt = new Date().toISOString();
  save(id);
  return { stopReason: 'end_turn' };
}
const methods = {
  initialize: () => ({
    protocolVersion: 1,
    agentCapabilities: {
      loadSession: true,
      sessionCapabilities: { list: {}, load: {}, close: {} },
    },
  }),
  authenticate: () => {
    if (process.env.EVERYSESSION_FAKE_AGY_LOGGED_OUT) throw Error('Authentication required');
    return {};
  },
  'session/list': () => ({
    sessions: Object.entries(stored).map(([sessionId, s]) => ({
      sessionId,
      cwd: s.cwd,
      title: s.title,
      updatedAt: s.updatedAt,
    })),
  }),
  'session/new': (p) => {
    const id = randomUUID(),
      s = { cwd: p.cwd, model: 'gemini-4-neon', level: 'high', updates: [] };
    open.set(id, s);
    return { sessionId: id, ...options(s) };
  },
  'session/load': (p) => {
    const s = stored[p.sessionId];
    if (!s) throw Error('Session not found');
    for (const u of s.updates) update(p.sessionId, u);
    open.set(p.sessionId, s);
    return { sessionId: p.sessionId, ...options(s) };
  },
  // As agy does, closing a session ends its running prompt.
  'session/close': (p) => (open.get(p.sessionId)?.cancel?.(), open.delete(p.sessionId), {}),
  'session/set_mode': ({ sessionId, modeId }) => {
    open.get(sessionId).mode = modeId;
    return {};
  },
  'session/set_config_option': (p) => {
    const s = open.get(p.sessionId);
    if (!s) throw Error('Session not found');
    if (p.configId === 'model') s.model = p.value;
    if (p.configId === 'thought_level') s.level = p.value;
    return { configOptions: options(s).configOptions };
  },
  'session/prompt': (p) => prompt(p.sessionId, p),
};
let buffer = '';
process.stdin.on('data', (d) => {
  buffer += d;
  for (let i; (i = buffer.indexOf('\n')) >= 0; ) {
    const line = buffer.slice(0, i);
    buffer = buffer.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.method === 'session/cancel') {
      open.get(m.params.sessionId)?.cancel?.();
      continue;
    }
    if (m.id === undefined) continue;
    Promise.resolve()
      .then(() => {
        if (!methods[m.method]) throw Error('Method not found');
        return methods[m.method](m.params || {});
      })
      .then(
        (result) => send({ id: m.id, result }),
        (e) => send({ id: m.id, error: { code: e.code || -32000, message: e.message } }),
      );
  }
});
