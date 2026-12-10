import { t } from './i18n/index.js';
export function taskState(task) {
  const hub = task.hubState,
    device = task.deviceState;
  const result = (code, label, tone, action) => ({ code, label, tone, action });
  if (hub === 'removed' || device === 'cancelled')
    return result('cancelled', t('canceled'), 'muted');
  if (task.method === 'send') {
    const terminal = {
      completed: [t('completed'), 'done'],
      legacy: [t('completed'), 'done'],
      failed: [t('failed'), 'danger'],
      interrupted: [t('interrupted'), 'muted'],
    };
    if (terminal[device])
      return result(device === 'legacy' ? 'completed' : device, ...terminal[device]);
    if (device === 'started') return result('started', t('running'), 'running', 'stop');
  }
  // The device's own record settles what the hub could not confirm.
  if (
    device === 'uncertain' ||
    (hub === 'uncertain' && [undefined, null, 'sending'].includes(device))
  )
    return result('uncertain', t('outcomeNeedsVerification'), 'attention', 'remove');
  if (hub === 'error' || device === 'error')
    return result('error', t('submissionFailed'), 'danger', 'remove');
  if (hub === 'sending' || device === 'sending')
    return result('sending', t('submitting'), 'running');
  if (hub === 'queued') return result('queued', t('waitingForDevice'), 'waiting', 'remove');
  if (task.method !== 'send') return result('completed', t('completed'), 'done');
  if (device === 'queued')
    return result('queued-device', t('queuedForTheNextTurn'), 'waiting', 'cancel');
  return result('accepted', t('acceptedWaitingForDeviceStatus'), 'waiting');
}
export const activeTask = (t) =>
  !['completed', 'failed', 'interrupted', 'cancelled'].includes(taskState(t).code);
