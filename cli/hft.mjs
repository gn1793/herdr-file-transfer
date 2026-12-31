#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { createInterface } from 'node:readline/promises';
import { alias, knownAliases } from '../mods/file-transfer/daemon/ssh.mjs';
import { createDaemonClient } from '../mods/file-transfer/daemon-client.js';
import { ensureDaemon } from '../mods/file-transfer/transfer-daemon.mjs';
import { withStartLock } from '../mods/file-transfer/daemon/instance.mjs';

const help = `Herdr File Transfer  ·  standalone terminal client
  hft [tui [LEFT [RIGHT]]]             Two-pane file browser
  hft hosts                            Show local OpenSSH aliases, no connections
  hft ls [DIR] [-a]                    List a directory
  hft plan SRC... DEST_DIR             Preflight only, no copy
  hft cp SRC... DEST_DIR               Preview, confirm, copy and wait
  hft queue                            List CLI jobs
  hft pause|resume|cancel|recheck JOB   Control one job
  hft resolve JOB skip|rename          Resolve the current collision
  hft stop                             Shut down the idle CLI daemon

Paths: ./local-file or ssh-alias:/absolute/path. Destination must be an existing
directory. Use alias: for the home folder in ls or tui. Quote paths with spaces.
Transfer options:
  --engine auto|rsync|legacy   --route auto|direct|relay
  --push-alias ALIAS           --pull-alias ALIAS
  --on-conflict ask|skip|rename
  --yes (-y)                   Confirm copy, never overwrite or authorize relay
  --allow-relay                Explicitly permit a server copy through this Mac
  --background                 Return job IDs without waiting for completion
  --json                       Machine-readable output (except interactive UI)

Examples:
  hft tui . archive:
  hft plan ./results archive:/data
  hft cp archive:/data/run-01 staging:/work --route direct --yes`;

const clean = s => String(s).replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '?');
const boolean = { type:'boolean' }, string = { type:'string' };
const transfer = { engine:string, route:string, 'on-conflict':string, 'push-alias':string, 'pull-alias':string };
const options = {
  tui:{}, hosts:{}, ls:{ all:{ ...boolean, short:'a' } }, plan:transfer, queue:{}, stop:{},
  cp:{ ...transfer, yes:{ ...boolean, short:'y' }, background:boolean, 'allow-relay':boolean },
  pause:{}, resume:{}, cancel:{}, recheck:{}, resolve:{}
};
function endpoint(spec, browse = false) {
  if (!spec || /[\0\r\n]/.test(spec)) throw Error('Invalid path. See hft --help.');
  const colon = spec.indexOf(':');
  if (colon >= 0 && !spec.slice(0,colon).includes('/')) {
    const host = alias(spec.slice(0,colon)), file = spec.slice(colon+1);
    if ((file || !browse) && !file.startsWith('/')) throw Error('Use alias:/absolute/path for remote paths.');
    if (file.split('/').includes('..')) throw Error('Use a remote path without "..".');
    return { endpoint:'ssh:'+host, path:file };
  }
  return { endpoint:'local', path:path.resolve(spec) };
}

async function connect(onlyIfRunning = false) {
  const dir = process.env.HFT_STATE_DIR || path.join(os.homedir(), '.local/state/herdr-file-transfer-cli');
  if (!path.isAbsolute(dir)) throw Error('HFT_STATE_DIR must be absolute.');
  await fs.mkdir(dir, { recursive:true, mode:0o700 });
  const st = await fs.lstat(dir);
  if (!st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o077))
    throw Error('The CLI state directory must be private (0700) and owned by you.');
  const lock = path.join(dir,'file-transfer-daemon.json');
  const instance = await withStartLock(lock, async () => {
    if (onlyIfRunning && !await fs.stat(lock).catch(() => null)) return null;
    return ensureDaemon(lock, onlyIfRunning ? {spawnDaemon:() => {throw Error('No running daemon.');}} : {});
  });
  if (!instance) return null;
  return createDaemonClient({ port:instance.port, token:instance.token,
    fetchImpl:(url, init) => fetch(url, {...init, redirect:'error'}) });
}

