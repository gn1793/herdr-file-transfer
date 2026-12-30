#!/usr/bin/env node
// Install the standalone runtime and, when available, a Herdr Local popup.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const source = fileURLToPath(new URL('.', import.meta.url));
const home = os.homedir(), local = path.join(home,'.local');
const base = path.join(local,'share','herdr-file-transfer-cli');
const bin = path.join(local,'bin'), cli = path.join(base,'cli','hft.mjs');
const hft = path.join(bin,'hft'), picker = path.join(bin,'hft-ssh.mjs');
const launcher = path.join(bin,'hft-ssh.command'), mod = 'mods/file-transfer';
const cfg = path.resolve(process.env.HERDR_CONFIG_PATH ||
  path.join(process.env.XDG_CONFIG_HOME || path.join(home,'.config'),'herdr','config.toml'));
const header = '# HFT SSH picker for Herdr';
const popup = 'exec "$HOME/.local/bin/hft-ssh.command"';
const oldTui = 'bbea3277b83c2943356dc26617c9fe988e82aeef3763473441512849ce2958cb';
const oldPicker = '315c30806cbfeb6fd4506e1e933fcbce3cf263375233627cf572b2e146f86ea8';
const lock = path.join(base,'.hft-mouse-install.lock');
const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
const stat = p => fs.lstatSync(p,{throwIfNoEntry:false});
const clean = s => String(s ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,' ');
const sha = b => createHash('sha256').update(b).digest('hex');
const conflict = file => Error('Existing file preserved. Unrecognized file: '+file);
const dirs = [];

