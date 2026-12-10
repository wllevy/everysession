import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const lines = createInterface({ input: process.stdin });
const past = {
  id: 'past',
  status: 'completed',
  items: [{ type: 'agentMessage', id: 'reply', text: 'done' }],
};
const current = { id: 'current', status: 'inProgress', items: [] };
const thread = {
  id: 'existing',
  cwd: '/tmp',
  model: 'example-model',
  status: { type: 'notLoaded' },
};
const output = (message) => console.log(JSON.stringify(message));
const notify = (method, turn) => output({ method, params: { threadId: 'existing', turn } });
let initialized = false,
  active = false;
const methods = {
  initialize: () => ({}),
  'thread/list': () => ({ data: [thread] }),
  'thread/read': () => ({ thread }),
  'thread/turns/list': () => ({ data: active ? [current, past] : [past] }),
  'thread/items/list': () => ({ data: [{ turnId: 'past', item: past.items[0] }] }),
  'config/read': () => ({ config: {} }),
  'model/list': () => ({
    data: [
      {
        model: 'example-model',
        supportedReasoningEfforts: [{ reasoningEffort: 'high' }],
        serviceTiers: [{ id: 'priority' }],
      },
    ],
  }),
  'thread/resume': () => ({ thread }),
  'thread/start': () => ({ thread: { ...thread, id: 'new' } }),
  'thread/settings/update': () => ({}),
  'turn/start': () => {
    active = true;
    thread.status = { type: 'active' };
    notify('turn/started', current);
    return { turn: current };
  },
  'turn/steer': () => ({ turnId: current.id }),
  'turn/interrupt': () => {
    active = false;
    thread.status = { type: 'idle' };
    notify('turn/completed', { ...current, status: 'interrupted' });
    return {};
  },
  'thread/compact/start': () => ({}),
};
for await (const line of lines) {
  const message = JSON.parse(line);
  const { id, method } = message;
  appendFileSync(process.env.EVERYSESSION_FAKE_CODEX_LOG, line + '\n');
  if (method === 'initialized') initialized = true;
  if (id === undefined) continue;
  if (methods[method] && (initialized || method === 'initialize'))
    output({ id, result: methods[method]() });
  else output({ id, error: { code: -32601, message: 'Method not found or not initialized' } });
}
