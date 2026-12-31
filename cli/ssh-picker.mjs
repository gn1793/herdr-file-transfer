#!/usr/bin/env node
// Installed at ~/.local/bin/hft-ssh.mjs next to the HFT launcher.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { bindInput } from '../share/herdr-file-transfer-cli/cli/mouse-input.mjs';

const home = os.homedir();
const bin = path.join(home, '.local', 'bin');
const hft = path.join(bin, 'hft');
const aliasOk = a => typeof a === 'string' && /^[\w][\w.-]{0,254}$/.test(a);
const clean = s => String(s || '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ');
const {stdin, stdout} = process;
const invoke = (exe, args, env = process.env) =>
  spawnSync(exe, args, { encoding:'utf8', timeout:6000, env, stdio:['ignore','pipe','pipe'] });
function list(exe, args) {
  try {
    const r = invoke(exe, args);
    if (r.status === 0) {
      const parsed = JSON.parse(r.stdout);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch {}
  return [];
}

function endpoints(herdr) {
  const rows = list(herdr, ['machine','list','--json']);
  const aliases = list(hft, ['hosts','--json']);
  const seen = new Set();
  const items = [];
  let skipped = 0;
  for (const row of rows) {
    if (!row || row.enabled === false) continue;
    const a = row.target;
    // Never strip a username or guess that the display label is an SSH alias.
    if (!aliasOk(a)) { skipped++; continue; }
    if (seen.has(a)) continue;
    seen.add(a);
    const label = clean(row.label).trim();
    items.push({ target:a, title:label && label !== a ? label+'  →  '+a : a, source:'Herdr' });
  }
  for (const a of aliases) {
    if (!aliasOk(a) || seen.has(a)) continue;
    seen.add(a);
    items.push({ target:a, title:a, source:'OpenSSH' });
  }
  items.push({target:null, title:'+ Enter SSH alias', source:''});
  return {items, skipped};
}

// Keep long server names on one terminal row, including Korean labels.
function clip(text, width) {
  let result = '';
  for (const ch of text.normalize()) {
    const cells = /\p{M}/u.test(ch) ? 0 :
      /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe6f\uff01-\uff60\uffe0-\uffe6\p{Extended_Pictographic}\u{20000}-\u{3ffff}]/u.test(ch) ? 2 : 1;
    if (cells > width) break;
    width -= cells;
    result += ch;
  }
  return result;
}

async function choose(herdr) {
  if (!stdin.isTTY || !stdout.isTTY) throw Error('대화형 터미널에서 열어 주세요.');
  const {items, skipped} = endpoints(herdr);
  const esc = '\x1b[';
  const out = s => stdout.write(s);
  const wasRaw = !!stdin.isRaw;
  let index = 0, start = 0, firstRow = 0, visible = 0, pressed = -1;
  const draw = () => {
    const width = Math.max(1, (stdout.columns || 80) - 1);
    const count = Math.max(0, (stdout.rows || 24) - 7);
    pressed = -1;
    if (count < 1 || width < 20) {
      visible = 0;
      out(esc+'H'+esc+'2J'+clip('Resize or q to quit',width));
      return;
    }
    start = Math.max(0, Math.min(start, items.length-count, index));
    if (index >= start+count) start = index-count+1;
    const lines = [
      esc+'1;36m'+clip('  HFT   /   Local    ↔  SSH',width)+esc+'0m',
      clip('  Select the right panel     '+(index+1)+' / '+items.length,width), ''
    ];
    firstRow = lines.length;
    visible = Math.min(items.length-start, count);
    items.slice(start,start+visible).forEach((item,k) => {
      const i = start+k, highlight = i === index;
      const number = i < 9 ? String(i+1) : ' ';
      const suffix = item.source ? '   ['+item.source+']' : '';
      const text = (highlight?'  › ':'    ')+number+'   '+item.title+suffix;
      lines.push((highlight ? esc+'30;106m':'')+clip(text,width)+esc+'0m');
    });
    lines.push('',clip('  Click / Enter connect    ↑ ↓ / wheel    1–9 quick select    m manual    Esc close',width));
    if (skipped) lines.push(clip('  '+skipped+' target(s) require an OpenSSH alias. Use m.',width));
    out(esc+'H'+esc+'2J'+lines.join('\r\n'));
  };
  let selection, unbind;
  try {
    stdin.setRawMode(true);
    out(esc+'?1049h'+esc+'?25l'+esc+'?1002h'+esc+'?1006h');
    selection = await new Promise(resolve => {
      let finished = false;
      const done = v => {
        finished = true;
        resolve(v);
      };
      function key(text,k={}) {
        if (finished) return;
        if (k.name==='escape' || text==='q' || (k.ctrl && k.name==='c')) return done(undefined);
        if (k.name==='up' || text==='k') index = (index+items.length-1)%items.length;
        if (k.name==='down' || text==='j') index = (index+1)%items.length;
        if (k.name==='return' || k.name==='enter') return done(items[index].target);
        if (text==='m') return done(null);
        if (/^[1-9]$/.test(text) && Number(text)<=items.length) return done(items[Number(text)-1].target);
        draw();
      }
      function mouse({type, x, y, button, delta}) {
        if (finished || !visible) return;
        if (type==='wheel') {
          index = Math.max(0, Math.min(items.length-1,index+delta));
          draw();
          return;
        }
        if (button!==0) return;
        const row = y-firstRow;
        const hit = x>=0 && x<(stdout.columns || 80) && row>=0 && row<visible ? start+row : -1;
        if (type==='down') {
          pressed = hit;
        } else if (type==='up') {
          if (pressed>=0 && hit===pressed) done(items[hit].target);
          pressed = -1;
        } else if (type==='drag' && hit!==pressed) {
          pressed = -1;
        }
      }
      stdout.on('resize',draw);
      unbind = bindInput(stdin,key,mouse);
      stdin.resume();
      draw();
    });
  } finally {
    stdout.off('resize',draw);
    unbind?.();
    stdin.pause();
    stdin.setRawMode(wasRaw);
    out(esc+'?1006l'+esc+'?1002l'+esc+'0m'+esc+'?25h'+esc+'?1049l');
  }
  if (selection === null) {
    const rl = createInterface({input:stdin, output:stdout});
    try {
      do {
        const a = (await rl.question('OpenSSH alias (Enter to cancel) > ')).trim();
        if (!a) return;
        if (aliasOk(a)) return a;
        console.log('Enter a host alias such as archive, without ssh, user@ or a colon.');
      } while (true);
    } finally { rl.close(); }
  }
  return selection;
}

async function openPicker(herdr) {
  const a = await choose(herdr);
  if (!a) return;
  const local = process.env.HERDR_ACTIVE_PANE_ID ? '.' : home;
  // Reuse the picker process. Both screens have exclusive ownership of stdin in turn.
  const cli = new URL('../share/herdr-file-transfer-cli/cli/hft.mjs',import.meta.url);
  process.argv = [process.execPath,fileURLToPath(cli),'tui',local,a+':'];
  await import(cli.href);
}

function findHerdr() {
  for (const directory of (process.env.PATH || '').split(':').concat([bin,'/opt/homebrew/bin','/usr/local/bin'])) {
    if (!path.isAbsolute(directory)) continue;
    const exe = path.join(directory, 'herdr');
    try { fs.accessSync(exe,fs.constants.X_OK); if (fs.statSync(exe).isFile()) return exe; } catch {}
  }
  throw Error('Mac 로컬 셸에서 herdr 명령이 실행되는지 확인해 주세요.');
}

try {
  process.umask(0o077);
  if (Number(process.versions.node.split('.')[0])<22) throw Error('Node.js 22 이상이 필요합니다.');
  try { fs.accessSync(hft,fs.constants.X_OK); } catch { throw Error('기존 HFT 실행 파일을 확인해 주세요. '+hft); }
  if (process.argv[2]==='--open') await openPicker(process.argv[3] || findHerdr());
  else throw Error('Usage: node hft-ssh.mjs --open [herdr]');
} catch (err) {
  console.error(err.message);
  process.exitCode=1;
}
