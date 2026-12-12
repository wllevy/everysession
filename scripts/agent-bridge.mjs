#!/usr/bin/env node
// agent-bridge: lets an agent on any connected device work with the agents on
// every device (Codex, Claude Code, Antigravity) through the EverySession hub:
// start sessions, send them work, wait for and read their answers, move files.
// It talks to the hub through this device's connector (see connector/bridge.mjs),
// so it needs no password; the connector must be running.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

import { bridgeFile } from '../shared/paths.mjs';
import { taskCode } from '../public/js/task-state.js';
import { sessionState } from '../public/js/session-state.js';
const HELP = `everysession-bridge connects to agents on any device through the EverySession Hub.
Sessions use the permission policy configured on their device.

  everysession-bridge devices
  everysession-bridge sessions [device] [agent] [--cwd path] [--search text] [--active] [--archived] [--limit n]
  everysession-bridge show <session> [--turns n] [--all]
  everysession-bridge models <device> <agent>
  everysession-bridge tasks [--active] [--session session]
  everysession-bridge new <device> <agent> <directory> <prompt|-> [--model m] [--effort e] [--permission ask|auto-edit|full] [--file path]... [--wait]
  everysession-bridge send <session> <prompt|-> [--permission ask|auto-edit|full] [--file path]... [--wait]
  everysession-bridge settings <session> [--model m] [--effort e]
  everysession-bridge settings get [device] [agent]
  everysession-bridge settings set <key> <value|reset> [--device device] [--agent agent] [--yes]
  everysession-bridge archive <session>...
  everysession-bridge unarchive <session>...
  everysession-bridge delete <session>... --yes
  everysession-bridge stop <session>
  everysession-bridge wait <task|session> [--timeout seconds]
  everysession-bridge watch <session> [--timeout seconds]
  everysession-bridge push <session> <local-file>
  everysession-bridge pull <session> <remote-path> [local-path]

Use a full session ID, a prefix of at least six characters, or device/agent/ID.
Agent aliases include codex, claude, and agy. Read the prompt from stdin with -.
Exit codes: 0 completed, 1 failed, 2 timed out, 3 awaiting input or approval.
Use --json with new, send, sessions, devices, or show for JSON output.`;

// ---------- arguments ----------
const [cmd, ...rest] = process.argv.slice(2);
const flags = { file: [] },
  pos = [];
