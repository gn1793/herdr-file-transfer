import {localCheck} from "./local-check.mjs";
import path from "node:path";
import {createHash} from "node:crypto";
import {setTimeout as delay} from "node:timers/promises";
import {nextConflictName} from "../helpers.js";
import {rpc,metadataSession} from "./rpc.mjs";
import {metadataProbe,newId} from "./route.mjs";

const fingerprint=value=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
const uncertain=(why="")=>Object.assign(Error((why?why+" · ":"")+"상태 미확인. 재조회 전에는 다시 전송하지 않습니다."),{unknown:true});
function checkStop(ctrl) { if(ctrl.aborted) throw Error("전송 중단"); }
function connection(plan) {
  const pull=["pull","download"].includes(plan.route);
  const owner=pull?plan.dest:plan.source;
  const other=plan.route==="same"?null:pull?plan.source:plan.dest;
  return {pull,owner,other,peer:other?(plan.peer||other.target):null};
}
export async function checkPlan(plan, registry, call=rpc) {
  const {source,dest,sourceBase,names,sources,destBase}=plan;
  if (source.endpoint==="local" && dest.endpoint==="local" && plan.engine==="legacy") {
    const fresh=await localCheck(names.map(n=>path.join(sourceBase,n)),plan.originalDest || destBase);
    if (fresh.dest!==destBase || fresh.sources.some((s,i)=>s.stamp!==sources[i].stamp || s.path!==sources[i].path))
      throw Error("원본 또는 대상 경로가 변경됐습니다. 다시 선택하세요.");
    return;
  }
  const probe=(node,request)=>plan.engine==="legacy" && plan.route==="ssh"
    ? metadataProbe(registry,node,request) : call(node,{op:"probe",...request});
  const [a,b]=await Promise.all([
    source.id && probe(source,{sources:names.map(n=>path.join(sourceBase,n))}),
    dest.id && probe(dest,{dest:plan.originalDest||destBase})
  ]);
  if ((a && a.sources.some((s,i)=>s.stamp!==sources[i].stamp || s.path!==sources[i].path)) ||
      (b && b.dest!==destBase)) throw Error("원본 또는 대상 경로가 변경됐습니다. 다시 선택하세요.");
  if (plan.engine==="rsync") {
    if (!a.ok || !b.ok || a.path!==source.path || b.path!==dest.path) throw Error("rsync 호환성 또는 실행 경로 변경");
    if (["push","pull"].includes(plan.route)) {
      const {owner,other,peer}=connection(plan);
      const test=await call(owner,{op:"hop",peer,user:other.user,expectedPeer:other.id});
      if (!test.ok) throw Error(test.reason);
    }
  }
}

async function resolveFiles(q,job,ctrl,entries,call) {
  const {dest,destBase:base}=job.plan;
  const rels=entries.map(e=>e.rel);
  const {existing}=await call(dest,{op:"inspect",base,rels});
  const reserved=new Set(rels), files=[];
  let skipped=0;
  for (const e of entries) {
    checkStop(ctrl);
    const {rel,dir,mtime,size}=e;
    let to=rel, old=Object.hasOwn(existing,rel)?existing[rel]:null;
    if (old && old.dir!==dir) throw Error("같은 이름의 파일과 폴더가 충돌합니다.");
    if (!dir && old) {
      let decision=job.conflictPolicy;
      if (decision==="ask") {
        job.status="awaiting_conflict";
        job.conflict={rel,sourceSize:size,sourceMtime:mtime*1000,destSize:old.size,destMtime:old.mtime*1000};
        q._maybeFlush(true);
        decision=await new Promise(resolve=>q.conflictWaiters.set(job.id,resolve));
        job.conflict=null;
        checkStop(ctrl);
        job.status="scanning";
      }
      if (decision==="skip") {skipped++; continue;}
      if (decision==="rename") {
        const parent=path.dirname(rel);
        const taken=new Set([...reserved].filter(n=>path.dirname(n)===parent).map(n=>path.basename(n)));
        do {
          checkStop(ctrl);
          const candidate=nextConflictName(path.basename(rel),taken);
          taken.add(candidate);
          to=path.join(parent,candidate);
          const info=await call(dest,{op:"inspect",base,rels:[to]});
          if(!Object.hasOwn(info.existing,to)) break;
        } while(true);
        reserved.add(to);
        old=null;
      } else if (decision!=="overwrite") throw Error("충돌 정책 확인 필요");
    }
    files.push({rel,to,dir,mtime,stamp:old?.stamp??null});
  }
  job.skippedFiles=skipped;
  return files;
}

