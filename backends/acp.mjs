import { appError } from '../shared/errors.mjs';
// One Agent Client Protocol connection: JSON-RPC 2.0 over an agent's stdio,
// one message per line. Requests from the agent (permissions and the like) go
// to `onRequest`; session updates and other notifications are emitted.
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
export class AcpConnection extends EventEmitter {
  constructor({ command, args = [], env, cwd, onRequest }) {
    super();
    this.onRequest = onRequest;
    this.pending = new Map();
    this.sequence = 0;
    this.closed = false;
    this.child = spawn(command, args, {
      cwd,
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.stderr = '';
    this.child.stderr.on('data', (d) => (this.stderr = (this.stderr + d).slice(-4000)));
    let buffer = '';
    this.child.stdout.on('data', (data) => {
      buffer += data;
      for (let i; (i = buffer.indexOf('\n')) >= 0; ) {
        const line = buffer.slice(0, i).trim();
        buffer = buffer.slice(i + 1);
        if (line) this.receive(line);
      }
    });
    const ended = (error) => {
      if (this.closed) return;
      this.closed = true;
      const reason = Error(
        error?.message ||
          appError('agyExited').message + (this.stderr ? ' ' + this.stderr.trim() : ''),
      );
      for (const p of this.pending.values()) p.reject(reason);
      this.pending.clear();
      this.emit('exit', reason);
    };
    this.child.on('error', ended);
    this.child.on('exit', () => ended());
    this.child.stdin.on('error', () => {});
  }
  receive(line) {
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    if (m.method && m.id !== undefined) {
      Promise.resolve()
        .then(() => this.onRequest?.(m.method, m.params))
        .then(
          (result) => this.write({ jsonrpc: '2.0', id: m.id, result: result ?? null }),
          (e) =>
            this.write({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: e.message } }),
        );
    } else if (m.method) this.emit('notification', m.method, m.params);
    else if (this.pending.has(m.id)) {
      const p = this.pending.get(m.id);
      this.pending.delete(m.id);
      if (m.error)
        p.reject(
          Object.assign(m.error.message ? Error(m.error.message) : appError('acpError'), {
            code: m.error.code,
          }),
        );
      else p.resolve(m.result);
    }
  }
  write(message) {
    if (!this.closed) this.child.stdin.write(JSON.stringify(message) + '\n');
  }
  call(method, params, timeout = 30000) {
    if (this.closed) return Promise.reject(appError('agyExited'));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer =
        timeout &&
        setTimeout(() => {
          this.pending.delete(id);
          reject(Object.assign(appError('acpTimeout', { method }), { uncertain: true }));
        }, timeout);
      this.pending.set(id, {
        resolve: (v) => (clearTimeout(timer), resolve(v)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }
  notify(method, params) {
    this.write({ jsonrpc: '2.0', method, params });
  }
  // The agent can take long to exit on its own; it holds nothing to flush.
  close() {
    if (!this.closed) this.child.kill('SIGKILL');
  }
}
