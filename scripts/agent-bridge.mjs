#!/usr/bin/env node
// agent-bridge: lets an agent on any connected device work with the agents on
// every device (Codex, Claude Code, Antigravity) through the EverySession hub:
// start sessions, send them work, wait for and read their answers, move files.
// It talks to the hub through this device's connector (see connector/bridge.mjs),
// so it needs no password; the connector must be running.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

import { taskCode } from '../public/js/task-state.js';
import { sessionState } from '../public/js/session-state.js';
import { delivery } from '../public/js/inbox.js';
import { call, Exit, pause, startWait } from './bridge-client.mjs';
import { detailTurn, matchesTurn, recentTurns, taskTurn } from './bridge-history.mjs';

const HELP = `agent-bridge connects to sessions through the local EverySession connector.

  agent-bridge devices
  agent-bridge sessions [device] [agent] [--cwd path] [--search text] [--active] [--archived] [--limit n]
  agent-bridge show <session> [--turns n] [--all]
  agent-bridge send <session> <prompt|-> [--file path]... [--wait]
  agent-bridge new <device> <agent> <directory> <prompt|-> [--model m] [--effort e] [--wait]
  agent-bridge wait <task|session> [--timeout seconds]
  agent-bridge tasks [--session session] [--active] [--limit n]
  agent-bridge stop <session>

Use device/agent/ID or a unique ID (prefix >= 6). Use - to read from stdin.
Wait on a task for its turn, or a session for idle. Several sends can share a turn.
Use --json for devices, sessions, show, tasks, send, new or wait.
Exit codes: 0 success, 1 failed, 2 timed out, 3 awaiting input or approval.
For watch, push, pull, models, settings and session management: agent-bridge help --all`;
const EXTRA = `
  agent-bridge watch <session> [--timeout seconds]
  agent-bridge push <session> <local-file>
  agent-bridge pull <session> <remote-path> [local-path]
  agent-bridge models <device> <agent>
  agent-bridge settings <session> [--model m] [--effort e]
  agent-bridge settings get [device] [agent]
  agent-bridge settings set <key> <value|reset> [--device device] [--agent agent] [--yes]
  agent-bridge archive <session>...
  agent-bridge unarchive <session>...
  agent-bridge delete <session>... --yes

send and new accept --file path (repeatable) and --permission ask|auto-edit|full.
send answers a blocking question. Use a JSON object keyed by question ID for several.
Approvals and secret input stay in the original client or web UI.
Agent aliases: codex, claude, cc, gemini, agy.`;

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
const usage = (text) => {
  throw new Exit('Usage: agent-bridge ' + text);
};
const note = (text) => console.error(text);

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
  return { device, backend: b.id, capability: b, online: d.online };
}
// <session>: device/agent/id, a full id or a prefix of at least 6 characters.
async function sessionOf(ref) {
  if (!ref) usage('… <session>');
  const parts = ref.split('/');
  let scoped;
  if (parts.length === 3) {
    const { device, backend } = await agentOf(parts[0], parts[1]);
    ref = parts[2];
    if (!ref) usage('device/agent/ID');
    scoped = { device, backend, session: ref };
    if (ref.length < 6 || /^[a-f0-9-]{36}$/i.test(ref)) return scoped;
  }
  const rows = (await call('sessions')).rows.filter(
    (s) => !scoped || (s.device === scoped.device && s.backend === scoped.backend),
  );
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
    };
  if (found.length > 1)
    throw new Exit(
      'Multiple sessions match. Use the full target:\n' +
        found.map((s) => `  ${s.device}/${agentName(s.backend)}/${s.id}`).join('\n'),
    );
  if (scoped) return scoped;
  throw new Exit(`Session ${ref} was not found. For a new session, try device/agent/full-ID.`);
}
const label = (t) => `${t.device}/${agentName(t.backend)}/${t.session}`;

