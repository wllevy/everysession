import { setLocale } from '../public/js/i18n/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { handleComposerKey } from '../public/js/composer-keys.js';
import { createMarkdown } from '../public/js/markdown.js';
import { parseRoute, routeTo } from '../public/js/router.js';
import { mergeTurns, prependHistory, layoutTurn } from '../public/js/timeline.js';
import {
  groupSessions,
  projectOf,
  listDate,
  ago,
  duration,
  tokens,
  releaseIn,
} from '../public/js/format.js';
import { UI_RELEASE } from '../public/js/release.js';
import { agentDetails, agentOptions, agentSupports } from '../public/js/agents.js';
import {
  orderShortcuts,
  readSidebarPreferences,
  shortcutOverflow,
  sidebarDefaults,
  sidebarPreferenceKey,
  writeSidebarPreferences,
} from '../public/js/sidebar-preferences.js';
import { sessionState, stateOf, answerableQuestion } from '../public/js/session-state.js';
import {
  clearPanelFilters,
  deviceActivity,
  filterRows,
  navigationOrder,
  sessionFilter,
  sessionFilterTags,
  selectedAgentKinds,
} from '../public/js/selectors.js';
import { permissionDisplay } from '../public/js/ui/Permission.js';
import { taskState } from '../public/js/task-state.js';
import {
  settingsSelection,
  effortLabel,
  contextUsage,
  compactionControls,
} from '../public/js/settings.js';
import { paceLabel, quotaPace, quotaTicks, timeLeft } from '../public/js/quota-pace.js';
const sandbox = {};
vm.runInNewContext(
  readFileSync(new URL('../public/vendor/markdown-it.min.js', import.meta.url), 'utf8'),
  sandbox,
);
setLocale('zh-CN');

test('sidebar filters migrate a saved single Agent and combine several Agents with device, archive, and search', () => {
  const legacy = sessionFilter({ backend: 'claude', device: 'studio', query: 'import' });
  assert.deepEqual(legacy, {
    device: 'studio',
    backends: ['claude'],
    archived: false,
    query: 'import',
  });
  const filter = { ...legacy, backends: ['claude', 'codex'] };
  const rows = [
    { id: 'c', device: 'studio', backend: 'claude', title: 'Import preview' },
    { id: 'd', device: 'studio', backend: 'codex', cwd: '/work/import' },
    { id: 'a', device: 'studio', backend: 'agy', title: 'Import preview' },
    { id: 'm', device: 'laptop', backend: 'codex', title: 'Import preview' },
    { id: 'h', device: 'studio', backend: 'claude', title: 'Import preview', archived: true },
  ];
  assert.deepEqual(
    filterRows(rows, filter).map((row) => row.id),
    ['c', 'd'],
  );
  const archived = { ...filter, archived: true };
  assert.deepEqual(
    filterRows(rows, archived).map((row) => row.id),
    ['h'],
  );
  assert.deepEqual(sessionFilterTags(filter), []);
  const tags = sessionFilterTags(archived);
  assert.deepEqual(
    tags.map((tag) => tag.labelKey),
    ['archivedSessions'],
  );
  assert.deepEqual(tags[0].clear, { archived: false });
  assert.deepEqual(sessionFilter({ ...archived, ...clearPanelFilters }), {
    device: 'studio',
    backends: ['claude', 'codex'],
    archived: false,
    query: 'import',
  });
});