const jobLine = j => clean([j.id, j.status, j.engine, j.route,
  j.transferredBytes+'/'+j.totalBytes+' B', j.verified && j.status==='completed' ? 'verified' : '',
  j.skippedFiles ? 'skipped='+j.skippedFiles : '', j.skippedSymlinks ? 'links skipped='+j.skippedSymlinks : '',
  j.skippedSpecial ? 'special skipped='+j.skippedSpecial : '', j.sourcePath,
  j.itemCount>1 ? '(+'+(j.itemCount-1)+')' : '', '→', j.destDir, j.conflict?.rel, j.error].filter(Boolean).join('  '));

async function waitFor(client, ids, json) {
  const selected = new Set(ids), finished = new Map();
  let last = '';
  for (;;) {
    const snapshot = await client.queue();
    // The daemon keeps the last 50 completed jobs. Keep terminal results
    // observed during a long batch even after those rows leave its history.
    const current = new Map(snapshot.jobs.filter(j => selected.has(j.id)).map(j=>[j.id,j]));
    for (const [id,j] of current) if (j.status==='completed') finished.set(id,j);
    const jobs = ids.map(id=>current.get(id) || finished.get(id)).filter(Boolean);
    if (jobs.length !== selected.size) throw Error('Job not found. Check hft queue.');
    const conflict = snapshot.jobs.find(j => j.status==='awaiting_conflict');
    const blocked = snapshot.jobs.find(j => j.status==='unknown' &&
      jobs.some(s => s.destEndpoint===j.destEndpoint && s.status==='queued'));
    const active = jobs.find(j => ['queued','running','verifying','scanning'].includes(j.status));
    if (!active || conflict || blocked) {
      if (last) process.stderr.write('\r\x1b[K');
      if (json) console.log(JSON.stringify({jobs}));
      else for (const job of jobs) console.log(jobLine(job));
      if (jobs.every(j => j.status==='completed')) return;
      process.exitCode = 1;
      if (conflict) console.error('Name conflict. Run hft resolve '+clean(conflict.id)+' rename  (or skip). Then check hft queue.');
      if (blocked) console.error('Unresolved destination. Run hft recheck '+clean(blocked.id));
      return;
    }
    if (!json && process.stderr.isTTY) {
      const line = clean(active.id+'  '+active.status+'  '+active.transferredBytes+'/'+active.totalBytes+' B');
      if (line !== last) process.stderr.write('\r\x1b[K'+line);
      last = line;
    }
    await delay(300);
  }
}

async function copy(cmd, args, opts) {
  if (args.length<2) throw Error('Expected SRC... DEST_DIR. See hft --help.');
  const dest = endpoint(args.at(-1));
  const items = args.slice(0,-1).map(spec => {
    const src = endpoint(spec);
    return {sourceEndpoint:src.endpoint, sourcePath:src.path, destEndpoint:dest.endpoint, destDir:dest.path};
  });
  const conflictPolicy = opts['on-conflict'] ?? 'ask';
  if (!['ask','skip','rename'].includes(conflictPolicy)) throw Error('Expected --on-conflict ask, skip or rename.');
  if (!['auto','direct','relay'].includes(opts.route ?? 'auto') || !['auto','rsync','legacy'].includes(opts.engine ?? 'auto'))
    throw Error('Invalid --route or --engine. See hft --help.');
  for (const key of ['push-alias','pull-alias']) if (opts[key]!==undefined) alias(opts[key]);
  if (cmd==='cp' && !opts.yes && (opts.json || !process.stdin.isTTY || !process.stderr.isTTY))
    throw Error('Noninteractive copy requires --yes. Use hft plan for a preview.');
  const client = await connect();
  const {planId,...plan} = await client.plan({items, conflictPolicy, engine:opts.engine, route:opts.route,
    pushAlias:opts['push-alias'], pullAlias:opts['pull-alias']});
  if (cmd==='plan' && opts.json) return console.log(JSON.stringify({...plan,items}));
  if (!opts.json) {
    const print = cmd==='plan' ? console.log : console.error;
    print(clean(plan.label));
    if (plan.reason) print(clean(plan.reason));
    for (const src of args.slice(0,-1)) print('  '+clean(src)+' → '+clean(args.at(-1))+'/');
  }
  if (cmd==='plan') return;
  if (plan.route==='relay' && !opts['allow-relay']) {
    throw Error('This route sends file data through this computer. Add --allow-relay to consent or use --route direct.');
  }
  if (!opts.yes) {
    const prompt = createInterface({ input:process.stdin, output:process.stderr });
    try {
      if (!/^y(es)?$/i.test((await prompt.question('Start transfer? [y/N] ')).trim())) {
        console.error('Cancelled before enqueue.'); process.exitCode=1; return;
      }
    } finally { prompt.close(); }
  }
  const result = await client.enqueue({planId});
  if (opts.background) return console.log(opts.json ? JSON.stringify(result) : result.jobIds.join(' '));
  if (!opts.json) console.error(result.jobIds.join(' ')+'  ·  Ctrl+C detaches. Check hft queue.');
  return waitFor(client, result.jobIds, opts.json);
}

