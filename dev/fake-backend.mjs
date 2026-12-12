import { EventEmitter } from 'node:events';
import { mkdirSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { demoCopy } from './demo-copy.mjs';
export const WATCHED_SESSION = '00000000-0000-4000-8000-000000000001';
export const devRolloutPath = (root) =>
  join(root, '2026', '11', '03', 'rollout-2026-11-03T10-00-00-' + WATCHED_SESSION + '.jsonl');
export function appendDevEvent(root, type, extra = {}) {
  const path = devRolloutPath(root);
  mkdirSync(join(root, '2026', '11', '03'), { recursive: true });
  appendFileSync(
    path,
    JSON.stringify({
      type: 'event_msg',
      payload: { type, turn_id: WATCHED_SESSION + '-turn-0', ...extra },
    }) + '\n',
  );
}
const baseline = Math.floor(Date.now() / 1000);
const now = () => baseline;
export class Codex extends EventEmitter {
  constructor(endpoint, { device = 'demo', language } = {}) {
    super();
    this.endpoint = endpoint;
    this.device = device;
    this.copy = demoCopy(language).codex;
    this.files = new Map();
    this.deleted = new Set();
    this.archived = new Set();
    this.overrides = new Map();
    this.rollouts = process.env.EVERYSESSION_DEV_SESSIONS;
    if (this.rollouts) {
      appendDevEvent(this.rollouts, 'token_count', {
        info: { last_token_usage: { total_tokens: 214000 }, model_context_window: 258400 },
      });
      appendDevEvent(this.rollouts, 'task_started');
    }
    this.timer = setInterval(() => {
      if (this.rollouts) appendDevEvent(this.rollouts, 'agent_message');
      this.emit('notification', { method: 'item/completed', params: { threadId: 'running' } });
    }, 2000);
    this.timer.unref();
  }
  async list() {
    const { titles, moreTitles, previews } = this.copy;
    return Array.from({ length: 200 }, (_, i) => {
      const id =
        i === 6
          ? WATCHED_SESSION
          : ['idle', 'running', 'approval', 'failed', 'historical', 'question'][i] ||
            'session-' + i;
      return {
        id,
        name: (titles[this.device] || titles.demo)[i] || moreTitles[i % moreTitles.length],
        preview: previews[i % previews.length],
        cwd:
          i >= 120
            ? '/workspace/archive'
            : [
                '/workspace/catalog',
                '/workspace/catalog',
                '/workspace/integrations',
                '/workspace/docs-portal',
                'D:\\codex\\2026-11-18\\chat',
              ][i % 5],
        updatedAt: now() - i * 36000,
        status: {
          type: i === 6 ? 'notLoaded' : i === 1 || i === 2 || i === 5 ? 'active' : 'idle',
          activeFlags:
            i === 2 && !this.decided
              ? ['waitingOnApproval']
              : i === 5 && !this.answered
                ? ['waitingOnUserInput']
                : [],
        },
        model: 'gpt-6',
        reasoningEffort: 'high',
        managed: i !== 4,
        ...this.overrides.get(id),
      };
    }).filter((thread) => !this.deleted.has(thread.id));
  }
  turns(id) {
    const { running, history, prompt, answer, failedPrompt, failedReply, failure } = this.copy;
    return Array.from({ length: 24 }, (_, i) => {
      const active = i === 0 && ['running', 'approval', 'question'].includes(id);
      const failed = i === 0 && id === 'failed';
      const demoTurn = i === 0 ? [prompt, answer] : history[(i - 1) % history.length];
      let [input, response] = (id === 'running' && running.history[i]) || demoTurn;
      if (failed) [input, response] = [failedPrompt, failedReply];
      return {
        id: id + '-turn-' + i,
        status: active ? 'inProgress' : failed ? 'failed' : 'completed',
        startedAt: baseline - i * 600,
        completedAt: active ? undefined : baseline - i * 600 + 30,
        error: failed ? { message: failure } : undefined,
        items: [
          { id: id + '-u-' + i, type: 'userMessage', text: input },
          { id: id + '-a-' + i, type: 'agentMessage', text: response, phase: 'final_answer' },
        ],
      };
    });
  }
  async snapshot(id) {
    const thread = (await this.list()).find((t) => t.id === id);
    if (!thread) throw Error('Unknown demo session');
    const running = ['running', 'approval', 'question'].includes(id);
    const turns = this.turns(id);
    if (this.sent?.session === id) turns.unshift(this.sent.turn);
    return {
      thread,
      turns,
      activity: running ? { turnId: turns[0].id, entries: this.entries(turns[0].id) } : undefined,
      pendingAction:
        id === 'question' && !this.answered
          ? {
              id: 'question-1',
              kind: 'input',
              questions: [
                {
                  id: 'choice',
                  question: this.copy.choice,
                  options: this.copy.options,
                },
                { id: 'note', question: this.copy.note },
              ],
            }
          : id === 'approval' && !this.decided
            ? {
                id: 'demo-action',
                kind: 'approval',
                title: this.copy.approval,
                text: this.copy.approvalDetail,
              }
            : undefined,
    };
  }
  // Newest first. The archive includes a long log for testing detail pagination.
  entries(turnId) {
    const { running, checkOutput } = this.copy;
    const command = (i, command, aggregatedOutput, active = false) => ({
      id: 'command-' + i,
      type: 'commandExecution',
      command,
      status: active ? 'inProgress' : 'completed',
      ...(active ? {} : { exitCode: 0, durationMs: 42 }),
      aggregatedOutput,
    });
    const items = [
      { id: 'ack', type: 'agentMessage', phase: 'commentary', text: running.note },
      command(1, 'npm run test:import', running.runningOutput, true),
      command(2, 'node --test test/import-preview.test.mjs', running.testOutput),
      { id: 'reply', type: 'userMessage', text: running.followup },
      ...Array.from({ length: 26 }, (_, n) =>
        command(
          n + 4,
          n === 25 ? 'tail -n 500 logs/import.log' : 'node scripts/check.mjs --step ' + (n + 1),
          n === 25
            ? Array.from({ length: 500 }, (_, row) => `[${row + 1}] ${checkOutput}\n`).join('')
            : checkOutput + '\n',
        ),
      ),
    ];
    return items.map((item) => ({ turnId, item }));
  }
  async history(id, cursor) {
    const offset = Number(cursor || 0);
    return {
      turns: this.turns(id).slice(offset, offset + 2),
      nextCursor: offset + 2 < 24 ? String(offset + 2) : null,
    };
  }
  async request(method, args) {
    if (method === 'config/read') return { config: { service_tier: 'priority' } };
    if (method === 'thread/list') {
      const data = await this.list();
      return {
        data:
          args.archived == null
            ? data
            : data.filter((thread) => this.archived.has(thread.id) === args.archived),
      };
    }
    if (method === 'thread/read') {
      const thread = (await this.list()).find((t) => t.id === args.threadId);
      if (!thread) throw Error('Unknown demo session');
      return { thread };
    }
    if (method === 'thread/items/list')
      return { data: this.entries(args.turnId), nextCursor: null };
    if (method === 'thread/compact/start') return { ok: true };
    throw Error('Unknown demo request');
  }
  async models() {
    return [
      {
        model: 'gpt-6',
        displayName: 'GPT-6',
        serviceTiers: [{ id: 'priority', name: 'Fast', description: 'Faster responses' }],
        defaultReasoningEffort: 'high',
        supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'].map((reasoningEffort) => ({
          reasoningEffort,
        })),
      },
      {
        model: 'demo-fast',
        displayName: 'Demo Fast',
        defaultReasoningEffort: 'medium',
        supportedReasoningEfforts: [{ reasoningEffort: 'medium' }],
      },
    ];
  }
  async updateSettings(id, s) {
    this.overrides.set(id, { model: s.model, reasoningEffort: s.effort });
    this.emit('notification', { params: { threadId: id } });
    return (await this.snapshot(id)).thread;
  }
  async create(_machine, cwd, ...rest) {
    const id = 'created-' + Date.now();
    const t = {
      id,
      name: this.copy.newSession,
      cwd,
      updatedAt: now(),
      status: { type: 'idle' },
      managed: true,
    };
    const list = this.list.bind(this);
    this.list = async () => [t, ...(await list())];
    return t;
  }
  async prepare() {}
  async send(session, text, id, files = []) {
    // As the Codex adapter does: every attached file carries its type.
    this.images = files.filter((f) => f.mime.startsWith('image/')).length;
    this.sent = {
      session,
      turn: { id, status: 'inProgress', items: [{ id: id + '-u', type: 'userMessage', text }] },
    };
    setTimeout(() => {
      this.sent.turn.status = 'completed';
      this.sent.turn.items.push({ id: id + '-a', type: 'agentMessage', text: this.copy.answer });
      this.emit('notification', { params: { threadId: session } });
    }, 4000).unref();
    return this.sent.turn;
  }
  archiveSession(id, archived) {
    if (archived) this.archived.add(id);
    else this.archived.delete(id);
  }
  deletionPlan(id) {
    return { state: { id } };
  }
  deleteSession(id) {
    this.deleted.add(id);
  }
  async interrupt() {
    if (this.sent) this.sent.turn.status = 'interrupted';
  }
  async respond(id, actionId, answer) {
    if (id === 'approval') this.decided = answer;
    else this.answered = answer;
    this.emit('notification', { params: { threadId: id } });
    return { ok: true };
  }
  async readFile(_id, path) {
    return this.files.get(path) || Buffer.from(this.copy.demoFile);
  }
  async writeFile(_id, path, data) {
    this.files.set(path, data);
  }
  async close() {
    clearInterval(this.timer);
  }
}