test('agent discovery uses reported kinds and names, including unknown kinds', () => {
  const devices = [
    {
      id: 'one',
      backends: [
        { id: 'work', backend: 'codex' },
        { id: 'first-pi', kind: 'pi', name: 'Pi' },
      ],
    },
    {
      id: 'two',
      backends: [
        { id: 'second-pi', backend: 'pi', name: 'Pi' },
        { id: 'review', backend: 'claude' },
      ],
    },
  ];
  assert.equal(agentDetails('claude').icon, 'claude.svg');
  assert.equal(
    agentDetails({ id: 'work', backend: 'codex', name: 'Code review' }).name,
    'Code review',
  );
  assert.equal(agentDetails('pi').short, 'P');
  assert.equal(agentDetails('pi').hue, agentDetails({ id: 'custom', kind: 'pi', name: 'Pi' }).hue);
  assert.equal(agentDetails('toString').name, 'toString');
  assert.equal(
    agentSupports({ kind: 'codex', preserveExecution: false }, 'preserveExecution'),
    false,
  );
  const choices = agentOptions(devices);
  assert.deepEqual(
    choices.map(({ kind }) => kind),
    ['codex', 'claude', 'pi'],
  );
  assert.deepEqual(choices[2].ids, ['first-pi', 'second-pi']);
  assert.deepEqual(
    agentOptions(devices, 'one').map(({ kind }) => kind),
    ['codex', 'pi'],
  );
  assert.deepEqual(selectedAgentKinds(['first-pi'], choices), ['pi']);
  const rows = [
    { id: 'p1', device: 'one', backend: 'first-pi' },
    { id: 'p2', device: 'two', backend: 'second-pi' },
    { id: 'c', device: 'two', backend: 'review' },
  ];
  assert.deepEqual(
    filterRows(rows, sessionFilter({ backends: ['pi'] }), devices).map((r) => r.id),
    ['p1', 'p2'],
  );
  assert.deepEqual(
    filterRows(rows, sessionFilter({ device: 'two', backends: ['codex'] }), devices).map(
      (r) => r.id,
    ),
    ['p2', 'c'],
  );
});

test('device shortcuts count only sessions needing input or approval and use recent activity', () => {
  const devices = [
    { id: 'online', online: true, lastSeen: 500 },
    { id: 'recent', online: false },
    { id: 'empty', lastSeen: 200 },
  ];
  const rows = [
    { device: 'online', state: 'running', updatedAt: 1796908800 },
    { device: 'online', state: 'input', updatedAt: 1796908700 },
    { device: 'online', state: 'approval', archived: true, updatedAt: 10 },
    {
      device: 'recent',
      status: { type: 'active', activeFlags: ['waitingOnApproval'] },
      updatedAt: 1796908900000,
    },
    { device: 'recent', state: 'input', updatedAt: 240 },
  ];
  assert.deepEqual(
    deviceActivity(devices, rows).map((d) => [d.id, d.attentionCount]),
    [
      ['recent', 2],
      ['online', 1],
      ['empty', 0],
    ],
  );
});

test('shortcut preferences round-trip, retain hidden items, and reset to browser defaults', () => {
  const values = new Map();
  const storage = { getItem: (k) => values.get(k), setItem: (k, v) => values.set(k, v) };
  assert.deepEqual(readSidebarPreferences(storage), sidebarDefaults);
  const input = {
    agents: [
      { id: 'pi', pinned: false },
      { id: 'codex', pinned: true },
    ],
    devices: [{ id: 'laptop', pinned: true }],
    agentDisplay: 'labels',
  };
  assert.deepEqual(writeSidebarPreferences(storage, input), input);
  assert.deepEqual(readSidebarPreferences(storage), input);
  assert.deepEqual(
    orderShortcuts([{ kind: 'codex' }, { kind: 'pi' }, { kind: 'new' }], input.agents, 'kind'),
    [
      { kind: 'pi', pinned: false },
      { kind: 'codex', pinned: true },
      { kind: 'new', pinned: true },
    ],
  );
  assert.deepEqual(
    orderShortcuts(
      [{ id: 'recent' }, { id: 'second' }, { id: 'older' }],
      [{ id: 'second', pinned: false, ordered: false }],
    ).map(({ id, pinned }) => [id, pinned]),
    [
      ['recent', true],
      ['second', false],
      ['older', true],
    ],
  );
  values.set(sidebarPreferenceKey, 'invalid');
  assert.deepEqual(readSidebarPreferences(storage), sidebarDefaults);
  writeSidebarPreferences(storage, sidebarDefaults);
  assert.deepEqual(readSidebarPreferences(storage), sidebarDefaults);
});

test('overflow lists unpinned and clipped shortcuts and follows horizontal scroll', () => {
  const widths = [
    { id: 'a', start: 0, end: 32 },
    { id: 'b', start: 35, end: 67 },
    { id: 'c', start: 70, end: 102 },
  ];
  const row = { widths, space: 120, menuWidth: 40, unpinned: [], scrollLeft: 0 };
  assert.deepEqual(shortcutOverflow(row), []);
  assert.deepEqual(shortcutOverflow({ ...row, unpinned: ['d'] }), ['c', 'd']);
  assert.deepEqual(shortcutOverflow({ ...row, space: 100 }), ['b', 'c']);
  assert.deepEqual(shortcutOverflow({ ...row, space: 100, scrollLeft: 42 }), ['a', 'b']);
});

