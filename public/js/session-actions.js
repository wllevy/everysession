import { t } from './i18n/index.js';
import { action, toast } from './store.js';

export async function manageSessions(method, targets) {
  if (method === 'delete' && !window.confirm(t('confirmDeleteSessions', { count: targets.length })))
    return false;
  const results = await Promise.allSettled(
    targets.map((target) => action(target, method, {}, undefined, { quiet: true })),
  );
  const failures = results.filter((result) => result.status === 'rejected');
  if (failures.length) toast(failures[0].reason.message, true);
  if (failures.length < targets.length) toast(t('actionCompleted'));
  return failures.length === 0;
}
