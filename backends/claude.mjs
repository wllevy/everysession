import { appError } from '../shared/errors.mjs';
import { Backend } from './base.mjs';
import { ClaudeCli } from './claude-cli.mjs';
// Claude Code of the device's CLI configuration. Every session, including ones
// started in a terminal, can be continued in place; see claude-cli.mjs.
export class ClaudeBackend extends Backend {
  constructor(entry, dataDir, deps) {
    super(entry, new ClaudeCli(entry, dataDir, deps), 'claude');
    // Messages sent while Claude works join the session's running process.
    this.nativeInput = true;
  }
  get capability() {
    return { ...super.capability, serviceTier: false };
  }
  get canRespond() {
    return true;
  }
  get canReadQuota() {
    return true;
  }
  quota() {
    return this.client.quota();
  }
  get canCompact() {
    return true;
  }
  compact(session) {
    return this.client.compact(session, this.executionFor(session));
  }
  // The transcript gives the tokens in use, the CLI the model's window. A slow
  // first probe does not hold up the read; a later read shows the window.
  async liveSnapshot(session) {
    const snap = await super.liveSnapshot(session);
    if (snap.thread.context) {
      let timer;
      const limits = await Promise.race([
        this.client.contextWindow(snap.thread.model),
        new Promise((r) => (timer = setTimeout(r, 5000))),
      ]);
      clearTimeout(timer);
      if (limits) snap.thread.context = { ...snap.thread.context, ...limits };
    }
    return snap;
  }
  create({ cwd, sourceId, settings }, requestId) {
    return this.client.create({ cwd, sourceId, settings }, requestId);
  }
  // Only runs started by this connector can be stopped from here.
  async interruptRunning(session) {
    const runtime = this.client.live.get(session)?.current;
    // A process with only background tasks has no turn to stop.
    if (!runtime && this.client.live.has(session)) return { interrupted: false };
    if (!runtime) {
      if ((await this.snapshot(session)).thread.status.type === 'active')
        throw Object.assign(appError('claudeExternalTurn'), {
          outcome: 'rejected',
        });
      return { interrupted: false };
    }
    await this.client.interrupt(session, runtime.id);
    return { interrupted: true };
  }
}
