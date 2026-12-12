import { appError, errorPayload } from '../shared/errors.mjs';
import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { join } from 'node:path';
const TERMINAL = ['done', 'error', 'cancelled', 'completed', 'failed', 'interrupted'];
// Uploads keep only what identifies a retried request, never the file contents.
const fileRecord = (args) => ({
  session: args.session,
  name: args.name,
  size: args.data ? Buffer.byteLength(args.data, 'base64') : args.size,
});
// Every mutation the hub asks for, persisted before it runs so a repeated
// request ID returns the original outcome and a restart never replays work.
// State changes are reported to the hub as `tasks` messages.
export class Journal {
  constructor(dataDir, transmit) {
    this.file = join(dataDir, 'requests.json');
    this.transmit = transmit;
    this.records = existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) : [];
    for (const r of this.records) {
      // Interrupted while submitting: the outcome is unknown and must be checked.
      if (r.state === 'sending') r.state = 'uncertain';
      delete r.dirty;
      if (r.method === 'writeFile') r.args = fileRecord(r.args);
    }
    this.timer = null;
    this.dirty = new Set();
  }
  find(id) {
    return this.records.find((r) => r.id === id);
  }
  add(m) {
    const record = {
      id: m.id,
      backend: m.backend,
      method: m.method,
      args: m.method === 'writeFile' ? fileRecord(m.args) : m.args,
      state: m.method === 'send' ? 'queued' : 'sending',
      created: Date.now(),
    };
    this.records.push(record);
    this.save();
    return record;
  }
  sends(backend, session) {
    return this.records.filter(
      (r) =>
        r.backend === backend &&
        (session === undefined || r.args.session === session) &&
        r.method === 'send' &&
        ['queued', 'started'].includes(r.state),
    );
  }
  // An earlier submission to the same session has not been accepted yet. An
  // uncertain one is never submitted again, so later ones need not wait for it.
  blocked(r) {
    for (const p of this.records) {
      if (p === r) break;
      if (
        p.backend === r.backend &&
        p.args.session === r.args.session &&
        ['queued', 'sending'].includes(p.state)
      )
        return true;
    }
    return false;
  }
  queue(backend, session) {
    return this.records
      .filter((r) => r.backend === backend && r.args.session === session)
      .map((r) => ({
        id: r.id,
        text: r.args.text,
        state: r.state,
        ...(r.error && errorPayload(r.error)),
        turnId: r.turnId,
      }));
  }
  cancel(backend, id, session) {
    const r = this.records.find((r) => r.id === id && r.backend === backend);
    if (!r || (session !== undefined && r.args.session !== session))
      throw appError('recordNotFound');
    if (r.state === 'cancelled') return { ok: true };
    if (r.state === 'sending') throw appError('submissionInProgress');
    if (r.state === 'started') throw appError('taskAlreadyStarted');
    // Only the Hub's sessionless cleanup RPC may dismiss an uncertain record.
    const cleanup = session === undefined && r.state === 'uncertain';
    if (!cleanup && (r.method !== 'send' || r.state !== 'queued'))
      throw appError('messageNotQueued');
    r.state = 'cancelled';
    delete r.error;
    this.save();
    this.flush();
    return { ok: true };
  }
  cancelQueued(backend, session, stopId) {
    for (const r of this.records) {
      // A send received after this stop belongs to the next turn.
      if (r.id === stopId) break;
      if (r.backend === backend && r.args.session === session && r.state === 'queued') {
        r.state = 'cancelled';
        delete r.error;
      }
    }
    this.save();
    this.flush();
  }
  entries(records = this.records) {
    return records.map((r) => ({
      id: r.id,
      state: r.state,
      turnId: r.turnId,
      delivery: r.delivery,
      ...(r.error && errorPayload(r.error)),
      updated: r.updated || r.created,
    }));
  }
  receipts() {
    return this.records.filter((r) => r.result).map((r) => ({ id: r.id, result: r.result }));
  }
  // Publish cancelled sends before acknowledging the cancel or stop request.
  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    if (!this.dirty.size) return;
    const entries = this.entries([...this.dirty]);
    this.dirty.clear();
    this.transmit({ type: 'tasks', entries });
  }
  save() {
    for (const r of this.records) {
      const signature = JSON.stringify([r.state, r.turnId, r.error, r.delivery]);
      if (r.signature !== signature) {
        r.signature = signature;
        r.updated = Date.now();
        this.dirty.add(r);
      }
    }
    // Keep this batch independent of log retention. A long burst must
    // neither postpone all notifications nor drop an older task's last update.
    if (!this.timer && this.dirty.size) this.timer = setTimeout(() => this.flush(), 30);
    // Keep every unfinished record and the latest 300 finished ones.
    const terminal = this.records.filter((r) => TERMINAL.includes(r.state));
    if (terminal.length > 300) {
      const expired = new Set(terminal.slice(0, -300));
      this.records = this.records.filter((r) => !expired.has(r));
    }
    writeFileSync(this.file + '.tmp', JSON.stringify(this.records), { mode: 0o600 });
    renameSync(this.file + '.tmp', this.file);
  }
  close() {
    this.save();
    clearTimeout(this.timer);
  }
}