function ensureDirectory(dir) {
  const s = stat(dir);
  if (s?.isDirectory()) return;
  if (s) {
    if (s.isSymbolicLink() && fs.statSync(dir,{throwIfNoEntry:false})?.isDirectory()) return;
    throw conflict(dir);
  }
  ensureDirectory(path.dirname(dir));
  fs.mkdirSync(dir,{mode:0o700});
  dirs.push(dir);
}
function read(file) {
  const s = stat(file);
  if (!s) return null;
  if (!s.isFile() || s.nlink!==1 || s.size>8*1024*1024 || s.uid!==process.getuid()) throw conflict(file);
  const bytes = fs.readFileSync(file,{flag:fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW});
  return {bytes,hash:sha(bytes),mode:s.mode&0o777};
}
function value(bytes,mode=0o600) {
  const data=Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  return {bytes:data,hash:sha(data),mode};
}
function same(a,b) {
  return a?.hash===b?.hash && a?.mode===b?.mode;
}
function verify(file,expected) {
  if (!same(read(file),expected)) throw conflict(file);
}
// Dependencies are published first, then launchers, then the popup binding.
function publish(file,before,after) {
  if (!after) {
    verify(file,before);fs.unlinkSync(file);return;
  }
  ensureDirectory(path.dirname(file));
  const dir=fs.mkdtempSync(path.join(path.dirname(file),'.hft-stage-'));
  const tmp=path.join(dir,'file');
  try {
    fs.writeFileSync(tmp,after.bytes,{flag:'wx',mode:0o600,flush:true});
    fs.chmodSync(tmp,after.mode);
    verify(file,before);
    if (before) fs.renameSync(tmp,file);
    else fs.linkSync(tmp,file);
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
}
function payload(relative,file,changes,oldHash,exec=false) {
  const src=read(path.join(source,relative));
  if (!src?.bytes.length) throw Error('Missing required source file: '+relative);
  if (/\.(?:mjs|js)$/.test(relative)) {
    const r=spawnSync(process.execPath,['--input-type=module','--check'],{input:src.bytes,encoding:'utf8',timeout:10000});
    if (r.status!==0) throw Error('Module syntax check failed: '+relative+'\n'+clean(r.stderr || r.error?.message));
  }
  const before=read(file);
  if (before && before.hash!==src.hash && before.hash!==oldHash) throw conflict(file);
  const after=value(src.bytes,before ? before.mode|(exec ? 0o100 : 0) : exec ? 0o700 : 0o600);
  if (!same(before,after)) changes.push({file,before,after});
}
function absoluteQuotedPath(s) {
  if (!s.startsWith("'") || !s.endsWith("'")) return false;
  const p=s.slice(1,-1).replaceAll("'\\''","'");
  return path.isAbsolute(p) && !/[\r\n\0]/.test(p) && quote(p)===s;
}
function knownHftStub(text) {
  const start='#!/bin/sh\nexec ',end=' '+quote(cli)+' "$@"\n';
  return text.startsWith(start) && text.endsWith(end) &&
    absoluteQuotedPath(text.slice(start.length,-end.length));
}
function knownPickerStub(text) {
  const start='#!/bin/sh\n'+header+'\nexec ',token=' '+quote(picker)+' --open ';
  if (!text.startsWith(start) || !text.endsWith('\n')) return false;
  const pieces=text.slice(start.length,-1).split(token);
  return pieces.length===2 && pieces.every(absoluteQuotedPath);
}
function shellStub(file,text,recognized,changes) {
  const before=read(file),after=value(text,before ? before.mode|0o100 : 0o700);
  if (before && before.hash!==after.hash && !recognized(before.bytes.toString('utf8'))) throw conflict(file);
  if (!same(before,after)) changes.push({file,before,after});
}
function findHerdr() {
  for (const dir of (process.env.PATH || '').split(':').concat([bin,'/opt/homebrew/bin','/usr/local/bin'])) {
    if (!path.isAbsolute(dir)) continue;
    const file=path.join(dir,'herdr');
    try {fs.accessSync(file,fs.constants.X_OK);if (fs.statSync(file).isFile()) return file;} catch {}
  }
  return null;
}
function updateConfig(original) {
  const eol=original.includes('\r\n') ? '\r\n' : '\n';
  const lines=original.split(eol),groups=[],used=[];
  for (let i=0;i<lines.length;i++) {
    const s=lines[i].trim();
    if (s.startsWith('[')) {
      if (groups.length) groups.at(-1).end=i;
      groups.push({start:i,end:lines.length,command:/^\[\[\s*keys\s*\.\s*command\s*\]\]\s*(?:#.*)?$/.test(s)});
    }
    if (!/^\s*#/.test(lines[i]) && /["']prefix\+f["']/i.test(lines[i].split('#')[0])) used.push(i);
  }
  const occupied=Error('The Herdr prefix+f binding is already in use. Existing config preserved: '+cfg+
    '\nUse node install.mjs --no-shortcut for CLI-only installation.');
  if (used.length) {
    const g=groups.find(x=>x.command && used[0]>x.start && used[0]<x.end);
    if (used.length!==1 || !g || !/^\s*key\s*=\s*["']prefix\+f["']\s*(?:#.*)?$/i.test(lines[used[0]]))
      throw occupied;
    const body=lines.slice(g.start,g.end),pos=body.findIndex(s=>/^\s*command\s*=/.test(s));
    if (pos<0 || !body.some(s=>/^\s*type\s*=\s*["']popup["']\s*(?:#.*)?$/.test(s))) throw occupied;
    const old=body[pos];
    if (old.split('#')[0].trim()==="command = '"+popup+"'") return original;
    if (!/^\s*command\s*=\s*'(?:exec\s+)?"\$HOME\/\.local\/bin\/hft"(?:\s+tui)?'\s*(?:#.*)?$/.test(old)) throw occupied;
    lines[g.start+pos]="command = '"+popup+"'"+(old.match(/\s+#.*$/)?.[0] || '');
    return lines.join(eol);
  }
  return original+(original ? eol+eol : '')+[
    header,'[[keys.command]]','key = "prefix+f"','type = "popup"',
    "command = '"+popup+"'",'description = "SSH File Transfer"',
    'width = "95%"','height = "90%"',''
  ].join(eol);
}
function prepareConfig(herdr,changes) {
  const before=read(cfg),original=before?.bytes.toString('utf8') || '';
  const updated=updateConfig(original),after=value(updated,before?.mode || 0o600);
  if (same(before,after)) return;
  ensureDirectory(path.dirname(cfg));
  const tmp=fs.mkdtempSync(path.join(path.dirname(cfg),'.hft-check-'));
  try {
    const candidate=path.join(tmp,'config.toml');
    fs.writeFileSync(candidate,updated,{flag:'wx',mode:0o600});
    const check=spawnSync(herdr,['config','check'],{
      env:{...process.env,HERDR_CONFIG_PATH:candidate},encoding:'utf8',timeout:10000,stdio:['ignore','pipe','pipe']
    });
    if (check.status!==0) throw Error('Herdr config check failed. Existing config preserved.\n'+
      clean(check.stdout || check.stderr || check.error?.message));
  } finally {fs.rmSync(tmp,{recursive:true,force:true});}
  changes.push({file:cfg,before,after});
}
function apply(changes) {
  const done=[],backups=[];
  try {
    // Back up every recognized file whose content or mode will change.
    for (const c of changes) {
      verify(c.file,c.before);
      if (c.before) {
        const b=c.file+'.before-hft-'+Date.now()+'-'+process.pid;
        publish(b,null,value(c.before.bytes));
        backups.push(b);
      }
    }
    for (const c of changes) {
      publish(c.file,c.before,c.after);
      done.push(c);
    }
  } catch (err) {
    const failures=[];
    for (const c of done.reverse()) {
      try {publish(c.file,c.after,c.before);} catch {failures.push(c.file);}
    }
    if (failures.length) throw Error(err.message+'\nInspect paths before retrying: '+failures.join(', ')+
      '\nBackups: '+backups.join(', '));
    throw err;
  }
  for (const b of backups) console.log('Backup saved: '+b);
}
function install(noShortcut) {
  const changes=[];
  // Explicit inventory catches incomplete GitHub uploads during preflight.
  for (const name of ['LICENSE',mod+'/package.json',mod+'/daemon-client.js',mod+'/helpers.js',
    ...['driver.pl','framing.mjs','identity.pl','instance.mjs','legacy-peer.pl','local-check.mjs',
      'manifest.pl','native-agent.sh','native-channel.mjs','native-io.mjs','queue.mjs','route.mjs',
      'rpc.mjs','rsync.mjs','runner.pl','ssh.mjs','transports.mjs'].map(n=>mod+'/daemon/'+n),
    mod+'/transfer-daemon.mjs','cli/mouse-input.mjs','cli/queue-view.mjs','cli/tui.mjs','cli/hft.mjs'])
    payload(name,path.join(base,name),changes,name==='cli/tui.mjs' ? oldTui : undefined);
  for (const name of ['herdr-io.node','herdr-pump.node']) {
    const relative=mod+'/bin/'+name;
    if (stat(path.join(source,relative))) payload(relative,path.join(base,relative),changes);
  }
  shellStub(hft,'#!/bin/sh\nexec '+quote(process.execPath)+' '+quote(cli)+' "$@"\n',knownHftStub,changes);
  const herdr=noShortcut ? null : findHerdr();
  if (herdr) {
    if (process.env.SSH_CONNECTION || process.env.SSH_TTY)
      throw Error('Run the shortcut installer in a local terminal. Use --no-shortcut for the CLI alone.');
    payload('cli/ssh-picker.mjs',picker,changes,oldPicker,true);
    shellStub(launcher,'#!/bin/sh\n'+header+'\nexec '+quote(process.execPath)+' '+quote(picker)+' --open '+quote(herdr)+'\n',
      knownPickerStub,changes);
    prepareConfig(herdr,changes);
  }
  ensureDirectory(base);
  if (stat(lock)) throw Error('Another HFT installation is in progress. Check '+lock);
  fs.mkdirSync(lock,{mode:0o700});
  try {apply(changes);} finally {fs.rmdirSync(lock);}
  console.log((changes.length ? 'Installed' : 'Already installed')+': '+hft);
  if (herdr) console.log('Herdr Local: reload the config (Ctrl+B, Shift+R), then press Ctrl+B, f.');
  else if (!noShortcut) console.log('Herdr not found. Rerun this installer locally when Herdr is installed.');
  console.log('Open directly: ~/.local/bin/hft');
}
let ok=false;
try {
  if (!['darwin','linux'].includes(process.platform) || Number(process.versions.node.split('.')[0])<22)
    throw Error('Use macOS or Linux with Node.js 22 or newer.');
  const args=process.argv.slice(2);
  if (args.length===1 && ['-h','--help'].includes(args[0])) console.log('Usage: node install.mjs [--no-shortcut]');
  else {
    if (args.some(a=>a!=='--no-shortcut') || args.length>1) throw Error('Usage: node install.mjs [--no-shortcut]');
    process.umask(0o077);
    install(args.includes('--no-shortcut'));
  }
  ok=true;
} catch (err) {
  console.error(err.message);process.exitCode=1;
} finally {
  if (!ok) for (const dir of dirs.reverse()) {
    try {fs.rmdirSync(dir);} catch {} // Remove only empty directories created here.
  }
}
