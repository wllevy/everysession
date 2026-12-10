import { copyFile, lstat, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { randomUUID } from 'node:crypto';

export const trashRetention = 7 * 86400000;

export class SessionControls {
  constructor(directory, backend) {
    this.file =
      directory && join(directory, 'session-controls-' + encodeURIComponent(backend) + '.json');
    this.records = new Map(
      this.file && existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) : [],
    );
  }
  get(id) {
    return this.records.get(id) || {};
  }
  update(id, patch) {
    const records = new Map(this.records);
    records.set(id, { ...this.get(id), ...patch });
    if (this.file) {
      writeFileSync(this.file + '.tmp', JSON.stringify([...records]), { mode: 0o600 });
      renameSync(this.file + '.tmp', this.file);
    }
    this.records = records;
    return records.get(id);
  }
}

async function move(source, destination) {
  try {
    await rename(source, destination);
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    await copyFile(source, destination);
    await rm(source);
  }
}

export async function trashSession(directory, backend, id, { files = [], state }, remove) {
  const trash = join(directory, 'trash', Date.now() + '-' + randomUUID());
  await mkdir(trash, { recursive: true, mode: 0o700 });
  const moved = [];
  try {
    const saved = files.map((file, i) => ({
      ...file,
      name: i + '-' + basename(file.path),
    }));
    await writeFile(
      join(trash, 'session.json'),
      JSON.stringify({ backend, id, state, files: saved }),
      {
        mode: 0o600,
      },
    );
    for (const file of saved) {
      const info = await lstat(file.path).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (!info?.isFile()) continue;
      const dest = join(trash, file.name);
      if (file.copy) await copyFile(file.path, dest);
      else {
        await move(file.path, dest);
        moved.push([file.path, dest]);
      }
    }
    await remove();
  } catch (error) {
    // A native request with unknown outcome can still have removed its source.
    if (error.outcome === 'uncertain' || error.uncertain) throw error;
    for (const [source, dest] of moved.reverse()) await move(dest, source);
    await rm(trash, { recursive: true, force: true });
    throw error;
  }
}

export async function pruneTrash(directory, now = Date.now(), days = 7) {
  const path = join(directory, 'trash');
  const files = await readdir(path, { withFileTypes: true }).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  await Promise.all(
    files
      .filter((entry) => {
        const created = /^(\d{13})-[\da-f-]{36}$/.exec(entry.name);
        return (
          entry.isDirectory() && created && now - Number(created[1]) >= (trashRetention / 7) * days
        );
      })
      .map((entry) => rm(join(path, entry.name), { recursive: true, force: true })),
  );
}
