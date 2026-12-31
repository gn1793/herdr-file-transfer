import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {readKeys, editKey} from '../herdr/keys.mjs';
import {config, local, root, state, stat, read, data, restore, same, locked,
        Transaction, target, conflict} from './files.mjs';
import {executable, recognized, run, transfer, transferBusy, viewer, smokeViewer} from './payloads.mjs';

const version = JSON.parse(read(path.join(root, 'package.json')).bytes).version;
const features = new Map(['file-transfer','rich-viewer'].map(id => {
  const feature = JSON.parse(read(path.join(root,'features',id,'feature.json')).bytes);
  if (feature.id !== id || !/^[a-z0-9-]+$/.test(feature.runtime)) throw Error('Invalid feature');
  return [id, feature];
}));
const receipt = id => path.join(state, id + '.json');
const usage = `Herdr MyFunction ${version}

  ./hmf install file-transfer|rich-viewer|--all [--no-shortcut]
  ./hmf update file-transfer|rich-viewer|--all
  ./hmf remove file-transfer|rich-viewer|--all
  ./hmf rollback file-transfer|rich-viewer
  ./hmf keys list
  ./hmf keys set FEATURE prefix+v
  ./hmf doctor

Select one or more features by name. --dry-run previews the plan.
--no-reload skips server reload. Updates use the current checkout.`;

function record(feature) {
  const file = receipt(feature.id);
  const prior = read(file);
  if (!prior) return {file, prior, current:null, previous:null};
  const doc = JSON.parse(prior.bytes);
  if (doc.id !== feature.id || doc.format !== 1) throw conflict(file);
  return {file, prior, current:doc.current, previous:doc.previous};
}
function installedFiles(feature, current) {
  const files = new Map();
  for (const [rel, expected] of Object.entries(current?.files || {})) {
    const dest = target(feature, rel);
    const before = read(dest);
    if (!before || !same(before, expected)) throw conflict(dest);
    files.set(rel, before);
  }
  return files;
}
function snapshot(files, key, release) {
  return {
    version:release, key,
    files:Object.fromEntries([...files].map(([rel,{hash,mode}]) => [rel, {hash,mode}]))
  };
}
function binding(text, id) {
  return readKeys(text).find(b => b.feature === id)?.key || null;
}
function validateConfig(text, herdr) {
  if (!herdr) throw Error('Herdr is required to change popup keys.');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmf-check-'));
  try {
    const file = path.join(dir, 'config.toml');
    fs.writeFileSync(file, text, {flag:'wx', mode:0o600});
    run(herdr, ['config','check'], {env:{...process.env, HERDR_CONFIG_PATH:file}});
  } finally { fs.rmSync(dir, {recursive:true,force:true}); }
}

function doctor(text, herdr) {
  console.log('Herdr:', herdr ? 'found' : 'unavailable');
  if (herdr && text) validateConfig(text, herdr);
  for (const [id,feature] of features) {
    const {current} = record(feature);
    const entry = id === 'file-transfer' ? 'bin/hft' : 'share/' + feature.runtime + '/rich-viewer';
    const key = binding(text, id);
    if (!current) {
      console.log(id, stat(target(feature, entry)) ? 'existing standalone installation' : 'not managed',
        key || 'no shortcut');
      continue;
    }
    installedFiles(feature, current);
    if (current.key !== key) throw Error('Check shortcut for ' + id);
    if (id === 'rich-viewer') smokeViewer(path.join(local, 'share', feature.runtime));
    else run(target(feature, entry), ['--help']);
    console.log(id, current.version, key || 'no shortcut', 'OK');
  }
}

function planFeature(tx, feature, action, options, text, herdr) {
  const id = feature.id;
  const {file,prior,current,previous} = record(feature);
  const old = installedFiles(feature, current);
  const oldKey = binding(text, id);
  if (current && current.key !== oldKey) throw Error('Shortcut changed outside hmf: ' + id);
  if (!current && action === 'remove' && (prior || !stat(path.join(local, 'share', feature.runtime)))) return text;
  if (!current && !['install','rollback'].includes(action)) {
    if (options.all) return text;
    throw Error('Run ./hmf install ' + id + ' first to verify the existing files.');
  }
  let key = oldKey;
  if (action === 'rollback') {
    if (!previous) throw Error('No previous version of ' + id);
    key = previous.key;
  } else if (action === 'remove') key = null;
  else if (action === 'keys') key = options.key;
  else if (action === 'install' && !options.noShortcut && herdr) key ||= feature.key;
  if (id === 'file-transfer' && key && !oldKey && (process.env.SSH_CONNECTION || process.env.SSH_TTY))
    throw Error('Install the SSH picker locally or use --no-shortcut.');
  if (key || oldKey) {
    text = editKey(text, id, key || oldKey, key ? 'set' : 'remove', oldKey || undefined);
  }
  if (options.dryRun) {
    console.log('[dry-run]', action, id, key || 'no shortcut');
    return text;
  }

  let next = new Map();
  let release = version;
  if (action === 'rollback') {
    release = previous.version;
    for (const [rel, ref] of Object.entries(previous.files)) {
      next.set(rel, same(old.get(rel), ref) ? old.get(rel) : restore(ref));
    }
  } else if (action === 'keys') {
    next = new Map(old);
    release = current.version;
    if (id === 'file-transfer' && !next.has('bin/hft-ssh.command')) {
      if (!herdr) throw Error('Herdr is required to add the picker.');
      for (const [rel, payload] of transfer(feature, herdr, false)) {
        if (rel.startsWith('bin/hft-ssh.')) next.set(rel, payload);
      }
    }
  } else if (action !== 'remove') {
    if (id === 'rich-viewer') next = viewer(feature);
    else {
      const keepPicker = old.has('bin/hft-ssh.command') || Boolean(oldKey);
      next = transfer(feature, key ? herdr : null, keepPicker);
    }
  }

  // Adopt a legacy installation only where its exact shipped bytes or known
  // launcher can be verified. No directory-wide overwrites or removals.
  for (const [rel, after] of next) {
    if (old.has(rel)) continue;
    const dest = target(feature, rel);
    const existing = read(dest);
    if (!existing) continue;
    if (current || !recognized(id, rel, existing, after)) throw conflict(dest);
    old.set(rel, existing);
  }
  if (id === 'file-transfer' && ['update','install'].includes(action)) {
    for (const [rel, item] of next) {
      // Preserve modes of legacy installations when adopting recognized files.
      if (old.has(rel)) item.mode = old.get(rel).mode | (item.mode & 0o100);
    }
  }
  const initial = current || (old.size ? snapshot(old, oldKey, 'standalone') : null);
  const desired = action === 'remove' ? null : snapshot(next, key, release);
  if (current && JSON.stringify(current) === JSON.stringify(desired)) {
    console.log(id, 'already current');
    return text;
  }
  for (const rel of new Set([...next.keys(), ...old.keys()])) {
    tx.plan(target(feature, rel), old.get(rel) || null, next.get(rel) || null);
  }
  const receiptData = {format:1, id, current:desired, previous:initial};
  tx.plan(file, prior, data(JSON.stringify(receiptData,null,2) + '\n'));
  return text;
}