test('the permission chip distinguishes inherited known modes and existing native policies', () => {
  assert.deepEqual(permissionDisplay('claude', null, 'yolo'), {
    mode: 'yolo',
    text: '继承 · 完全访问 / YOLO',
  });
  assert.deepEqual(permissionDisplay('agy', null, 'default'), {
    mode: 'default',
    text: '继承 · 询问',
  });
  assert.deepEqual(permissionDisplay('codex', null, null), {
    mode: null,
    text: '继承 · Codex 原有策略',
  });
  assert.deepEqual(permissionDisplay('claude', null, null), {
    mode: null,
    text: '继承 · Agent 原有策略',
  });
  assert.deepEqual(permissionDisplay('codex', 'auto-edit', 'yolo'), {
    mode: 'auto-edit',
    text: '自动编辑',
  });
});

test('Markdown escapes executable input and exposes local files with citations', () => {
  const md = createMarkdown(sandbox.markdownit);
  const text =
    '[说明](./README.md)\n:codex-file-citation{path="/tmp/report.pdf" purpose="output"}\n\n<script>alert(1)</script>\n<img src=x onerror=alert(1)>\n[x](javascript:alert(1))';
  const result = md.render(text);
  assert.ok(result.includes('data-file="./README.md"'));
  assert.ok(result.includes('data-file="/tmp/report.pdf"'));
  assert.ok(!result.includes('<script>'));
  assert.ok(!result.includes('<img'));
  assert.ok(!result.includes('href="javascript:'));
  assert.deepEqual(md.files(text), ['/tmp/report.pdf', './README.md']);
  assert.ok(md.render('| A | B |\n| --: | :-- |\n| 1 | 2 |').includes('class="align-right"'));
  assert.ok(!md.render(text).includes(' style='));
});
test('the composer sends on Enter but leaves newlines and IME confirmation to the browser', () => {
  function press(options = {}) {
    let sent = 0,
      prevented = false;
    handleComposerKey(
      {
        key: 'Enter',
        ...options,
        preventDefault: () => {
          prevented = true;
        },
      },
      () => sent++,
    );
    return { sent, prevented };
  }
  for (const mods of [{}, { ctrlKey: true }, { metaKey: true }])
    assert.deepEqual(press(mods), { sent: 1, prevented: true });
  for (const mods of [
    { shiftKey: true },
    { shiftKey: true, ctrlKey: true },
    { isComposing: true },
    { keyCode: 229 },
    { key: 'Tab' },
    { altKey: true },
    { defaultPrevented: true },
  ])
    assert.deepEqual(press(mods), { sent: 0, prevented: false });
  assert.deepEqual(press({ repeat: true }), { sent: 0, prevented: true });
});

test('display math survives missing bracket escapes and wraps between complete equations', () => {
  const md = createMarkdown(sandbox.markdownit);
  const tex = String.raw`\frac{\Delta E}{J}
=n_{\rm old}-n_{\rm target}+\frac hJ(S_{\rm old}-S_{\rm target}),
\qquad
P_{\rm accept}=\min(1,e^{-\Delta E/(k_BT)}).`;
  for (const [open, close] of [
    ['[', ']'],
    ['\\[', '\\]'],
    ['$$', '$$'],
  ]) {
    const text = ['公式如下', open, tex, close, '解释见 [笔记](notes.md)'].join('\n');
    const rendered = md.render(text);
    assert.equal(rendered.match(/class="math-display"/g)?.length, 1);
    assert.equal(rendered.match(/display="block"/g)?.length, 2);
    assert.equal(rendered.match(/<mfrac>/g)?.length, 2);
    assert.match(rendered, /<msup>/);
    assert.match(rendered, /<msub>/);
    assert.match(rendered, /<mi>min<\/mi>/);
    assert.doesNotMatch(rendered, /<br>|<em>| style=/);
    assert.deepEqual(md.files(text), ['notes.md']);
  }
  const nested = md.render('$$\\begin{aligned}a&=1,\\qquad b&=2\\end{aligned}$$');
  assert.match(nested, /<mtable/);
  assert.equal(nested.match(/<math /g)?.length, 1);
});

