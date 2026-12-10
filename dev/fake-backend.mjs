import { EventEmitter } from 'node:events';
import { mkdirSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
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
const final = `已完成会话工作台的调整。\n\n| 项目 | 结果 |\n| :--- | ---: |\n| 会话索引 | 200 条 |\n| 设备状态 | 已同步 |\n\n1. 保留完整的一问一答\n2. 点击操作查看详细输出\n\n\`\`\`javascript\nconst sessions = await loadSessions();\nconsole.log(sessions.length);\n\`\`\`\n\n[项目说明](./README.md)\n\n:codex-file-citation{path="/demo/outputs/report.pdf" purpose="output"}`;
export class Codex extends EventEmitter {
  constructor(endpoint) {
    super();
    this.endpoint = endpoint;
    this.files = new Map();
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
    return Array.from({ length: 200 }, (_, i) => {
      const id =
        i === 6
          ? WATCHED_SESSION
          : ['idle', 'running', 'approval', 'failed', 'historical', 'question'][i] ||
            'session-' + i;
      return {
        id,
        name:
          [
            '重构 EverySession 工作台',
            '实现多设备会话索引',
            '部署前的审批请求',
            '检查一次失败的构建',
            'Claude 原生历史',
          ][i] || '项目讨论 ' + i,
        preview: '梳理项目业务设计，保留完整对答与最新动向。',
        cwd:
          i >= 120
            ? '/demo/archive'
            : [
                '/demo/example-app',
                '/demo/research',
                '/demo/notes',
                '/home/demo',
                'D:\\codex\\2026-11-18\\chat',
              ][i % 5],
        updatedAt: now() - i * 36000,
        status: {
          type: i === 6 ? 'notLoaded' : i === 1 || i === 2 || i === 5 ? 'active' : 'idle',
          activeFlags:
            i === 2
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
    });
  }
  turns(id) {
    return Array.from({ length: 24 }, (_, i) => ({
      id: id + '-turn-' + i,
      status:
        i === 0 && ['running', 'approval', 'question'].includes(id)
          ? 'inProgress'
          : i === 0 && id === 'failed'
            ? 'failed'
            : 'completed',
      startedAt: baseline - i * 600,
      completedAt: baseline - i * 600 + 30,
      error: id === 'failed' ? { message: '演示：构建进程退出，请查看输出。' } : undefined,
      items: [
        {
          id: id + '-u-' + i,
          type: 'userMessage',
          text:
            i === 0
              ? '请检查业务实现和技术债，并按合理的开发思路重构。'
              : '继续讨论第 ' + i + ' 轮的实现。',
        },
        { id: id + '-a-' + i, type: 'agentMessage', text: final, phase: 'final_answer' },
      ],
    }));
  }
  async snapshot(id) {
    const thread = (await this.list()).find((t) => t.id === id);
    if (!thread) throw Error('会话不存在');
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
                  question: '先处理哪一项？',
                  options: [
                    { label: 'Fast 模式', description: '先补齐速度显示和管理' },
                    { label: '询问用户', description: '先修复当前轮次的回答' },
                  ],
                },
                { id: 'note', question: '还有什么要求？' },
              ],
            }
          : id === 'approval'
            ? {
                id: 'demo-action',
                title: '允许读取项目目录？',
                description: '演示审批请求，选择后仅影响本地假数据。',
              }
            : undefined,
    };
  }
  // Newest first: a reply sent while the turn ran, and the agent taking it in.
  entries(turnId) {
    return Array.from({ length: 30 }, (_, i) => ({
      turnId,
      item:
        i === 0
          ? {
              id: 'ack',
              type: 'agentMessage',
              phase: 'commentary',
              text: '收到，先补齐速度显示，再看提问。',
            }
          : i === 1
            ? { id: 'reply', type: 'userMessage', text: '先处理 Fast 模式' }
            : {
                id: 'command-' + i,
                type: 'commandExecution',
                command:
                  i === 29 ? 'tail -c 2000 logs/agent.log' : 'node scripts/check.mjs --step ' + i,
                status: 'completed',
                exitCode: 0,
                durationMs: 42,
                aggregatedOutput: '检查通过：本地开发演示。\n'.repeat(500),
              },
    }));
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
    if (method === 'thread/list') return { data: await this.list() };
    if (method === 'thread/read') {
      const thread = (await this.list()).find((t) => t.id === args.threadId);
      if (!thread) throw Error('Unknown fake session');
      return { thread };
    }
    if (method === 'thread/items/list')
      return { data: this.entries(args.turnId), nextCursor: null };
    if (method === 'thread/compact/start') return { ok: true };
    throw Error('未知演示请求');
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
      name: '新会话',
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
      this.sent.turn.items.push({ id: id + '-a', type: 'agentMessage', text: final });
      this.emit('notification', { params: { threadId: session } });
    }, 4000).unref();
    return this.sent.turn;
  }
  async interrupt() {
    if (this.sent) this.sent.turn.status = 'interrupted';
  }
  async respond(id, actionId, answer) {
    this.answered = answer;
    this.emit('notification', { params: { threadId: id } });
    return { ok: true };
  }
  async readFile(_id, path) {
    return this.files.get(path) || Buffer.from('Local demonstration file\n');
  }
  async writeFile(_id, path, data) {
    this.files.set(path, data);
  }
  async close() {
    clearInterval(this.timer);
  }
}