async function reconcile(job,stop=false) {
  const {owner,other}=connection(job.plan);
  const read=(node,peerStatus)=>rpc(node,{op:stop?"stop":"status",peerStatus,runId:job.runId})
    .catch(()=>({state:"unknown"}));
  const a=await read(owner,false);
  // A durable pre-fork stop is the only proof a peer never received work.
  if (a.state==="stopped" && a.peerStarted===false) return a;
  const b=other?await read(other,true):null;
  const ended=x=>["done","failed","stopped"].includes(x.state);
  if (a.state==="done" && (!b || b.state==="done")) return a;
  if (ended(a) && (!b || ended(b))) return {...a,state:"stopped"};
  // A recorded client-side transport error alone cannot establish peer exit.
  if (a.state==="unknown" && [10,12,30,35,255].includes(a.code) && b && ended(b)) return {...a,state:"failed"};
  return {state:"unknown",reason:a.reason||b?.reason};
}

export async function recheck(job) {
  if (job.phase==="commit") {
    const r=await rpc(job.plan.dest,{op:"receipt",receipt:job.receipt});
    if (r.state==="cleanup") job.cleanupWarning=true;
    if (r.state==="done" || r.state==="cleanup") return "completed";
    if (r.state==="partial") { job.partialPublication=true; return "failed"; }
    if (r.state==="failed") return "failed";
    throw uncertain();
  }
  if (!job.runId) throw uncertain();
  const r=await reconcile(job);
  if (r.state==="unknown") throw uncertain(r.reason);
  return "paused"; // Only verification and commit can finish a transfer.
}

export async function cleanup(job) {
  if (!job.stage || !job.prepared) return;
  await rpc(job.plan.dest,{op:"cleanup",base:job.plan.destBase,stage:job.stage});
  job.prepared=false;
}

export async function runRsync(q,job,ctrl,start,baseElapsed) {
  const session=metadataSession();
  try {
    await executeRsync(q,job,ctrl,start,baseElapsed,session.call);
  } finally { session.close(); }
}

