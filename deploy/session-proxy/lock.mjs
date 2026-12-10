import { execFileSync } from 'node:child_process';
import { readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function legacyLockIsLive(pid, writtenAt) {
  if (!processAlive(pid)) return false;
  const options = { encoding: 'utf8', windowsHide: true, timeout: 4000 };
  try {
    if (process.platform === 'win32') {
      const started = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$p = Get-Process -Id ${pid} -ErrorAction Stop; ([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds()`,
        ],
        options,
      ).trim();
      if (/^\d+$/.test(started)) return Number(started) <= writtenAt;
    } else {
      const output = execFileSync('ps', ['-p', String(pid), '-o', 'stat=', '-o', 'lstart='], {
        ...options,
        env: { ...process.env, LC_ALL: 'C' },
      }).trim();
      const space = output.indexOf(' ');
      if (space > 0) {
        if (output.startsWith('Z')) return false;
        const started = Date.parse(output.slice(space + 1).trim());
        if (Number.isFinite(started)) return started <= writtenAt;
      }
    }
  } catch {}
  return processAlive(pid);
}

export function acquire(path, busy) {
  // The transaction holds an OS file lock until release or process exit,
  // including forced exits. It also serializes recovery by concurrent starters.
  const guard = new DatabaseSync(path + '.sqlite', { timeout: 0 });
  try {
    try {
      guard.exec('BEGIN IMMEDIATE');
    } catch (error) {
      if (error.errcode === 5) throw busy; // SQLITE_BUSY
      throw error;
    }

    let recovered = false;
    try {
      const modified = statSync(path).mtimeMs;
      const marker = readFileSync(path, 'utf8').trim();
      // Releases before this lock wrote only a PID. Honor a controller still
      // running that version, but reject a newer process reusing its PID.
      if (/^\d+$/.test(marker) && legacyLockIsLive(Number(marker), modified)) throw busy;
      unlinkSync(path);
      recovered = true;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }

    try {
      writeFileSync(path, JSON.stringify({ pid: process.pid }), { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (error.code === 'EEXIST') throw busy;
      throw error;
    }
    if (recovered) console.warn('EverySession proxy: recovered stale lock at ' + path);
  } catch (error) {
    guard.close();
    throw error;
  }

  return () => {
    try {
      unlinkSync(path);
    } finally {
      guard.close();
    }
  };
}
