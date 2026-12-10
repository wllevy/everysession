// A stand-in for @anthropic-ai/claude-agent-sdk used by the dev environment and
// tests. It writes transcripts in Claude Code's format under the run's
// CLAUDE_CONFIG_DIR and streams SDK messages, without any model or CLI.
// Prompts containing "提问" ask a question first; "慢" makes the run slow.
import { appendFileSync, copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
const slug = (cwd) => cwd.replace(/[^A-Za-z0-9]/g, '-');
export const transcriptPath = (configDir, cwd, id) =>
  join(configDir, 'projects', slug(cwd), id + '.jsonl');
function writer(file, base) {
  mkdirSync(join(file, '..'), { recursive: true });
  let parent = null;
  return (entry, at = new Date()) => {
    const uuid = entry.uuid || randomUUID();
    appendFileSync(
      file,
      JSON.stringify({
        parentUuid: parent,
        isSidechain: false,
        ...entry,
        uuid,
        timestamp: at.toISOString(),
        ...base,
      }) + '\n',
    );
    parent = uuid;
    return uuid;
  };
}
// Synthetic history: [{ prompt, answer, tool }] plus an optional open last turn.
export function writeTranscript(
  configDir,
  { id, cwd, title, turns, open, start = Date.now() - 3600000 },
) {
  const file = transcriptPath(configDir, cwd, id);
  const write = writer(file, { cwd, sessionId: id, version: '2.1.0' });
  let at = start;
  const tick = () => new Date((at += 30000));
  for (const t of turns) {
    write({ type: 'user', message: { role: 'user', content: t.prompt } }, tick());
    if (t.tool) {
      const toolId = 'tool-' + randomUUID();
      write(
        {
          type: 'assistant',
          message: {
            model: 'claude-dev',
            role: 'assistant',
            stop_reason: 'tool_use',
            content: [{ type: 'tool_use', id: toolId, name: 'Bash', input: { command: t.tool } }],
          },
        },
        tick(),
      );
      write(
        {
          type: 'user',
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: toolId, content: 'ok' }],
          },
        },
        tick(),
      );
    }
    write(
      {
        type: 'assistant',
        message: {
          model: 'claude-dev',
          role: 'assistant',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: t.answer }],
          usage: { input_tokens: 3, cache_read_input_tokens: 152000, output_tokens: 420 },
        },
      },
      tick(),
    );
    write({ type: 'system', subtype: 'turn_duration', durationMs: 30000, isMeta: true }, tick());
  }
  if (open) write({ type: 'user', message: { role: 'user', content: open } }, tick());
  if (title)
    appendFileSync(
      file,
      JSON.stringify({ type: 'custom-title', customTitle: title, sessionId: id }) + '\n',
    );
  return file;
}
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
// Streaming-input session like the CLI's: prompts are read from `prompt` as
// they arrive and answered in order; each result names the sends it answered.
// Prompt keywords: 提问 asks a question, 慢 is slow, 后台 starts a background
// task whose completion makes the session run a turn of its own, 旧通知 runs a
// stale notification turn before answering.
export function query({ prompt, options }) {
  const out = [];
  let wake,
    closed = false,
    stopped = false,
    write,
    id;
  const emit = (m) => {
    out.push(m);
    wake?.();
  };
  const signal = new AbortController();
  const tasks = new Map();
  const state = (value) =>
    emit({ type: 'system', subtype: 'session_state_changed', state: value, session_id: id });
  const reply = (text, extra = {}) => {
    const message = {
      model: 'claude-dev',
      role: 'assistant',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text }],
      usage: { input_tokens: 4, cache_read_input_tokens: 41200, output_tokens: 300 },
    };
    const uuid = write({ type: 'assistant', message });
    emit({ type: 'assistant', uuid, message, parent_tool_use_id: null });
    write({ type: 'system', subtype: 'turn_duration', durationMs: 10, isMeta: true });
    emit({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: text,
      session_id: id,
      ...extra,
    });
  };
  // A turn the CLI runs on its own, e.g. after a background task notification.
  const systemTurn = (text) => {
    state('running');
    write({
      type: 'user',
      promptSource: 'system',
      origin: { kind: 'task-notification' },
      message: { role: 'user', content: '<task-notification>done</task-notification>' },
    });
    reply(text);
    if (!tasks.size) state('idle');
  };
  async function turn(user) {
    const text = user.message.content.map((c) => c.text || '').join('');
    state('running');
    if (text.includes('旧通知')) {
      systemTurn('旧任务已结束');
      state('running');
    }
    write({ type: 'user', uuid: user.uuid, promptSource: 'sdk', message: user.message });
    const answered = { user_message_uuids: [user.uuid], user_message_uuid: user.uuid };
    let answer = '已完成：' + text.slice(0, 40);
    if (text.includes('提问')) {
      const result = await options.canUseTool(
        'AskUserQuestion',
        {
          questions: [
            {
              question: '先处理哪一项？',
              header: '优先级',
              options: [{ label: '界面' }, { label: '后端' }],
            },
          ],
        },
        { signal: signal.signal },
      );
      answer =
        result.behavior === 'allow'
          ? '按你的选择：' + Object.values(result.updatedInput.answers).join('、')
          : '没有得到回答';
    }
    const allowed = await options.canUseTool(
      'Bash',
      { command: 'echo dev' },
      { signal: signal.signal },
    );
    const tool = {
      type: 'tool_use',
      id: 'tool-' + randomUUID(),
      name: 'Bash',
      input: { command: 'echo dev' },
    };
    const toolMessage = {
      model: 'claude-dev',
      role: 'assistant',
      stop_reason: 'tool_use',
      content: [tool],
    };
    write({ type: 'assistant', message: toolMessage });
    emit({ type: 'assistant', uuid: randomUUID(), message: toolMessage, parent_tool_use_id: null });
    await delay(text.includes('慢') ? 4000 : 200);
    if (stopped) {
      stopped = false;
      write({
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'text', text: '[Request interrupted by user]' }],
        },
      });
      emit({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        errors: ['interrupted'],
        session_id: id,
        ...answered,
      });
      if (!tasks.size) state('idle');
      return;
    }
    const result = {
      type: 'tool_result',
      tool_use_id: tool.id,
      content: 'dev',
      is_error: allowed.behavior !== 'allow',
    };
    write({ type: 'user', message: { role: 'user', content: [result] } });
    emit({ type: 'user', message: { role: 'user', content: [result] }, parent_tool_use_id: null });
    if (text.includes('后台')) {
      const taskId = 'task-' + randomUUID().slice(0, 8);
      tasks.set(taskId, { task_id: taskId, task_type: 'local_bash', description: '后台采集' });
      emit({
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: [...tasks.values()],
        session_id: id,
      });
      emit({
        type: 'system',
        subtype: 'task_started',
        task_id: taskId,
        description: '后台采集',
        is_backgrounded: true,
        session_id: id,
      });
      setTimeout(() => {
        if (closed) return;
        tasks.delete(taskId);
        emit({
          type: 'system',
          subtype: 'background_tasks_changed',
          tasks: [...tasks.values()],
          session_id: id,
        });
        emit({
          type: 'system',
          subtype: 'task_notification',
          task_id: taskId,
          status: 'completed',
          summary: '后台采集',
          session_id: id,
        });
        systemTurn('后台任务完成，结果已整理');
      }, 1500);
      answer = '后台任务已启动，完成后汇报';
    }
    reply(answer, answered);
    if (!tasks.size) state('idle');
  }
  (async () => {
    try {
      for await (const user of prompt) {
        if (closed) break;
        if (!write) {
          const configDir = options.env.CLAUDE_CONFIG_DIR,
            cwd = options.cwd;
          id = options.forkSession ? options.sessionId : options.sessionId || options.resume;
          const file = transcriptPath(configDir, cwd, id);
          if (options.forkSession && existsSync(transcriptPath(configDir, cwd, options.resume))) {
            mkdirSync(join(file, '..'), { recursive: true });
            copyFileSync(transcriptPath(configDir, cwd, options.resume), file);
          }
          write = writer(file, { cwd, sessionId: id, version: 'fake' });
          emit({
            type: 'system',
            subtype: 'init',
            session_id: id,
            model: options.model || 'claude-dev',
          });
        }
        await turn(user);
      }
    } catch (e) {
      emit({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        errors: [e.message],
        session_id: id,
      });
    }
    // Input closed: finish background work like the CLI does on exit.
    while (tasks.size && !closed) await delay(50);
    emit(null);
  })();
  return {
    async *[Symbol.asyncIterator]() {
      for (;;) {
        while (!out.length && !closed) await new Promise((r) => (wake = r));
        if (closed && !out.length) return;
        const m = out.shift();
        if (m === null) return;
        yield m;
      }
    },
    async interrupt() {
      stopped = true;
    },
    close() {
      closed = true;
      signal.abort();
      wake?.();
    },
    async getContextUsage() {
      return {
        rawMaxTokens: 200000,
        maxTokens: 200000,
        isAutoCompactEnabled: true,
        autoCompactThreshold: 167000,
      };
    },
    async supportedModels() {
      return [
        {
          value: 'default',
          resolvedModel: 'claude-dev',
          displayName: 'Claude Dev',
          supportedEffortLevels: ['low', 'medium', 'high', 'max'],
        },
        {
          value: 'fast',
          resolvedModel: 'claude-dev-fast',
          displayName: 'Claude Dev Fast',
          supportedEffortLevels: ['low'],
        },
      ];
    },
  };
}
