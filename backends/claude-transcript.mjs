// Reads Claude Code transcripts (<config>/projects/<project>/<session>.jsonl)
// into the console's turn model. Transcripts can be very large because they
// also hold full API request payloads, so reads work from the end of the file
// and only parse conversation entries (lines starting with {"parentUuid").
import { open, readdir, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
const CHUNK = 256 * 1024;
const SESSION_FILE = /^([\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})\.jsonl$/i;
const CONVERSATION = '{"parentUuid"';
const TITLE = /^\{"type":"(?:custom-title|ai-title|summary)"/;
const LOCAL =
  /^<(?:local-command-(?:stdout|stderr|caveat)|command-message|command-args|task-notification|system-reminder)>/;
const INTERRUPTED = /^\[Request interrupted by user/;
const COMPACT = /^\/compact\b/;
export const sessionIdOf = (file) => SESSION_FILE.exec(basename(file))?.[1];

const blocks = (e) => {
  const c = e.message?.content;
  return typeof c === 'string' ? [{ type: 'text', text: c }] : Array.isArray(c) ? c : [];
};
const plainText = (e) =>
  blocks(e)
    .filter((b) => b.type === 'text')
    .map((b) => b.text || '')
    .join('\n');
const seconds = (e) => (e.timestamp ? Date.parse(e.timestamp) / 1000 : undefined);
// A prompt the user typed (or sent through the SDK), as { text, command }.
export function prompt(e) {
  if (e.type !== 'user' || e.isSidechain || e.isMeta || e.isCompactSummary) return null;
  // Entries the CLI writes itself, such as background task notifications.
  if (e.promptSource === 'system' || e.origin?.kind === 'task-notification') return null;
  if (blocks(e).some((b) => b.type === 'tool_result')) return null;
  const text = plainText(e).trim();
  if (!text || LOCAL.test(text) || INTERRUPTED.test(text)) return null;
  const command = /^<command-name>([^<]*)<\/command-name>/.exec(text);
  if (command) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim();
    return { text: command[1] + (args ? ' ' + args : ''), command: true };
  }
  return { text, command: false };
}
// A background task's notification the CLI answers with a turn of its own, as
// its summary line. Ones delivered into a running turn are attachments instead.
export function notification(e) {
  if (e.type !== 'user' || e.isSidechain || e.origin?.kind !== 'task-notification') return null;
  return (
    /<summary>([\s\S]*?)<\/summary>/.exec(plainText(e))?.[1]?.trim() || 'Background task update'
  );
}
export function toolItem(block) {
  return block.name === 'Bash'
    ? {
        id: block.id,
        type: 'commandExecution',
        command: block.input?.command || '',
        status: 'inProgress',
        hasDetails: false,
      }
    : {
        id: block.id,
        type: 'dynamicToolCall',
        tool: block.name,
        arguments: block.input,
        status: 'inProgress',
      };
}
// Turns in file order. The last turn keeps status 'open' when the transcript
// has not recorded its end; the caller decides from live state.
export function buildTurns(entries) {
  const turns = [],
    tools = new Map();
  // A slash command only becomes the current turn once the model answers it;
  // local commands (/model) can be typed while another turn is still running.
  let turn = null,
    command = null,
    compaction = null;
  for (const { entry: e, offset } of entries) {
    if (e.isSidechain) continue;
    const at = seconds(e);
    if (e.type === 'user') {
      for (const b of blocks(e))
        if (b.type === 'tool_result') {
          const item = tools.get(b.tool_use_id);
          if (item) item.status = b.is_error ? 'failed' : 'completed';
        }
      if (turn && INTERRUPTED.test(plainText(e).trim())) {
        turn.status = 'interrupted';
        turn.completedAt = at;
        continue;
      }
      const p = prompt(e);
      if (p) {
        const next = {
          id: e.uuid,
          offset,
          status: 'open',
          startedAt: at,
          command: p.command,
          items: [{ id: e.uuid, type: 'userMessage', text: p.text }],
        };
        turns.push(next);
        if (p.command && compaction && COMPACT.test(p.text)) {
          Object.assign(next, { status: 'completed', completedAt: at });
          next.items.push(compaction);
          [turn, command, compaction] = [next, null, null];
        } else if (p.command) command = next;
        else [turn, command] = [next, null];
        continue;
      }
      const summary = notification(e);
      if (summary) {
        turn = {
          id: e.uuid,
          offset,
          status: 'open',
          startedAt: at,
          items: [{ id: e.uuid, type: 'userMessage', origin: 'notification', text: summary }],
        };
        turns.push(turn);
        command = null;
      }
      continue;
    }
    if (e.type === 'assistant' && command) [turn, command] = [command, null];
    // Compaction: a manual one belongs to its /compact turn, which the CLI
    // writes just after the marker; an automatic one to the running turn.
    if (e.type === 'system' && e.subtype === 'compact_boundary') {
      const item = { id: e.uuid, type: 'contextCompaction' };
      if (command && COMPACT.test(command.items[0].text)) {
        Object.assign(command, { status: 'completed', completedAt: at });
        command.items.push(item);
        [turn, command] = [command, null];
      } else if (e.compactMetadata?.trigger === 'manual') compaction = item;
      else turn?.items.push(item);
      continue;
    }
    if (!turn) continue;
    // A message sent while the turn ran, folded into it by the CLI.
    const queued = e.type === 'attachment' && e.attachment;
    if (queued?.type === 'queued_command' && queued.commandMode === 'prompt' && !e.isMeta) {
      const text = plainText({ message: { content: queued.prompt } }).trim();
      if (text) turn.items.push({ id: queued.source_uuid || e.uuid, type: 'userMessage', text });
      continue;
    }
    if (e.type === 'assistant') {
      blocks(e).forEach((b, i) => {
        if (b.type === 'text' && b.text?.trim())
          turn.items.push({
            id: `${e.uuid}:${i}`,
            type: 'agentMessage',
            text: b.text,
            phase: 'commentary',
          });
        if (b.type === 'tool_use') {
          const item = toolItem(b);
          tools.set(b.id, item);
          turn.items.push(item);
        }
      });
      if (e.message?.model && e.message.model !== '<synthetic>') turn.model = e.message.model;
      if (e.message?.stop_reason === 'end_turn' && turn.status === 'open') {
        turn.status = 'completed';
        turn.completedAt = at;
      }
    } else if (
      e.type === 'system' &&
      e.subtype === 'turn_duration' &&
      turn.status !== 'interrupted'
    ) {
      turn.status = 'completed';
      turn.completedAt = at;
    }
  }
  // Local slash commands (/model, /effort) never reach the model.
  const kept = turns.filter((t) => !t.command || t.items.length > 1);
  kept.forEach((t, i) => {
    // A later prompt means this turn ended, even without an end marker.
    if (t.status === 'open' && i < kept.length - 1)
      t.status = t.items.length > 1 ? 'completed' : 'interrupted';
    markFinalAnswer(t);
  });
  return kept;
}
// Messages after the last tool call are the answer; earlier ones are progress.
export function markFinalAnswer(turn) {
  if (turn.status !== 'completed') return;
  const lastTool = turn.items.findLastIndex(
    (i) => i.type !== 'agentMessage' && i.type !== 'userMessage',
  );
  for (let i = lastTool + 1; i < turn.items.length; i++)
    if (turn.items[i].type === 'agentMessage') turn.items[i].phase = 'final_answer';
}
// A name the user gave (/rename) wins over the one Claude generates.
const titleOf = (titles) => (titles.find((t) => t.custom) || titles[0])?.text;
// Reads lines backwards from `end` until `prompts` user prompts were seen.
// Returns parsed entries in file order and titles found on the way.
export async function readBackward(file, { end, prompts = Infinity, maxBytes = Infinity } = {}) {
  const handle = await open(file, 'r');
  try {
    let position = end ?? (await handle.stat()).size,
      carry = Buffer.alloc(0),
      found = 0,
      read = 0;
    const lines = [],
      titles = [];
    const take = (buffer, offset) => {
      if (!buffer.length) return;
      const head = buffer.subarray(0, 40).toString('utf8');
      if (TITLE.test(head)) {
        try {
          const e = JSON.parse(buffer.toString('utf8'));
          titles.push({
            custom: e.type === 'custom-title',
            text: e.customTitle || e.aiTitle || e.summary,
          });
        } catch {}
        return;
      }
      if (!head.startsWith(CONVERSATION)) return;
      let entry;
      try {
        entry = JSON.parse(buffer.toString('utf8'));
      } catch {
        return;
      }
      lines.push({ entry, offset });
      if (prompt(entry)?.command === false) found++;
    };
    while (position > 0 && found < prompts && read < maxBytes) {
      const length = Math.min(CHUNK, position);
      position -= length;
      read += length;
      const chunk = Buffer.alloc(length);
      await handle.read(chunk, 0, length, position);
      const data = Buffer.concat([chunk, carry]);
      let endOfLine = data.length;
      for (let i = data.length - 1; i >= 0 && found < prompts; i--)
        if (data[i] === 0x0a) {
          take(data.subarray(i + 1, endOfLine), position + i + 1);
          endOfLine = i;
        }
      carry = found < prompts ? data.subarray(0, endOfLine) : Buffer.alloc(0);
    }
    if (position === 0 && carry.length && found < prompts) take(carry, 0);
    return { entries: lines.reverse(), titles };
  } finally {
    await handle.close();
  }
}
// Context in use: everything the latest response was given plus what it wrote,
// which the next request carries again. A later compaction makes it unknown
// until the next response.
export function contextOf(entries) {
  let context = null;
  for (const { entry: e } of entries) {
    if (e.isSidechain) continue;
    const u = e.type === 'assistant' && e.message?.model !== '<synthetic>' && e.message?.usage;
    if (u)
      context = {
        used:
          (u.input_tokens || 0) +
          (u.cache_creation_input_tokens || 0) +
          (u.cache_read_input_tokens || 0) +
          (u.output_tokens || 0),
      };
    else if (e.type === 'system' && e.subtype === 'compact_boundary')
      context = { used: null, compacted: true };
  }
  return context;
}
// The newest `limit` turns ending before byte offset `before` (a page cursor).
export async function readTurns(file, { before, limit = 20 } = {}) {
  const { entries, titles } = await readBackward(file, { end: before, prompts: limit });
  const turns = buildTurns(entries);
  const first = turns[0];
  return {
    turns,
    title: titleOf(titles),
    context: before === undefined ? contextOf(entries) : null,
    nextCursor: first && first.offset > 0 ? String(first.offset) : null,
  };
}
// Title, working directory, first prompt and model, from the head and tail.
export async function readSummary(file) {
  const tail = await readBackward(file, { prompts: 1, maxBytes: 2 * 1024 * 1024 });
  const handle = await open(file, 'r');
  let head = [];
  try {
    const buffer = Buffer.alloc(64 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    head = buffer
      .subarray(0, bytesRead)
      .toString('utf8')
      .split('\n')
      .filter((l) => l.startsWith(CONVERSATION))
      .flatMap((l) => {
        try {
          return [JSON.parse(l)];
        } catch {
          return [];
        }
      });
  } finally {
    await handle.close();
  }
  // Huge first lines can push the first prompt past the head; fall back to the latest.
  const firstPrompt =
    head.map(prompt).find((p) => p && !p.command)?.text ||
    tail.entries
      .map((x) => prompt(x.entry))
      .filter((p) => p && !p.command)
      .at(-1)?.text;
  const all = [...head, ...tail.entries.map((x) => x.entry)];
  const model = tail.entries
    .map((x) => x.entry.message?.model)
    .filter((m) => m && m !== '<synthetic>')
    .at(-1);
  // The last conversation entry dates the session. The CLI keeps appending
  // bookkeeping lines without a timestamp (cost-state, last-prompt, tools-used)
  // after a conversation ends, e.g. when a terminal that had it open exits, so
  // the file's modification time is not when anyone last talked in it.
  const lastAt = Math.max(0, ...tail.entries.map((x) => Date.parse(x.entry.timestamp) || 0));
  return {
    title: titleOf(tail.titles),
    firstPrompt,
    cwd: all.find((e) => e.cwd)?.cwd,
    model,
    lastAt: lastAt || null,
  };
}
// Top-level session transcripts under <config>/projects, newest first.
export async function sessionFiles(projectsDir) {
  const files = [];
  let projects = [];
  try {
    projects = await readdir(projectsDir, { withFileTypes: true });
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  for (const project of projects.filter((p) => p.isDirectory())) {
    const dir = join(projectsDir, project.name);
    for (const name of await readdir(dir)) {
      const id = sessionIdOf(name);
      if (!id) continue;
      const path = join(dir, name);
      const info = await stat(path);
      files.push({ id, path, size: info.size, mtime: info.mtimeMs });
    }
  }
  return files.sort((a, b) => b.mtime - a.mtime);
}
