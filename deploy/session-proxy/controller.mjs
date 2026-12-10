import { appError, errorPayload } from '../../shared/errors.mjs';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { defaultAgentConfig } from '../../shared/paths.mjs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  blockedRegions,
  configDir,
  direct,
  exitFor,
  inbound,
  migrateConfig,
  legacyConfigPath,
  outbound,
  probes,
  singConfig,
  traceRegion,
  transportConfig,
} from './profiles.mjs';

const execute = promisify(execFile);
const slug = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const validId = (id) => typeof id === 'string' && slug.test(id) && !(id in Object.prototype);
const portNumber = (port) => Number.isInteger(port) && port > 0 && port <= 65535;
const json = (path) => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));

function save(path, data) {
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    renameSync(temp, path);
  } finally {
    if (existsSync(temp)) unlinkSync(temp);
  }
}

function publicProxy(input) {
  if (!input || typeof input.name !== 'string' || !input.name.trim() || input.name.length > 80)
    throw appError('proxyNameInvalid');
  const { type, name, host, port, sshAlias } = input;
  if (type === 'direct') return { type, name };
  if (type === 'ssh') {
    if (!validId(sshAlias)) throw appError('proxySshAliasInvalid');
    return { type, name, sshAlias };
  }
  if (type !== 'http' && type !== 'socks5') throw appError('proxyTypeUnsupported');
  if (typeof host !== 'string' || !/^[A-Za-z0-9.:_-]{1,253}$/.test(host) || !portNumber(port))
    throw appError('proxyAddressInvalid');
  return { type, name, host, port };
}

function validate(config) {
  if (
    config.version !== 2 ||
    !config.proxies ||
    !Object.hasOwn(config.proxies, config.default) ||
    config.proxies.direct?.type !== 'direct'
  )
    throw appError('proxySetupRequired');
  for (const [id, proxy] of Object.entries(config.proxies)) {
    if (!validId(id) || id === 'inherit') throw appError('proxyIdInvalid');
    // Reject unknown fields so an inline password cannot be saved or returned by mistake.
    const sanitized = publicProxy(proxy);
    if (Object.keys(proxy).some((key) => !Object.hasOwn(sanitized, key)))
      throw appError('proxyFieldsInvalid');
  }
  const used = new Set();
  for (const [id, ports] of Object.entries(config.ports)) {
    if (
      !validId(id) ||
      !Object.hasOwn(probes, config.kinds[id]) ||
      !Object.hasOwn(config.bindings, id) ||
      (config.bindings[id] !== 'inherit' && !Object.hasOwn(config.proxies, config.bindings[id]))
    )
      throw appError('proxyBindingInvalid');
    for (const port of [ports.http, ports.socks]) {
      if (!portNumber(port) || used.has(port)) throw appError('proxyPortsInvalid');
      used.add(port);
    }
  }
  const regions = config.blocked_regions;
  if (
    regions !== undefined &&
    (!Array.isArray(regions) || regions.some((code) => !/^[A-Z]{2}$/.test(code)))
  )
    throw appError('proxyRegionCodeInvalid');
  if (
    config.noProxy !== undefined &&
    (!Array.isArray(config.noProxy) ||
      config.noProxy.some((item) => typeof item !== 'string' || !item || /[\s,]/.test(item)))
  )
    throw appError('proxyNoProxyInvalid');
  return config;
}

function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}
function acquire(path, message) {
  try {
    writeFileSync(path, String(process.pid), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    let owner;
    try {
      owner = Number(readFileSync(path, 'utf8'));
    } catch {}
    if (owner && !processAlive(owner)) throw appError('proxyStaleLock', { path });
    throw message;
  }
  return () => unlinkSync(path);
}

function childProcess(program, args, input) {
  const child = spawn(program, args, {
    stdio: [input ? 'pipe' : 'ignore', 'ignore', 'ignore'],
    windowsHide: true,
  });
  const runtime = { child, started: Date.now() };
  runtime.closed = new Promise((resolve) => {
    child.once('error', () => {});
    child.once('close', (code) => {
      runtime.done = true;
      resolve(code);
    });
  });
  if (input) {
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(input));
  }
  return runtime;
}
async function stop(runtime) {
  if (!runtime || runtime.done) return;
  runtime.child.kill();
  if (
    !(await Promise.race([runtime.closed.then(() => true), delay(1200, false, { ref: false })]))
  ) {
    runtime.child.kill('SIGKILL');
    await runtime.closed;
  }
}
const listening = (port) =>
  new Promise((resolve) => {
    const socket = createConnection(port, '127.0.0.1');
    socket.setTimeout(160);
    const finish = (ready) => {
      socket.destroy();
      resolve(ready);
    };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.once('timeout', () => finish(false));
  });
