import { appError } from '../shared/errors.mjs';
// One Claude Code process serving one session, fed through SDK streaming input.
//
// The process outlives a single turn, as it does in a terminal: background
// tasks started by Claude keep running, their completion notices start follow-up
// turns, and messages sent meanwhile join the session's input. It closes only
// after it has been idle, with no background task and nothing pending, for a
// while. Each result names the sends it answered (user_message_uuids), so turns
// the CLI runs on its own (task notifications) never complete a send.
//
// A message sent while a turn runs is usually folded into that turn: the CLI
// reports it started (command_lifecycle) while the turn is still going. It then
// shows inside the running turn at that point, and the turn keeps its output.
import { randomUUID } from 'node:crypto';
import { toolItem, markFinalAnswer } from './claude-transcript.mjs';
function channel() {
  const items = [];
  let wake,
    closed = false;
  return {
    push(value) {
      items.push(value);
      wake?.();
    },
    close() {
      closed = true;
      wake?.();
    },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        while (!items.length && !closed) await new Promise((r) => (wake = r));
        if (!items.length) return;
        yield items.shift();
      }
    },
  };
}
export class SessionProcess {
  constructor(cli, id) {
    this.cli = cli;
    this.id = id;
    this.input = channel();
    this.state = 'idle';
    this.tasks = [];
    this.turns = [];
    this.buffer = [];
    this.pending = null;
    this.stopping = new Set();
    this.closeTimer = null;
    this.closing = false;
  }
  start(query, options) {
    this.quotaIdentity = this.cli.subscriptionKey?.(options.env)?.catch(() => null);
    this.query = query({ prompt: this.input, options });
    this.done = this.consume();
  }
  notify(method) {
    this.cli.emit('notification', { method, params: { threadId: this.id } });
  }
  // Working: a turn running or queued, a question open or background work.
  get busy() {
    return (
      this.state !== 'idle' || this.turns.length > 0 || this.tasks.length > 0 || !!this.pending
    );
  }
  send(turn, content) {
    clearTimeout(this.closeTimer);
    this.turns.push(turn);
    this.input.push({
      type: 'user',
      uuid: turn.id,
      session_id: this.id,
      message: { role: 'user', content },
      parent_tool_use_id: null,
    });
  }
  // The send whose output is streaming now: the oldest one not answered yet
  // that was not folded into another.
  get current() {
    return this.turns.find((t) => !t.folded);
  }
  // A later send the CLI took into the running turn.
  fold(id) {
    const host = this.current,
      turn = this.turns.find((t) => t.id === id);
    if (!host || !turn || turn === host || turn.folded) return;
    turn.folded = host.id;
    this.buffer.push({ ...turn.items[0], id: turn.id });
  }
  scheduleClose() {
    clearTimeout(this.closeTimer);
    if (this.busy || this.closing) return;
    this.closeTimer = setTimeout(() => this.close(), this.cli.idleClose);
    this.closeTimer.unref?.();
  }
  async consume() {
    try {
      for await (const m of this.query) {
        if (m.type === 'rate_limit_event') {
          this.cli.observeQuota?.(m.rate_limit_info, this.quotaIdentity);
          continue;
        }
        if (m.type === 'system') {
          if (m.subtype === 'init' && m.session_id !== this.id)
            throw appError('claudeSessionMismatch');
          if (m.subtype === 'session_state_changed') this.state = m.state;
          if (m.subtype === 'background_tasks_changed')
            this.tasks = (m.tasks || []).filter((t) => !t.ambient);
          if (m.subtype === 'compact_boundary')
            this.buffer.push({ id: m.uuid || randomUUID(), type: 'contextCompaction' });
          this.scheduleClose();
          this.notify('thread/status/changed');
          continue;
        }
        if (m.type === 'command_lifecycle' && m.state === 'started') this.fold(m.command_uuid);
        if (m.type === 'assistant' && !m.parent_tool_use_id)
          (m.message?.content || []).forEach((b, i) => {
            if (b.type === 'text' && b.text?.trim())
              this.buffer.push({
                id: `${m.uuid}:${i}`,
                type: 'agentMessage',
                text: b.text,
                phase: 'commentary',
              });
            if (b.type === 'tool_use') this.buffer.push(toolItem(b));
          });
        if (m.type === 'user' && Array.isArray(m.message?.content))
          for (const b of m.message.content)
            if (b.type === 'tool_result') {
              const item = this.buffer.find((i) => i.id === b.tool_use_id);
              if (item) item.status = b.is_error ? 'failed' : 'completed';
            }
        if (m.type === 'result') this.finish(m);
        this.notify('item/updated');
      }
    } catch (error) {
      for (const t of this.turns) t.error = { message: error.message };
    } finally {
      this.closing = true;
      clearTimeout(this.closeTimer);
      this.pending?.resolve({ behavior: 'deny', message: appError('turnFinished').message });
      for (const t of this.turns) {
        t.status = this.stopping.has(t.id) ? 'interrupted' : 'failed';
        t.error ??= t.status === 'failed' ? appError('claudeNoResult') : undefined;
        this.settle(t);
      }
      this.turns = [];
      if (this.cli.live.get(this.id) === this) this.cli.live.delete(this.id);
      this.notify('turn/completed');
    }
  }
  // A result ends one turn. Sends it names complete; turns the CLI started
  // itself show from the transcript as turns of their own.
  finish(m) {
    // Results without send IDs belong to turns the CLI ran on its own.
    const ids = m.user_message_uuids || (m.user_message_uuid ? [m.user_message_uuid] : []);
    const answered = this.turns.filter((t) => ids.includes(t.id));
    // Output belongs to the turn the others were folded into, else the last send.
    const host =
      answered.find((t) => !t.folded && answered.some((o) => o.folded === t.id)) || answered.at(-1);
    if (host) {
      host.items.push(...this.buffer);
      const failed = m.is_error || m.subtype !== 'success';
      const text = host.items.findLast((i) => i.type === 'agentMessage')?.text?.trim();
      if (!failed && m.result?.trim() && text !== m.result.trim())
        host.items.push({
          id: m.uuid || randomUUID(),
          type: 'agentMessage',
          text: m.result,
          phase: 'commentary',
        });
      for (const t of answered) {
        t.status = this.stopping.has(t.id) ? 'interrupted' : failed ? 'failed' : 'completed';
        if (t.status === 'failed')
          t.error = { message: (m.errors?.length ? m.errors : [m.result || m.subtype]).join('\n') };
        this.settle(t);
      }
      this.turns = this.turns.filter((t) => !answered.includes(t));
    }
    this.buffer = [];
    this.scheduleClose();
  }
  settle(turn) {
    turn.completedAt = Date.now() / 1000;
    markFinalAnswer(turn);
    this.cli.finished.set(turn.id, { session: this.id, turn, at: Date.now() });
    for (const [key, done] of this.cli.finished)
      if (Date.now() - done.at > 3600000) this.cli.finished.delete(key);
  }
  // Stops the turns of this connector; background tasks keep running, as with
  // Esc in a terminal. A process that does not answer is closed.
  async interrupt() {
    for (const t of this.turns) this.stopping.add(t.id);
    this.pending?.resolve({ behavior: 'deny', message: appError('turnStoppedByUser').message });
    try {
      await Promise.race([this.query.interrupt(), new Promise((r) => setTimeout(r, 3000))]);
    } catch {}
    for (let i = 0; i < 50 && this.turns.length; i++) await new Promise((r) => setTimeout(r, 100));
    if (this.turns.length) await this.close();
  }
  async close() {
    this.closing = true;
    clearTimeout(this.closeTimer);
    this.input.close();
    this.query?.close();
    await this.done;
  }
}
