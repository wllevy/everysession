// End-to-end check of the Claude backend with the device's real Claude Code
// CLI, against a local stand-in for the Anthropic Messages API. No real model
// is called and nothing is written outside a temporary directory.
//
//   node dev/claude-e2e.mjs [path-to-claude-executable]
import http from 'node:http';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ClaudeCli, liveProcesses } from '../backends/claude-cli.mjs';
import { readTurns, sessionFiles } from '../backends/claude-transcript.mjs';
const executable =
  process.argv[2] ||
  join(homedir(), '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude');
// The CLI must only ever see the stand-in API.
for (const name of Object.keys(process.env))
  if (/^(ANTHROPIC_|CLAUDE_CODE_OAUTH|CLAUDE_CONFIG_DIR)/.test(name)) delete process.env[name];

const textOf = (content) =>
  typeof content === 'string'
    ? content
    : (content || [])
        .map((b) => b.text || (b.type === 'tool_result' ? '[tool_result]' : ''))
        .join(' ');
function reply(body) {
  const messages = body.messages || [];
  const prompt = textOf(
    messages.findLast((m) => m.role === 'user' && !textOf(m.content).startsWith('[tool_result]'))
      ?.content,
  );
  // The latest tool call has its result if any later message carries it
  // (CLI versions differ in what they append after a tool result).
  const promptAt = messages.findLastIndex(
    (m) => m.role === 'user' && textOf(m.content).replaceAll('[tool_result]', '').trim(),
  );
  const call = messages.findLastIndex(
    (m, i) =>
      i > promptAt &&
      m.role === 'assistant' &&
      Array.isArray(m.content) &&
      m.content.some((b) => b.type === 'tool_use'),
  );
  const results =
    call < 0
      ? []
      : messages
          .slice(call + 1)
          .flatMap((m) =>
            Array.isArray(m.content) ? m.content.filter((b) => b.type === 'tool_result') : [],
          );
  const all = JSON.stringify(messages);
  if (JSON.stringify(messages.at(-1)).includes('task-notification') && !all.includes('BG NOTICED'))
    return { text: 'BG NOTICED' };
  if (results.length) return { text: 'E2E 完成：' + textOf(results[0].content).slice(0, 80) };
  // Only the newest text: the CLI resends a refused prompt with the next one.
  const newest = messages.findLast((m) => m.role === 'user')?.content;
  if (
    textOf(Array.isArray(newest) ? newest.filter((b) => b.text).slice(-1) : newest).includes(
      '网关故障',
    )
  )
    return { unavailable: true };
  if (prompt.includes('后台'))
    return {
      tool: {
        name: 'Bash',
        input: {
          command: 'sleep 4; echo bg-done',
          description: 'background',
          run_in_background: true,
        },
      },
    };
  if (prompt.includes('请提问'))
    return {
      tool: {
        name: 'AskUserQuestion',
        input: {
          questions: [
            {
              question: '先做哪一块？',
              header: '优先级',
              multiSelect: false,
              options: [
                { label: '界面', description: 'UI' },
                { label: '后端', description: 'API' },
              ],
            },
          ],
        },
      },
    };
  if (prompt.includes('慢命令'))
    return {
      tool: { name: 'Bash', input: { command: 'sleep 4; echo slow-done', description: 'slow' } },
    };
  if (prompt.includes('运行命令'))
    return { tool: { name: 'Bash', input: { command: 'echo e2e-tool', description: 'echo' } } };
  return { text: 'E2E OK', delay: prompt.includes('慢') ? 15000 : 0 };
}
const requests = [];
const server = http.createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  requests.push(req.method + ' ' + req.url.split('?')[0]);
  if (!req.url.startsWith('/v1/messages') || req.url.includes('count_tokens')) {
    res.writeHead(req.url.includes('count_tokens') ? 200 : 404, {
      'content-type': 'application/json',
    });
    return res.end(req.url.includes('count_tokens') ? '{"input_tokens":10}' : '{}');
  }
  const body = JSON.parse(raw || '{}');
  const answer = reply(body);
  if (answer.unavailable) {
    res.writeHead(503, { 'content-type': 'application/json' });
    return res.end(
      JSON.stringify({
        type: 'error',
        error: { type: 'api_error', message: 'No available accounts: no available accounts' },
      }),
    );
  }
  if (answer.delay) await new Promise((r) => setTimeout(r, answer.delay));
  const id = 'msg_' + randomUUID().replaceAll('-', '');
  const block = answer.tool
    ? {
        type: 'tool_use',
        id: 'toolu_' + randomUUID().replaceAll('-', '').slice(0, 20),
        name: answer.tool.name,
        input: answer.tool.input,
      }
    : { type: 'text', text: answer.text };
  const stop = answer.tool ? 'tool_use' : 'end_turn';
  const usage = {
    input_tokens: 10,
    output_tokens: 5,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  };
  if (!body.stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(
      JSON.stringify({
        id,
        type: 'message',
        role: 'assistant',
        model: body.model,
        content: [block],
        stop_reason: stop,
        stop_sequence: null,
        usage,
      }),
    );
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (event, data) =>
    res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
  send('message_start', {
    message: {
      id,
      type: 'message',
      role: 'assistant',
      model: body.model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { ...usage, output_tokens: 0 },
    },
  });
  if (answer.tool) {
    send('content_block_start', { index: 0, content_block: { ...block, input: {} } });
    send('content_block_delta', {
      index: 0,
      delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) },
    });
  } else {
    send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: block.text } });
  }
  send('content_block_stop', { index: 0 });
  send('message_delta', {
    delta: { stop_reason: stop, stop_sequence: null },
    usage: { output_tokens: 5 },
  });
  send('message_stop', {});
  res.end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const dir = mkdtempSync(join(tmpdir(), 'claude-e2e-'));