test('Markdown handles inline and display TeX without consuming code, prices, or ordinary brackets', () => {
  const md = createMarkdown(sandbox.markdownit);
  const inline = md.render('当 $x_1$ 变化时，\\( y = x_1^2 \\) 也会改变。');
  assert.equal(inline.match(/<math /g)?.length, 2);
  assert.doesNotMatch(inline, /display="block"/);
  assert.match(md.render('\\[\\sqrt{x}\\]'), /<msqrt>/);
  assert.match(md.render('$$x^2$$'), /<msup>/);
  assert.match(md.render('[\nE = mc^2\n]'), /<msup>/);
  assert.match(md.render('> [\n> \\frac{1}{2}\n> ]'), /<mfrac>/);
  assert.match(md.render('- \\[\n  \\frac{1}{2}\n  \\]'), /<mfrac>/);
  for (const text of [
    '`$x_i$` and `\\(x\\)`',
    '```tex\n[\n\\sqrt{x}\n]\n$$x$$\n```',
    '    $$\\Delta E$$',
    '[这是链接](./math.md)',
    '[\n  1, 2,\n  3\n]',
    '[\n"C:\\\\Users\\\\tmp"\n]',
    'Prices $5 and $10. Also \\$20.',
    'export PATH=$HOME/bin:$PATH',
    '[\n\\frac{1}{2}',
  ])
    assert.doesNotMatch(md.render(text), /<math |math-source/, text);
});

test('math errors leave escaped source and untrusted macros cannot insert active HTML', () => {
  const md = createMarkdown(sandbox.markdownit);
  const invalid = md.render('$$\\NO_SUCH_COMMAND{<img src=x>}$$');
  assert.match(invalid, /math-source/);
  assert.match(invalid, /&lt;img src=x&gt;/);
  const html = md.render(
    [
      '$\\href{javascript:alert(1)}{link}$',
      '$\\includegraphics{https://example.org/example.png}$',
      '$\\text{<script>bad</script>}$',
      '$\\htmlStyle{color:red}{a}$',
    ].join('\n'),
  );
  assert.doesNotMatch(html, /<(?:a |img|script)| href=| style=/i);
  assert.match(md.render('$$\\def\\loop{\\loop}\\loop$$'), /math-source/);
});

test('file paths in inline code and line references open as files', () => {
  const md = createMarkdown(sandbox.markdownit);
  const text = [
    '[路线图](/home/u/percep_rob/IMPLEMENTATION_ROADMAP.md:33) [源码](src/app.ts#L10-L20)',
    '改了 `connector/journal.mjs:47` 和 `~/notes/a.md`，见 `D:\\proj\\out.pdf`。',
    '不是文件：`AGENTS.md`、`/api/download`、`node scripts/build.mjs`、`1.0/2.0`、`https://x.dev/a.js`',
    '[`hub/app.mjs`](hub/app.mjs)',
  ].join('\n\n');
  assert.deepEqual(md.files(text), [
    '/home/u/percep_rob/IMPLEMENTATION_ROADMAP.md',
    'src/app.ts',
    'connector/journal.mjs',
    '~/notes/a.md',
    'D:\\proj\\out.pdf',
    'hub/app.mjs',
  ]);
  const html = md.render(text);
  assert.ok(html.includes('class="code-file" data-file="connector/journal.mjs"'));
  assert.ok(html.includes('data-file="/home/u/percep_rob/IMPLEMENTATION_ROADMAP.md"'));
  assert.ok(!html.includes('data-file="AGENTS.md"'));
  // A code path inside a link is not wrapped in a second link.
  assert.equal(html.match(/data-file="hub\/app.mjs"/g).length, 1);
});
test('route preserves machine/backend/session including encoded separators and panel', () => {
  const t = { device: '电脑 A', backend: 'codex', session: 'a/b?c' };
  assert.deepEqual(parseRoute(routeTo(t, 'files')), { ...t, panel: 'files' });
  assert.deepEqual(parseRoute(routeTo(t, 'quota')), { ...t, panel: 'quota' });
  assert.deepEqual(parseRoute('#/s/%ZZ/a/b'), {});
});
test('timeline keeps earlier pages and overwrites stale live turn without duplicates', () => {
  const h = [
      { id: '2', status: 'inProgress' },
      { id: '1', status: 'completed' },
    ],
    l = [
      { id: '3', status: 'inProgress' },
      { id: '2', status: 'completed' },
    ];
  const all = mergeTurns(prependHistory(h, [{ id: '1' }, { id: '0' }]), l);
  assert.deepEqual(
    all.map((t) => t.id),
    ['0', '1', '2', '3'],
  );
  assert.equal(all[2].status, 'completed');
});
test('task mapping covers relay, device and uncertain receipt precedence', () => {
  const state = (hubState, deviceState, method = 'send') =>
    taskState({ hubState, deviceState, method });
  assert.equal(state('queued').label, '等待设备');
  assert.equal(state('sending').code, 'sending');
  assert.equal(state('done', 'queued').action, 'cancel');
  assert.equal(state('uncertain', 'completed').code, 'completed');
  assert.equal(state('uncertain', 'started').code, 'started');
  assert.equal(state('done', 'failed').tone, 'danger');
  assert.equal(state('done', 'interrupted').code, 'interrupted');
  assert.equal(state('done', 'cancelled').code, 'cancelled');
  assert.equal(state('done', 'legacy').code, 'completed');
  assert.equal(state('done').code, 'accepted');
  assert.equal(state('done', null, 'settings').code, 'completed');
  assert.equal(state('error').code, 'error');
  assert.equal(state('uncertain').action, 'remove');
  // What the device recorded settles what the hub could not confirm.
  assert.equal(state('uncertain', 'queued').code, 'queued-device');
  assert.equal(state('uncertain', 'done', 'create').code, 'completed');
  assert.equal(state('uncertain', 'error', 'create').code, 'error');
  assert.equal(state('uncertain', 'sending', 'create').code, 'uncertain');
  assert.equal(state('done', 'uncertain').code, 'uncertain');
  assert.equal(state('removed').code, 'cancelled');
});

