import { t, errorText } from '../i18n/index.js';
import {
  html,
  useMemo,
  useRef,
  useEffect,
  useLayoutEffect,
  useState,
} from '../../vendor/preact-htm.mjs';
import { createMarkdown } from '../markdown.js';
import { attachmentImages, imageType } from '../file-types.js';
import { ImagePreview } from './ImagePreview.js';
import { openFile } from './FileActions.js';
import { mergeTurns, layoutTurn } from '../timeline.js';
import { label, date, duration } from '../format.js';
import { loadHistory, guard, toast } from '../store.js';
import { Icon } from '../icons.js';
import { OperationDetails } from './Activity.js';
async function copyText(text) {
  await navigator.clipboard.writeText(text);
  toast(t('copied'));
}
let renderer;
export const markdown = () => renderer || (renderer = createMarkdown(window.markdownit));
export function Markdown({ text, target, user = false }) {
  const content = useMemo(() => {
    if (user && !/[\\$]/.test(text)) return '';
    return markdown().render(text);
  }, [text, user]);
  const images = useMemo(
    () => (user ? [] : markdown().files(text).filter(imageType).slice(0, 8)),
    [text, user],
  );
  // Preserve plain-text prompts and their literal whitespace unless the
  // message actually contains a formula outside a code span or fence.
  if (user && !content.includes('<math ')) return html`<${UserText} text=${text} />`;
  return html`<div
      class="markdown"
      dangerouslySetInnerHTML=${{ __html: content }}
      onClick=${guard(async (e) => {
        const copy = e.target.closest('.copy-code');
        if (copy) return copyText(copy.parentElement.querySelector('pre')?.textContent || '');
        const link = e.target.closest('[data-file]');
        if (link) {
          e.preventDefault();
          e.stopPropagation();
          openFile(target, link.dataset.file, link);
        }
      })}
    />
    ${target?.session &&
    images.map((path) => html`<${ImagePreview} key=${path} target=${target} path=${path} />`)}`;
}
function UserText({ text }) {
  return String(text || '')
    .split(/(https?:\/\/[^\s<>]+)/g)
    .map((part, index) =>
      index % 2
        ? html`<a href=${part} target="_blank" rel="noopener noreferrer">${part}</a>`
        : part,
    );
}
function Turn({ turn, target, activity, canItems, backendName, sent }) {
  const { prompt, compacted, commentary, inline, answers, live, earlier, replies, shown } =
    layoutTurn(turn, activity, canItems, sent);
  const reply = (r) =>
    html`<div key=${r.id} class="activity-user">
      <span class="sub">${t('youAdded')}</span><${Markdown} user target=${target} text=${r.text} />
    </div>`;
  return html`<article class="turn" data-turn=${turn.id}>
    ${prompt?.origin === 'notification' &&
    html`<p class="turn-trigger">${t('backgroundTaskNotice', { text: prompt.text })}</p>`}
    ${prompt &&
    prompt.origin !== 'notification' &&
    html`<div class="user-message">
      <${Markdown}
        user
        target=${target}
        text=${prompt.text || prompt.content?.map((c) => c.text).join('\n')}
      />
      ${[...new Set([...(prompt.images || []), ...attachmentImages(prompt.text)])]
        .slice(0, 8)
        .map((path) => html`<${ImagePreview} key=${path} target=${target} path=${path} />`)}
    </div>`}
    <div class="answer-header">
      ${turn.status === 'inProgress' && html`<span class="state-dot running"></span>`}
      <strong>${backendName}</strong>
      ${turn.status !== 'completed' &&
      html`<span class=${'turn-status ' + turn.status}>${label(turn.status)}</span>`}
      <span class="answer-meta">
        ${turn.startedAt && html`<time>${date(turn.startedAt)}</time>`}
        ${turn.completedAt &&
        turn.startedAt &&
        html`<span>${duration(turn.completedAt - turn.startedAt)}</span>`}
      </span>
      ${answers.length > 0 &&
      html`<button
        type="button"
        class="icon-button copy-answer"
        aria-label=${t('copyAnswer')}
        title=${t('copyAnswer')}
        onClick=${guard(() => copyText(answers.map((i) => i.text).join('\n\n')))}
      >
        <${Icon} name="copy" size=${15} />
      </button>`}
    </div>
    ${commentary.length > 0 &&
    html`<details class="commentary">
      <summary>${t('commentaryCount', { count: commentary.length })}</summary>
      ${commentary.map((i) => html`<${Markdown} key=${i.id} text=${i.text} target=${target} />`)}
    </details>`}
    ${earlier.map((i) => html`<${Markdown} key=${i.id} text=${i.text} target=${target} />`)}
    ${live && replies.map(reply)}
    ${(activity || canItems || inline.length > 0) &&
    html`<${OperationDetails}
      key=${turn.id}
      target=${target}
      turn=${turn}
      activity=${activity}
      canItems=${canItems}
      inline=${inline}
      shown=${shown}
    />`}
    ${!live && replies.map(reply)}
    ${!live &&
    answers.map((i) => html`<${Markdown} key=${i.id} text=${i.text} target=${target} />`)}
    ${compacted && html`<p class="sub">${t('contextCompacted')}</p>`}
    ${turn.error?.message && html`<p class="error">${errorText(turn.error)}</p>`}${turn.status ===
      'inProgress' &&
    !activity?.entries?.length &&
    !answers.length &&
    html`<p class="sub pulse">${t('processing')}</p>`}
  </article>`;
}
export function Timeline({ target, view, canItems, backendName, tasks = [] }) {
  const ref = useRef(),
    sentinel = useRef(),
    bottom = useRef(true),
    initial = useRef(true),
    previous = useRef(null),
    [newContent, setNewContent] = useState(false);
  const turns = mergeTurns(view.history, view.live?.turns);
  const sent = new Map();
  for (const t of tasks)
    if (t.method === 'send' && t.turnId)
      sent.set(
        t.turnId,
        [...(sent.get(t.turnId) || []), t].sort((a, b) => a.created - b.created),
      );
  const signature = JSON.stringify([turns.length, view.live]);
  const more = async () => {
    if (!view.cursor || view.historyLoading) return;
    const el = ref.current;
    previous.current = { height: el.scrollHeight, top: el.scrollTop, count: view.history?.length };
    await loadHistory(target, true);
  };
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const anchor = previous.current;
    if (anchor) {
      if (view.history?.length !== anchor.count || !view.historyLoading) {
        el.scrollTop = anchor.top + el.scrollHeight - anchor.height;
        previous.current = null;
      }
      return;
    }
    if (initial.current || bottom.current) {
      el.scrollTop = el.scrollHeight;
      bottom.current = true;
      setNewContent(false);
    } else setNewContent(true);
    if (view.live && view.history !== undefined) initial.current = false;
  }, [signature, view.history?.length, view.historyLoading]);
  useEffect(() => {
    if (!view.cursor) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0].isIntersecting) void more();
      },
      { root: ref.current, rootMargin: '100px' },
    );
    if (sentinel.current) observer.observe(sentinel.current);
    return () => observer.disconnect();
  }, [view.cursor, view.historyLoading]);
  return html`<div class="timeline-wrap">
    <div
      class="timeline-scroll"
      ref=${ref}
      onScroll=${() => {
        if (initial.current) return;
        const el = ref.current;
        bottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 100;
        if (bottom.current) setNewContent(false);
      }}
    >
      <div class="timeline-content">
        <div ref=${sentinel} class="history-sentinel">
          ${view.cursor
            ? html`<button disabled=${view.historyLoading} onClick=${more}>
                ${view.historyLoading ? t('loadingOlderMessages') : t('loadOlderMessages')}
              </button>`
            : html`<span>${t('startOfConversation')}</span>`}
        </div>
        ${turns.map(
          (turn) =>
            html`<${Turn}
              key=${turn.id}
              turn=${turn}
              target=${target}
              activity=${view.live?.activity?.turnId === turn.id ? view.live.activity : null}
              canItems=${canItems}
              backendName=${backendName}
              sent=${sent.get(turn.id)}
            />`,
        )}${!turns.length &&
        html`<p class="empty-small">
          ${view.live ? t('sendAMessageToStartThisSession') : t('loadingConversation')}
        </p>`}
      </div>
    </div>
    ${newContent &&
    html`<button
      class="new-content"
      onClick=${() => {
        bottom.current = true;
        ref.current.scrollTop = ref.current.scrollHeight;
        setNewContent(false);
      }}
    >
      ${t('newActivity')}
    </button>`}
  </div>`;
}
