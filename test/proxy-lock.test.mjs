import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { acquire } from '../deploy/session-proxy/lock.mjs';

function lockPath(t) {
  const directory = mkdtempSync(join(tmpdir(), 'everysession-lock-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, 'serve.lock');
}

test(
  'a live proxy owner excludes another process, and a forced exit releases its lock',
  { timeout: 10000 },
  async (t) => {
    const path = lockPath(t);
    const module = new URL('../deploy/session-proxy/lock.mjs', import.meta.url).href;
    const child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { acquire } from ${JSON.stringify(module)};
       acquire(process.argv[1], new Error('proxy busy'));
       console.log('locked');
       setInterval(() => {}, 1000);`,
        path,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    const exited = once(child, 'exit');
    try {
      const ready = await Promise.race([once(child.stdout, 'data'), exited.then(() => [])]);
      assert.equal(ready[0]?.toString().trim(), 'locked');
      assert.throws(() => acquire(path, new Error('proxy busy')), /proxy busy/);
    } finally {
      child.kill('SIGKILL');
      await exited;
    }
    const warning = t.mock.method(console, 'warn', () => {});
    const release = acquire(path, new Error('proxy busy'));
    release();
    assert.match(warning.mock.calls[0]?.arguments[0], /recovered stale lock/);
    acquire(path, new Error('proxy busy'))();
    assert.equal(warning.mock.callCount(), 1);
  },
);

test('a live legacy proxy owner keeps its lock, and a reused PID does not', (t) => {
  const path = lockPath(t);
  const busy = new Error('proxy busy');
  writeFileSync(path, String(process.pid));
  assert.throws(() => acquire(path, busy), /proxy busy/);

  const beforeProcessStarted = new Date('2000-01-01T00:00:00Z');
  utimesSync(path, beforeProcessStarted, beforeProcessStarted);
  const warning = t.mock.method(console, 'warn', () => {});
  acquire(path, busy)();
  assert.match(warning.mock.calls[0]?.arguments[0], /recovered stale lock/);
});