test('attention groups use the unified state and acknowledge a viewed failed turn', () => {
  const row = { device: 'd', backend: 'b', id: 's', updatedAt: 1, status: { type: 'idle' } };
  const job = {
    device: 'd',
    backend: 'b',
    session: 's',
    method: 'send',
    hubState: 'uncertain',
  };
  assert.equal(groupSessions([row], [], [job])[0].name, '需要你');
  assert.notEqual(
    groupSessions([row], [], [{ ...job, hubState: 'done', deviceState: 'failed' }])[0].name,
    '需要你',
  );
  assert.equal(
    groupSessions(
      [{ ...row, unread: true }],
      [],
      [{ ...job, hubState: 'done', deviceState: 'failed' }],
    )[0].name,
    '需要你',
  );
});

test('sidebar dates show time today and month/day for older sessions', () => {
  const now = new Date(2026, 10, 3, 14, 30).getTime();
  assert.equal(listDate(new Date(2026, 10, 3, 9, 5).getTime() / 1000, now), '09:05');
  assert.equal(listDate(new Date(2026, 10, 2, 21, 40).getTime() / 1000, now), '11/2');
  assert.equal(listDate(new Date(2025, 0, 4).getTime() / 1000, now), '1/4');
});

test('new Claude sessions resolve default models and distinguish automatic, inherited and explicit effort', () => {
  const models = [
    { id: 'default', model: 'claude-default', defaultReasoningEffort: '' },
    { id: 'sonnet', model: 'claude-sonnet', defaultReasoningEffort: '' },
  ];
  assert.deepEqual(settingsSelection({ model: '默认', reasoningEffort: null }, models, 'claude'), {
    model: 'claude-default',
    effort: 'default',
  });
  assert.equal(settingsSelection({ model: 'sonnet' }, models, 'claude').model, 'claude-sonnet');
  assert.equal(effortLabel({ reasoningEffort: null }, 'claude'), '自动');
  for (const reasoningEffortSource of ['settings', 'environment']) {
    const thread = { reasoningEffort: 'high', reasoningEffortSource };
    assert.equal(settingsSelection(thread, models, 'claude').effort, 'default');
    assert.equal(effortLabel(thread, 'claude'), 'high');
  }
  assert.equal(
    settingsSelection(
      { reasoningEffort: 'max', reasoningEffortSource: 'session' },
      models,
      'claude',
    ).effort,
    'max',
  );
  assert.equal(
    settingsSelection({ model: 'custom-model' }, models, 'claude').model,
    'custom-model',
  );
  assert.equal(
    settingsSelection({}, [{ model: 'codex', defaultReasoningEffort: 'medium' }], 'codex').effort,
    'medium',
  );
});

