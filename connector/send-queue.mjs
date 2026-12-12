import { appError, errorPayload } from '../shared/errors.mjs';

// A backend can inspect several sessions at once. Writes to the same session
// stay ordered, but cancellation never has to wait for a speculative read.
export class SendQueue {
  constructor(backend, journal, change, monitor) {
    this.backend = backend;
    this.journal = journal;
    this.change = change;
    this.monitor = monitor;
    this.locks = new Map();
    this.active = new Map();
    this.waiting = new Map();
    this.retries = new WeakMap();
  }

  mutate(session, fn) {
    const read = this.active.get(session);
    if (read) read.stale = true;
    const previous = this.locks.get(session) || Promise.resolve();
    const work = previous.catch(() => {}).then(fn);
    this.locks.set(session, work);
    const release = () => {
      if (this.locks.get(session) === work) this.locks.delete(session);
    };
    work.then(release, release);
    return work;
  }

  tick(target) {
    if (this.closed) return;
    const records = this.journal.sends(this.backend.id, target);
    const groups = Map.groupBy(records, (r) => r.args.session);
    for (const [session, records] of groups) {
      if (target === undefined && (this.active.has(session) || this.locks.has(session))) continue;
      this.waiting.set(session, records);
    }
    this.drain();
  }
  drain() {
    for (const [session, records] of this.waiting) {
      if (this.active.size >= 4) break;
      if (this.active.has(session)) continue;
      this.waiting.delete(session);
      if (this.locks.has(session)) continue;
      const pending = records.filter((r) => r.state === 'queued' || r.state === 'started');
      if (!pending.length || this.retries.get(pending[0])?.until > Date.now()) continue;
      const read = { stale: false };
      this.active.set(session, read);
      void this.inspect(session, pending, read)
        .catch((e) => console.error('EverySession connector:', this.backend.id, e.message))
        .finally(() => {
          this.active.delete(session);
          this.drain();
        });
    }
  }
  close() {
    this.closed = true;
    this.waiting.clear();
    for (const read of this.active.values()) read.stale = true;
  }

  // Several inputs may have joined a single running turn. One snapshot
  // settles all of them and permits at most one new submission.
  async inspect(session, records, read) {
    const { backend, journal } = this;
    const queued = records.find((r) => r.state === 'queued');
    let snap;
    try {
      snap = await backend.snapshot(session);
    } catch (e) {
      if (read.stale) return;
      const delay = Math.min(60000, (this.retries.get(records[0])?.delay || 3000) * 2);
      this.retries.set(records[0], { delay, until: Date.now() + delay });
      let changed = false;
      for (const r of records)
        if (r.state === 'started') changed = this.lost(r, 'sessionReadLost') || changed;
      if (queued) {
        const error = errorPayload(appError('sessionReadRetry', { reason: errorPayload(e) }));
        if (JSON.stringify(queued.error) !== JSON.stringify(error)) {
          queued.error = error;
          changed = true;
        }
      }
      if (changed) {
        journal.save();
        this.change(backend.id, { session });
      }
      return;
    }
    if (read.stale) return;
    this.retries.delete(records[0]);
    let changed = false;
    for (const r of records) {
      if (r.state !== 'started') continue;
      const turn = snap.turns.find(
        (t) => t.id === r.turnId || t.items?.some((i) => i.id === r.turnId),
      );
      if (
        turn &&
        (['failed', 'interrupted'].includes(turn.status) ||
          (turn.status === 'completed' && turn.items?.length))
      ) {
        r.state = turn.status;
        // Claude can fold a later input into an earlier turn. Keep the host
        // ID so a reader can retrieve that turn even after the process exits.
        if (turn.id !== r.turnId) r.delivery = 'steered';
        else if (r.delivery === 'submitted-running') r.delivery = 'new-turn';
        r.turnId = turn.id;
        if (turn.error?.message) r.error = errorPayload(turn.error);
        changed = true;
      } else if (!turn && snap.thread.status.type !== 'active')
        changed = this.lost(r, 'turnLost') || changed;
    }
    if (queued?.error?.code === 'sessionReadRetry') {
      delete queued.error;
      changed = true;
    }
    if (changed) {
      journal.save();
      this.change(backend.id, { session });
    }
    if (!queued || queued.state !== 'queued' || journal.blocked(queued)) return;
    const running =
      backend.decorate(snap.thread).status.type === 'active' ||
      snap.turns[0]?.status === 'inProgress';
    if (running && (queued.args.execution !== undefined || !backend.canSendWhileRunning(session))) {
      if (queued.delivery !== 'next-turn') {
        queued.delivery = 'next-turn';
        journal.save();
      }
      return;
    }
    await this.mutate(session, () => this.submit(queued, running, snap.turns[0]?.id));
    // Always take another snapshot after sending. A native thread may now
    // accept steering while other backends must wait for the next turn.
    if (!this.closed && queued.state !== 'queued') {
      const next = journal.sends(backend.id, session);
      if (next.some((r) => r.state === 'queued')) this.waiting.set(session, next);
    }
  }
  lost(r, code) {
    if (Date.now() - (r.updated || r.created) < 10 * 60000) return false;
    r.state = 'uncertain';
    r.error = errorPayload(appError(code));
    return true;
  }
  async submit(r, running, current) {
    if (this.closed || r.state !== 'queued') return;
    const { backend, journal } = this;
    const { session, text, files = [], execution } = r.args;
    r.state = 'sending';
    delete r.delivery;
    delete r.error;
    journal.save();
    try {
      const turn = await backend.send(
        session,
        text,
        r.id,
        files.map((f) => ({
          ...f,
          mime: typeof f.mime === 'string' ? f.mime : 'application/octet-stream',
        })),
        execution,
        running,
      );
      if (execution !== undefined) void this.monitor.push(backend, session);
      r.turnId = turn.id;
      r.delivery = !running ? 'new-turn' : turn.id === current ? 'steered' : 'submitted-running';
      r.state = 'started';
    } catch (e) {
      r.state =
        e.outcome === 'retryable' ? 'queued' : e.outcome === 'rejected' ? 'error' : 'uncertain';
      r.error = errorPayload(e);
    }
    journal.save();
    this.change(backend.id, { session });
  }
}
