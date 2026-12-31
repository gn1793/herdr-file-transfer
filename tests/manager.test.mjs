import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {root} from '../lib/install/files.mjs';

function sandbox(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hmf-test-'));
  t.after(() => fs.rmSync(home, {recursive:true, force:true}));
  const bin = path.join(home, '.local/bin');
  const config = path.join(home, '.config/herdr/config.toml');
  const env = {HOME:home, PATH:bin + path.delimiter + process.env.PATH, HERDR_CONFIG_PATH:config};
  fs.mkdirSync(bin, {recursive:true});
  fs.mkdirSync(path.dirname(config), {recursive:true});
  fs.writeFileSync(path.join(bin,'herdr'), '#!/bin/sh\n' +
    'case "$*" in\n' +
    '  "config check") test -f "$HERDR_CONFIG_PATH" && test -z "$REJECT_CONFIG" ;;\n' +
    '  "server reload-config") echo reload >> "$HOME/reloads" ;;\n' +
    '  *) exit 22;;\nesac\n', {mode:0o700});
  function run(args, fail=false, entry='hmf') {
    const r = spawnSync(process.execPath, [path.join(root,entry), ...args], {env, cwd:home, encoding:'utf8'});
    assert.equal(r.status, fail ? 1 : 0, r.stderr + r.stdout);
    return r.stdout + r.stderr;
  }
  return {home,bin,config,env,run, text:() => fs.readFileSync(config,'utf8')};
}

test('legacy CLI stays standalone, then adds a picker and preserves custom binding', t => {
  const {home,bin,config,run,text} = sandbox(t);
  run(['--no-shortcut'],false,'install.mjs');
  assert.ok(fs.existsSync(path.join(bin, 'hft')));
  assert.ok(!fs.existsSync(config));
  assert.ok(!fs.existsSync(path.join(home,'.local/share/herdr-rich-viewer')));
  assert.ok(!fs.existsSync(path.join(home,'.local/state/herdr-file-transfer-cli')));
  run([],false,'install.mjs');
  assert.match(text(), /prefix\+f/);
  run(['keys','set','file-transfer','prefix+b']);
  assert.match(text(), /prefix\+b/);
  const before = text();
  assert.match(run(['update','--all']), /already current/);
  assert.equal(text(), before);
  assert.equal(fs.readFileSync(path.join(home,'reloads'),'utf8'),'reload\nreload\n');
  assert.match(run(['doctor']), /file-transfer .* OK/);
  run(['remove','file-transfer']);
  assert.ok(!fs.existsSync(path.join(bin, 'hft')));
  assert.doesNotMatch(text(), /prefix\+b/);
  run(['rollback','file-transfer']);
  assert.equal(text(),before);
  assert.match(run(['doctor']), /file-transfer .* OK/);
});

test('a dry run, key conflict and invalid config never publish partial files', t => {
  const {home,config,run,text,bin,env} = sandbox(t);
  assert.match(run(['install','--all','--dry-run']),/rich-viewer/);
  assert.ok(!fs.existsSync(path.join(home,'.local/share')));
  const original = '[[keys.command]]\nkey = "prefix+f"\ncommand = "echo example"\n';
  fs.writeFileSync(config,original);
  assert.match(run(['install','--all'],true),/already in use/);
  assert.equal(text(),original);
  fs.writeFileSync(config,'# original\n');
  env.REJECT_CONFIG = '1';
  assert.match(run(['install','file-transfer'],true),/Failed/);
  assert.equal(text(),'# original\n');
  assert.ok(!fs.existsSync(path.join(bin,'hft')));
});

test('manual edits and symlinks survive removal and reinstallation', t => {
  const {bin,run,text,config} = sandbox(t);
  run(['install','file-transfer','--no-reload']);
  const hft = path.join(bin,'hft');
  const original = text();
  fs.writeFileSync(hft,'custom launcher');
  for (const action of ['install','update','remove'])
    assert.match(run([action,'file-transfer'],true),/preserved/);
  assert.equal(fs.readFileSync(hft,'utf8'),'custom launcher');
  fs.unlinkSync(hft);
  fs.symlinkSync(config,hft);
  assert.match(run(['remove','file-transfer'],true),/preserved/);
  assert.equal(text(),original);
});

test('busy transfers defer updates without starting, stopping or replacing the service', t => {
  const {home,run,env} = sandbox(t);
  run(['install','file-transfer','--no-shortcut']);
  env.HFT_STATE_DIR = home;
  const guard = path.join(home,'file-transfer-daemon.json');
  fs.writeFileSync(guard,JSON.stringify({pid:process.pid}));
  assert.match(run(['update','--all']), /deferred/);
  assert.match(run(['remove','file-transfer'],true), /active/);
  assert.ok(fs.existsSync(guard));
});

test('transaction rolls back prior writes on a late publication failure', t => {
  const {home,env} = sandbox(t);
  const file = path.join(home,'existing');
  fs.writeFileSync(file,'original');
  const script = `
    import {Transaction,read,data} from './lib/install/files.mjs';
    import {homedir} from 'node:os';
    const file = homedir() + '/existing';
    const tx = new Transaction();
    tx.plan(file, read(file), data('new'));
    tx.plan(homedir() + '/' + 'x'.repeat(250), null, data('content', -1));
    tx.apply();`;
  const r = spawnSync(process.execPath,['--input-type=module','-e',script],{env,cwd:root,encoding:'utf8'});
  assert.equal(r.status,1,r.stderr);
  assert.equal(fs.readFileSync(file,'utf8'),'original');
});
