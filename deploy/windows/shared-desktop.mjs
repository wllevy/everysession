// Launch inside the installed Windows package. The desktop speaks WebSocket,
// while the daemon uses a Windows AF_UNIX socket accessible via Codex's proxy.
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import { proxyEnvironment } from '../session-proxy/profiles.mjs';

const [desktop, base, profile] = process.argv.slice(2);
const cli = join(
  process.env.CODEX_HOME || join(homedir(), '.codex'),
  'packages',
  'app-server-daemon',
  'current',
  'bin',
  'codex.exe',
);
const log = (event) =>
  appendFileSync(
    join(profile || base, 'desktop-launch.log'),
    new Date().toISOString() + ' ' + event + '\n',
  );
const server = createServer((_, res) => res.writeHead(404).end());
const route = '/' + randomBytes(32).toString('hex');
const peers = new Set();
server.on('upgrade', (req, socket, head) => {
  const key = req.headers['sec-websocket-key'];
  if (
    req.url !== route ||
    req.method !== 'GET' ||
    req.headers.origin !== undefined ||
    req.headers.upgrade?.toLowerCase() !== 'websocket' ||
    !/^[A-Za-z0-9+/]{22}==$/.test(key)
  )
    return socket.destroy();
  const child = spawn(cli, ['app-server', 'proxy'], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  peers.add(socket);
  const close = () => {
    if (!peers.delete(socket)) return;
    socket.destroy();
    child.kill();
  };
  for (const stream of [child, child.stdin, child.stdout, socket]) stream.once('error', close);
  child.once('exit', close);
  socket.once('close', close);
  // Pass only the WebSocket handshake. The per-launch URL stays local.
  child.stdin.write(
    'GET /rpc HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ' +
      key +
      '\r\n\r\n',
  );
  if (head.length) child.stdin.write(head);
  child.stdout.once('data', (b) =>
    log(b.toString('ascii', 0, 12).includes('101') ? 'daemon connected' : 'handshake failed'),
  );
  socket.pipe(child.stdin);
  child.stdout.pipe(socket);
});
try {
  const env = { ...process.env };
  const config = JSON.parse(readFileSync(join(base, 'agent.json')));
  const backend = config.backends.find((b) => b.id === 'codex');
  if (!backend || (backend.transport ?? 'daemon') !== 'daemon' || backend.socketPath)
    throw Error('Expected default daemon transport');
  if (config.url) {
    try {
      const proxy = JSON.parse(readFileSync(join(base, 'proxy', 'proxy.json')));
      Object.assign(env, proxyEnvironment(proxy, 'codex', config.url));
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }
  const daemon = (cmd) =>
    execFileSync(cli, ['app-server', 'daemon', cmd], {
      env,
      windowsHide: true,
      timeout: 20000,
      encoding: 'utf8',
    });
  if (JSON.parse(daemon('version')).status !== 'running') daemon('start');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  env.CODEX_APP_SERVER_WS_URL = 'ws://127.0.0.1:' + server.address().port + route;
  env.CODEX_APP_SERVER_USE_LOCAL_DAEMON = '1';
  delete env.CODEX_APP_SERVER_FORCE_CLI;
  if (profile) env.CODEX_ELECTRON_USER_DATA_PATH = resolve(profile);
  const app = spawn(desktop, profile ? ['--user-data-dir=' + resolve(profile)] : [], {
    env,
    stdio: 'ignore',
    cwd: homedir(),
  });
  log('started ' + app.pid);
  const [code] = await once(app, 'exit');
  log('exit ' + code);
} catch (e) {
  log('launch error ' + (e.code || e.name));
  spawn(
    'powershell.exe',
    [
      '-NoProfile',
      '-WindowStyle',
      'Hidden',
      '-Command',
      "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.MessageBox]::Show('Could not start shared Codex. Check desktop-launch.log in the EverySession directory.', 'EverySession')",
    ],
    { windowsHide: true, stdio: 'ignore' },
  );
  process.exitCode = 1;
} finally {
  server.close();
  for (const socket of peers) socket.destroy();
}