function apply(featuresToChange, action, options, herdr) {
  const original = read(config);
  let text = original?.bytes.toString() || '';
  if (original && !Buffer.from(text).equals(original.bytes)) throw Error('Herdr config must be UTF-8');
  const tx = new Transaction();
  for (const feature of featuresToChange) {
    text = planFeature(tx, feature, action, options, text, herdr);
  }
  const changed = text !== (original?.bytes.toString() || '');
  if (changed) {
    validateConfig(text, herdr);
    tx.plan(config, original, data(text, original?.mode));
  } else if (original) tx.plan(config, original, original);
  if (options.dryRun) return;
  if (featuresToChange.some(f => f.id === 'file-transfer') && transferBusy())
    throw Error('Transfer service became active. Retry when idle.');
  const count = tx.apply();
  console.log(count ? 'Applied ' + count + ' file changes.' : 'No changes.');
  if (changed && !options.noReload) {
    try { run(herdr, ['server', 'reload-config']); }
    catch { console.warn('Saved. Run herdr server reload-config when the server is available.'); }
  }
}

export function main(args) {
  if (Number(process.versions.node.split('.')[0]) < 22) throw Error('Node.js 22+ required.');
  process.umask(0o077);
  const action = args.shift();
  if (!action || ['-h','--help'].includes(action)) return console.log(usage);
  const options = {};
  const flags = {'--no-shortcut':'noShortcut','--no-reload':'noReload','--all':'all','--dry-run':'dryRun'};
  const names = [];
  for (const arg of args) {
    if (Object.hasOwn(flags, arg)) options[flags[arg]] = true;
    else names.push(arg);
  }
  const herdr = executable('herdr');
  if (action === 'doctor' && !args.length) return doctor(read(config)?.bytes.toString() || '', herdr);
  if (action === 'keys' && args.length === 1 && names[0] === 'list') {
    for (const {feature,key} of readKeys(read(config)?.bytes.toString() || ''))
      console.log(key, feature || '(other)');
    return;
  }
  if (action === 'keys') {
    if (names.length !== 3 || names.shift() !== 'set') throw Error(usage);
    options.key = names.pop();
    if (!/^prefix\+[a-z0-9]$/.test(options.key)) throw Error('Expected prefix+ and a letter or digit');
  } else if (!['install','update','remove','rollback'].includes(action)) throw Error(usage);
  if (options.noShortcut && action !== 'install') throw Error(usage);
  if (options.all && (names.length || action === 'rollback')) throw Error(usage);
  const ids = options.all ? [...features.keys()] : [...new Set(names)];
  if (!ids.length || ids.some(id => !features.has(id))) throw Error(usage);
  const chosen = ids.map(id => features.get(id)).filter(feature => {
    const id = feature.id;
    if (!feature.platforms.includes(process.platform)) throw Error('Unsupported platform: ' + process.platform);
    if (options.all && ['remove','update'].includes(action) && !record(feature).current) return false;
    if (id === 'file-transfer' && transferBusy()) {
      if (action === 'update' && options.all) {
        console.warn('file-transfer deferred until the transfer service exits.');
        return false;
      }
      throw Error('Transfer service is active. Retry when idle.');
    }
    return true;
  });
  if (!chosen.length) return console.log('No eligible features.');
  if (!herdr && !options.noShortcut && action === 'install')
    console.warn('Herdr not found. Installing without new shortcuts.');
  const work = () => apply(chosen, action, options, herdr);
  if (options.dryRun) return work();
  const locks = [path.join(state, '.lock')];
  if (chosen.some(f => f.id === 'file-transfer'))
    locks.push(path.join(local,'share','herdr-file-transfer-cli','.hft-mouse-install.lock'));
  return locked(locks, work);
}

export function cli(args) {
  try { main(args); }
  catch (err) { console.error(err.message); process.exitCode = 1; }
}