test('code blocks carry a copy control without inline script or style', () => {
  const html = createMarkdown(sandbox.markdownit).render('```js\nconst a = 1;\n```');
  assert.ok(html.includes('class="copy-code"'));
  assert.ok(html.includes('<pre>'));
  assert.ok(!html.includes('onclick') && !html.includes(' style='));
});

test('relative times and durations stay compact', () => {
  const now = new Date(2026, 10, 3, 14, 30).getTime();
  assert.equal(ago(now - 20000, now), '刚刚');
  assert.equal(ago(now - 5 * 60000, now), '5 分钟前');
  assert.equal(ago((now - 3 * 3600000) / 1000, now), '3 小时前');
  assert.equal(duration(68), '1m 8s');
  assert.equal(duration(42), '42s');
  assert.equal(duration(7260), '2h 1m');
});

test('session state is derived once from transport fields', () => {
  assert.equal(sessionState({ status: { type: 'active', activeFlags: [] } }), 'running');
  assert.equal(
    sessionState({ status: { type: 'active', activeFlags: ['waitingOnUserInput'] } }),
    'input',
  );
  assert.equal(
    sessionState({ status: { type: 'idle' }, pendingAction: { kind: 'x' } }),
    'approval',
  );
  assert.equal(
    sessionState({ status: { type: 'notLoaded' }, turns: [{ status: 'inProgress' }] }),
    'running',
  );
  assert.equal(sessionState({ status: { type: 'notLoaded' } }), 'idle');
  assert.equal(stateOf({ state: 'input', status: { type: 'idle' } }), 'input');
});

test('keyboard navigation follows the visible, filtered and grouped order', () => {
  const now = Date.now() / 1000;
  const row = (id, extra) => ({
    device: 'd',
    backend: 'b',
    id,
    title: id,
    updatedAt: now,
    ...extra,
  });
  const s = {
    rows: [
      row('old', { updatedAt: now - 90 * 86400 }),
      row('recent', { updatedAt: now - 10 }),
      row('asking', { updatedAt: now - 3600, state: 'input' }),
      row('other', { device: 'x', updatedAt: now - 5 }),
    ],
    filter: { device: 'd', backend: '', query: '' },
    pins: [],
    tasks: [],
    collapsed: ['older'],
  };
  assert.deepEqual(
    navigationOrder(s).map((r) => r.id),
    ['asking', 'recent'],
  );
  assert.deepEqual(
    navigationOrder({ ...s, filter: { ...s.filter, query: 'old' } }).map((r) => r.id),
    ['old'],
  );
});

test('sessions group by project folder across devices; home and chat folders are not projects', () => {
  const now = Date.now() / 1000;
  const row = (id, device, cwd, age = 0, extra) => ({
    device,
    backend: 'codex',
    id,
    title: id,
    cwd,
    updatedAt: now - age * 86400,
    ...extra,
  });
  assert.equal(projectOf({ cwd: 'D:\\github_project\\Projet_Z' }).name, 'Projet_Z');
  assert.equal(projectOf({ cwd: 'C:\\Users\\ExampleUser', device: 'desktop' }).key, 'home:desktop');
  assert.equal(projectOf({ cwd: '/home/developer', device: 'developer' }).name, '主目录');
  assert.equal(projectOf({ cwd: 'C:/Users/me/Documents/Codex/2026-09-05/wo' }).name, '临时对话');
  assert.equal(projectOf({ cwd: '' }).name, '未知目录');
  const rows = [
    row('z1', 'developer', '/home/developer/other/Projet_Z', 0.1),
    row('z2', 'desktop', 'D:\\github_project\\Projet_Z', 2),
    row('h', 'developer', '/home/developer', 0.2),
    row('old', 'developer', '/home/developer/old-paper', 60),
    row('ask', 'developer', '/home/developer/other/Projet_Z', 1, { state: 'input' }),
    ...Array.from({ length: 7 }, (_, i) => row('n' + i, 'developer', '/srv/notes', 3 + i)),
  ];
  const groups = groupSessions(rows, [], [], 'project');
  assert.deepEqual(
    groups.map((g) => [g.name, g.rows.length]),
    [
      ['需要你', 1],
      ['Projet_Z', 2],
      ['主目录', 1],
      ['notes', 7],
      ['old-paper', 1],
    ],
  );
  assert.deepEqual(groups[1].devices, ['developer', 'desktop']);
  assert.equal(groups.at(-1).folded, true);
  const s = {
    rows,
    filter: { device: '', backend: '', query: '' },
    pins: [],
    tasks: [],
    collapsed: [],
    expanded: [],
    listBy: 'project',
  };
  // Projects show their latest five; an old project starts folded until opened.
  const order = navigationOrder(s).map((r) => r.id);
  assert.deepEqual(order, ['ask', 'z1', 'z2', 'h', 'n0', 'n1', 'n2', 'n3', 'n4']);
  assert.ok(navigationOrder({ ...s, expanded: ['dir:old-paper'] }).some((r) => r.id === 'old'));
  // The open session stays listed even past a project's first five.
  const open = { device: 'developer', backend: 'codex', session: 'n6' };
  assert.equal(navigationOrder({ ...s, route: open }).at(-1).id, 'n6');
  assert.equal(
    navigationOrder({ ...s, filter: { ...s.filter, query: 'n' } }).filter((r) => r.id[0] === 'n')
      .length,
    7,
  );
});

