import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { ASSET_BASE } from '../public/js/release.js';
import en from '../public/js/i18n/en.js';
import zh from '../public/js/i18n/zh-CN.js';
import { demoCopy, demoLanguage } from './demo-copy.mjs';

const labels = demoLanguage === 'zh-CN' ? zh : en;
const aria = (key) => JSON.stringify(`[aria-label=${JSON.stringify(labels[key])}]`);
const { agy, codex } = demoCopy();
const repo = (path) => fileURLToPath(new URL('../' + path, import.meta.url));
const profile = mkdtempSync(join(tmpdir(), 'sessions-chrome-'));
const chrome = spawn(
  process.env.EVERYSESSION_CHROME || 'google-chrome',
  [
    '--headless=new',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--remote-debugging-port=0',
    '--user-data-dir=' + profile,
    'about:blank',
  ],
  { stdio: 'ignore' },
);
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
let ws;
try {
  for (let i = 0; i < 100 && !existsSync(join(profile, 'DevToolsActivePort')); i++) await delay(50);
  const [port, path] = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').trim().split('\n');
  ws = new WebSocket('ws://127.0.0.1:' + port + path);
  await new Promise((r) => ws.on('open', r));
  let id = 0;
  const requests = new Map(),
    errors = [];
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    if (m.id) {
      const p = requests.get(m.id);
      requests.delete(m.id);
      m.error ? p?.reject(Error(m.error.message)) : p?.resolve(m.result);
    } else if (m.method === 'Runtime.exceptionThrown')
      errors.push(
        m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text,
      );
    else if (
      m.method === 'Log.entryAdded' &&
      m.params.entry.level === 'error' &&
      !m.params.entry.text.includes('401')
    )
      errors.push(m.params.entry.text);
  });
  const call = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const n = ++id;
      requests.set(n, { resolve, reject });
      ws.send(JSON.stringify({ id: n, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  const target = await call('Target.createTarget', { url: 'about:blank' }),
    attached = await call('Target.attachToTarget', { targetId: target.targetId, flatten: true }),
    session = attached.sessionId;
  const cmd = (method, params) => call(method, params, session);
  await cmd('Page.enable');
  await cmd('Runtime.enable');
  await cmd('Log.enable');
  const evaluate = async (expression) => {
    const r = await cmd('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description);
    return r.result?.value;
  };
  const until = async (expression) => {
    for (let i = 0; i < 150; i++) {
      if (await evaluate(expression)) return;
      await delay(100);
    }
    throw Error(
      'UI timeout: ' +
        expression +
        ' ' +
        JSON.stringify(errors) +
        ' ' +
        JSON.stringify(
          await evaluate(
            `import('${ASSET_BASE}/js/store.js').then(m=>({auth:m.getState().auth,route:m.getState().route,views:Object.keys(m.getState().views)}))`,
          ),
        ) +
        ' ' +
        (await evaluate('document.body.innerText')),
    );
  };
  const base = process.env.EVERYSESSION_DEV_URL || 'http://127.0.0.1:18450';
  const out = process.env.EVERYSESSION_SCREENSHOTS
    ? resolve(process.env.EVERYSESSION_SCREENSHOTS)
    : repo('dev/screenshots/final');
  mkdirSync(out, { recursive: true });
  const states = process.argv[2]
    ? process.argv[2].split(',')
    : [
        'login',
        'overview',
        'list',
        'projects',
        'idle',
        'running',
        'approval',
        'panel',
        'new',
        'offline',
      ];
  const sizes = process.argv[3]
    ? [[Number(process.argv[3]), Number(process.argv[4])]]
    : [
        [1440, 900],
        [1024, 768],
        [390, 844],
      ];
  const themes = process.argv[5] ? [process.argv[5]] : ['light', 'dark'];
  for (const [width, height] of sizes)
    for (const theme of themes) {
      await cmd('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: width < 700,
      });
      // theme-init.js and i18n read these keys on every navigation, before paint.
      const preferences = await cmd('Page.addScriptToEvaluateOnNewDocument', {
        source: `if (location.origin === ${JSON.stringify(new URL(base).origin)}) {
          localStorage.setItem('everysession.theme', ${JSON.stringify(JSON.stringify(theme))});
          localStorage.setItem('everysession.language', ${JSON.stringify(demoLanguage)});
        }`,
      });
      await cmd('Page.navigate', { url: base });
      await until('document.readyState === "complete"');
      for (const state of states) {
        errors.length = 0;
        const shortcutDemo = [
          'selected-device',
          'selected-agents',
          'overflow',
          'device-overflow',
          'filter-panel',
          'sidebar-settings',
        ].includes(state);
        if (state === 'login') {
          await evaluate(
            `fetch('/api/logout',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'})`,
          );
          await cmd('Page.navigate', { url: base });
          await until('!!document.querySelector(".login-card")');
        } else {
          await evaluate(
            `fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:'dev'})})`,
          );
          await evaluate(
            `localStorage.removeItem('everysession.list-by');localStorage.removeItem('everysession.sidebar-width');
              localStorage.removeItem('everysession.session-filter');
              localStorage.removeItem('everysession.sidebar-shortcuts');
              localStorage.setItem('everysession.sidebar-agent-hint', 'true');`,
          );
          const overview =
            shortcutDemo || ['overview', 'list', 'new', 'projects', 'antigravity'].includes(state);
          const page = overview
            ? '#/'
            : '#/s/demo/codex/' +
              (state === 'running' ? 'running' : state === 'approval' ? 'approval' : 'idle') +
              (state === 'panel' ? '?panel=files' : '');
          await cmd('Page.navigate', { url: base + '/?preview=' + Date.now() + page });
          await delay(150);
          await until('!!document.querySelector(".app-shell")');
          if (!overview) await until('!!document.querySelector(".turn")');
          if (state === 'running') {
            // Live activity starts open; its heading collapses and reopens it.
            const live = `document.querySelector('[data-turn="running-turn-0"] .operations .activity')`;
            const heading = `document.querySelector('[data-turn="running-turn-0"] .operation-heading').click()`;
            await until(`!!${live}`);
            await evaluate(heading);
            await until(`!${live}`);
            await evaluate(heading);
            await until(`!!${live}`);
            await delay(400);
            const command = `document.querySelector('[data-turn="running-turn-0"] .activity:last-of-type')`;
            await evaluate(`${command}.querySelector('summary').click()`);
            await until(
              `${command}?.querySelector('pre')?.textContent === ${JSON.stringify(codex.running.runningOutput)}`,
            );
            await evaluate(
              `{const timeline=document.querySelector('.timeline-scroll');timeline.scrollTop=timeline.scrollHeight;}`,
            );
          }
          if (state === 'antigravity') {
            // A session of the laptop's fake agy, answered, with its settings open.
            const session = await evaluate(`(async () => {
              const post = (path, body) => fetch('/api/' + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
              const id = 'shot-agy-' + Date.now();
              await post('action', { device: 'laptop', backend: 'antigravity', method: 'create', id, args: { cwd: '/tmp', settings: {} } });
              for (let i = 0; i < 50; i++) {
                const t = (await fetch('/api/tasks').then((r) => r.json())).rows.find((r) => r.id === id);
                if (t?.result?.id) {
                  await post('action', { device: 'laptop', backend: 'antigravity', session: t.result.id, method: 'send', id: id + '-send', args: { text: ${JSON.stringify(agy.prompt)} } });
                  return t.result.id;
                }
                await new Promise((r) => setTimeout(r, 200));
              }
            })()`);
            await evaluate(`location.hash = '#/s/laptop/antigravity/${session}?panel=settings'`);
            await until(
              `document.querySelector('.timeline-scroll')?.textContent.includes(${JSON.stringify(agy.reply.join(''))})`,
            );
            await until(`document.querySelectorAll('.panel select option').length > 2`);
          }
          if (state === 'projects') {
            await evaluate(`document.querySelector('.list-by button:last-child').click()`);
            await until('!!document.querySelector(".group-heading.project")');
            await evaluate(
              `document.querySelector('.group-heading.project').scrollIntoView({block:'start'})`,
            );
            if (width >= 700) {
              // Drag the list's edge to 420px, as a mouse would.
              const x = await evaluate(
                `document.querySelector('.sidebar').getBoundingClientRect().right`,
              );
              const mouse = (type, at) =>
                cmd('Input.dispatchMouseEvent', {
                  type,
                  x: at,
                  y: 400,
                  button: 'left',
                  buttons: type === 'mouseReleased' ? 0 : 1,
                  clickCount: 1,
                });
              await mouse('mousePressed', x);
              await mouse('mouseMoved', 360);
              await mouse('mouseMoved', 420);
              await mouse('mouseReleased', 420);
              await until(
                `Math.round(document.querySelector('.sidebar').getBoundingClientRect().width) === 420 && localStorage.getItem('everysession.sidebar-width') === '420'`,
              );
            }
          }
          if (state === 'new') {
            await evaluate(`document.querySelector(${aria('newSession')}).click()`);
            await until('!!document.querySelector(".new-session")');
          }
          if (state === 'offline') {
            // A real cached read in the dev environment is checked by hub.test; this
            // screenshot isolates the responsive banner without stopping another run.
            await evaluate(
              `import('${ASSET_BASE}/js/store.js').then(m=>{const s=m.getState();m.setState({devices:s.devices.map(d=>d.id==='demo'?{...d,online:false}:d)})})`,
            );
          }
        }
        if (state === 'codex') {
          await evaluate(`location.hash='#/s/demo/codex/idle?panel=settings'`);
          await until(
            `!!document.querySelector(${aria('speed')})?.querySelector('option[value="priority"]')`,
          );
          for (const tier of ['', 'priority']) {
            await evaluate(
              `{const el=document.querySelector(${aria('speed')});el.value=${JSON.stringify(tier)};el.dispatchEvent(new Event('change',{bubbles:true}));}`,
            );
            // Settings apply on change; wait for the composer's model chip to reflect it.
            await until(
              `document.querySelector('.model-chip').textContent.includes('Fast') === ${tier === 'priority'}`,
            );
            await until(`!document.querySelector(${aria('speed')}).disabled`);
          }
          await evaluate(`location.hash='#/s/demo/codex/running'`);
          await until(
            `document.querySelector('#prompt')?.placeholder === ${JSON.stringify(labels.addToTheCurrentTurn)}`,
          );
          const reply = codex.running.followup;
          await evaluate(
            `{const el=document.querySelector('#prompt');el.value=${JSON.stringify(reply)};el.dispatchEvent(new Event('input',{bubbles:true}));}`,
          );
          await delay(100);
          await evaluate(`document.querySelector(${aria('send')}).click()`);
          await until(`document.querySelector('#prompt').value === ''`);
          await until(
            `document.querySelector('.task-list')?.textContent.includes(${JSON.stringify(labels.running)}) || document.querySelector('.timeline-scroll').textContent.includes(${JSON.stringify(reply)})`,
          );
          await evaluate(`location.hash='#/s/demo/codex/question'`);
          await until(`document.querySelectorAll('.pending-card fieldset').length === 2`);
          const questionShot = await cmd('Page.captureScreenshot', {
            format: 'png',
            captureBeyondViewport: false,
          });
          writeFileSync(
            join(out, `questions-${width}-${theme}.png`),
            Buffer.from(questionShot.data, 'base64'),
          );
          await evaluate(
            `{document.querySelector('.question-option input').click();const el=document.querySelector('.pending-card fieldset:last-of-type > input');el.value=${JSON.stringify(reply)};el.dispatchEvent(new Event('input',{bubbles:true}));}`,
          );
          await delay(100);
          await evaluate(`document.querySelector('.pending-card .primary').click()`);
          await until(`!document.querySelector('.pending-card')`);
          console.log('Codex UI passed: Fast on/off, active-turn input, multi-question answers');
        }
        if (state === 'flows') {
          const assert = async (expression) => {
            if (!(await evaluate(expression))) throw Error('UI assertion: ' + expression);
          };
          const draft = JSON.stringify(codex.failedPrompt);
          await evaluate(
            `{const p=document.querySelector('#prompt');p.value=${draft};p.dispatchEvent(new Event('input',{bubbles:true}));}`,
          );
          await cmd('Page.reload');
          await until(`document.querySelector('#prompt')?.value === ${draft}`);
          await evaluate(`location.hash='#/s/demo/codex/idle?panel=settings'`);
          await until(`document.querySelectorAll('.panel select option').length > 2`);
          await evaluate(
            `{const model=document.querySelector('.panel select');model.value='demo-fast';model.dispatchEvent(new Event('change',{bubbles:true}));}`,
          );
          await until(
            `import('${ASSET_BASE}/js/store.js').then(m=>m.getState().views['["demo","codex","idle"]'].live.thread.model==='demo-fast')`,
          );
          await evaluate(`location.hash='#/s/demo/codex/idle'`);
          await until(`!document.querySelector('.panel')`);
          const sentAfter = Date.now();
          await evaluate(`document.querySelector(${aria('send')}).click()`);
          await until(
            `import('${ASSET_BASE}/js/store.js').then(m=>m.getState().tasks.some(t=>t.device==='demo'&&t.session==='idle'&&t.created>=${sentAfter}&&t.deviceState==='completed'))`,
          );
          await until(`document.querySelector('#prompt').value === ''`);
          await evaluate(
            `{const el=document.querySelector('.timeline-scroll');el.scrollTop=el.scrollHeight/2;el.dispatchEvent(new Event('scroll'));window.readingAnchor=document.querySelectorAll('.turn')[3];window.readingTop=window.readingAnchor.getBoundingClientRect().top;document.querySelector('.history-sentinel button').click();}`,
          );
          await until(
            `import('${ASSET_BASE}/js/store.js').then(m=>!m.getState().views['["demo","codex","idle"]'].historyLoading)`,
          );
          await assert(
            `Math.abs(window.readingAnchor.getBoundingClientRect().top-window.readingTop)<3`,
          );
          await evaluate(
            `document.querySelector('.session-header').querySelector(${aria('moreActions')}).click()`,
          );
          await until(`!!document.querySelector('.menu')`);
          await evaluate(
            `[...document.querySelectorAll('.menu-item')].find(e=>e.textContent.includes(${JSON.stringify(labels.newSessionInThisDirectory)})).click()`,
          );
          await until(`!!document.querySelector('.new-session')`);
          await evaluate(`document.querySelector('.new-session .primary').click()`);
          await until(`location.hash.includes('created-')`);
          await evaluate(`location.hash='#/s/demo/codex/running'`);
          await until(`!!document.querySelector('[data-turn="running-turn-0"] .activity summary')`);
          await evaluate(
            `document.querySelector('[data-turn="running-turn-0"] .activity summary').click()`,
          );
          await delay(2200);
          await assert(`document.querySelector('[data-turn="running-turn-0"] .activity').open`);
          console.log(
            'UI flows passed: persisted draft, model settings, send completion, create navigation, expanded detail retention',
          );
        }
        if (shortcutDemo) {
          await until(`!!document.querySelector('.shortcut-agent[data-shortcut="pi"]')`);
          if (state === 'selected-device') {
            await evaluate(
              `document.querySelector('.shortcut-device[data-shortcut="laptop"]').click()`,
            );
            await until(
              `document.querySelector('.shortcut-device[data-shortcut="laptop"]').getAttribute('aria-pressed')==='true' && !document.querySelector('.shortcut-agent[data-shortcut="claude"]')`,
            );
          }
          if (state === 'selected-agents') {
            await evaluate(
              `for (const id of ['codex','pi']) document.querySelector('.shortcut-agent[data-shortcut="'+id+'"]').click()`,
            );
            await until(
              `document.querySelectorAll('.shortcut-agent[aria-pressed="true"]').length===2 && !document.querySelector('.filter-summary')`,
            );
          }
          if (state === 'overflow' || state === 'device-overflow') {
            await evaluate(`import('${ASSET_BASE}/js/store.js').then(m=>m.setSidebarPreferences({
              devices:[{id:'studio',pinned:false}],
              agents:[{id:'pi',pinned:false}],
              agentDisplay:'labels',
            }))`);
            const kind = state === 'overflow' ? 'agents' : 'devices';
            await until(`!!document.querySelector('.shortcut-${kind} button.shortcut-more')`);
            await evaluate(
              `document.querySelector('.shortcut-${kind} button.shortcut-more').click()`,
            );
            await until(`!!document.querySelector('#shortcut-overflow-${kind}:popover-open')`);
          }
          if (state === 'filter-panel') {
            await evaluate(`document.querySelector('.filter-trigger').click()`);
            await until(`!!document.querySelector('#sidebar-filters:popover-open')`);
            await evaluate(
              `document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`,
            );
            await until(
              `!document.querySelector('#sidebar-filters:popover-open') && document.activeElement.matches('.filter-trigger')`,
            );
            await evaluate(`document.querySelector('.filter-trigger').click()`);
            await until(`!!document.querySelector('#sidebar-filters:popover-open')`);
            await evaluate(
              `document.querySelector('#sidebar-filters input[role="switch"]').click()`,
            );
            await until(
              `document.querySelectorAll('.filter-tag').length===1 && !!document.querySelector('.filter-indicator')`,
            );
          }
          if (state === 'sidebar-settings') {
            await cmd('Page.navigate', { url: base + '/settings/sidebar' });
            await until(`document.querySelectorAll('.settings-shortcut-list li').length >= 7`);
            await evaluate(`(() => {
              const display = document.querySelector(${aria('sidebarAgentDisplay')});
              display.value = 'labels';
              display.dispatchEvent(new Event('change', {bubbles:true}));
              document.querySelector('.settings-shortcut-list li button:last-child').click();
            })()`);
            await until(
              `JSON.parse(localStorage.getItem('everysession.sidebar-shortcuts'))?.devices.length===3`,
            );
            await evaluate(`document.querySelector('.settings-shortcut-list li input').click()`);
            await until(
              `JSON.parse(localStorage.getItem('everysession.sidebar-shortcuts'))?.devices[0].pinned===false`,
            );
            await cmd('Page.reload');
            await until(
              `document.querySelector(${aria('sidebarAgentDisplay')})?.value==='labels' && document.querySelector('.settings-shortcut-list li input')?.checked===false`,
            );
          }
        }
        await delay(250);
        await until(
          `document.documentElement.dataset.theme === ${JSON.stringify(theme)} &&
           (${theme === 'auto'} || getComputedStyle(document.documentElement).colorScheme === ${JSON.stringify(theme)}) &&
           document.documentElement.lang === ${JSON.stringify(demoLanguage)}`,
        );
        const overflow = await evaluate('document.documentElement.scrollWidth > innerWidth');
        if (overflow) throw Error('Horizontal viewport overflow: ' + state + ' ' + width);
        if (errors.length) throw Error(errors.join('\n'));
        const screenshot = await cmd('Page.captureScreenshot', {
          format: 'png',
          captureBeyondViewport: false,
        });
        const file = join(out, `${state}-${width}-${theme}.png`);
        writeFileSync(file, Buffer.from(screenshot.data, 'base64'));
        console.log(file);
      }
      await cmd('Page.removeScriptToEvaluateOnNewDocument', { identifier: preferences.identifier });
    }
} finally {
  ws?.close();
  chrome.kill();
  await delay(150);
  rmSync(profile, { recursive: true, force: true });
}
