import { agentKind } from './agents.js';
import { needsYou, stateOf, answerableQuestion } from './session-state.js';
import { targetKey } from './router.js';

// A connected machine can have a missing agent or a session owned elsewhere.
export function decisionBlock(row, device, backend) {
  if (!device?.online) return 'deviceOffline';
  if (!backend) return 'agentMissing';
  if (row.readOnly) return agentKind(backend) === 'codex' ? 'desktopOnly' : 'readOnlySession';
  if (row.openInTerminal) return 'terminalOnly';
  if (row.decision?.originClientOnly || !backend.respond) return 'originalClient';
  if (row.decision?.id == null) return 'checkInSession';
  return null;
}

export const byWait = (a, b) =>
  (a.waitingSince ?? Infinity) - (b.waitingSince ?? Infinity) || b.updatedAt - a.updatedAt;

// A second request can replace the first without changing the thread's
// timestamp or its state. Never apply the old buttons to that new request.
export function decisionChanged(row, live) {
  if (!row || !live) return false;
  const pending = live.pendingAction;
  if (row.decision?.id != null) return row.decision.id !== String(pending?.id);
  return !!pending && !needsYou(stateOf(row));
}

// Freeze identities, never decisions. Recheck availability against the current
// index at each step, without adding new requests to a batch in progress.
export function reviewItems({ rows, devices, route }) {
  const items = [];
  for (const row of rows) {
    if (row.archived || !needsYou(stateOf(row)) || targetKey(row) === targetKey(route)) continue;
    const device = devices.find((d) => d.id === row.device);
    if (
      !decisionBlock(
        row,
        device,
        device?.backends.find((b) => b.id === row.backend),
      )
    )
      items.push(row);
  }
  return items.sort(byWait).map((row) => ({
    target: { device: row.device, backend: row.backend, session: row.id },
    id: row.decision.id,
    since: row.waitingSince,
  }));
}
export function remainingReview(s) {
  const available = new Map(reviewItems(s).map((item) => [targetKey(item.target), item]));
  return s.review.rest.filter((item) => {
    const latest = available.get(targetKey(item.target));
    return latest && item.id === latest.id && item.since === latest.since;
  });
}

// The same choice drives the visible hint and the actual submission.
export function delivery({ online, capability, thread, pending, stale, checking, running, files }) {
  if (checking) return { hint: 'loading2', blocked: true };
  if (!online)
    return pending?.kind === 'input'
      ? { hint: 'offlineQuestion', blocked: true }
      : { hint: 'offlineMessageQueue' };
  if (!capability) return { hint: 'agentMissing', blocked: true };
  if (stale || !thread) return { hint: 'verifySession', blocked: true };
  if (thread.readOnly) return { hint: 'readOnlySession', blocked: true };
  if (pending?.originClientOnly || (pending && pending.id == null))
    return { hint: 'originalClient', blocked: true };
  if (pending?.isSecret || pending?.questions?.some((q) => q.isSecret))
    return { hint: 'answerPrivately', blocked: true };
  const question = !files && answerableQuestion(pending, capability);
  if (question) return { hint: 'sendAnswer', question };
  if (pending?.kind === 'input' && pending.isBlocking !== false && capability.respond)
    return { hint: 'answerFirst' };
  if (thread.openInTerminal) return { hint: running ? 'terminalQueue' : 'terminalSessionHint' };
  if (agentKind(capability) === 'claude' && running) return { hint: 'sendClaude' };
  if (!running) return { hint: 'sendNewTurn' };
  return { hint: (thread.canSteer ?? capability.nativeInput) ? 'sendCurrentTurn' : 'sendNextTurn' };
}