// Which agent session is calling, so the hub can show who asked.
function caller() {
  if (flags.from) {
    const parts = flags.from.split('/');
    const [backend, session] = parts.slice(-2);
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
async function taskRows(target, { active = false, recent = 500 } = {}) {
  const params = new URLSearchParams({ recent });
  if (active) params.set('active', '1');
  if (target) for (const key of ['device', 'backend', 'session']) params.set(key, target[key]);
  return (await call('tasks?' + params)).rows;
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
function privateInput(p) {
  return p?.isSecret || p?.questions?.some((q) => q.isSecret);
}
function answers(p, text) {
  const questions = p.questions || [];
  if (!questions.length || questions.some((q) => q.id == null))
    throw new Exit('Answer in the original client.', 3);
  if (questions.length === 1) return { [questions[0].id]: text };
  let values;
  try {
    values = JSON.parse(text);
  } catch {}
  if (
    !values ||
    Array.isArray(values) ||
    typeof values !== 'object' ||
    Object.keys(values).length !== questions.length ||
    !questions.every((q) => typeof values[q.id] === 'string' && values[q.id].trim())
  ) {
    throw new Exit(
      'Answer all questions with a JSON object keyed by ID: ' +
        questions.map((q) => q.id).join(', '),
      3,
    );
  }
  return values;
}

async function send(target, text, files, created = false) {
  const execution = requestedExecution();
  const { online, capability } = await agentOf(target.device, target.backend);
  // Resolve the live request before uploading files or queuing a message.
  // A response is bound to its question ID and can never become a new prompt.
  if (!created && online) {
    const view = reader(target);
    const live = await view.read('live');
    const p = live.pendingAction,
      state = stateOf(live);
    const route = delivery({
      online,
      capability,
      thread: live.thread,
      pending: p,
      stale: view.cached,
      running: state === 'running',
      files: files.length,
    });
    if (route.blocked || state === 'input' || state === 'approval') {
      if (
        !route.blocked &&
        (route.question || route.hint === 'answerFirst') &&
        !files.length &&
        execution === undefined &&
        text.trim()
      ) {
        const turnId = live.turns?.find((t) => t.status === 'inProgress')?.id;
        const { id } = await action(target, 'respond', {
          actionId: p.id,
          answer: answers(p, text),
          turnId,
          from: caller(),
        });
        await settle(id);
        return { ...target, task: id, files: [], delivery: 'answered', turnId };
      }
      if (view.cached)
        throw new Exit('Only a cached session is available. Check again before sending.');
      if (live.thread.readOnly) throw new Exit('This session is read-only.');
      throw new Exit(
        p ? pendingText(p, target) : 'Check the pending request in the original client.',
        3,
      );
    }
  }
  const attached = [];
  for (const f of files) attached.push(await upload(target, f));
  const { id } = await action(target, 'send', { text, files: attached, from: caller(), execution });
  const result = { ...target, task: id, files: attached.map((f) => f.path) };
  if (!online) return { ...result, delivery: 'waiting-device' };
  if (flags.wait) return result;
  // A Hub acknowledgement alone says nothing about steering. Give the
  // connector a short opportunity to report how it handled this input.
  let receipt;
  for (const ms of [60, 150, 320]) {
    await sleep(ms);
    try {
      receipt = await findTask(id);
    } catch {
      // Already submitted. Return the ID even when the first receipt is delayed.
      break;
    }
    if (!receipt) break;
    const code = taskCode(receipt);
    if (['error', 'cancelled', 'uncertain', 'failed', 'interrupted'].includes(code))
      throw new Exit(`Task ${id}: ${receipt.error || code}`);
    if (receipt.delivery || ['started', 'completed'].includes(code)) break;
  }
  return {
    ...result,
    delivery: receipt?.delivery || (receipt?.turnId ? 'accepted' : 'submitted'),
    turnId: receipt?.turnId,
  };
}

// ---------- reading answers ----------
function stateOf(live) {
  return (
    live.thread?.state ||
    sessionState({ ...live.thread, pendingAction: live.pendingAction, turns: live.turns })
  );
}

// Summarize freshness across all pages, including cached detail pages.
function reader(target) {
  const view = {
    cached: false,
    syncedAt: undefined,
    async read(method, args = {}) {
      const r = await call('read', {
        device: target.device,
        backend: target.backend,
        method,
        args: { session: target.session, ...args },
        fresh: true,
      });
      if (r.cached) view.cached = true;
      if (r.syncedAt) view.syncedAt = Math.min(view.syncedAt ?? Infinity, r.syncedAt);
      return r.data;
    },
  };
  return view;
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
  if (p.originClientOnly || p.id == null) return 'Respond in the client that started this turn.';
  if (privateInput(p)) return 'Waiting for private input. Answer in the original client.';
  if (p.kind !== 'input') return 'Waiting for approval in the web UI or original client.';
  const lines = ['Waiting for an answer:'];
  const questions = p.questions || [];
  for (const q of questions) {
    lines.push('  ' + (questions.length > 1 ? q.id + ': ' : '') + (q.question || q.header || ''));
    for (const o of q.options || [])
      lines.push(`    - ${o.label}${o.description ? ': ' + o.description : ''}`);
  }
  if (questions.length && p.isBlocking !== false)
    lines.push(
      `Answer with agent-bridge send ${label(target)} - (${questions.length === 1 ? 'text' : 'JSON object keyed by question ID'}, no attachments or permission override).`,
    );
  else lines.push('Answer in the original client.');
  return lines.join('\n');
}

const source = (from) =>
  from?.session && (from.backend && from.device ? label(from) : from.session);

async function display(target, view, live, list, { task, all = false } = {}) {
  const t = live.thread || {};
  const state = task
    ? task.method === 'respond'
      ? list[0].status
      : taskCode(task)
    : stateOf(live);
  const p = !task && live.pendingAction;
  if (all && (await agentOf(target.device, target.backend)).capability.methods?.includes('items')) {
    for (let i = 0; i < list.length; i++) list[i] = await detailTurn(view.read, list[i]);
  }
  const rows = task ? [task] : list.length ? await taskRows(target) : [];
  for (const turn of list) {
    const senders = [
      ...new Set(
        rows
          .filter((r) => matchesTurn(turn, r.turnId))
          .map((r) => source(r.from))
          .filter(Boolean),
      ),
    ];
    if (senders.length) turn.sources = senders;
  }
  const { cached, syncedAt } = view;
  if (flags.json) {
    console.log(
      JSON.stringify({
        ...target,
        state,
        cached,
        syncedAt,
        ...(task
          ? {
              task: task.id,
              turnId: list[0].id,
              delivery: task.delivery,
              request: task.text || undefined,
            }
          : {
              permission: permissionName(t.execution),
              thread: t,
              pendingAction: p
                ? privateInput(p)
                  ? { kind: p.kind, isSecret: true }
                  : p
                : undefined,
            }),
        turns: list,
      }),
    );
  } else {
    const status = task
      ? `task ${task.id} · ${state} · turn ${list[0].id}`
      : `${state}${t.model ? ' · ' + t.model : ''} · permission: ${permissionName(t.execution)}${t.cwd ? ' · ' + t.cwd : ''}`;
    console.log(
      `${label(target)} · ${status}` +
        (cached
          ? ' · CACHED' + (syncedAt ? ' as of ' + new Date(syncedAt).toISOString() : '')
          : ''),
    );
    if (p) console.log(pendingText(p, target));
    for (const turn of list) {
      if (turn.sources) console.log('From ' + turn.sources.join(', '));
      if (task) {
        // A summary may contain only the first prompt in a shared turn.
        if (task.text)
          console.log('\n' + itemText({ type: 'userMessage', text: task.text }, false));
        console.log(
          '\n' +
            turnText({ ...turn, items: turn.items.filter((i) => i.type !== 'userMessage') }, false),
        );
      } else console.log('\n' + turnText(turn, all || list.length > 1));
    }
  }
  return EXIT_FOR[state] ?? 0;
}

async function showSession(target, n, all) {
  if (!Number.isSafeInteger(n) || n <= 0) throw new Exit('Expected a positive turn count');
  const view = reader(target),
    live = await view.read('live');
  return display(target, view, live, await recentTurns(view.read, live, n), { all });
}

// ---------- waiting ----------
const EXIT_FOR = { completed: 0, idle: 0, input: 3, approval: 3, failed: 1, interrupted: 1 };
async function waitFor(ref, timeout) {
  startWait(timeout, `Timed out. Retry with agent-bridge wait ${ref}`);
  let last;
  const say = (s) => {
    if (s !== last) note(`[${new Date().toLocaleTimeString()}] ${(last = s)}`);
  };
  let task = /^[0-9a-f-]{36}$/i.test(ref) ? await findTask(ref) : null;
  const target = task
    ? { device: task.device, backend: task.backend, session: task.session }
    : await sessionOf(ref);
  for (;;) {
    const code = task && taskCode(task);
    if (task) {
      if (['error', 'cancelled', 'uncertain'].includes(code))
        throw new Exit(`Task did not complete: ${task.error || task.deviceState || task.hubState}`);
      say(task.delivery ? code + ' · ' + task.delivery : code);
      if (
        code === 'completed' &&
        task.method !== 'send' &&
        (task.method !== 'respond' || !task.turnId)
      ) {
        console.log(flags.json ? JSON.stringify(task) : task.method + ' completed');
        return 0;
      }
    }
    const view = reader(target);
    // A task that is still waiting for a device has no turn to inspect.
    if (code !== 'queued' && code !== 'sending') {
      const live = await view.read('live');
      const state = stateOf(live);
      const terminal = ['completed', 'interrupted', 'failed'].includes(code);
      if (terminal) {
        const turn = await taskTurn(view.read, live, task.turnId);
        if (turn && ['completed', 'failed', 'interrupted'].includes(turn.status)) {
          return display(target, view, live, [turn], { task });
        }
        if (!view.cached && (!turn || task.method !== 'respond'))
          throw new Exit(
            `Task ${task.id} is ${code}, but its reply could not be verified (turn ${task.turnId || 'unknown'}).`,
          );
      }
      if (view.cached) say('cached · waiting for a fresh read');
      else if (
        (state === 'input' || state === 'approval') &&
        (!task?.turnId || matchesTurn(live.turns?.[0] ?? {}, task.turnId))
      )
        return display(target, view, live, (live.turns || []).slice(0, 1));
      else if (!task) {
        const queued =
          state === 'idle' &&
          (await taskRows(target, { active: true })).some((t) => t.method === 'send');
        say(queued ? 'queued' : state);
        if (!queued && state === 'idle')
          return display(target, view, live, (live.turns || []).slice(0, 1));
      }
    }
    await pause();
    if (task) {
      task = await findTask(ref);
      if (!task) throw new Exit('Task not found: ' + ref);
    }
  }
}
async function watch(ref, timeout) {
  startWait(timeout, 'Watch timed out.');
  const target = await sessionOf(ref);
  const seen = new Set();
  let first = true;
  for (;;) {
    const view = reader(target);
    const live = await view.read('live');
    if (view.cached) {
      await pause();
      continue;
    }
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
      if (first && i.type === 'agentMessage' && turn.status === 'inProgress') continue;
      const text = itemText(i, true);
      if (text) console.log(text + '\n');
    }
    first = false;
    const state = stateOf(live);
    if (state !== 'running') {
      console.log(live.pendingAction ? pendingText(live.pendingAction, target) : '(' + state + ')');
      return EXIT_FOR[state];
    }
    await pause();
  }
}
const timeout = () => Number(flags.timeout ?? 540);

// ---------- commands ----------
const commands = {
  async devices() {
    const s = await status();
    if (flags.json) return console.log(JSON.stringify(s.devices));
    const rows = (await call('sessions')).rows;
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
      .filter((s) => !search || `${s.id} ${s.title} ${s.preview}`.toLowerCase().includes(search))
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
    return showSession(await sessionOf(pos[0]), Number(flags.turns ?? 1), flags.all);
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
    const target = flags.session ? await sessionOf(flags.session) : undefined;
    const limit = Number(flags.limit) || 30;
    const rows = (await taskRows(target, { active: flags.active, recent: limit })).slice(0, limit);
    if (flags.json) return console.log(JSON.stringify(rows));
    for (const t of rows)
      console.log(
        [
          t.id,
          label(t),
          t.method,
          t.deviceState || t.hubState,
          (t.text || '').slice(0, 60).replace(/\s+/g, ' '),
          ...(t.delivery ? [t.delivery] : []),
          ...(source(t.from) ? ['from ' + source(t.from)] : []),
          ...(t.turnId ? ['turn ' + t.turnId] : []),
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
      true,
    );
    return report(r);
  },
  async send() {
    const [ref, text] = pos;
    if (!text) usage('send <session> <prompt|->');
    const target = await sessionOf(ref);
    const body = await readText(text);
    if (!body && !flags.file.length) throw new Exit('Prompt is empty');
    return report(await send(target, body, flags.file));
  },
  async wait() {
    if (!pos[0]) usage('wait <task|session> [--timeout seconds]');
    return waitFor(pos[0], timeout());
  },
  async watch() {
    return watch(pos[0], timeout());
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
  if (!flags.wait) return console.log(`${r.delivery}. Wait with agent-bridge wait ${r.task}`);
  return waitFor(r.task, timeout());
}

try {
  if (!cmd || cmd === 'help' || flags.help || !Object.hasOwn(commands, cmd)) {
    console.log(HELP + (flags.all ? EXTRA : ''));
    process.exit(cmd && cmd !== 'help' && !flags.help ? 1 : 0);
  }
  process.exitCode = (await commands[cmd]()) || 0;
} catch (e) {
  console.error(e instanceof Exit ? e.message : e.stack || e.message);
  process.exitCode = e instanceof Exit ? e.code : 1;
}