test('every browser module parses', async () => {
  const { readdirSync } = await import('node:fs');
  const { execFileSync } = await import('node:child_process');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const root = fileURLToPath(new URL('../public/js/', import.meta.url));
  const files = readdirSync(root, { recursive: true }).filter((f) => String(f).endsWith('.js'));
  assert.ok(files.length > 10);
  for (const file of files) execFileSync(process.execPath, ['--check', join(root, String(file))]);
});

test('desktop-owned threads tell the user where to compact without offering a web action', () => {
  const capability = { compact: true };
  assert.deepEqual(compactionControls({ desktopOwned: true }, capability), {
    available: false,
    hint: '请在 Codex 桌面应用中压缩此会话。',
  });
  assert.equal(compactionControls({}, capability).available, true);
  assert.equal(compactionControls({}, {}), null);
});

test('context use reads as tokens against the window and warns near compaction', () => {
  assert.deepEqual([860, 1240, 12400, 258400, 999700, 1000000].map(tokens), [
    '860',
    '1.2K',
    '12K',
    '258K',
    '1M',
    '1M',
  ]);
  const claude = contextUsage({ context: { used: 128545, window: 1000000, autoCompact: 967000 } });
  assert.equal(claude.short, '129K / 1M');
  assert.equal(claude.detail, '已用 129K / 1M（13%），到 967K 时自动压缩');
  assert.equal(claude.high, false);
  assert.equal(contextUsage({ context: { used: 226356, window: 258400 } }).high, true);
  assert.equal(contextUsage({ context: { used: 5000 } }).short, '5K');
  assert.equal(contextUsage({ context: { used: null, compacted: true } }).short, '已压缩');
  assert.equal(contextUsage({}), null);
});

test('the next message answers a blocking single question, as typing in the CLI does', () => {
  const one = { id: 'q', kind: 'input', questions: [{ id: 'a', question: '先做哪一块？' }] };
  const capability = { respond: true };
  assert.equal(answerableQuestion(one, capability).id, 'a');
  assert.equal(answerableQuestion({ ...one, isBlocking: false }, capability), null);
  assert.equal(
    answerableQuestion({ ...one, questions: [...one.questions, { id: 'b' }] }, capability),
    null,
  );
  assert.equal(answerableQuestion({ ...one, kind: 'approval' }, capability), null);
  assert.equal(answerableQuestion(one, {}), null);
  assert.equal(answerableQuestion(undefined, capability), null);
});

