import { appError, errorPayload } from '../shared/errors.mjs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Storage } from '../storage.mjs';
import { createAuth } from './auth.mjs';
import { hubSettings } from './settings.mjs';
import { assertUploadSize } from '../shared/settings-policy.mjs';
import { UI_RELEASE } from '../public/js/release.js';
import { imageType } from '../public/js/file-types.js';
import { serveStatic } from './static.mjs';
import { createDevices } from './devices.mjs';
import { createSessions } from './sessions.mjs';
import { createQuotas } from './quotas.mjs';
export async function body(req, max = 200000) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > max) throw appError('requestTooLarge');
    chunks.push(c);
  }
  return JSON.parse(Buffer.concat(chunks).toString() || '{}');
}
const json = (res, data, status = 200) => {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(data));
};
export function createHub(config, deps = {}) {
  const root = fileURLToPath(new URL('../public/', import.meta.url));
  const store = deps.store || new Storage(config.dataDir, config.storageLimit || 500_000_000);
  const auth = createAuth(config, store),
    browsers = new Set();
  const emit = (type, data) => {
    if (!browsers.size) return;
    const message = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of browsers) res.write(message);
  };
  let devices, sessions;
  const settings = hubSettings(store, () => devices, emit);
  const handle = async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; connect-src 'self'; img-src 'self' blob: data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'",
    );
    try {
      const url = new URL(req.url, 'http://localhost'),
        path = url.pathname;
      if (req.method !== 'GET' && req.headers.origin && req.headers.origin !== config.origin)
        return json(res, { ...errorPayload(appError('originMismatch')) }, 403);
      if (path === '/api/login' && req.method === 'POST') {
        const r = auth.login(req, (await body(req)).password);
        if (r.error) return json(res, errorPayload(r), r.status);
        res.setHeader('Set-Cookie', r.cookie);
        return json(res, { ok: true });
      }
      if (!path.startsWith('/api/')) {
        const staticPath = /^\/settings(?:\/[^/]+){0,2}\/?$/.test(path) ? '/' : path;
        if (req.method === 'GET' && serveStatic(root, staticPath, req, res)) return;
        return json(res, { ...errorPayload(appError('fileNotFound')) }, 404);
      }
      const token = auth.token(req);
      if (!req.bridge && !store.validLogin(token))
        return json(res, { ...errorPayload(appError('loginRequired')) }, 401);
      if (['/api/logout', '/api/logout-all'].includes(path) && req.method === 'POST') {
        if (path === '/api/logout-all') {
          if (req.bridge) throw appError('loginRequired');
          if ((await body(req)).confirm !== true) throw appError('globalSettingConfirmation');
          store.logoutAll();
          for (const browser of browsers) browser.end();
          browsers.clear();
        } else store.logout(token);
        res.setHeader('Set-Cookie', 'session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
        return json(res, { ok: true });
      }
      if (path === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-store',
          'X-Accel-Buffering': 'no',
        });
        browsers.add(res);
        sessions.refreshStale();
        res.write('event: ready\ndata: {}\n\n');
        req.on('close', () => browsers.delete(res));
        return;
      }
      if (path === '/api/status')
        return json(res, {
          devices: settings.snapshot().devices,
          version: UI_RELEASE,
          uploadMiB: settings.uploadMiB(),
          pins: store.prefs().pins || [],
          storage: { used: store.size(), limit: store.limit },
        });
      if (path === '/api/quotas') {
        if (req.method === 'GET') return json(res, quotas.current(url.searchParams.get('device')));
        if (req.method === 'POST') {
          const { force, device } = await body(req);
          return json(res, await quotas.refresh(force === true, device));
        }
      }
      if (path === '/api/settings' && req.method === 'GET') return json(res, settings.snapshot());
      if (path === '/api/settings' && req.method === 'POST')
        return json(res, settings.save(await body(req, 8192)));
      if (path === '/api/device-proxy' && ['GET', 'POST'].includes(req.method)) {
        const { device, action, id, backend, proxy, credentials, clearSecret, confirmed } =
          req.method === 'GET'
            ? { device: url.searchParams.get('device'), action: 'status' }
            : await body(req, 8192);
        if (typeof device !== 'string' || !Object.hasOwn(config.devices, device))
          throw appError('deviceUnknown');
        if (req.method === 'POST' && !['test', 'use', 'add', 'edit', 'delete'].includes(action))
          throw appError('proxyActionUnknown');
        const peer = devices.peers.get(device);
        if (!peer) throw appError('proxyDeviceOffline');
        if (!peer.info.proxy) throw appError('proxyNotInitialized');
        if (
          backend != null &&
          (action !== 'use' || !peer.info.backends.some((b) => b.id === backend))
        )
          throw appError('backendUnknown');
        // Read/write proxy settings outside the Hub's durable job dispatch.
        return json(
          res,
          await devices.rpc(device, null, 'proxy/' + action, {
            id,
            backend,
            confirmed: confirmed === true,
            clearSecret: clearSecret === true,
            ...(proxy && {
              proxy: {
                type: proxy.type,
                name: proxy.name,
                host: proxy.host,
                port: proxy.port,
                sshAlias: proxy.sshAlias,
              },
            }),
            ...(credentials && {
              credentials: { username: credentials.username, password: credentials.password },
            }),
          }),
        );
      }
      if (path === '/api/sessions') {
        sessions.refreshStale();
        const serverTime = Date.now(),
          since = Number(url.searchParams.get('since')),
          delta = since > 0 ? store.sessionsSince(since) : null;
        if (delta) return json(res, { ...delta, delta: true, serverTime });
        return json(res, { rows: store.sessions(), serverTime });
      }
      if (path === '/api/tasks') {
        const serverTime = Date.now();
        return json(res, { ...devices.tasks(Object.fromEntries(url.searchParams)), serverTime });
      }
      if (path === '/api/viewed' && req.method === 'POST') {
        const p = await body(req),
          rows =
            p.all === true
              ? store.viewedAll()
              : store.viewed(p.device, p.backend, p.session, p.finishedAt);
        if (rows.length) emit('index', { rows, removed: [] });
        return json(res, { ok: true, changed: rows.length });
      }
      if (path === '/api/prefs' && req.method === 'POST') {
        const p = await body(req);
        if (p.key !== 'pins' || !Array.isArray(p.value)) throw appError('settingUnknown');
        store.pref(p.key, p.value);
        emit('devices', {});
        return json(res, { ok: true });
      }
      if (path === '/api/remove' && req.method === 'POST') {
        const { id, queuedOnly } = await body(req),
          job = store.findJob(id);
        if (!job) throw appError('recordNotFound');
        if (job.state === 'removed') return json(res, { ok: true });
        // A device can reconnect between the caller's lookup and this request.
        if (queuedOnly && (job.method !== 'send' || job.state !== 'queued'))
          throw appError('messageNotQueued');
        if (job.state === 'sending' || ['sending', 'queued', 'started'].includes(job.device_state))
          throw appError('requestRunning');
        store.update(id, 'removed');
        devices.task(id);
        // The device keeps an uncertain record until it is cancelled there too.
        if (job.device_state === 'uncertain' && devices.peers.has(job.device))
          void devices.rpc(job.device, job.backend, 'cancel', { id }).catch(() => {});
        return json(res, { ok: true });
      }
      if (path === '/api/read' && req.method === 'POST') {
        const { device, backend, method, args = {}, fresh } = await body(req);
        if (!['live', 'history', 'models', 'items', 'locate'].includes(method))
          throw appError('readUnknown');
        return json(res, await sessions.read(device, backend, method, args, fresh === true));
      }
      if (path === '/api/action' && req.method === 'POST') {
        const input = await body(req);
        if (
          ![
            'send',
            'stop',
            'settings',
            'create',
            'respond',
            'compact',
            'cancel',
            'permission',
            'archive',
            'unarchive',
            'delete',
          ].includes(input.method)
        )
          throw appError('actionUnknown');
        if (!config.devices[input.device]) throw appError('deviceUnknown');
        // Who asked: the calling device is known; the agent session is what it says.
        if (req.bridge && input.args?.from)
          input.args.from = { ...input.args.from, device: req.bridge };
        const id = input.id || randomUUID();
        if (!/^[\w-]{1,100}$/.test(id)) throw appError('requestIdInvalid');
        const prior = store.findJob(id);
        if (prior) {
          if (
            prior.device !== input.device ||
            prior.backend !== input.backend ||
            prior.session !== (input.session || '') ||
            prior.method !== input.method ||
            JSON.stringify(prior.args) !== JSON.stringify(input.args || {})
          )
            throw appError('requestIdReused');
          return json(res, { id, state: prior.state });
        }
        if (input.method === 'stop')
          for (const j of store
            .queued(input.device)
            .filter(
              (j) =>
                j.device === input.device &&
                j.backend === input.backend &&
                j.session === input.session &&
                j.state === 'queued',
            )) {
            store.update(j.id, 'removed');
            devices.task(j.id);
          }
        if (input.method !== 'send' && !devices.peers.has(input.device))
          throw appError(input.method === 'stop' ? 'stopOffline' : 'actionOffline');
        if (input.method === 'send' && !input.args?.text?.trim() && !input.args?.files?.length)
          throw appError('promptRequired');
        const backendInfo = devices
          .status()
          .find((d) => d.id === input.device)
          ?.backends.find((b) => b.id === input.backend);
        const execution =
          input.method === 'create' ? input.args?.settings?.execution : input.args?.execution;
        if (
          input.method === 'permission' ||
          (['send', 'create'].includes(input.method) && execution !== undefined)
        ) {
          if (!backendInfo?.executionOptions) throw appError('sessionControlsUnsupported');
          if (!backendInfo.executionOptions.includes(execution))
            throw appError('executionNotAllowed', { mode: execution });
        }
        if (['archive', 'unarchive'].includes(input.method) && !backendInfo?.archive)
          throw appError('sessionControlsUnsupported');
        if (input.method === 'delete' && !backendInfo?.deleteSession)
          throw appError('sessionDeleteUnsupported');
        store.job({ ...input, id, args: input.args || {} });
        devices.task(id);
        void devices
          .dispatch(store.findJob(id))
          .catch((e) => console.error('EverySession dispatch:', e.message));
        return json(res, { id, state: 'queued' });
      }
      if (path === '/api/upload' && req.method === 'POST') {
        const p = await body(req, 29_000_000);
        assertUploadSize(p.data, settings.uploadMiB());
        return json(
          res,
          await devices.rpc(
            p.device,
            p.backend,
            'writeFile',
            { session: p.session, name: p.name, data: p.data },
            p.id || randomUUID(),
          ),
        );
      }
      if (path === '/api/download' && req.method === 'POST') {
        const p = await body(req),
          r = await devices.rpc(p.device, p.backend, 'readFile', {
            session: p.session,
            path: p.path,
          });
        const data = Buffer.from(r.data, 'base64');
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader(
          'Content-Disposition',
          `attachment; filename*=UTF-8''${encodeURIComponent(r.name)}`,
        );
        res.setHeader('Content-Length', data.length);
        return res.end(data);
      }
      if (path === '/api/preview' && req.method === 'POST') {
        const p = await body(req, 8192);
        const kind = imageType(p.path);
        if (!kind) throw appError('previewUnavailable');
        const r = await devices.rpc(p.device, p.backend, 'previewFile', {
          session: p.session,
          path: p.path,
        });
        res.setHeader('Content-Type', kind);
        res.setHeader('Cache-Control', 'no-store');
        return res.end(Buffer.from(r.data, 'base64'));
      }
      json(res, { ...errorPayload(appError('endpointNotFound')) }, 404);
    } catch (e) {
      json(res, errorPayload(e), 400);
    }
  };
  const server = http.createServer(handle);
  // agent-bridge: a program on a connected device calls the API through its
  // connector, which already holds the device's credentials. The call runs as
  // a signed-in user would make it, with the calling device recorded.
  async function bridge(device, m) {
    const path = String(m.path || '');
    if (!/^\/api\/[\w-]+(?:\?[^#]*)?$/.test(path) || /^\/api\/(?:login|logout|events)\b/.test(path))
      return {
        status: 404,
        contentType: 'application/json',
        body: JSON.stringify({ ...errorPayload(appError('endpointNotFound')) }),
      };
    const input = Buffer.from(typeof m.body === 'string' ? m.body : '');
    const req = {
      bridge: device,
      method: m.method === 'POST' ? 'POST' : 'GET',
      url: path,
      headers: {},
      socket: { remoteAddress: 'bridge:' + device },
      async *[Symbol.asyncIterator]() {
        if (input.length) yield input;
      },
      on() {},
    };
    const chunks = [],
      headers = {};
    let status = 200;
    await new Promise((resolve) => {
      const res = {
        setHeader: (k, v) => (headers[k.toLowerCase()] = v),
        writeHead(code, h = {}) {
          status = code;
          for (const [k, v] of Object.entries(h)) headers[k.toLowerCase()] = v;
        },
        write: (c) => chunks.push(Buffer.from(c)),
        end(c) {
          if (c) chunks.push(Buffer.from(c));
          resolve();
        },
      };
      handle(req, res).catch((e) => {
        status = 500;
        chunks.push(Buffer.from(JSON.stringify(errorPayload(e))));
        resolve();
      });
    });
    const type = headers['content-type'] || 'application/json',
      data = Buffer.concat(chunks),
      text = /json|text/.test(type);
    return {
      status,
      contentType: type,
      ...(headers['content-disposition'] ? { disposition: headers['content-disposition'] } : {}),
      body: text ? data.toString() : data.toString('base64'),
      base64: !text,
    };
  }
  devices = createDevices({
    config,
    store,
    server,
    emit,
    onHello: (d, info) => {
      settings.sync(d);
      for (const b of info.backends) void sessions.refresh(d, b.id);
    },
    onChange: (d, m) => {
      if (!devices.peers.get(d)?.info.push?.includes('index')) sessions.schedule(d, m.backend);
    },
    onIndex: (...args) => sessions.push(...args),
    onBridge: bridge,
  });
  sessions = createSessions({ store, devices, emit, browsers });
  const quotas = createQuotas(devices, config);
  const timer = setInterval(() => {
    devices.heartbeat();
    for (const id of devices.peers.keys()) settings.sync(id);
    auth.cleanup();
    store.pruneJobs();
    for (const res of browsers) res.write(': heartbeat\n\n');
  }, 25000);
  timer.unref();
  return {
    server,
    store,
    devices,
    sessions,
    async close() {
      clearInterval(timer);
      sessions.close();
      for (const res of browsers) res.end();
      devices.close();
      await new Promise((r) => server.close(r));
      store.close();
    },
  };
}