const configDir = join(dir, 'config'),
  cwd = join(dir, 'project'),
  dataDir = join(dir, 'data');
for (const d of [configDir, cwd, dataDir]) mkdirSync(d, { recursive: true });
// EVERYSESSION_E2E_DEBUG=1 logs SDK messages, permission callbacks and the CLI's stderr.
let deps;
if (process.env.EVERYSESSION_E2E_DEBUG) {
  const sdk = await import('@anthropic-ai/claude-agent-sdk');
  deps = {
    query(args) {
      const options = {
        ...args.options,
        stderr: (d) => process.stderr.write('[cli] ' + d),
        ...(args.options.canUseTool
          ? {
              canUseTool: async (name, input, context) => {
                console.log('[permission]', name);
                return args.options.canUseTool(name, input, context);
              },
            }
          : {}),
      };
      const q = sdk.query({ ...args, options });
      const iterate = q[Symbol.asyncIterator].bind(q);
      q[Symbol.asyncIterator] = async function* () {
        for await (const m of { [Symbol.asyncIterator]: iterate }) {
          console.log(
            '[message]',
            m.type,
            m.subtype || '',
            (m.message?.content || []).map?.((b) => b.type).join(',') || '',
            m.type === 'result'
              ? JSON.stringify({
                  is_error: m.is_error,
                  ids: m.user_message_uuids,
                  result: m.result?.slice(0, 60),
                  errors: m.errors,
                })
              : '',
          );
          yield m;
        }
      };
      return q;
    },
  };
}
const cli = new ClaudeCli(
  {
    id: 'claude',
    configDir,
    executable,
    env: {
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`,
      ANTHROPIC_API_KEY: 'sk-ant-e2e-local-stand-in',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_AUTOUPDATER: '1',
      CLAUDE_CODE_MAX_RETRIES: '1',
    },
    idleCloseMs: 3000,
  },
  dataDir,
  deps,
);
const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
};
const settled = (turnId) => until(() => cli.finished.get(turnId)?.turn.completedAt, 60000);
const until = async (fn, ms = 60000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100)))
    if (await fn()) return true;
  return false;
};
try {
  const models = await cli.models().catch((e) => e);
  check(
    'model list via CLI handshake',
    Array.isArray(models) && models.length > 0,
    Array.isArray(models)
      ? models
          .map((m) => m.model)
          .slice(0, 3)
          .join(', ')
      : models.message,
  );
  // Results must name the sends they answer (user_message_uuids).
  {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    let release;
    const prompt = (async function* () {
      yield {
        type: 'user',
        uuid: 'echo-check',
        session_id: randomUUID(),
        message: { role: 'user', content: [{ type: 'text', text: '说 OK' }] },
        parent_tool_use_id: null,
      };
      await new Promise((r) => (release = r));
    })();
    const q = query({
      prompt,
      options: { ...(await cli.options(cwd)), permissionMode: 'default', persistSession: false },
    });
    let echoed,
      states = [];
    for await (const m of q) {
      if (m.type === 'system' && m.subtype === 'session_state_changed') states.push(m.state);
      if (m.type === 'result') {
        echoed = m.user_message_uuids || m.user_message_uuid;
        break;
      }
    }
    release?.();
    q.close();
    check(
      'results name the send they answer',
      JSON.stringify(echoed)?.includes('echo-check'),
      JSON.stringify(echoed),
    );
    console.log('INFO session states before result:', states.join(',') || 'none');
  }
  const session = await cli.create({ cwd }, 'create-e2e');
  await cli.send(session.id, '说 OK', 'turn-1');
  const registered = await until(() => liveProcesses(configDir).has(session.id), 10000);
  await settled('turn-1');
  let snap = await cli.snapshot(session.id);
  check(
    'new session answers',
    snap.turns[0]?.status === 'completed' && snap.turns[0].items.at(-1)?.text === 'E2E OK',
    JSON.stringify(snap.turns[0]?.items.at(-1)?.text || snap.turns[0]?.error),
  );
  const file = (await sessionFiles(join(configDir, 'projects'))).find((f) => f.id === session.id);
  const transcript = file ? (await readTurns(file.path, { limit: 5 })).turns : [];
  check('transcript written under the session ID', !!file, file?.path);
  check(
    'transcript keeps the request ID as the turn ID',
    transcript.at(-1)?.id === 'turn-1',
    'transcript turn id ' + transcript.at(-1)?.id,
  );
  check('transcript turn is complete', transcript.at(-1)?.status === 'completed');
  console.log('INFO SDK runs appear in sessions/ registry:', registered);
  await cli.send(session.id, '运行命令', 'turn-2');
  await settled('turn-2');
  snap = await cli.snapshot(session.id);
  const tool = snap.turns[0].items.find((i) => i.type === 'commandExecution');
  check(
    'tools run without approval',
    tool?.status === 'completed' && snap.turns[0].status === 'completed',
    JSON.stringify({ tool: tool?.status, error: snap.turns[0].error }),
  );
  await cli.send(session.id, '请提问', 'turn-3');
  const asked = await until(() => cli.live.get(session.id)?.pending, 30000);
  snap = await cli.snapshot(session.id);
  check(
    'AskUserQuestion reaches the user',
    asked && snap.pendingAction?.questions?.[0]?.options?.length === 2,
  );
  if (asked) {
    await cli.respond(session.id, snap.pendingAction.id, { 0: '后端' });
    await settled('turn-3');
    snap = await cli.snapshot(session.id);
    check(
      'answer reaches Claude',
      /后端/.test(snap.turns[0].items.at(-1)?.text || ''),
      snap.turns[0].items.at(-1)?.text,
    );
  }
  await cli.send(session.id, '慢慢回答', 'turn-4');
  await new Promise((r) => setTimeout(r, 3000));
  await cli.interrupt(session.id, 'turn-4');
  snap = await cli.snapshot(session.id);
  check('stop interrupts the run', snap.turns[0].status === 'interrupted', snap.turns[0].status);
  // A message sent while a turn runs is folded into it and shows there.
  await until(() => !cli.live.get(session.id)?.turns.length, 10000);
  await cli.send(session.id, '慢命令', 'turn-fold');
  await until(
    () => cli.live.get(session.id)?.buffer.some((i) => i.type === 'commandExecution'),
    30000,
  );
  await cli.send(session.id, '顺便看看日志', 'turn-folded');
  await settled('turn-folded');
  snap = await cli.snapshot(session.id);
  const foldedFile = (await sessionFiles(join(configDir, 'projects'))).find(
    (f) => f.id === session.id,
  );
  const fromTranscript = (await readTurns(foldedFile.path, { limit: 1 })).turns.at(-1);
  check(
    'a message sent mid-turn shows inside that turn',
    snap.turns[0].id === 'turn-fold' &&
      snap.turns[0].items.some((i) => i.id === 'turn-folded') &&
      !snap.turns.some((t) => t.id === 'turn-folded') &&
      fromTranscript.items.some((i) => i.id === 'turn-folded' && i.text === '顺便看看日志'),
    snap.turns[0].items.map((i) => i.type).join(','),
  );
  // Manual compaction runs the CLI's /compact as a turn of the session. A
  // separate session: the stand-in API picks replies from the latest prompt,
  // and only a plain one gets the summary request a text answer.
  {
    const other = await cli.create({ cwd }, 'create-compact');
    await cli.send(other.id, '说 OK', 'compact-before');
    await settled('compact-before');
    const { turnId } = await cli.compact(other.id);
    await settled(turnId);
    // The CLI writes the /compact line just after reporting the result.
    const otherFile = (await sessionFiles(join(configDir, 'projects'))).find(
      (f) => f.id === other.id,
    );
    let compacted;
    await until(async () => {
      compacted = await readTurns(otherFile.path, { limit: 5 });
      return compacted.turns.at(-1)?.items.some((i) => i.type === 'contextCompaction');
    }, 10000);
    check(
      'manual compaction shows as its own finished turn',
      compacted.context?.compacted === true &&
        compacted.turns.at(-1)?.id === turnId &&
        compacted.turns.at(-1)?.status === 'completed',
      JSON.stringify(compacted.turns.map((t) => t.items.map((i) => i.type))),
    );
  }
  // A send the API gateway refused fails alone; the next one in the same
  // process answers normally and is not reported with the earlier error.
  {
    const other = await cli.create({ cwd }, 'create-unavailable');
    await cli.send(other.id, '网关故障', 'refused');
    await settled('refused');
    await cli.send(other.id, '说 OK', 'after-refused');
    await settled('after-refused');
    const refused = cli.finished.get('refused').turn,
      after = cli.finished.get('after-refused').turn;
    check(
      'a refused send fails and the next one answers',
      refused.status === 'failed' &&
        after.status === 'completed' &&
        after.items.at(-1)?.text === 'E2E OK',
      JSON.stringify({
        refused: [refused.status, refused.error?.message?.slice(0, 40)],
        after: [after.status, after.error?.message?.slice(0, 40), after.items.at(-1)?.text],
      }),
    );
  }
  // Background work keeps the process; its completion turn answers no send.
  const subtypes = new Set();
  cli.on('notification', () => {});
  await until(() => !cli.live.get(session.id)?.turns.length, 10000);
  await cli.send(session.id, '启动后台任务', 'turn-5');
  await settled('turn-5');
  const proc = cli.live.get(session.id);
  check(
    'process stays while a background task runs',
    !!proc && proc.tasks.length > 0,
    JSON.stringify(proc?.tasks.map((t) => t.description)),
  );
  const noticed = await until(async () => {
    const f = (await sessionFiles(join(configDir, 'projects'))).find((x) => x.id === session.id);
    return (await readTurns(f.path, { limit: 3 })).turns.some((t) =>
      t.items.some((i) => i.text === 'BG NOTICED'),
    );
  }, 30000);
  check("the task notice runs as the CLI's own turn", noticed);
  check(
    'the notice turn answered no send',
    cli.finished.get('turn-5').turn.items.at(-1)?.text !== 'BG NOTICED',
  );
  const closed = await until(() => !cli.live.has(session.id), 20000);
  check('idle process closes after background work', closed);
  const again = (await readTurns(file.path, { limit: 10 })).turns;
  check('transcript holds all six turns', again.length === 6, again.map((t) => t.status).join(','));
  console.log('INFO API requests:', [...new Set(requests)].join(', '));
} finally {
  await cli.close();
  server.close();
  rmSync(dir, { recursive: true, force: true });
}
console.log(results.every(Boolean) ? 'ALL PASSED' : 'FAILURES');
process.exit(results.every(Boolean) ? 0 : 1);
