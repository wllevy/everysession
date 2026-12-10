import { spawn, spawnSync } from 'node:child_process';

const [script, ...args] = process.argv.slice(2);
const launcher = process.ppid;
let child,
  retry,
  stopping = false;

function launch() {
  child = spawn(process.execPath, [script, ...args], { stdio: 'inherit', windowsHide: true });
  child.on('error', (error) => console.error('EverySession task supervisor:', error.message));
  child.once('close', () => {
    child = null;
    // Headless conhost can exit successfully even if its child failed.
    if (!stopping) retry = setTimeout(launch, 5000);
  });
}

function shutdown() {
  stopping = true;
  clearInterval(watch);
  clearTimeout(retry);
  if (child?.pid) {
    // Task Scheduler can stop the launcher while leaving its children running.
    spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 8000,
    });
  }
}

const watch = setInterval(() => {
  try {
    process.kill(launcher, 0);
  } catch (error) {
    if (error.code === 'ESRCH') shutdown();
  }
}, 500);
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
launch();