function reserve(port) {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const chosen = server.address().port;
      server.close(() => resolve(chosen));
    });
  });
}
async function temporaryPort() {
  const start = Number(process.env.EVERYSESSION_PROXY_TEST_PORT_START || 0);
  if (!start) return reserve(0);
  for (let port = start; port < start + 64; port++) {
    try {
      return await reserve(port);
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
    }
  }
  throw appError('proxyProbePortUnavailable');
}

export function createController({
  directory = configDir,
  legacyConfig = directory === configDir ? legacyConfigPath : null,
  binary = process.env.EVERYSESSION_SING_BOX || 'sing-box',
  ssh = 'ssh',
  sshConfig = process.env.EVERYSESSION_SSH_CONFIG,
  curl = 'curl',
} = {}) {
  const configPath = join(directory, 'proxy.json');
  const secretsPath = join(directory, 'secrets.json');
  const statePath = join(directory, 'routes.json');
  const lock = () => acquire(join(directory, 'change.lock'), appError('proxyChangeInProgress'));
  const available = () => existsSync(configPath);
  const read = () => validate(json(configPath));
  const secrets = () => (existsSync(secretsPath) ? json(secretsPath) : {});
  const sing = (action, config) =>
    childProcess(binary, [action, '-c', 'stdin', '--disable-color'], config);
  async function check(config) {
    const runtime = sing('check', config);
    const code = await Promise.race([runtime.closed, delay(6000, null, { ref: false })]);
    if (code === 0) return;
    await stop(runtime);
    throw appError('proxySingBoxCheckFailed');
  }
  const exitConfig = (proxy, auth, port) =>
    singConfig([inbound('socks', port, 'local')], [outbound(proxy, auth)]);
  const startExit = (proxy, auth, port) =>
    proxy.type === 'ssh'
      ? childProcess(ssh, [
          ...(sshConfig ? ['-F', sshConfig] : []),
          '-NT',
          '-D',
          '127.0.0.1:' + port,
          '-o',
          'BatchMode=yes',
          '-o',
          'ConnectTimeout=5',
          '-o',
          'ControlPath=none',
          '-o',
          'ExitOnForwardFailure=yes',
          '-o',
          'ServerAliveInterval=20',
          '-o',
          'ServerAliveCountMax=2',
          '--',
          proxy.sshAlias,
        ])
      : sing('run', exitConfig(proxy, auth, port));

  async function setup(entries, startPort) {
    if (
      !Array.isArray(entries) ||
      !entries.length ||
      entries.some(({ id }) => !validId(id)) ||
      new Set(entries.map(({ id }) => id)).size !== entries.length
    )
      throw appError('proxyBackendIdsInvalid');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const release = lock();
    try {
      if (!available() && legacyConfig && existsSync(legacyConfig)) {
        copyFileSync(legacyConfig, configPath, constants.COPYFILE_EXCL);
        chmodSync(configPath, 0o600);
      }
      const before = available() ? json(configPath) : null;
      const config = validate(migrateConfig(before, entries, startPort));
      if (!Object.keys(config.ports).length) throw appError('proxyNoBackends');
      const state = readState();
      if (state.pid && JSON.stringify(before?.ports) !== JSON.stringify(config.ports))
        throw appError('proxyStopBeforePortChange');
      if (before && before.version !== 2 && !existsSync(configPath + '.v1')) {
        copyFileSync(configPath, configPath + '.v1', constants.COPYFILE_EXCL);
        chmodSync(configPath + '.v1', 0o600);
      }
      await check(transportConfig(config));
      if (existsSync(secretsPath)) chmodSync(secretsPath, 0o600);
      if (JSON.stringify(before) !== JSON.stringify(config)) save(configPath, config);
      return status(config);
    } finally {
      release();
    }
  }

  function readState() {
    try {
      const state = json(statePath);
      if (processAlive(state.pid)) return state;
    } catch {}
    return { routes: {} };
  }
  function routeKey(config, id) {
    const proxyId = exitFor(config, id);
    const { name, ...transport } = config.proxies[proxyId];
    return JSON.stringify([proxyId, transport, config.secretRefs?.[proxyId]]);
  }
  function status(config = read()) {
    const { routes } = readState();
    return {
      version: 2,
      default: config.default,
      proxies: Object.fromEntries(
        Object.entries(config.proxies).map(([id, proxy]) => [
          id,
          { ...publicProxy(proxy), hasSecret: !!config.secretRefs?.[id] },
        ]),
      ),
      bindings: config.bindings,
      ports: config.ports,
      routes: Object.fromEntries(
        Object.keys(config.ports).map((id) => [
          id,
          {
            active: exitFor(config, id),
            ready: routes[id]?.key === routeKey(config, id) && !!routes[id]?.ready,
          },
        ]),
      ),
    };
  }

  async function serve() {
    const initial = read();
    const release = acquire(join(directory, 'serve.lock'), appError('proxyAlreadyRunning'));
    let http,
      previous,
      closing = false;
    const routes = new Map();
    const shutdown = () => {
      closing = true;
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    try {
      await check(transportConfig(initial));
      while (!closing) {
        const config = read();
        const credentials = secrets();
        if (!http || (http.done && Date.now() - http.started > 2000))
          http = sing('run', transportConfig(initial));
        for (const [id, { socks }] of Object.entries(initial.ports)) {
          const key = routeKey(config, id);
          const current = routes.get(id);
          if (current?.key === key && (!current.done || Date.now() - current.started < 2000))
            continue;
          await stop(current);
          const selected = exitFor(config, id);
          const auth = credentials[config.secretRefs?.[selected]];
          const runtime = startExit(config.proxies[selected], auth, socks);
          routes.set(id, Object.assign(runtime, { key }));
        }
        const state = {
          pid: process.pid,
          routes: Object.fromEntries(
            await Promise.all(
              [...routes].map(async ([id, runtime]) => [
                id,
                {
                  key: runtime.key,
                  ready:
                    !http.done &&
                    !runtime.done &&
                    (await listening(initial.ports[id].http)) &&
                    (await listening(initial.ports[id].socks)),
                },
              ]),
            ),
          ),
        };
        const serialized = JSON.stringify(state);
        if (serialized !== previous) {
          save(statePath, state);
          previous = serialized;
        }
        await delay(350);
      }
    } finally {
      await Promise.all([stop(http), ...[...routes.values()].map(stop)]);
      if (existsSync(statePath) && json(statePath).pid === process.pid) unlinkSync(statePath);
      release();
      process.off('SIGINT', shutdown);
      process.off('SIGTERM', shutdown);
    }
  }

  async function fetchThrough(proxy, url) {
    try {
      const { stdout } = await execute(
        curl,
        [
          '--disable',
          '--proxy',
          proxy,
          '--noproxy',
          '',
          '--connect-timeout',
          '4',
          '--max-time',
          '8',
          '--silent',
          '--max-filesize',
          '65536',
          '--write-out',
          '\n%{http_code} %{time_starttransfer}',
          url,
        ],
        { timeout: 9000, windowsHide: true, maxBuffer: 70000 },
      );
      const end = stdout.lastIndexOf('\n');
      const [code, seconds] = stdout
        .slice(end + 1)
        .trim()
        .split(/\s+/);
      return {
        status: Number(code),
        ms: Math.round(Number(seconds) * 1000),
        body: stdout.slice(0, end),
      };
    } catch {
      throw appError('proxyProbeFailed');
    }
  }

  async function checkRoute(kind, config, url, proxy) {
    const { trace, reach } = config.probes?.[kind] || probes[kind];
    const response = await fetchThrough(url, trace);
    if (response.status !== 200)
      throw appError('probeHttpStatus', { kind, status: response.status });
    const region = traceRegion(response.body);
    if (!region) throw appError('probeRegionUnknown', { kind });
    if (proxy.type !== 'direct' && (config.blocked_regions || blockedRegions).includes(region))
      throw appError('proxyRegionBlocked', { kind, region });
    if (reach) await fetchThrough(url, reach);
    return { backend: kind, region, ms: response.ms };
  }

  async function probe(proxy, auth, config, affected) {
    const port = await temporaryPort();
    const checkedProxy = proxy.type === 'ssh' ? direct : proxy;
    await check(exitConfig(checkedProxy, auth, port));
    const start = Date.now();
    const runtime = startExit(proxy, auth, port);
    try {
      while (runtime.done || !(await listening(port))) {
        if (runtime.done || Date.now() - start > 6500) throw appError('proxyProbeNotReady');
        await delay(120);
      }
      const kinds = [
        ...new Set(
          (affected.length ? affected : Object.keys(config.kinds)).map((id) => config.kinds[id]),
        ),
      ];
      return await Promise.all(
        kinds.map((kind) => checkRoute(kind, config, 'socks5h://127.0.0.1:' + port, proxy)),
      );
    } finally {
      await stop(runtime);
    }
  }

  async function waitFor(config, affected) {
    const deadline = Date.now() + 8500;
    while (Date.now() < deadline) {
      const snapshot = status(config);
      if (affected.every((id) => snapshot.routes[id].ready)) return;
      await delay(200);
    }
    throw appError('proxyRouteNotReady');
  }

  function prune(config, credentials) {
    const refs = new Set(Object.values(config.secretRefs || {}));
    const current = Object.fromEntries(Object.entries(credentials).filter(([id]) => refs.has(id)));
    if (existsSync(secretsPath) || Object.keys(current).length) save(secretsPath, current);
  }

  async function request(action, args = {}, activeCount = async () => 0) {
    if (action === 'status') return status();
    const release = lock();
    try {
      const before = read();
      const next = structuredClone(before);
      const credentials = secrets();
      const { id, backend, confirmed } = args;
      const existing = validId(id) && Object.hasOwn(next.proxies, id);
      const affectedBy = (config, selection) =>
        Object.keys(config.ports).filter((key) => exitFor(config, key) === selection);
      if (action === 'test') {
        if (!existing) throw appError('proxyTestRequiresSelection');
        return {
          results: await probe(
            next.proxies[id],
            credentials[next.secretRefs?.[id]],
            next,
            affectedBy(next, id),
          ),
        };
      }
      if (action === 'delete') {
        if (!existing) throw appError('proxyUnknown');
        const users = [
          ...(next.default === id ? ['default'] : []),
          ...Object.keys(next.bindings).filter((key) => next.bindings[key] === id),
        ];
        if (users.length) throw appError('proxyInUse', { users: users.join(', ') });
        if (id === 'direct') throw appError('proxyCannotDeleteDirect');
        delete next.proxies[id];
        delete next.secretRefs?.[id];
      } else if (action === 'add' || action === 'edit') {
        if (!validId(id) || id === 'direct' || id === 'inherit' || existing !== (action === 'edit'))
          throw appError('proxyIdConflict');
        next.proxies[id] = publicProxy(args.proxy);
        const auth = args.auth;
        if (auth !== undefined) {
          if (
            !['http', 'socks5'].includes(next.proxies[id].type) ||
            typeof auth.username !== 'string' ||
            typeof auth.password !== 'string' ||
            !auth.username ||
            !auth.password ||
            /[\x00-\x1f]/.test(auth.username) ||
            (next.proxies[id].type === 'http' && auth.username.includes(':'))
          )
            throw appError('proxyAuthRequired');
          const ref = randomUUID();
          credentials[ref] = { username: auth.username, password: auth.password };
          (next.secretRefs ??= {})[id] = ref;
        } else if (args.clearSecret || !['http', 'socks5'].includes(next.proxies[id].type)) {
          delete next.secretRefs?.[id];
        }
      } else if (action === 'use') {
        if (backend != null && !Object.hasOwn(next.ports, backend))
          throw appError('backendUnknown');
        if (!existing && !(backend != null && id === 'inherit'))
          throw appError('proxySelectDeviceRoute');
        if (backend == null) next.default = id;
        else next.bindings[backend] = id;
      } else {
        throw appError('proxyActionUnknown');
      }

      const affected = Object.keys(next.ports).filter(
        (key) => routeKey(before, key) !== routeKey(next, key),
      );
      if (action === 'add' || action === 'edit')
        await probe(
          next.proxies[id],
          credentials[next.secretRefs?.[id]],
          next,
          affectedBy(next, id),
        );
      if (affected.length && confirmed !== true) {
        const running = await activeCount(affected);
        if (running) return { confirmationRequired: true, running };
      }

      // Retain both sets of credentials until the config and its live routes
      // have switched successfully. The config points to one complete version.
      if (args.auth !== undefined) save(secretsPath, credentials);
      let committed = false;
      try {
        save(configPath, next);
        committed = true;
        if (affected.length) {
          await waitFor(next, affected);
          await Promise.all(
            affected.map((key) => {
              const proxy = next.proxies[exitFor(next, key)];
              if (proxy.type === 'direct') return;
              return checkRoute(
                next.kinds[key],
                next,
                'http://127.0.0.1:' + next.ports[key].http,
                proxy,
              );
            }),
          );
        }
      } catch (error) {
        if (committed) save(configPath, before);
        prune(before, credentials);
        if (committed) {
          try {
            await waitFor(before, affected);
          } catch {
            throw appError('proxySwitchRestoreCheck');
          }
          throw appError('proxySwitchRolledBack', { detail: errorPayload(error) });
        }
        throw error;
      }
      prune(next, credentials);
      return status(next);
    } finally {
      release();
    }
  }

  return { available, read, setup, serve, request };
}

async function main() {
  const control = createController();
  const [action = 'status', arg, backend] = process.argv.slice(2);
  if (action === 'serve') return control.serve();
  const value =
    action === 'setup'
      ? await control.setup(
          json(arg || process.env.EVERYSESSION_AGENT_CONFIG || defaultAgentConfig).backends,
          Number(process.env.EVERYSESSION_PROXY_PORT_START || 18118),
        )
      : await control.request(action, { id: arg, backend });
  console.log(JSON.stringify(value, null, 2));
}
if (
  import.meta.main ??
  (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
)
  await main().catch((error) => {
    console.error('EverySession proxy:', error.message);
    process.exitCode = 1;
  });
