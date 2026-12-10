import { appError, errorPayload } from '../shared/errors.mjs';
// Local entry for everysession-bridge: programs on this device (agents asking other
// agents) call the hub API through the connector's own hub connection, so no
// device needs the hub password. Listens on 127.0.0.1 with a random port and
// token, both written to the EverySession data directory (readable by this user
// only); the CLI reads them from there.
import http from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { dirname } from 'node:path';
import { mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs';

import { bridgeFile } from '../shared/paths.mjs';

// Tests and dev runs point EVERYSESSION_BRIDGE_FILE elsewhere so they never take over
// the file of the connector actually serving this user.
export const BRIDGE_FILE = bridgeFile;
const MAX_BODY = 30 * 1024 * 1024;
const equal = (a, b) => {
  const x = Buffer.from(a),
    y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export function createBridge({ device, transmit, connected, timeout = 180000 }) {
  const token = randomBytes(32).toString('base64url'),
    pending = new Map();
  const server = http.createServer(async (req, res) => {
    const reply = (status, data, type = 'application/json; charset=utf-8', extra = {}) => {
      res.writeHead(status, { 'Content-Type': type, ...extra });
      res.end(data);
    };
    const fail = (status, error) => reply(status, JSON.stringify(errorPayload(error)));
    if (!equal(req.headers.authorization || '', 'Bearer ' + token))
      return fail(401, appError('bridgeTokenInvalid'));
    // Pages in a browser cannot call this: they would send an Origin.
    if (req.headers.origin) return fail(403, appError('bridgeBrowserDenied'));
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > MAX_BODY) return fail(413, appError('requestTooLarge'));
      chunks.push(c);
    }
    if (!connected()) return fail(503, appError('bridgeDisconnected'));
    const id = randomUUID();
    const result = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve({ status: 504, body: JSON.stringify({ ...errorPayload(appError('hubTimeout')) }) });
      }, timeout);
      pending.set(id, { resolve, timer });
      transmit({
        type: 'bridge',
        id,
        method: req.method,
        path: req.url,
        body: Buffer.concat(chunks).toString(),
      });
    });
    reply(
      result.status || 502,
      result.base64 ? Buffer.from(result.body || '', 'base64') : result.body || '',
      result.contentType || 'application/json; charset=utf-8',
      result.disposition ? { 'Content-Disposition': result.disposition } : {},
    );
  });
  let record = null;
  const publish = () => {
    try {
      if (readFileSync(BRIDGE_FILE, 'utf8') === record) return;
    } catch {}
    mkdirSync(dirname(BRIDGE_FILE), { recursive: true, mode: 0o700 });
    writeFileSync(BRIDGE_FILE, record, { mode: 0o600 });
    chmodSync(BRIDGE_FILE, 0o600);
  };
  // Another connector started for this user (a restart overlapping, a dev run)
  // may have replaced the file; the running one puts its own back.
  const timer = setInterval(() => record && publish(), 60000);
  timer.unref();
  server.listen(Number(process.env.EVERYSESSION_BRIDGE_PORT || 0), '127.0.0.1', () => {
    record =
      JSON.stringify({ port: server.address().port, token, device, pid: process.pid }) + '\n';
    publish();
  });
  server.on('error', (e) => console.error('EverySession bridge:', e.message));
  return {
    // A hub reply to a forwarded call.
    result(m) {
      const p = pending.get(m.id);
      if (!p) return;
      clearTimeout(p.timer);
      pending.delete(m.id);
      p.resolve(m);
    },
    // Calls in flight when the hub link drops get no answer; fail them now.
    disconnected() {
      for (const [id, p] of pending) {
        clearTimeout(p.timer);
        pending.delete(id);
        p.resolve({
          status: 503,
          body: JSON.stringify({ ...errorPayload(appError('hubDisconnected')) }),
        });
      }
    },
    close() {
      clearInterval(timer);
      this.disconnected();
      server.close();
      try {
        if (JSON.parse(readFileSync(BRIDGE_FILE, 'utf8')).pid === process.pid) rmSync(BRIDGE_FILE);
      } catch {}
    },
  };
}
