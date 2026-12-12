import { t } from './i18n/index.js';
// Canonical session state, shared by the hub (stored with every index row and
// live snapshot) and the browser (rendered as-is). Transport fields such as
// status.type, activeFlags and pendingAction are only inputs to this function.
//
//   input    — the agent asked a question and is waiting for an answer
//   approval — the agent is waiting for a permission decision
//   running  — a turn is in progress
//   idle     — nothing is happening
export function sessionState({ status, attention, pendingAction, turns } = {}) {
  const flags = status?.activeFlags || [];
  if (pendingAction) return pendingAction.kind === 'input' ? 'input' : 'approval';
  if (attention === 'input' || flags.includes('waitingOnUserInput')) return 'input';
  if (attention === 'approval' || flags.includes('waitingOnApproval')) return 'approval';
  if (status?.type === 'active' || turns?.[0]?.status === 'inProgress') return 'running';
  return 'idle';
}

// Rows and snapshots cached before the state field existed fall back to derivation.
export const stateOf = (value) => value?.state || sessionState(value);

// A turn exists (running or waiting on you), so stop is meaningful.
export const isActive = (state) => state !== 'idle';

export const needsYou = (state) => state === 'input' || state === 'approval';

export function stateLabel(state) {
  return (
    { running: t('running2'), input: t('awaitingYourAnswer'), approval: t('awaitingApproval') }[
      state
    ] || ''
  );
}

// A blocking question with one part is answered by the next message, as typing
// does in the CLI; the message would otherwise wait behind the question.
export function answerableQuestion(pending, capability) {
  const questions = pending?.questions;
  if (!pending || !capability?.respond || pending.kind !== 'input' || pending.isBlocking === false)
    return null;
  return questions?.length === 1 &&
    !pending.isSecret &&
    !questions[0].isSecret &&
    !pending.originClientOnly
    ? questions[0]
    : null;
}
