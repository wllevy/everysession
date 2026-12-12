import { t } from './i18n/index.js';

// Shared by the Hub, browser, and bridge. A device receipt can settle a
// submission even when the Hub never received the original RPC response.
export function taskCode({ hubState: hub, deviceState: device, method }) {
  if (hub === 'removed' || device === 'cancelled') return 'cancelled';
  if (method === 'send') {
    if (device === 'legacy') return 'completed';
    if (['completed', 'failed', 'interrupted', 'started'].includes(device)) return device;
  }
  if (
    device === 'uncertain' ||
    (hub === 'uncertain' && [undefined, null, 'sending'].includes(device))
  )
    return 'uncertain';
  if (hub === 'error' || device === 'error') return 'error';
  if (hub === 'sending' || device === 'sending') return 'sending';
  if (hub === 'queued') return 'queued';
  if (method !== 'send') return 'completed';
  return device === 'queued' ? 'queued-device' : 'accepted';
}
const labels = {
  cancelled: ['canceled', 'muted'],
  completed: ['completed', 'done'],
  failed: ['failed', 'danger'],
  interrupted: ['interrupted', 'muted'],
  started: ['running', 'running', 'stop'],
  uncertain: ['outcomeNeedsVerification', 'attention', 'remove'],
  error: ['submissionFailed', 'danger', 'remove'],
  sending: ['submitting', 'running'],
  queued: ['waitingForDevice', 'waiting', 'remove'],
  'queued-device': ['queuedForTheNextTurn', 'waiting', 'cancel'],
  accepted: ['acceptedWaitingForDeviceStatus', 'waiting'],
};
export function taskState(task) {
  const code = taskCode(task);
  const [key, tone, action] = labels[code];
  return { code, label: t(key), tone, action };
}
export const activeTask = (task) =>
  !['completed', 'failed', 'interrupted', 'cancelled'].includes(taskCode(task));
