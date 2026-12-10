import { spawn } from 'node:child_process';
import {
  readFileSync,
  writeFileSync,
  existsSync,
  unlinkSync,
  appendFileSync,
  statSync,
  renameSync,
  mkdirSync,
} from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataRoot, defaultAgentConfig } from './shared/paths.mjs';
const root = dirname(fileURLToPath(import.meta.url)),
  configPath = resolve(
    process.env.EVERYSESSION_AGENT_CONFIG || process.argv[2] || defaultAgentConfig,
  );
const config = JSON.parse(readFileSync(configPath, 'utf8'));
config.dataDir ||= join(dataRoot, 'connector');
mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
const pid = join(config.dataDir, 'supervisor.pid'),
  stop = join(config.dataDir, 'stop');
if (existsSync(pid)) {
  try {
    process.kill(Number(readFileSync(pid, 'utf8')), 0);
    console.error('EverySession connector supervisor already running');
    process.exit(1);
  } catch (e) {
    if (e.code !== 'ESRCH') throw e;
  }
  unlinkSync(pid);
}
writeFileSync(pid, String(process.pid));
if (existsSync(stop)) unlinkSync(stop);
let child,
  closing = false;
function log(data) {
  const f = join(config.dataDir, 'connector.log');
  if (existsSync(f) && statSync(f).size > 1000000) {
    if (existsSync(f + '.1')) unlinkSync(f + '.1');
    renameSync(f, f + '.1');
  }
  appendFileSync(f, data);
}
function launch() {
  if (closing) return;
  child = spawn(process.execPath, [join(root, 'agent.mjs'), configPath], {
    cwd: config.cwd || root,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', log);
  child.stderr.on('data', log);
  child.on('error', (e) => log(e.message + '\n'));
  child.on('exit', () => {
    child = null;
    if (closing) finish();
    else setTimeout(launch, 5000);
  });
}
function finish() {
  clearInterval(timer);
  if (existsSync(pid)) unlinkSync(pid);
  if (existsSync(stop)) unlinkSync(stop);
  process.exit(0);
}
function shutdown() {
  if (closing) return;
  closing = true;
  if (child) child.kill();
  else finish();
  setTimeout(finish, 10000).unref();
}
const timer = setInterval(() => {
  if (existsSync(stop)) shutdown();
}, 1000);
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
launch();