test('a running turn keeps its messages in order and its question off the bottom', () => {
  const prompt = {
    id: 'p',
    type: 'userMessage',
    text: '看看民宿价格\n\n用户附件：\na.png: /x/a.png',
  };
  const question = {
    id: 'q',
    type: 'agentMessage',
    phase: 'final_answer',
    text: '是 24 日入住吗？',
  };
  const turn = { id: 't', status: 'inProgress', items: [prompt, question] };
  const tasks = [
    { id: 'own', text: '看看民宿价格' },
    { id: 'reply', text: '是，住 4 晚' },
  ];
  const ops = (items) => ({ entries: items.map((item) => ({ turnId: 't', item })) });
  const command = { id: 'c', type: 'commandExecution' };
  // Question and reply older than the operations shown: both go above them.
  let layout = layoutTurn(turn, ops([command]), true, tasks);
  assert.equal(layout.live, true);
  assert.deepEqual(
    layout.earlier.map((i) => i.id),
    ['q'],
  );
  assert.deepEqual(
    layout.replies.map((r) => r.id),
    ['reply'],
  );
  // Both still in the operations: they show there, in order, and nowhere else.
  layout = layoutTurn(
    turn,
    ops([command, { ...question }, { id: 'r', type: 'userMessage', text: '是，住 4 晚' }]),
    true,
    tasks,
  );
  assert.deepEqual(layout.earlier, []);
  assert.deepEqual(layout.replies, []);
  assert.equal(layout.shown.has('q'), false);
  // Finished: the reply stays, the answer goes to the bottom.
  layout = layoutTurn({ ...turn, status: 'completed' }, null, true, tasks);
  assert.equal(layout.live, false);
  assert.deepEqual(
    layout.replies.map((r) => r.id),
    ['reply'],
  );
  assert.equal(layout.shown.has('q'), true);
});

test('weekly quota bars place time left against quota left, with day notches', () => {
  const now = Date.parse('2026-12-03T00:00:00Z');
  const week = { minutes: 10080, remainingPercent: 62, resetsAt: now + 3.5 * 86400000 };
  const pace = quotaPace(week, now);
  assert.equal(pace.time, 50);
  assert.equal(pace.difference, 12);
  assert.equal(pace.ticks.length, 6);
  assert.ok(Math.abs(pace.ticks[0] - 100 / 7) < 1e-9);
  assert.equal(paceLabel(pace.difference), '宽裕 12%');
  assert.equal(paceLabel(pace.difference, true), '宽裕 12 个百分点');
  assert.equal(
    paceLabel(quotaPace({ ...week, remainingPercent: 41.6 }, now).difference),
    '超支 8%',
  );
  assert.equal(paceLabel(0.4), '与时间进度持平');
  // Day notches only for whole-day windows.
  assert.deepEqual(quotaTicks(300), []);
  assert.deepEqual(quotaTicks(2880), [50]);
  // No reset time, a past reset, or a reset beyond the window length.
  assert.equal(quotaPace({ minutes: 300, remainingPercent: 5 }, now).time, null);
  assert.equal(quotaPace({ ...week, resetsAt: now - 1 }, now).difference, null);
  assert.equal(quotaPace({ ...week, resetsAt: now + 9 * 86400000 }, now).time, 100);
  assert.equal(quotaPace({ ...week, remainingPercent: 140 }, now).remaining, 100);
  assert.equal(timeLeft(3 * 86400000 + 5 * 3600000 + 20 * 60000), '3 天 5 小时');
  assert.equal(timeLeft(2 * 3600000 + 14 * 60000), '2 小时 14 分钟');
  assert.equal(timeLeft(10_000), '1 分钟');
});

test('the update check reads the release number from the served release.js', () => {
  const text = readFileSync(new URL('../public/js/release.js', import.meta.url), 'utf8');
  assert.equal(releaseIn(text), UI_RELEASE);
  assert.equal(releaseIn('export const UI_RELEASE = "20261203.7"'), '20261203.7');
  assert.equal(releaseIn('<html>'), null);
});

test('a pasted screenshot becomes a named image attachment; a text paste stays text', async () => {
  const { pastedFiles } = await import('../public/js/paste.js');
  const shot = new File(['png'], 'image.png', { type: 'image/png' });
  const at = new Date(2026, 11, 9, 9, 5, 7);
  const [named] = pastedFiles({ files: [shot], types: ['Files'] }, at);
  assert.equal(named.name, '粘贴图片-20261209-090507.png');
  assert.equal(named.type, 'image/png');
  const two = pastedFiles(
    { files: [shot, new File(['j'], '', { type: 'image/jpeg' })], types: ['Files'] },
    at,
  );
  assert.deepEqual(
    two.map((f) => f.name),
    ['粘贴图片-20261209-090507-1.png', '粘贴图片-20261209-090507-2.jpg'],
  );
  const copied = new File(['pdf'], 'report.pdf', { type: 'application/pdf' });
  assert.equal(pastedFiles({ files: [copied], types: ['Files'] }, at)[0], copied);
  assert.deepEqual(pastedFiles({ files: [shot], types: ['text/plain', 'Files'] }, at), []);
  assert.deepEqual(pastedFiles({ files: [], types: ['text/plain'] }, at), []);
});