const BOOLEAN = ['all', 'active', 'wait', 'json', 'help', 'archived', 'yes'];
for (let i = 0; i < rest.length; i++) {
  const a = rest[i];
  if (a === '-' || !a.startsWith('--')) pos.push(a);
  else if (BOOLEAN.includes(a.slice(2))) flags[a.slice(2)] = true;
  else if (a === '--file') flags.file.push(rest[++i]);
  else flags[a.slice(2)] = rest[++i];
}
class Exit extends Error {
  constructor(message, code = 1) {
    super(message);
    this.code = code;
  }
}
const usage = (text) => {
  throw new Exit('Usage: agent-bridge ' + text);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const note = (text) => console.error(text);

// ---------- transport ----------
const BRIDGE_FILE = bridgeFile;
function bridge() {
  try {
    return JSON.parse(readFileSync(BRIDGE_FILE, 'utf8'));
  } catch {
    throw new Exit(`Missing ${BRIDGE_FILE}. Start the local EverySession connector.`);
  }
}
async function call(path, data, raw = false) {
  const { port, token } = bridge();
  let res;
  for (let attempt = 0; ; attempt++) {
    try {
      res = await fetch(`http://127.0.0.1:${port}/api/${path}`, {
        method: data ? 'POST' : 'GET',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        ...(data ? { body: JSON.stringify(data) } : {}),
      });
      break;
    } catch (e) {
      // Requests carry their own IDs, so one retry cannot run anything twice.
      if (attempt)
        throw new Exit(
          'Could not reach the local connector (' +
            (e.cause?.code || e.message) +
            '). Check that it is running.',
        );
      await sleep(1000);
    }
  }
  if (raw && res.ok) return res;
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Exit(body.error || `HTTP ${res.status}`);
  return body;
}

// ---------- lookups ----------
const AGENT_ALIAS = { agy: 'antigravity', gemini: 'antigravity', cc: 'claude' };
const agentName = (id) => (id === 'antigravity' ? 'agy' : id);
function findBackend(device, agent) {
  const want = AGENT_ALIAS[agent] || agent;
  return (
    device.backends.find((b) => b.id === agent) ||
    device.backends.find((b) => b.id === want) ||
    device.backends.find((b) => b.backend === want)
  );
}
let statusCache;
const status = async () => (statusCache ??= await call('status'));
async function agentOf(device, agent) {
  const d = (await status()).devices.find((x) => x.id === device);
  if (!d)
    throw new Exit(
      `Unknown device ${device}. Available: ${(await status()).devices.map((x) => x.id).join(', ')}`,
    );
  const b = findBackend(d, agent);
  if (!b)
    throw new Exit(
      `Device ${device} has no ${agent} backend. Available: ${d.backends.map((x) => agentName(x.id)).join(', ') || '(device offline)'}`,
    );
  if (!d.online) note(`${device} is offline. Requests will run when it reconnects.`);
  return { device, backend: b.id, capability: b };
}
// <session>: device/agent/id, a full id or a prefix of at least 6 characters.
async function sessionOf(ref) {
  if (!ref) usage('… <session>');
  const parts = ref.split('/');
  if (parts.length === 3) {
    const { device, backend } = await agentOf(parts[0], parts[1]);
    return { device, backend, session: parts[2] };
  }
  const rows = (await call('sessions')).rows;
  const exact = rows.filter((s) => s.id === ref);
  const found = exact.length
    ? exact
    : ref.length >= 6
      ? rows.filter((s) => s.id.startsWith(ref))
      : [];
  if (found.length === 1)
    return {
      device: found[0].device,
      backend: found[0].backend,
      session: found[0].id,
      row: found[0],
    };
  if (found.length > 1)
    throw new Exit(
      'Multiple sessions match. Use the full target:\n' +
        found.map((s) => `  ${s.device}/${agentName(s.backend)}/${s.id}`).join('\n'),
    );
  throw new Exit(`Session ${ref} was not found. For a new session, try device/agent/full-ID.`);
}
const label = (t) => `${t.device}/${agentName(t.backend)}/${t.session}`;

// Which agent session is calling, so the hub can show who asked.
function caller() {
  if (flags.from) {
    const [backend, session] = flags.from.split('/');
    return session ? { backend, session } : { session: backend };
  }
  const env = process.env;
  if (env.CLAUDE_CODE_SESSION_ID) return { backend: 'claude', session: env.CLAUDE_CODE_SESSION_ID };
  if (env.CODEX_THREAD_ID) return { backend: 'codex', session: env.CODEX_THREAD_ID };
  if (env.ANTIGRAVITY_CONVERSATION_ID)
    return { backend: 'antigravity', session: env.ANTIGRAVITY_CONVERSATION_ID };
  return {};
}

// ---------- actions ----------
async function action(target, method, args = {}) {
  return call('action', {
    id: randomUUID(),
    device: target.device,
    backend: target.backend,
    session: target.session,
    method,
    args,
  });
}
const findTask = async (id) =>
  (await call('tasks?id=' + encodeURIComponent(id))).rows.find((t) => t.id === id);
// Actions other than send settle when the hub records the device's result.
async function settle(id, timeout = 120) {
  for (const end = Date.now() + timeout * 1000; Date.now() < end; await sleep(1000)) {
    const t = await findTask(id);
    if (t?.hubState === 'done') return t;
    if (['error', 'uncertain', 'removed'].includes(t?.hubState))
      throw new Exit(t.error || 'The device did not complete this operation (' + t.hubState + ')');
  }
  throw new Exit('Device timed out for task ' + id);
}
async function readText(text) {
  if (text !== '-') return text;
  let s = '';
  for await (const c of process.stdin) s += c;
  return s.trim();
}
// The type agents use to decide how to attach a file (images go in as images).
const MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  pdf: 'application/pdf',
  md: 'text/markdown',
  txt: 'text/plain',
  json: 'application/json',
  csv: 'text/csv',
};
const mimeOf = (path) =>
  MIME[/\.([^./\\]+)$/.exec(path)?.[1]?.toLowerCase()] || 'application/octet-stream';