async function executeRsync(q,job,ctrl,start,baseElapsed,call) {
  const plan=job.plan;
  const {source,dest,names,sourceBase,destBase}=plan;
  const {owner,other,pull,peer}=connection(plan);
  job.status="scanning";
  job.phase="scan";
  job.speedBps=0;
  job.transferredBytes=0;
  await q.flushToDisk();
  await checkPlan(plan,q.registry,call);
  checkStop(ctrl);
  const scan=await call(source,{op:"scan",base:sourceBase,names});
  const tops=new Map(scan.entries.filter(e=>!e.rel.includes("/")).map(e=>[e.rel,e.stamp]));
  if (names.some((n,i)=>tops.get(n)!==plan.sources[i].stamp))
    throw Error("확인 후 선택한 원본이 변경됐습니다.");
  const signature=fingerprint(scan);
  if (job.signature && job.signature!==signature) throw Error("원본 내용 또는 폴더 구성이 바뀌어 재개를 중단했습니다.");
  job.signature=signature;
  job.skippedSymlinks=scan.skippedSymlinks;
  job.skippedSpecial=scan.skippedSpecial;
  const entries=scan.entries;
  job.totalFiles=entries.filter(e=>!e.dir).length;
  job.totalBytes=entries.reduce((sum,e)=>sum+e.size,0);
  if (!job.files) {
    job.files=await resolveFiles(q,job,ctrl,entries,call);
    job.policyAtStart=job.conflictPolicy;
  }
  if (job.policyAtStart!==job.conflictPolicy) throw Error("충돌 정책이 변경되어 재개할 수 없습니다.");
  const files=job.files;
  const keep=new Set(files.map(f=>f.rel));
  const selected=entries.filter(e=>keep.has(e.rel) && !e.dir);
  job.totalBytes=selected.reduce((sum,e)=>sum+e.size,0);
  checkStop(ctrl);
  if (files.length===0) {job.completedFiles=job.skippedFiles;return;}
  job.stage=job.stage||".herdr-rsync-"+newId();
  const common={base:destBase,stage:job.stage,files};
  job.phase="prepare";
  await q.flushToDisk();
  await call(dest,{op:"prepare",...common,resume:!!job.prepared});
  job.prepared=true;
  checkStop(ctrl);
  job.status="running";
  job.phase="run";
  job.runId=newId();
  await q.flushToDisk();
  checkStop(ctrl);
  let outcome;
  const command={op:"run",runId:job.runId,src:sourceBase,dst:path.join(destBase,job.stage),
    rels:files.map(f=>f.rel),pull,peer,ownerPath:owner.path,peerPath:other?.path,expectedPeer:other?.id};
  try {
    outcome=await rpc(owner,command,ctrl,progress=>{
      job.elapsedMs=baseElapsed+Date.now()-start;
      job.transferredBytes=Math.min(progress.bytes,job.totalBytes);
      job.speedBps=progress.speedBps;
      q._maybeFlush();
    });
  } catch (err) { outcome={state:"unknown",reason:err.message}; }
  if (outcome.state==="unknown" || (outcome.state==="stopped" && other && outcome.peerStarted!==false)) {
    const reason=outcome.reason;
    for(let i=0;i<3;i++) {
      if(i) await delay(500*i);
      outcome=await reconcile(job,ctrl.aborted);
      if (outcome.state!=="unknown") break;
    }
    if (outcome.state==="unknown") throw uncertain(reason);
  }
  job.matchedBytes=outcome.matchedBytes||0;
  job.literalBytes=outcome.literalBytes||0;
  job.exitCode=outcome.code;
  job.phase="verify";
  checkStop(ctrl);
  if(outcome.state!=="done" || outcome.code!==0)
    throw Error((outcome.reason||"rsync 전송 실패")+" ("+outcome.code+")");
  job.transferredBytes=job.totalBytes;
  job.speedBps=0;
  job.status="verifying";
  await q.flushToDisk();
  const t=Date.now();
  const {hashes}=await call(source,{op:"hash",base:sourceBase,rels:selected.map(e=>e.rel),
    directories:entries.filter(e=>e.dir).map(({rel,stamp})=>({rel,stamp})),
    stamps:Object.fromEntries(selected.map(e=>[e.rel,e.stamp]))});
  checkStop(ctrl);
  const verified=files.map(f=>f.dir?f:{...f,sha256:hashes[f.rel]});
  job.receipt=newId();
  job.phase="commit";
  await q.flushToDisk();
  checkStop(ctrl);
  ctrl.publishing=true;
  try {
    await call(dest,{op:"commit",...common,files:verified,receipt:job.receipt});
  } catch(err) {
    const result=await rpc(dest,{op:"receipt",receipt:job.receipt}).catch(()=>null);
    if (result?.state==="failed") throw err;
    if (result?.state==="partial") throw uncertain("일부 파일 적용 후 중단됨. 대상 파일을 확인하세요.");
    if (result?.state==="cleanup") job.cleanupWarning=true;
    else if (result?.state!=="done") throw uncertain(err.message);
  } finally { ctrl.publishing=false; }
  job.verifyMs=Date.now()-t;
  job.prepared=false;
  job.verified=true;
  job.completedFiles=job.totalFiles;
  job.phase="complete";
  delete job.files;
}
