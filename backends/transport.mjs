import { appError } from '../shared/errors.mjs';
export const approvalNeeded = () => appError('approvalRequired');

export function codexExecutionParams(method, params, yolo, shared = false) {
  if (!['thread/start', 'thread/resume', 'thread/fork', 'turn/start'].includes(method))
    return params;
  if (shared && !yolo && method !== 'thread/start' && method !== 'thread/fork') return params;
  const { permissions, ...rest } = params;
  const policy = yolo
    ? { approvalPolicy: 'never' }
    : { approvalPolicy: 'on-request', approvalsReviewer: 'user' };
  return method === 'turn/start'
    ? { ...rest, ...policy, sandboxPolicy: { type: yolo ? 'dangerFullAccess' : 'workspaceWrite' } }
    : { ...rest, ...policy, sandbox: yolo ? 'danger-full-access' : 'workspace-write' };
}

// Keep model lists per process. Serve the cached catalog while a refresh runs.
export function cacheModels(client, fresh = 10 * 60 * 1000) {
  if (typeof client.models !== 'function') return;
  const fetch = client.models.bind(client);
  let last = null,
    pending = null;
  const refresh = (id) =>
    (pending ??= fetch(id)
      .then((value) => {
        last = { value, at: Date.now() };
        return value;
      })
      .finally(() => (pending = null)));
  client.models = async (id) => {
    if (!last) return refresh(id);
    if (Date.now() - last.at > fresh) refresh(id).catch(() => {});
    return last.value;
  };
}