async function upload(target, file) {
  const path = resolve(file);
  if (!existsSync(path)) throw new Exit('Local file not found: ' + path);
  const data = readFileSync(path);
  const limit = (await status()).uploadMiB ?? 20;
  if (data.length > limit * 1024 * 1024)
    throw new Exit('Files are limited to ' + limit + ' MiB: ' + path);
  const r = await call('upload', {
    device: target.device,
    backend: target.backend,
    session: target.session,
    id: randomUUID(),
    name: basename(path),
    data: data.toString('base64'),
  });
  return { path: r.path, name: r.name, mime: mimeOf(path) };
}
const permissions = new Map([
  ['ask', 'default'],
  ['auto-edit', 'auto-edit'],
  ['full', 'yolo'],
]);
const permissionName = (mode) =>
  [...permissions].find(([, execution]) => execution === mode)?.[0] || 'inherit';
function requestedExecution() {
  if (!Object.hasOwn(flags, 'permission')) return undefined;
  if (!permissions.has(flags.permission)) usage('--permission ask|auto-edit|full');
  return permissions.get(flags.permission);
}
async function manageSessions(method) {
  if (!pos.length || (method === 'delete' && !flags.yes))
    usage(method + ' <session>...' + (method === 'delete' ? ' --yes' : ''));
  const targets = await Promise.all(pos.map(sessionOf));
  let failed = false;
  for (const target of targets) {
    try {
      const { id } = await action(target, method);
      await settle(id);
      console.log(method + ' ' + label(target));
    } catch (error) {
      failed = true;
      note(label(target) + ' — ' + error.message);
    }
  }
  return failed ? 1 : 0;
}
async function send(target, text, files) {
  const execution = requestedExecution();
  const attached = [];
  for (const f of files) attached.push(await upload(target, f));
  const { id } = await action(target, 'send', { text, files: attached, from: caller(), execution });
  return { ...target, task: id, files: attached.map((f) => f.path) };
}

// ---------- reading answers ----------
function stateOf(live) {
  return (
    live.thread?.state ||
    sessionState({ ...live.thread, pendingAction: live.pendingAction, turns: live.turns })
  );
}
const read = (target, method, args = {}) =>
  call('read', {
    device: target.device,
    backend: target.backend,
    method,
    args: { session: target.session, ...args },
  }).then((r) => r.data);
// Recent turns, oldest first.
async function turns(target, n) {
  if (n <= 2) return ((await read(target, 'live')).turns || []).slice(0, n).reverse();
  const page = await read(target, 'history', { limit: n });
  return (page.turns || [])
    .slice()
    .sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0))
    .slice(-n);
}
const clip = (text, n) => (text.length > n ? text.slice(0, n) + '…' : text);
function itemText(i, all) {
  switch (i.type) {
    case 'userMessage':
      return '> ' + (all ? i.text : clip(i.text || '', 600)).replaceAll('\n', '\n> ');
    case 'agentMessage':
      return i.text;
    case 'commandExecution':
      return all
        ? `$ ${clip((i.command || '').split('\n')[0], 200)}${i.exitCode ? `  (exit code ${i.exitCode})` : ''}`
        : null;
    case 'fileChange':
      return (i.changes || []).map((c) => `[${c.kind || 'change'}] ${c.path}`).join('\n');
    case 'mcpToolCall':
    case 'dynamicToolCall':
      return all ? `[tool ${i.tool || i.type}]` : null;
    case 'webSearch':
      return all ? `[search ${i.query || ''}]` : null;
    case 'plan':
      return all && i.text ? '[plan] ' + i.text : null;
    default:
      return null;
  }
}
function turnText(turn, all) {
  const body = (turn.items || [])
    .map((i) => itemText(i, all))
    .filter(Boolean)
    .join('\n\n');
  const tail =
    turn.status === 'inProgress'
      ? '\n\n(Turn still in progress)'
      : turn.status && turn.status !== 'completed'
        ? `\n\n(Turn ${{ failed: 'failed', interrupted: 'interrupted' }[turn.status] || turn.status}${turn.error?.message ? ': ' + turn.error.message : ''})`
        : '';
  return (body || '(No text response)') + tail;
}
// What the other agent is waiting on, and how to answer it.
function pendingText(p, target) {
  const lines = [
    p.kind === 'input' ? 'Waiting for an answer: ' : 'Waiting for approval: ' + (p.title || ''),
  ];
  for (const q of p.questions || []) {
    lines.push('  ' + (q.question || q.header || ''));
    for (const o of q.options || [])
      lines.push(`    - ${o.label}${o.description ? ': ' + o.description : ''}`);
  }
  if (p.kind === 'input')
    lines.push(`Answer: everysession-bridge send ${label(target)} "<your answer>"`);
  return lines.join('\n');
}
async function showSession(target, n = 1, all = false) {
  const live = await read(target, 'live');
  const t = live.thread || {};
  const state = stateOf(live);
  const list = n <= 2 ? (live.turns || []).slice(0, n).reverse() : await turns(target, n);
  if (flags.json)
    return console.log(
      JSON.stringify({
        ...target,
        state,
        permission: permissionName(t.execution),
        thread: t,
        turns: list,
      }),
    );
  console.log(
    `${label(target)} · ${{ running: 'running', input: 'awaiting answer', approval: 'awaiting approval', idle: 'idle' }[state]}` +
      `${t.model ? ' · ' + t.model : ''} · permission: ${permissionName(t.execution)}${t.cwd ? ' · ' + t.cwd : ''}`,
  );
  if (live.pendingAction) console.log(pendingText(live.pendingAction, target));
  for (const turn of list) console.log('\n' + turnText(turn, all || n > 1));
  return state;
}