async function main() {
  const [cmd = (process.stdin.isTTY?'tui':'help'), ...argv] = process.argv.slice(2);
  if (['help','-h','--help'].includes(cmd)) return console.log(help);
  if (!Object.hasOwn(options,cmd)) throw Error('Unknown command. See hft --help.');
  const {values:opts,positionals:args} = parseArgs({args:argv, allowPositionals:true,
    options:{...options[cmd],help:{...boolean,short:'h'},...(cmd==='tui'?{}:{json:boolean})}});
  if (opts.help) return console.log(help);
  if (Number(process.versions.node.split('.')[0])<22 || process.platform==='win32') throw Error('Use Node.js 22+ on macOS or Linux.');
  process.umask(0o077);
  if (['cp','plan'].includes(cmd)) return copy(cmd,args,opts);
  const [min,max] = ({tui:[0,2],ls:[0,1],hosts:[0,0],queue:[0,0],stop:[0,0],resolve:[2,2]})[cmd] ?? [1,1];
  if (args.length<min || args.length>max) throw Error('Wrong number of arguments. See hft --help.');
  if (cmd==='hosts') {
    const hosts = (await knownAliases()).sort();
    return console.log(opts.json?JSON.stringify(hosts):hosts.join('\n'));
  }
  if (cmd==='tui') {
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw Error('Open a terminal for the file browser.');
    const left = endpoint(args[0]??'.',true), right = endpoint(args[1]??os.homedir(),true);
    const {runTui} = await import('./tui.mjs');
    return runTui(await connect(), {left,right,aliases:(await knownAliases()).sort()});
  }
  if (cmd==='ls') {
    const dir = endpoint(args[0]??'.',true);
    const listing = await (await connect()).list({...dir,showHidden:!!opts.all});
    if (opts.json) return console.log(JSON.stringify(listing));
    for (const item of listing.entries) console.log((item.link?'@':item.dir?'d':'-')+' '+String(item.size??0).padStart(12)+'  '+clean(item.name));
    if (listing.truncated) console.error('Listing limited to 5,000 entries.');
    return;
  }
  const client = await connect(cmd==='stop');
  if (cmd==='stop') {
    if (client) await client.shutdown();
    return console.log(opts.json?'{"ok":true}':'CLI daemon idle or stopped.');
  }
  const {jobs,summary} = await client.queue();
  if (cmd==='queue') {
    if (opts.json) return console.log(JSON.stringify({jobs,summary}));
    if (!jobs.length) console.log('No CLI transfers.');
    for (const j of jobs) console.log(jobLine(j));
    return;
  }
  const [jobId,resolution] = args;
  const job = jobs.find(j=>j.id===jobId);
  if (!job) throw Error('Job not found. See hft queue.');
  if (cmd==='resolve') {
    if (job.status!=='awaiting_conflict' || !['rename','skip'].includes(resolution))
      throw Error('Choose skip or rename for a job awaiting conflict resolution.');
    await client.resolveConflict({jobId,resolution,applyAll:false});
  } else {
    await client.queueAction({jobId,action:cmd});
  }
  console.log(opts.json ? JSON.stringify({ok:true,jobId,action:cmd}) : cmd+' requested for '+jobId);
}
main().catch(err=>{console.error('hft: '+clean(err.message)); process.exitCode=1;});
