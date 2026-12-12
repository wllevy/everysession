import { t } from '../i18n/index.js';
import { html, useState } from '../../vendor/preact-htm.mjs';
import { guard, respond } from '../store.js';
// A question or permission request the agent is blocked on.
export function Pending({ target, action: pending, capability, kind, busy }) {
  const [answer, setAnswer] = useState(''),
    [answers, setAnswers] = useState({});
  const submit = (answer) => guard(() => respond(target, pending, answer));
  if (pending?.originClientOnly || (pending && pending.id == null))
    return html`<section class="pending-card">
      <strong>${t(pending.kind === 'input' ? 'awaitingYourAnswer' : 'awaitingApproval')}</strong>
      <p>${t('codexOriginClient')}</p>
    </section>`;
  if (pending?.questions?.length && capability?.respond)
    return html`<section class="pending-card">
      <strong
        >${(pending.titleKey ? t(pending.titleKey) : pending.title) ||
        t('awaitingYourAnswer')}</strong
      >
      <form
        onSubmit=${guard(async (e) => {
          e.preventDefault();
          await respond(target, pending, answers);
        })}
      >
        ${pending.questions.map(
          (q) =>
            html`<fieldset key=${q.id}>
              <legend>${q.question}</legend>
              ${(q.options || []).map(
                (o) =>
                  html`<label class="question-option">
                    <input
                      type="radio"
                      name=${q.id}
                      checked=${answers[q.id] === o.label}
                      onChange=${() => setAnswers((current) => ({ ...current, [q.id]: o.label }))}
                    />
                    <span>${o.label}${o.description && html`<small>${o.description}</small>`}</span>
                  </label>`,
              )}
              <input
                aria-label=${q.question}
                type=${pending.isSecret || q.isSecret ? 'password' : 'text'}
                autocomplete=${pending.isSecret || q.isSecret ? 'off' : undefined}
                placeholder=${t('enterAnAnswer')}
                value=${answers[q.id] || ''}
                onInput=${(e) => setAnswers((current) => ({ ...current, [q.id]: e.target.value }))}
              />
            </fieldset>`,
        )}
        <button
          class="primary"
          disabled=${busy || pending.questions.some((q) => !answers[q.id]?.trim())}
        >
          ${busy ? t('submitting2') : t('submitAnswer')}
        </button>
      </form>
    </section>`;
  if (pending?.kind === 'approval' && capability?.respond)
    return html`<section class="pending-card">
      <strong
        >${pending.titleKey ? t(pending.titleKey) : pending.title || t('awaitingApproval')}</strong
      >
      ${pending.text && html`<p>${pending.text}</p>`}
      <div class="pending-actions">
        ${pending.canApprove !== false &&
        html`<button disabled=${busy} onClick=${submit('accept')}>${t('allowOnce')}</button>`}
        <button disabled=${busy} onClick=${submit('decline')}>${t('decline')}</button>
      </div>
    </section>`;
  const needsAnswer = (pending?.kind || kind) === 'input';
  return html`<section class="pending-card">
    <strong
      >${(pending?.titleKey ? t(pending.titleKey) : pending?.title) ||
      (needsAnswer ? t('awaitingYourAnswer') : t('awaitingApproval'))}</strong
    >
    <p>
      ${pending?.text ||
      pending?.description ||
      pending?.prompt ||
      pending?.message ||
      t('thisSessionNeedsYourAttention')}
    </p>
    ${capability?.respond && pending
      ? html`<div class="pending-actions">
          ${!needsAnswer &&
          html`<button disabled=${busy} onClick=${submit('accept')}>${t('allow')}</button
            ><button disabled=${busy} onClick=${submit('decline')}>${t('decline')}</button>`}<input
            aria-label=${t('enterAnAnswer')}
            type=${pending.isSecret ? 'password' : 'text'}
            autocomplete=${pending.isSecret ? 'off' : undefined}
            placeholder=${needsAnswer ? t('enterAnswersSeparatedBy') : t('customAnswer')}
            value=${answer}
            onInput=${(e) => setAnswer(e.target.value)}
          /><button disabled=${busy || !answer.trim()} onClick=${submit(answer)}>
            ${t('submit')}
          </button>
        </div>`
      : needsAnswer && capability?.nativeInput
        ? html`<p class="sub">${t('enterYourAnswerBelow')}</p>`
        : html`<p class="sub">${t('handleOnDevice', { device: target.device })}</p>`}
  </section>`;
}
