import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createConnection } from 'node:net';
import { appError } from '../shared/errors.mjs';
import { outcome } from './codex-rpc.mjs';

const pipePath = String.raw`\\.\pipe\codex-ipc`;
const knownRejections = new Set([
  'no-client-found',
  'request-version-mismatch',
  'no-handler-for-request',
]);

export function desktopFrame(message) {
  const body = Buffer.from(JSON.stringify(message));
  const frame = Buffer.allocUnsafe(body.length + 4);
  frame.writeUInt32LE(body.length, 0);
  body.copy(frame, 4);
  return frame;
}

export class CodexDesktopIpc extends EventEmitter {
  constructor(path = pipePath, { timeout = 20000, stateTimeout = 5000 } = {}) {
    super();
    this.path = path;
    this.timeout = timeout;
    this.stateTimeout = stateTimeout;
    this.pending = new Map();
  }
  async connect() {
    if (this.closed) throw outcome(appError('codexDesktopUnavailable'), 'retryable');
    if (this.socket && this.clientId) return this.socket;
    this.opening ??= this.open().finally(() => {
      this.opening = null;
    });
    return this.opening;
  }
  async open() {
    const socket = createConnection(this.path);
    this.socket = socket;
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      if (socket !== this.socket) return;
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4) {
        const size = buffer.readUInt32LE(0);
        if (!size || size > 256 * 1024 * 1024) {
          this.reset(socket, appError('codexDesktopInvalidFrame'));
          return;
        }
        if (buffer.length < size + 4) return;
        let message;
        try {
          message = JSON.parse(buffer.subarray(4, size + 4).toString());
        } catch {
          this.reset(socket, appError('codexDesktopInvalidFrame'));
          return;
        }
        buffer = buffer.subarray(size + 4);
        this.receive(socket, message);
      }
    });
    const disconnected = () => this.reset(socket, appError('codexDesktopDisconnected'));
    socket.on('error', disconnected);
    socket.on('close', disconnected);
    try {
      await new Promise((resolve, reject) => {
        const finish = (error) => {
          clearTimeout(timer);
          socket.off('connect', connected);
          socket.off('error', failed);
          socket.off('close', closed);
          error ? reject(error) : resolve();
        };
        const timer = setTimeout(
          () => finish(appError('codexDesktopConnectTimeout')),
          Math.min(5000, this.timeout),
        );
        const connected = () => finish();
        const failed = (error) =>
          finish(
            error.code === 'ENOENT'
              ? appError('codexDesktopPipeAbsent')
              : appError('codexDesktopUnavailable'),
          );
        const closed = () => finish(appError('codexDesktopUnavailable'));
        socket.once('connect', connected);
        socket.once('error', failed);
        socket.once('close', closed);
      });
      const response = await this.call(socket, 'initialize', { clientType: 'everysession' }, 0);
      if (!response.result?.clientId || this.socket !== socket || this.closed)
        throw appError('codexDesktopHandshakeFailed');
      this.clientId = response.result.clientId;
      return socket;
    } catch (error) {
      this.reset(socket, error);
      throw error;
    }
  }
  receive(socket, m) {
    if (m?.type === 'response') {
      this.pending.get(m.requestId)?.(
        m.resultType === 'success'
          ? null
          : outcome(
              appError('codexDesktopRequestFailed', { reason: m.error || 'unknown' }),
              knownRejections.has(m.error) ? 'rejected' : 'uncertain',
            ),
        m,
      );
    } else if (m?.type === 'broadcast') {
      this.emit('broadcast', m);
    } else if (m?.type === 'client-discovery-request') {
      this.write(
        socket,
        {
          type: 'client-discovery-response',
          requestId: m.requestId,
          response: { canHandle: false },
        },
        () => {},
      );
    }
  }
  reset(socket, error = appError('codexDesktopDisconnected')) {
    if (!socket || this.socket !== socket) return;
    this.socket = null;
    this.clientId = null;
    for (const finish of this.pending.values()) finish(outcome(error, 'uncertain'));
    this.emit('disconnected', socket, error);
    socket.destroy();
  }
  write(socket, message, done) {
    if (socket !== this.socket || !socket.writable)
      return done(outcome(appError('codexDesktopUnavailable'), 'retryable'));
    socket.write(desktopFrame(message), (error) =>
      done(error && outcome(appError('codexDesktopDisconnected'), 'uncertain')),
    );
  }
  call(socket, method, params, version, targetClientId, timeoutMs = this.timeout) {
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const finish = (error, response) => {
        if (!this.pending.delete(requestId)) return;
        clearTimeout(timer);
        error ? reject(error) : resolve(response);
      };
      const timer = setTimeout(
        () => this.reset(socket, appError('codexDesktopTimeout', { method })),
        Math.min(timeoutMs, this.timeout),
      );
      this.pending.set(requestId, finish);
      this.write(
        socket,
        {
          type: 'request',
          requestId,
          sourceClientId: this.clientId || 'initializing-client',
          method,
          params,
          version,
          targetClientId,
          timeoutMs,
        },
        (error) => {
          if (error) finish(error);
        },
      );
    });
  }
  async owner(id) {
    if (this.pipeAbsentUntil > Date.now()) return undefined;
    try {
      const response = await this.call(
        await this.connect(),
        'thread-owner-discovery',
        { conversationId: id, hostId: 'local' },
        1,
        undefined,
        5000,
      );
      return response.handledByClientId;
    } catch (error) {
      if (error.code === 'codexDesktopPipeAbsent') {
        this.pipeAbsentUntil = Date.now() + 1000;
        return undefined;
      }
      if (error.params?.reason === 'no-client-found') return undefined;
      throw error;
    }
  }
  async request(owner, method, params, version) {
    return (await this.call(await this.connect(), method, params, version, owner)).result;
  }
  async snapshot(id, owner) {
    const socket = await this.connect();
    const follow = (following, callback) =>
      this.write(
        socket,
        {
          type: 'broadcast',
          method: 'thread-stream-following-changed',
          sourceClientId: this.clientId,
          version: 1,
          targetClientIds: [owner],
          params: { conversationId: id, hostId: 'local', following },
        },
        callback,
      );
    return new Promise((resolve, reject) => {
      const finish = (error, result) => {
        clearTimeout(timer);
        this.off('broadcast', onMessage);
        this.off('disconnected', disconnected);
        if (socket === this.socket) follow(false, () => {});
        error ? reject(error) : resolve(result);
      };
      const onMessage = (message) => {
        const { params } = message;
        if (
          message.method === 'thread-stream-state-changed' &&
          message.sourceClientId === owner &&
          params?.hostId === 'local' &&
          params.conversationId === id &&
          params.change?.type === 'snapshot'
        )
          finish(null, params.change.conversationState);
      };
      const disconnected = (previous, error) => {
        if (socket === previous) finish(outcome(error, 'uncertain'));
      };
      const timer = setTimeout(
        () => finish(outcome(appError('codexDesktopStateTimeout'), 'uncertain')),
        this.stateTimeout,
      );
      this.on('broadcast', onMessage);
      this.on('disconnected', disconnected);
      follow(true, (error) => {
        if (error) finish(error);
      });
    });
  }
  close() {
    this.closed = true;
    if (this.socket) this.reset(this.socket);
  }
}
