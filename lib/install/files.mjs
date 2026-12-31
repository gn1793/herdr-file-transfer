// Private per-user receipts, content backups and compare-before-replace writes.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';

export const root = fileURLToPath(new URL('../../', import.meta.url));
export const home = os.homedir();
export const local = path.join(home, '.local');
export const state = path.join(local, 'share', 'herdr-myfunction');
export const config = path.resolve(process.env.HERDR_CONFIG_PATH ||
  path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'herdr', 'config.toml'));
export const stat = file => fs.lstatSync(file, {throwIfNoEntry: false});
export const conflict = file => Error('Unrecognized or changed file preserved: ' + file);
export const sha = data => createHash('sha256').update(data).digest('hex');
export function data(bytes, mode = 0o600) {
  if (!Buffer.isBuffer(bytes)) bytes = Buffer.from(bytes);
  return {bytes, hash: sha(bytes), mode};
}
export function read(file) {
  const s = stat(file);
  if (!s) return null;
  if (!s.isFile() || s.nlink !== 1 || s.uid !== process.getuid() || s.size > 8 * 1024 * 1024)
    throw conflict(file);
  return data(fs.readFileSync(file, {flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW}), s.mode & 0o777);
}
export const same = (a, b) => a?.hash === b?.hash && a?.mode === b?.mode;

export function directory(dir) {
  const s = stat(dir);
  if (s?.isDirectory()) return;
  if (s) throw conflict(dir);
  directory(path.dirname(dir));
  fs.mkdirSync(dir, {mode: 0o700});
}

// Only allow files within this feature's runtime and its named entry points.
export function target(feature, relative) {
  const parts = relative.split('/');
  if (parts.some(p => !p || p === '.' || p === '..' || !/^[a-z0-9._-]+$/i.test(p)))
    throw Error('Invalid receipt path');
  const allowed = relative.startsWith('share/' + feature.runtime + '/') ||
    (feature.id === 'file-transfer' && ['bin/hft','bin/hft-ssh.mjs','bin/hft-ssh.command'].includes(relative));
  if (!allowed) throw Error('Out-of-scope receipt path');
  let parent = local;
  for (const part of parts.slice(0, -1)) {
    parent = path.join(parent, part);
    const s = stat(parent);
    if (s && (!s.isDirectory() || s.uid !== process.getuid())) throw conflict(parent);
  }
  return path.join(local, relative);
}

function verify(file, expected) {
  if (!same(read(file), expected)) throw conflict(file);
}
function write(file, before, after) {
  if (!after) {
    verify(file, before);
    fs.unlinkSync(file);
    return;
  }
  directory(path.dirname(file));
  const dir = fs.mkdtempSync(path.join(path.dirname(file), '.hmf-'));
  const tmp = path.join(dir, 'stage');
  try {
    fs.writeFileSync(tmp, after.bytes, {flag: 'wx', mode: 0o600, flush: true});
    fs.chmodSync(tmp, after.mode);
    verify(file, before);
    if (before) fs.renameSync(tmp, file);
    else fs.linkSync(tmp, file);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
}

function backupPath(hash) {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw Error('Invalid backup reference');
  return path.join(state, 'backups', hash);
}
export function restore({hash, mode}) {
  const saved = read(backupPath(hash));
  if (!saved || saved.hash !== hash || !Number.isInteger(mode) || (mode & ~0o777))
    throw Error('Missing or damaged local backup');
  return data(saved.bytes, mode);
}

export class Transaction {
  pending = new Map();
  plan(file, before, after) {
    if (this.pending.has(file)) throw Error('Conflicting changes to ' + file);
    this.pending.set(file, {file, before, after});
  }
  apply() {
    const done = [];
    directory(path.join(state, 'backups'));
    for (const {file, before, after} of this.pending.values()) {
      verify(file, before);
      if (!before || same(before, after)) continue;
      const backup = backupPath(before.hash);
      const saved = read(backup);
      if (!saved) write(backup, null, data(before.bytes));
      else if (saved.hash !== before.hash) throw conflict(backup);
    }
    try {
      for (const change of this.pending.values()) {
        const {file, before, after} = change;
        if (same(before, after)) continue;
        write(file, before, after);
        done.push(change);
      }
      for (const {file, after} of this.pending.values()) verify(file, after);
    } catch (error) {
      const failed = [];
      for (const {file, before, after} of done.reverse()) {
        try { write(file, after, before); } catch { failed.push(file); }
      }
      if (failed.length) throw Error(error.message + '\nReview changed files: ' + failed.join(', '));
      throw error;
    }
    return done.length;
  }
}

// The old HFT installer also takes this lock before replacing its files.
export function locked(dirs, run) {
  const held = [];
  try {
    for (const dir of dirs) {
      directory(path.dirname(dir));
      if (stat(dir)) throw Error('Installation lock present: ' + dir);
      fs.mkdirSync(dir, {mode: 0o700});
      held.push(dir);
    }
    return run();
  } finally {
    for (const dir of held.reverse()) fs.rmdirSync(dir);
  }
}
