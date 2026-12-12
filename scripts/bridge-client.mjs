// Transport for a single CLI invocation. Only waits poll across disconnects.
// A transport retry of a mutation always carries the original request ID.
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { bridgeFile } from '../shared/paths.mjs';

export class Exit extends Error {
  constructor(message, code = 1) {
    super(message);
    this.code = code;
  }
}

const transient = new Set([
  'bridgeDisconnected',
  'hubDisconnected',
  'hubRestarting',
  'hubTimeout',
  'deviceTimeout',
  'deviceDisconnected',
  'deviceOffline',
]);

let deadline, timeoutMessage;
export function startWait(seconds, message) {
  if (!Number.isFinite(seconds) || seconds <= 0)
    throw new Exit('Expected a positive timeout in seconds');
  deadline = Date.now() + seconds * 1000;
  timeoutMessage = message;
}

function remaining() {
  const ms = deadline - Date.now();
  if (ms <= 0) throw new Exit(timeoutMessage, 2);
  return Math.min(ms, 2147483647);
}

export async function pause(ms = 3000) {
  await sleep(Math.min(ms, remaining()));
  remaining();
}

export async function call(path, data, raw = false) {
  for (let attempt = 0; ; attempt++) {
    let connection;
    try {
      // A restarted connector can have a different port and token.
      connection = JSON.parse(readFileSync(bridgeFile, 'utf8'));
    } catch {
      if (!deadline)
        throw new Exit(`Missing ${bridgeFile}. Start the local EverySession connector.`);
    }
    if (connection) {
      const { port, token } = connection;
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/${path}`, {
          method: data ? 'POST' : 'GET',
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          ...(data ? { body: JSON.stringify(data) } : {}),
          signal: deadline ? AbortSignal.timeout(remaining()) : undefined,
        });
        if (raw && res.ok) return res;
        const body = await res.json();
        if (res.ok) return body;
        if (!deadline || !(transient.has(body.code) || [502, 503, 504].includes(res.status)))
          throw new Exit(body.error || `HTTP ${res.status}`);
      } catch (e) {
        if (e instanceof Exit) throw e;
        if (!deadline && attempt)
          throw new Exit(
            'Could not reach the local connector (' +
              (e.cause?.code || e.message) +
              '). Check that it is running.',
          );
      }
    }
    if (deadline) {
      if (!attempt) console.error('Connection interrupted. Reconnecting…');
      await pause(Math.min(3000, 500 * 2 ** attempt));
    } else await sleep(1000);
  }
}
