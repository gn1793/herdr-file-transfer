import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {read, root, local, home, data, stat, conflict} from './files.mjs';

const legacy = JSON.parse(read(path.join(root, 'lib/install/legacy.json')).bytes);
const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
const bin = path.join(local, 'bin');
export function executable(name) {
  for (const dir of [...(process.env.PATH || '').split(':'), bin, '/opt/homebrew/bin', '/usr/local/bin']) {
    if (!path.isAbsolute(dir)) continue;
    const f = path.join(dir, name);
    try {
      fs.accessSync(f, fs.constants.X_OK);
      if (fs.statSync(f).isFile()) return f;
    } catch {}
  }
  return null;
}
export function run(cmd, args, options = {}) {
  const r = spawnSync(cmd, args, {timeout: 15000, encoding: 'utf8', ...options});
  if (r.status !== 0)
    throw Error('Failed: ' + path.basename(cmd) + ' ' + args[0] + '\n' +
      String(r.error?.message || r.stderr || r.stdout || r.signal).trim().slice(-1200));
  return r.stdout;
}
export function transferBusy() {
  const dir = process.env.HFT_STATE_DIR || path.join(home, '.local/state/herdr-file-transfer-cli');
  if (!path.isAbsolute(dir)) throw Error('HFT_STATE_DIR must be absolute.');
  const lock = path.join(dir, 'file-transfer-daemon.json');
  if (stat(lock + '.starting')) return true;
  const file = read(lock);
  if (!file) return false;
  const {pid} = JSON.parse(file.bytes);
  if (!Number.isSafeInteger(pid) || pid < 2) throw conflict(lock);
  try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; }
}

const main = path.join(local, 'share/herdr-file-transfer-cli/cli/hft.mjs');
const picker = path.join(bin, 'hft-ssh.mjs');
const head = '#!/bin/sh\nexec ';
const sshHead = '#!/bin/sh\n# HFT SSH picker for Herdr\nexec ';
const cliTail = ' ' + quote(main) + ' "$@"\n';
const sshMiddle = ' ' + quote(picker) + ' --open ';

function quotedAbsolute(s) {
  if (!s.startsWith("'/") || !s.endsWith("'") || /[\r\n\0]/.test(s)) return false;
  return quote(s.slice(1,-1).replaceAll("'\\''", "'")) === s;
}
export function recognized(id, rel, before, after) {
  if (!before) return true;
  const name = rel === 'bin/hft-ssh.mjs' ? 'cli/ssh-picker.mjs' : rel.split('/').slice(2).join('/');
  if (before.hash === after?.hash || legacy[id]?.[name]?.includes(before.hash)) return true;
  if (id !== 'file-transfer') return false;
  const s = before.bytes.toString();
  if (rel === 'bin/hft' && s.startsWith(head) && s.endsWith(cliTail))
    return quotedAbsolute(s.slice(head.length, -cliTail.length));
  if (rel === 'bin/hft-ssh.command' && s.startsWith(sshHead) && s.endsWith('\n')) {
    const pieces = s.slice(sshHead.length, -1).split(sshMiddle);
    return pieces.length === 2 && pieces.every(quotedAbsolute);
  }
  return false;
}

export function transfer(feature, herdr, keepPicker) {
  const files = new Map();
  const base = 'share/' + feature.runtime + '/';
  function add(name, destination, mode = 0o600) {
    const src = read(path.join(root, name));
    if (!src?.bytes.length) throw Error('Missing source ' + name);
    if (/\.m?js$/.test(name)) run(process.execPath, ['--check', name], {cwd:root});
    files.set(destination, data(src.bytes, mode));
  }
  for (const name of feature.files) add(name, base + name);
  for (const name of ['herdr-io.node', 'herdr-pump.node']) {
    const rel = 'mods/file-transfer/bin/' + name;
    if (stat(path.join(root, rel))) add(rel, base + rel);
  }
  files.set('bin/hft', data(head + quote(process.execPath) + cliTail, 0o700));
  if (herdr || keepPicker) {
    add(feature.shortcut, 'bin/hft-ssh.mjs', 0o700);
    const old = read(path.join(bin, 'hft-ssh.command'));
    if (!herdr && !old) throw Error('Missing existing SSH picker');
    files.set('bin/hft-ssh.command', herdr ?
      data(sshHead + quote(process.execPath) + sshMiddle + quote(herdr) + '\n', 0o700) : old);
  }
  return files;
}

const check = String.raw`
import json, sys
if sys.version_info < (3, 9):
    raise RuntimeError('Use Python 3.9 or later')
from graphics import Renderer, MODULES
r = Renderer()
try:
    png = r.formula(r'\frac{1}{2}+\text{평균}', 80, 16, 17, 34, 1)[2]
    if not png.startswith(b'\x89PNG\r\n\x1a\n'):
        raise RuntimeError('Formula test failed')
finally:
    r.close()
print(json.dumps(MODULES))
`;
export function smokeViewer(cwd) {
  const env = {...process.env};
  delete env.HRV_MATHJAX;
  if (stat(path.join(cwd, 'hrv-rust')))
    run(path.join(cwd, 'hrv-rust'), ['--version'], {cwd, env});
  return JSON.parse(run('python3', ['-E','-s','-B','-c', check], {cwd, env}));
}

export function viewer(feature) {
  const source = path.join(root, 'features', feature.id);
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hmf-viewer-'));
  try {
    for (const f of [...feature.files,'build.sh','engine.c','image.c','package.json','package-lock.json']) {
      const src = read(path.join(source, f));
      if (!src?.bytes.length) throw Error('Missing source ' + f);
      fs.writeFileSync(path.join(cwd, f), src.bytes, {mode:0o600, flag:'wx'});
    }
    run('npm', ['ci','--omit=dev','--ignore-scripts','--no-audit','--no-fund'], {cwd, timeout:120000});
    const cargo = executable('cargo');
    if (!cargo) throw Error('Install stable Rust (rustc and cargo) to build Rich Viewer.');
    const target = path.join(cwd, 'target');
    run(cargo, ['build', '--locked', '--release', '--manifest-path',
      path.join(source, 'rust', 'Cargo.toml'), '--target-dir', target],
      {cwd: source, timeout: 600000});
    fs.copyFileSync(path.join(target, 'release', 'hrv'), path.join(cwd, 'hrv-rust'));
    const names = [...feature.files,'hrv-rust'];
    if (process.platform === 'darwin') {
      run('/bin/sh', ['build.sh'], {cwd, timeout:90000});
      names.push(...feature.mac);
    }
    // Install only the MathJax modules the local worker loads and their license.
    const modules = smokeViewer(cwd);
    names.push('node_modules/mathjax/LICENSE', 'node_modules/mathjax/package.json',
      ...modules.map(n => 'node_modules/mathjax/es5/' + n + '.js'));
    const files = new Map();
    const base = 'share/' + feature.runtime + '/';
    for (const name of names) {
      const mode = name === 'rich-viewer' || name === 'hrv-rust' || feature.mac.includes(name) ? 0o700 : 0o600;
      files.set(base + name, data(read(path.join(cwd, name)).bytes, mode));
    }
    files.set(base + '.owner', data(''));
    return files;
  } finally { fs.rmSync(cwd, {recursive:true, force:true}); }
}