// ---------- waiting ----------
const TERMINAL = ['completed', 'failed', 'interrupted', 'cancelled'];
const EXIT_FOR = { completed: 0, idle: 0, input: 3, approval: 3 };
async function waitFor(ref, timeout) {
  const end = Date.now() + timeout * 1000;
  let target,
    taskId,
    last = '';
  const task = /^[0-9a-f-]{36}$/i.test(ref) ? await findTask(ref) : null;
  if (task) {
    taskId = task.id;
    target = { device: task.device, backend: task.backend, session: task.session };
  } else target = await sessionOf(ref);
  const say = (s) => s !== last && note(`[${new Date().toLocaleTimeString()}] ${(last = s)}`);
  for (;;) {
    let outcome;
    if (taskId) {
      const t = await findTask(taskId);
      if (!t) throw new Exit('Task not found: ' + taskId);
      const code = taskCode(t);
      if (['error', 'cancelled', 'uncertain'].includes(code))
        throw new Exit(`Task did not complete: ${t.error || t.deviceState || t.hubState}`);
      say(t.deviceState || t.hubState);
      if (TERMINAL.includes(code)) outcome = code;
    }
    if (!outcome) {
      const live = await read(target, 'live');
      const state = stateOf(live);
      // A send still queued on the device has not started; keep waiting.
      const queued =
        !taskId &&
        (await call('tasks?active=1')).rows.some(
          (t) =>
            t.device === target.device &&
            t.backend === target.backend &&
            t.session === target.session &&
            t.method === 'send',
        );
      if (!taskId) say(queued && state === 'idle' ? 'queued' : state);
      if (state === 'input' || state === 'approval') outcome = state;
      else if (!taskId && state === 'idle' && !queued) outcome = 'idle';
    }
    if (outcome) {
      const state = await showSession(target, 1, false);
      return outcome === 'completed' || outcome === 'idle'
        ? (EXIT_FOR[state] ?? 0)
        : (EXIT_FOR[outcome] ?? 1);
    }
    if (Date.now() > end)
      throw new Exit(
        `Timed out while the session is running. Retry with everysession-bridge wait ${taskId || ref}`,
        2,
      );
    await sleep(3000);
  }
}
async function watch(target, timeout) {
  const end = Date.now() + timeout * 1000,
    seen = new Set();
  let first = true;
  for (;;) {
    const live = await read(target, 'live');
    const turn = live.turns?.[0];
    const items = [
      ...(turn?.items || []),
      ...(live.activity?.entries || [])
        .filter((e) => e.turnId === turn?.id)
        .map((e) => e.item)
        .reverse(),
    ];
    for (const i of items) {
      const key = i.id + ':' + (i.text || '').length;
      if (!i.id || seen.has(key)) continue;
      seen.add(key);
      if (first && i.type === 'agentMessage') continue;
      const text = itemText(i, true);
      if (text) console.log(text + '\n');
    }
    first = false;
    const state = stateOf(live);
    if (state !== 'running') {
      console.log(
        `(${{ input: 'awaiting answer', approval: 'awaiting approval', idle: 'finished' }[state]})`,
      );
      return EXIT_FOR[state];
    }
    if (Date.now() > end) throw new Exit('Watch timed out while the session is running.', 2);
    await sleep(3000);
  }
}
const timeout = () => Number(flags.timeout) || 540;

