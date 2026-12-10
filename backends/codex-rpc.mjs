import { execFile, spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { lstat } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Duplex } from 'node:stream';
import { promisify } from 'node:util';
import WebSocket from 'ws';
import { appError } from '../shared/errors.mjs';
import { UI_RELEASE } from '../public/js/release.js';

const exec = promisify(execFile);
export const outcome = (error, value) =>
  Object.assign(error instanceof Error ? error : Error(error), {
    outcome: value,
    ...(value === 'uncertain' && { uncertain: true }),
  });

const quietNotifications = [
  'item/reasoning/summaryTextDelta',
  'item/reasoning/textDelta',
  'item/commandExecution/outputDelta',
  'item/fileChange/outputDelta',
  'item/agentMessage/delta',
  'command/exec/outputDelta',
];

function stdio(command, env) {
  const [program, ...args] = command;
  const child = spawn(program, [...args, 'app-server', '--listen', 'stdio://'], {
    cwd: homedir(),
    env,
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
  const channel = new EventEmitter();
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on('line', (line) => channel.emit('message', line));
  child.on('error', (error) =>
    channel.emit('end', appError('codexStartFailed', { detail: error.message })),
  );
  const closed = new Promise((resolve) =>
    child.once('close', () => {
      lines.close();
      channel.emit('end', appError('codexDisconnected'));
      resolve();
    }),
  );
  child.stdin.on('error', () => child.kill());
  channel.send = (message, done) => child.stdin.write(message + '\n', done);
  channel.close = () => {
    child.kill();
    const timer = setTimeout(() => child.kill('SIGKILL'), 1500);
    timer.unref();
    return closed.finally(() => clearTimeout(timer));
  };
  return channel;
}

const defaultSocket = (env) =>
  join(
    env.CODEX_HOME || join(homedir(), '.codex'),
    'app-server-control',
    'app-server-control.sock',
  );

async function daemon(entry, command, env, platform, timeout, open) {
  const path = entry.socketPath || defaultSocket(env);
  const [program, ...args] = command;
  const exists = async () =>
    lstat(path).then(
      () => true,
      (error) => {
        if (error.code === 'ENOENT') return false;
        throw error;
      },
    );
  const start = async () => {
    try {
      await exec(program, [...args, 'app-server', 'daemon', 'start'], { env, timeout: 20000 });
    } catch (error) {
      // The failure output can include private startup details.
      throw appError('codexDaemonStartFailed', { status: error.code || 'unknown' });
    }
  };
  if (platform === 'win32') {
    // AF_UNIX control endpoints cannot be stat'ed by Node on Windows.
    if (entry.daemonAutoStart !== false && path === defaultSocket(env)) {
      const running = await exec(program, [...args, 'app-server', 'daemon', 'version'], {
        env,
        timeout: 6000,
      })
        .then(({ stdout }) => JSON.parse(stdout.trim()).status === 'running')
        .catch(() => false);
      if (!running) await start();
    }
  } else if (!(await exists())) {
    if (entry.daemonAutoStart === false) throw appError('codexDaemonSocketMissing', { path });
    await start();
    if (!(await exists())) throw appError('codexDaemonSocketMissing', { path });
  }
  // Node's Windows socket-path transport opens named pipes. The native Codex
  // proxy carries raw WebSocket bytes over the AF_UNIX socket instead.
  let proxy;
  let createSocket = () => createConnection(path);
  if (platform === 'win32') {
    proxy = spawn(program, [...args, 'app-server', 'proxy', '--sock', path], {
      env,
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const stream = Duplex.from({ readable: proxy.stdout, writable: proxy.stdin });
    stream.setTimeout = stream.setNoDelay = () => stream;
    stream.on('error', () => {});
    proxy.on('error', (error) => stream.destroy(error));
    createSocket = () => stream;
  }
  const ws = new WebSocket('ws://localhost/', {
    createConnection: createSocket,
    handshakeTimeout: Math.min(timeout, 10000),
    maxPayload: 64 * 1024 * 1024,
  });
  const channel = new EventEmitter();
  channel.send = (message, done) => ws.send(message, done);
  channel.close = async () => {
    if (ws.readyState === WebSocket.CLOSED) return;
    await new Promise((resolve) => {
      ws.once('close', resolve);
      ws.terminate();
    });
  };
  ws.on('error', () => {});
  ws.on('close', () => {
    proxy?.kill();
    channel.emit('end', appError('codexDisconnected'));
  });
  ws.on('message', (raw) => channel.emit('message', raw.toString()));
  open(channel);
  try {
    await once(ws, 'open');
    return channel;
  } catch {
    throw appError('codexDaemonConnectFailed', { path });
  }
}

export class CodexRpc extends EventEmitter {
  constructor(
    entry,
    command,
    env,
    { timeout = 15000, reconnectDelay = 1500, platform = process.platform } = {},
  ) {
    super();
    this.entry = entry;
    this.command = command;
    this.env = env;
    this.timeout = timeout;
    this.reconnectDelay = reconnectDelay;
    this.platform = platform;
    this.pending = new Map();
    this.sequence = 0;
  }
  async connect() {
    if (this.closed) throw outcome(appError('codexClientClosed'), 'retryable');
    this.connection ??= this.start().catch((error) => {
      this.connection = null;
      throw outcome(error, 'retryable');
    });
    return this.connection;
  }
  bind(channel) {
    this.channel = channel;
    channel.on('message', (line) => {
      if (this.channel !== channel) return;
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        return;
      }
      if (!m || typeof m !== 'object') return;
      if (m.method) {
        if (m.id === undefined) this.emit('notification', m);
        else this.emit('serverRequest', { ...m, channel });
      } else {
        this.pending.get(m.id)?.(
          m.error && Object.assign(outcome(m.error.message, 'rejected'), { code: m.error.code }),
          m.result,
        );
      }
    });
    channel.once('end', (error) => this.disconnect(channel, error));
  }
  disconnect(channel, error) {
    if (this.channel !== channel) return;
    this.channel = null;
    if (this.ready) this.connection = null;
    this.ready = false;
    for (const finish of this.pending.values()) finish(outcome(error, 'uncertain'));
    this.emit('disconnected');
    if (this.entry.transport === 'daemon' && this.connectedOnce && !this.closed) this.reconnect();
  }
  reconnect() {
    if (this.timer || this.closed) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.connect().catch(() => this.reconnect());
    }, this.reconnectDelay);
    this.timer.unref();
  }
  async start() {
    let channel;
    try {
      if (this.entry.transport === 'daemon') {
        channel = await daemon(
          this.entry,
          this.command,
          this.env,
          this.platform,
          this.timeout,
          (connection) => {
            channel = connection;
            this.bind(connection);
          },
        );
      } else {
        channel = stdio(this.command, this.env);
        this.bind(channel);
      }
      if (this.closed) throw appError('codexClientClosed');
      await this.call(channel, 'initialize', {
        clientInfo: { name: 'everysession', title: 'EverySession', version: UI_RELEASE },
        capabilities: { experimentalApi: true, optOutNotificationMethods: quietNotifications },
      });
      await this.write(channel, { method: 'initialized', params: {} });
      if (this.channel !== channel || this.closed) throw appError('codexDisconnected');
      this.connectedOnce = this.ready = true;
      return channel;
    } catch (error) {
      if (channel) {
        this.disconnect(channel, error);
        await channel.close();
      }
      throw error;
    }
  }
  write(channel, message) {
    return new Promise((resolve, reject) => {
      if (!channel || this.channel !== channel)
        return reject(outcome(appError('codexConnectionClosed'), 'retryable'));
      const failed = () => reject(outcome(appError('codexWriteUncertain'), 'uncertain'));
      try {
        channel.send(JSON.stringify(message), (error) => (error ? failed() : resolve()));
      } catch {
        failed();
      }
    });
  }
  call(channel, method, params) {
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const finish = (error, result) => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(result);
      };
      const timer = setTimeout(
        () => finish(outcome(appError('codexTimeout', { method }), 'uncertain')),
        this.timeout,
      );
      this.pending.set(id, finish);
      this.write(channel, { id, method, params }).catch(finish);
    });
  }
  async request(method, params) {
    return this.call(await this.connect(), method, params);
  }
  reply(message, channel = this.channel) {
    return this.write(channel, message);
  }
  async close() {
    this.closed = true;
    clearTimeout(this.timer);
    if (this.channel) await this.channel.close();
    await this.connection?.catch(() => {});
  }
}
