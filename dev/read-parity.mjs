// Read-only parity check between two connector builds against a device's real
// adapters. Each build connects to a throwaway local hub that issues only reads
// (index, live, history, models, items) and records the answers; the results of
// both builds are then compared. Builds get a temporary data directory, so the
// device's request journal and adapter state are never written.
//
//   node dev/read-parity.mjs <old-build-dir> <new-build-dir> <agent.json> [sessions=8]
//
// Run it on the device. Run it twice with the same build to see what changes on
// its own while sessions are in use.
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { WebSocketServer } from 'ws';
const [oldDir, newDir, configPath, count = '8'] = process.argv.slice(2);
const label = (dir) => dir.split(/[\/]/).filter(Boolean).at(-1);
if (!oldDir || !newDir || !configPath)
  throw Error('Usage: node dev/read-parity.mjs <old> <new> <agent.json> [sessions]');
const config = JSON.parse(readFileSync(configPath, 'utf8'));
async function run(build, plan) {
  const dir = mkdtempSync(join(tmpdir(), 'read-parity-'));
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((r) => wss.on('listening', r));
  // Adapter state (Claude's managed sessions) is copied, never shared.
  for (const b of config.backends) {
    const source = join(config.dataDir, b.id);
    if (existsSync(source)) cpSync(source, join(dir, b.id), { recursive: true });
  }
  const cfg = join(dir, 'agent.json');
  writeFileSync(
    cfg,
    JSON.stringify({ ...config, url: `ws://127.0.0.1:${wss.address().port}/agent`, dataDir: dir }),
  );
  const child = spawn(process.execPath, [resolve(build, 'agent.mjs'), cfg], {
    cwd: config.cwd || process.cwd(),
    stdio: ['ignore', 'ignore', 'inherit'],
    env: {
      ...process.env,
      EVERYSESSION_BRIDGE_FILE: cfg + '.bridge.json',
    },
  });
  const socket = await new Promise((r) => wss.once('connection', r));
  const hello = await new Promise((r) =>
    socket.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.type === 'hello') r(m);
    }),
  );
  let id = 0;
  const waiting = new Map();
  socket.on('message', (raw) => {
    const m = JSON.parse(raw);
    if (m.type === 'result') waiting.get(m.id)?.(m);
  });
  const call = (backend, method, args = {}) =>
    new Promise((r) => {
      const key = 'parity-' + ++id;
      const timer = setTimeout(() => r({ error: 'timeout' }), 60000);
      waiting.set(key, (m) => {
        clearTimeout(timer);
        r(m.error ? { error: m.error } : { result: m.result });
      });
      socket.send(JSON.stringify({ type: 'request', id: key, backend, method, args }));
    });
  const out = { hello: hello.backends };
  plan ??= {};
  for (const b of hello.backends) {
    const index = await call(b.id, 'index');
    out[`${b.id} index`] = index;
    // The first build picks the sessions; the second reads the same ones.
    plan[b.id] ??= (index.result?.rows || [])
      .sort(
        (x, y) =>
          (y.status.type === 'active') - (x.status.type === 'active') || y.updatedAt - x.updatedAt,
      )
      .slice(0, Number(count))
      .map((r) => r.id);
    for (const session of plan[b.id]) {
      out[`${b.id} live ${session}`] = await call(b.id, 'live', { session });
      out[`${b.id} history ${session}`] = await call(b.id, 'history', { session, limit: 10 });
    }
    const first = plan[b.id][0];
    if (first) {
      out[`${b.id} models`] = await call(b.id, 'models', { session: first });
      const turn = out[`${b.id} live ${first}`].result?.turns?.[0]?.id;
      if (turn && b.methods.includes('items'))
        out[`${b.id} items ${first}`] = await call(b.id, 'items', { session: first, turnId: turn });
    }
  }
  child.kill();
  socket.terminate();
  wss.close();
  await new Promise((r) => child.once('exit', r));
  rmSync(dir, { recursive: true, force: true });
  return { out, plan };
}
// Paths where two results differ, at most `limit` of them.
function differences(a, b, path = '', found = [], limit = 12) {
  if (found.length >= limit || isDeepStrictEqual(a, b)) return found;
  if (
    a &&
    b &&
    typeof a === 'object' &&
    typeof b === 'object' &&
    Array.isArray(a) === Array.isArray(b)
  ) {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)]))
      differences(a[key], b[key], path + '.' + key, found, limit);
    return found;
  }
  found.push(`${path}: ${JSON.stringify(a)?.slice(0, 120)} → ${JSON.stringify(b)?.slice(0, 120)}`);
  return found;
}
// Index order among equal timestamps is not meaningful (the hub re-sorts), so
// compare index rows by session id.
const strip = (out) =>
  Object.fromEntries(
    Object.entries(out).map(([key, value]) => [
      key,
      key.endsWith(' index') && value.result
        ? {
            ...value,
            result: {
              ...value.result,
              rows: Object.fromEntries(value.result.rows.map((r) => [r.id, r])),
            },
          }
        : value,
    ]),
  );
const first = await run(oldDir);
const second = await run(newDir, first.plan);
const a = strip(first.out),
  b = strip(second.out);
let same = 0;
for (const key of Object.keys(a)) {
  const found = differences(a[key], b[key]);
  if (!found.length) same++;
  else console.log(`DIFF ${key}\n  ${found.join('\n  ')}`);
}
for (const key of Object.keys(b)) if (!(key in a)) console.log(`ONLY NEW ${key}`);
console.log(
  `${label(oldDir)} vs ${label(newDir)}: ${same}/${Object.keys(a).length} reads identical`,
);