// ---------- commands ----------
const commands = {
  async devices() {
    const s = await status();
    const rows = (await call('sessions')).rows;
    if (flags.json) return console.log(JSON.stringify(s.devices));
    for (const d of s.devices) {
      console.log(
        `${d.id}\t${d.online ? 'online' : 'offline'}\t${d.agentVersion || ''}\t${d.name || ''}`,
      );
      for (const b of d.backends) {
        const running = rows.filter(
          (r) => r.device === d.id && r.backend === b.id && r.state !== 'idle',
        ).length;
        console.log(
          `  ${agentName(b.id)}\t${b.name || b.backend}${running ? `\t${running} sessions running` : ''}`,
        );
      }
    }
  },
  async sessions() {
    const [device, agent] = pos;
    const backend = agent && (AGENT_ALIAS[agent] || agent);
    const cwd = (flags.cwd || '').toLowerCase(),
      search = (flags.search || '').toLowerCase();
    const rows = (await call('sessions')).rows
      .filter((s) => (!device || s.device === device) && (!backend || s.backend === backend))
      .filter((s) => !cwd || (s.cwd || '').toLowerCase().includes(cwd))
      .filter((s) => !search || `${s.title} ${s.preview}`.toLowerCase().includes(search))
      .filter((s) => !!s.archived === !!flags.archived)
      .filter((s) => !flags.active || s.state !== 'idle')
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, Number(flags.limit) || 20);
    if (flags.json)
      return console.log(
        JSON.stringify(rows.map((r) => ({ ...r, permission: permissionName(r.execution) }))),
      );
    for (const s of rows)
      console.log(
        [
          `${s.device}/${agentName(s.backend)}/${s.id}`,
          s.state,
          new Date(s.updatedAt > 1e12 ? s.updatedAt : s.updatedAt * 1000).toLocaleString(),
          s.cwd,
          (s.title || '').slice(0, 60).replace(/\s+/g, ' '),
        ].join('\t'),
      );
  },
  async show() {
    const state = await showSession(await sessionOf(pos[0]), Number(flags.turns) || 1, flags.all);
    return EXIT_FOR[state] === 3 ? 3 : 0;
  },
  async models() {
    const [device, agent] = pos;
    if (!agent) usage('models <device> <Agent>');
    const target = await agentOf(device, agent);
    const r = await call('read', {
      device: target.device,
      backend: target.backend,
      method: 'models',
      args: {},
    });
    for (const m of r.data || [])
      console.log(
        [
          m.model,
          (m.supportedReasoningEfforts || []).map((e) => e.reasoningEffort || e).join(','),
          'default ' + (m.defaultReasoningEffort || '-'),
        ].join('\t'),
      );
  },
  async tasks() {
    const rows = (await call('tasks' + (flags.active ? '?active=1' : ''))).rows
      .filter((t) => !flags.session || t.session.startsWith(flags.session))
      .slice(0, Number(flags.limit) || 30);
    for (const t of rows)
      console.log(
        [
          t.id,
          `${t.device}/${agentName(t.backend)}/${t.session}`,
          t.method,
          t.deviceState || t.hubState,
          (t.text || '').slice(0, 60).replace(/\s+/g, ' '),
        ].join('\t'),
      );
  },
  async new() {
    const [device, agent, cwd, text] = pos;
    if (!text) usage('new <device> <Agent> <directory> <prompt|->');
    const body = await readText(text);
    if (!body) throw new Exit('Prompt is empty');
    const target = await agentOf(device, agent);
    const settings = {
      execution: requestedExecution(),
      ...(flags.model ? { model: flags.model } : {}),
      ...(flags.effort ? { effort: flags.effort } : {}),
    };
    const { id } = await action(target, 'create', { cwd, settings, from: caller() });
    const created = await settle(id);
    const session = created.result?.thread?.id || created.result?.id;
    if (!session) throw new Exit('Created, but no session ID was returned');
    const r = await send(
      { device: target.device, backend: target.backend, session },
      body,
      flags.file,
    );
    return report(r);
  },
  async send() {
    const [ref, text] = pos;
    if (!text) usage('send <session> <prompt|->');
    const target = await sessionOf(ref);
    const body = await readText(text);
    if (!body && !flags.file.length) throw new Exit('Prompt is empty');
    if (target.row && target.row.state !== 'idle') note('Session running. The message was queued.');
    return report(await send(target, body, flags.file));
  },
  async wait() {
    if (!pos[0]) usage('wait <task|session> [--timeout seconds]');
    return waitFor(pos[0], timeout());
  },
  async watch() {
    return watch(await sessionOf(pos[0]), timeout());
  },
  async settings() {
    if (pos[0] === 'get') {
      const view = await call('settings');
      const device = pos[1] && view.devices.find((d) => d.id === pos[1]);
      if (pos[1] && !device) throw new Exit('Unknown device ' + pos[1]);
      const backend = pos[2] && device && findBackend(device, pos[2]);
      if (pos[2] && !backend) throw new Exit('Unknown backend ' + pos[2]);
      console.log(JSON.stringify(backend || device || view, null, 2));
      return;
    }
    if (pos[0] === 'set') {
      const [, key, input] = pos;
      if (!key || input === undefined || (flags.agent && !flags.device))
        usage('settings set <key> <value|reset> [--device device] [--agent agent] [--yes]');
      const target = flags.agent ? await agentOf(flags.device, flags.agent) : null;
      const value =
        input === 'reset'
          ? null
          : key === 'execution'
            ? permissions.get(input) || input
            : ['uploadMiB', 'trashDays', 'compactTokens', 'compactWindow'].includes(key)
              ? Number(input)
              : input;
      if (typeof value === 'number' && !Number.isFinite(value))
        throw new Exit('Expected a number for ' + key);
      const saved = await call('settings', {
        key,
        value,
        device: flags.device,
        backend: target?.backend,
        confirm: !!flags.yes,
      });
      console.log(JSON.stringify(saved, null, 2));
      return;
    }
    const target = await sessionOf(pos[0]);
    if (!(flags.model || flags.effort)) usage('settings <session> [--model m] [--effort e]');
    const { id } = await action(target, 'settings', {
      ...(flags.model ? { model: flags.model } : {}),
      ...(flags.effort ? { effort: flags.effort } : {}),
    });
    await settle(id);
    console.log('Updated ' + label(target));
  },
  archive: () => manageSessions('archive'),
  unarchive: () => manageSessions('unarchive'),
  delete: () => manageSessions('delete'),
  async stop() {
    const target = await sessionOf(pos[0]);
    const { id } = await action(target, 'stop');
    const t = await settle(id);
    console.log(
      t.result?.interrupted === false
        ? 'Queue cleared. No turn was running.'
        : 'Interrupted ' + label(target),
    );
  },
  async push() {
    const [ref, file] = pos;
    if (!file) usage('push <session> <local-file>');
    const r = await upload(await sessionOf(ref), file);
    console.log(r.path);
  },
  async pull() {
    const [ref, path, local] = pos;
    if (!path) usage('pull <session> <remote-path> [local-path]');
    const target = await sessionOf(ref);
    const res = await call('download', { ...target, path }, true);
    const name =
      decodeURIComponent(
        /filename\*=UTF-8''([^;]+)/.exec(res.headers.get('content-disposition') || '')?.[1] || '',
      ) || basename(path);
    const out = resolve(local || name);
    writeFileSync(out, Buffer.from(await res.arrayBuffer()));
    console.log(out);
  },
};
async function report(r) {
  if (flags.json && !flags.wait) return console.log(JSON.stringify(r));
  note(
    `Session ${label(r)}\nTask ${r.task}` +
      (r.files.length ? '\nAttachments ' + r.files.join(', ') : ''),
  );
  if (!flags.wait) return console.log(`Submitted. Wait with everysession-bridge wait ${r.task}`);
  return waitFor(r.task, timeout());
}

try {
  if (!cmd || cmd === 'help' || flags.help || !Object.hasOwn(commands, cmd)) {
    console.log(HELP);
    process.exit(cmd && cmd !== 'help' && !flags.help ? 1 : 0);
  }
  process.exitCode = (await commands[cmd]()) || 0;
} catch (e) {
  console.error(e instanceof Exit ? e.message : e.stack || e.message);
  process.exitCode = e instanceof Exit ? e.code : 1;
}
