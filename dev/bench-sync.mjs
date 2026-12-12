// Run with node dev/bench-sync.mjs. No real agents or existing Hub data required.
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { createHub } from '../hub/app.mjs';

const dataDir = mkdtempSync(join(tmpdir(), 'sessions-bench-'));
const hub = createHub({
  dataDir,
  password: 'fixture',
  devices: { d: { name: 'Device', token: 'fixture' } },
});
const { db } = hub.store;
const changes = db.prepare('SELECT total_changes() AS n');
async function waitUntil(ready) {
  const until = performance.now() + 30000;
  while (!ready()) {
    if (performance.now() > until) throw Error('Timed out waiting for the Hub to commit');
    await delay(1);
  }
}
async function measure(label, count, run) {
  const times = [],
    writes = [];
  for (let i = 0; i < count; i++) {
    const before = changes.get().n,
      start = performance.now();
    await run(i);
    times.push(performance.now() - start);
    writes.push(changes.get().n - before);
  }
  times.sort((a, b) => a - b);
  console.log(label, {
    medianMs: Number(times[Math.floor(count / 2)].toFixed(2)),
    runs: count,
    sqliteChanges: writes,
  });
}
let ws;
try {
  const rows = Array.from({ length: 1000 }, (_, i) => ({
    id: 's' + i,
    title: 'title',
    preview: 'example',
    cwd: '/tmp',
    model: 'model',
    updatedAt: 10000 - i,
    status: { type: 'idle' },
  }));
  const entries = Array.from({ length: 300 }, (_, i) => ({
    id: 'j' + i,
    turnId: 't' + i,
    state: 'completed',
    updated: Date.now() - 60000 + i,
  }));
  const add = db.prepare(
    "INSERT INTO jobs(id,device,backend,session,method,args,state,created,updated,synced,device_updated,device_state,turn_id) VALUES(?,'d','b','s','send','{}','done',?,?,?,?,?,?)",
  );
  db.exec('BEGIN');
  for (const e of entries)
    add.run(e.id, e.updated - 100, e.updated - 50, e.updated, e.updated, e.state, e.turnId);
  db.exec('COMMIT');
  hub.server.listen(0, '127.0.0.1');
  await once(hub.server, 'listening');
  ws = new WebSocket('ws://127.0.0.1:' + hub.server.address().port + '/agent', {
    headers: { 'x-device-id': 'd', authorization: 'Bearer fixture' },
  });
  const send = (m) => ws.send(JSON.stringify(m));
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    if (m.method === 'index') send({ type: 'result', id: m.id, result: { complete: true, rows } });
  });
  await once(ws, 'open');
  send({ type: 'hello', protocol: 2, push: ['index'], backends: [{ id: 'b' }] });
  const count = db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE updatedAt>=?');
  await waitUntil(() => count.get(0).n === 1000);

  async function burst(version) {
    for (const row of rows.slice(0, 20))
      send({ type: 'index', backend: 'b', rows: [{ ...row, updatedAt: version }] });
    await waitUntil(() => count.get(version).n === 20);
  }
  await burst(20000);
  await measure('20 individual idle index frames to commit', 5, (i) => burst(20001 + i));

  async function replay() {
    const pong = once(ws, 'pong');
    send({ type: 'tasks', entries });
    ws.ping();
    await pong;
  }
  await measure('300 unchanged tasks through pong', 3, replay);
  await measure('300 changed tasks through pong', 3, async (i) => {
    for (const entry of entries) entry.turnId = 'correction-' + i;
    await replay();
    if (
      db.prepare('SELECT COUNT(*) AS n FROM jobs WHERE turn_id=?').get('correction-' + i).n !== 300
    )
      throw Error('Lost same-timestamp corrections');
  });
} finally {
  ws?.terminate();
  await hub.close();
  rmSync(dataDir, { recursive: true, force: true });
}
