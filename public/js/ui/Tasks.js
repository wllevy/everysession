import { t, errorText } from '../i18n/index.js';
import { html } from '../../vendor/preact-htm.mjs';
import { api } from '../api.js';
import { action, guard, useStore } from '../store.js';
import { taskState, activeTask } from '../task-state.js';
import { sessionTasks, pendingTasks } from '../selectors.js';
export function Task({ task, target }) {
  const s = taskState(task);
  return html`<div class=${'task-card ' + s.tone}>
    <div class="task-title">
      <strong>${s.label}</strong>${s.action &&
      html`<button
        type="button"
        onClick=${guard(async () => {
          if (s.action === 'remove') await api('remove', { id: task.id });
          else await action(target, s.action, s.action === 'cancel' ? { id: task.id } : {});
        })}
      >
        ${s.action === 'remove'
          ? t('removeRecord')
          : s.action === 'cancel'
            ? t('cancelQueuedRequest')
            : t('stopSession')}
      </button>`}
    </div>
    <p>
      ${task.text ||
      {
        settings: t('updateModelSettings'),
        create: t('newSession'),
        stop: t('stopSession'),
        compact: t('compactContext'),
        respond: t('respondToApproval'),
        cancel: t('cancelQueuedRequest'),
      }[task.method]}
    </p>
    ${task.error && html`<small class="error">${errorText(task)}</small>`}${s.code ===
      'uncertain' && html`<small>${t('verifyBeforeRemovingTask')}</small>`}
  </div>`;
}
export function TaskList({ target, all = false }) {
  const allTasks = useStore((s) => ({ tasks: s.tasks })).tasks,
    tasks = sessionTasks(allTasks, target);
  const active = tasks.filter(activeTask),
    ended = tasks.filter((t) => !activeTask(t)).slice(0, 10);
  return html`<div class="task-list">
    ${(all ? [...active, ...ended] : pendingTasks(allTasks, target)).map(
      (t) => html`<${Task} key=${t.id} task=${t} target=${target} />`,
    )}${all &&
    !tasks.length &&
    html`<p class="empty-small">${t('noWebRequestsForThisSession')}</p>`}
  </div>`;
}
