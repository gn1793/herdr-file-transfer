import {localCheck} from "./local-check.mjs";
import path from "node:path";
import crypto from "node:crypto";
import os from "node:os";
import fs from "node:fs/promises";
import {alias,target} from "./ssh.mjs";
import {rpc} from "./rpc.mjs";

const mib=Number(process.env.HERDR_TRANSFER_LARGE_MIB);
export const LARGE_BYTES=(Number.isFinite(mib) && mib>0 ? mib : 256)*1024*1024;
export const newId=()=>crypto.randomBytes(16).toString("hex");

function checkTree(src,dest) {
  const to=path.join(dest,path.basename(src));
  if (to===src || to.startsWith(src+"/") || dest===src || dest.startsWith(src+"/"))
    throw Error("자기 자신이나 하위 폴더로 복사할 수 없습니다.");
}
export function validateItems(items) {
  if (!Array.isArray(items)||!items.length) throw Error("전송할 항목을 선택하세요.");
  const first=items[0], seen=new Set();
  return items.map(({sourceEndpoint,destEndpoint,sourcePath,destDir})=>{
    if (!sourceEndpoint || !destEndpoint || sourceEndpoint!==first.sourceEndpoint ||
        destEndpoint!==first.destEndpoint || destDir!==first.destDir) throw Error("한 번에 한 쌍의 패널만 전송할 수 있습니다.");
    for (const p of [sourcePath,destDir]) {
      if (typeof p!=="string" || !p.startsWith("/") || p.includes("\0") || p.split("/").includes("..") ||
          !p.isWellFormed()) throw Error("안전한 절대 경로가 필요합니다.");
    }
    sourcePath=path.resolve(sourcePath);
    destDir=path.resolve(destDir);
    if (sourcePath==="/" || seen.has(sourcePath)) throw Error("루트 또는 중복 선택은 지원하지 않습니다.");
    seen.add(sourcePath);
    if (sourceEndpoint===destEndpoint) checkTree(sourcePath,destDir);
    return {sourceEndpoint,destEndpoint,sourcePath,destDir,kind:"auto"};
  });
}

export async function choose({sourceEndpoint:a,destEndpoint:b,source,dest,large,engine="auto",route="auto",check}) {
  if (!["auto","rsync","legacy"].includes(engine)||!["auto","direct","relay"].includes(route))
    throw Error("엔진 또는 경로를 다시 선택하세요.");
  const between=a!=="local" && b!=="local";
  const legacy=reason=>{
    if (engine==="rsync" || route==="direct") throw Error(reason+" · 기존 방식과 자동 경로를 선택하세요.");
    return {engine:"legacy",route:between?"relay":a===b?"local":"ssh",reason};
  };
  if (!between && route!=="auto") throw Error("서버 간 경로는 두 서버를 선택한 경우에만 사용할 수 있습니다.");
  if (engine==="legacy" || route==="relay") return legacy(route==="direct" || engine==="rsync" ? "서버 간 직접 전송은 rsync, Mac 경유는 기존 방식만 지원합니다." : "");
  if (a===b && !between) return legacy("Mac 내부 복사는 기존 방식을 사용합니다.");
  if (!between && engine==="auto" && !large) return legacy("");
  if (!source.ok || !dest.ok) return legacy([source,dest].filter(n=>!n.ok).map(n=>n.reason||"rsync 미지원").join(" · "));
  if (!between) return {engine:"rsync",route:a==="local"?"upload":"download"};
  if (a===b) return {engine:"rsync",route:"same"};
  const reasons=[];
  for (const direction of ["push","pull"]) {
    const reply=await check(direction);
    if (reply.fatal) throw Error(reply.reason);
    if (reply.ok) return {engine:"rsync",route:direction,peer:reply.peer,reason:reasons.join(" · ")};
    reasons.push(direction+": "+reply.reason);
  }
  return legacy(reasons.join(" · "));
}

// Match the peer's identity on this Mac. Unusual names or OS-specific
// machine identifiers use the shared worker instead of guessing a digest.
async function macProbe(request) {
  if (process.platform !== "darwin") return null;
  const host=os.hostname(), {username:user,uid,homedir}=os.userInfo();
  if (![host,user].every(x=>/^[A-Za-z0-9_. -]+$/.test(x))) return null;
  for (const file of ["/etc/machine-id","/proc/sys/kernel/random/boot_id"]) {
    try { await fs.access(file); return null; }
    catch(e) { if(e.code!=="ENOENT") return null; }
  }
  const home=await fs.stat(homedir,{bigint:true});
  const id=crypto.createHash("sha256").update(
    `['${host}', '${user}', ${uid}, ${home.dev}, ${home.ino}]`).digest("hex");
  const result={id,user};
  if (request.dest) {
    if (!(await fs.lstat(request.dest)).isDirectory()) throw Error("대상 폴더를 확인하세요.");
    await fs.access(request.dest,fs.constants.W_OK|fs.constants.X_OK);
    result.dest=await fs.realpath(request.dest);
  }
  if (request.sources) {
    result.sources=[];
    for (const file of request.sources) {
      const s=await fs.lstat(file,{bigint:true});
      if (!s.isDirectory() && !s.isFile()) throw Error("링크 또는 특수 파일 거절");
      await fs.access(file,fs.constants.R_OK);
      // Time::HiRes returns seconds plus fractional nanoseconds as a double.
      const stamp=ns=>(Number(ns/1000000000n)+Number(ns%1000000000n)/1e9).toFixed(9).replace(".","");
      result.sources.push({path:await fs.realpath(file),dir:s.isDirectory(),
        size:s.isDirectory()?0:Number(s.size),mtime:Number(s.mtimeNs)/1e9,
        stamp:[s.dev,s.ino,s.size,stamp(s.mtimeNs),stamp(s.ctimeNs)].join(":")});
    }
  }
  return result;
}

export async function metadataProbe(registry,node,request) {
  let info;
  if (node.endpoint==="local") {
    try { info=await macProbe(request); }
    catch(e) {
      if (e.code) throw Error("로컬 경로와 접근 권한을 확인하세요.");
      throw e;
    }
  } else if (registry) {
    const transport=await registry.get(node.endpoint);
    if (target(transport.machine?.target||transport.machine?.name)!==node.target)
      throw Error("SSH 대상이 변경됐습니다.");
    if (transport.probe) info=await transport.probe({...request,expected:node.id});
  }
  if (!info) info=await rpc(node,{op:"probe",...request,metadataOnly:true});
  if (node.id && node.id!==info.id) throw Error("서버 또는 계정 신원 변경");
  if (info.noPerl) return {ok:false,reason:"Perl 미설치"};
  return info;
}

async function endpoint(registry,name,request,metadata=false,expected) {
  let node={endpoint:name};
  if (name!=="local") {
    const transport=await registry.get(name);
    const m=transport.machine;
    if (!m) throw Error("엔드포인트를 찾을 수 없습니다.");
    if (m.via) return {...node,via:true,ok:false,reason:"hc via 연결"};
    node.target=target(m.target||m.name);
  }
  if (expected) node.id=expected;
  try {
    const info=metadata ? await metadataProbe(registry,node,request) : await rpc(node,{op:"probe",...request});
    return {...node,...info};
  }
  catch(e) {
    if (e.noPerl && !expected) return {...node,ok:false,reason:e.message};
    throw e;
  }
}
const title=n=>n.endpoint==="local"?"Mac":(n.user?n.user+"@":"")+n.endpoint.replace(/^ssh:/,"");
const compact=({sources,dest,...node})=>node;

export async function planTransfer(registry,body) {
  const items=validateItems(body.items);
  const {sourceEndpoint:a,destEndpoint:b,destDir}=items[0];
  const names=items.map(i=>i.sourcePath);
  const local=a==="local" && b==="local";
  const localInfo=local ? await localCheck(names,destDir):null;
  // A listed folder or large file can go straight to full preflight. UI
  // hints only choose which checks to start with; never trust them for size,
  // type, identity, or path. If a small-file hint is stale, probe both
  // peers again with original compatibility checks pinned to their IDs.
  const fullHint=body.items[0].kind==="dir" || body.items[0].size>=LARGE_BYTES;
  const light=!local && (a==="local" || b==="local") && items.length===1 &&
    (body.engine==="legacy" || ((body.engine??"auto")==="auto" && !fullHint));
  let [source,dest]=local ? [{endpoint:a,sources:localInfo.sources},{endpoint:b,dest:localInfo.dest}] :
    await Promise.all([endpoint(registry,a,{sources:names},light),endpoint(registry,b,{dest:destDir},light)]);
  const large=items.length>1 || source.sources?.some(s=>s.dir||s.size>=LARGE_BYTES);
  if (light && large && body.engine!=="legacy") {
    [source,dest]=await Promise.all([endpoint(registry,a,{sources:names},false,source.id),
      endpoint(registry,b,{dest:destDir},false,dest.id)]);
  }
  if (source.id && source.id===dest.id) for (const entry of source.sources) checkTree(entry.path,dest.dest);
  if ((!source.id && a!=="local" && !source.via) || (!dest.id && b!=="local" && !dest.via)) {
    if ([...names,destDir].some(p=>/[\\\r\n]/.test(p))) throw Error("이 파일명에는 원격 Perl이 필요합니다.");
  }
  const check=async dir=>{
    const push=dir==="push", owner=push?source:dest, other=push?dest:source;
    const custom=push?body.pushAlias:body.pullAlias;
    const peer=alias(custom || other.target.split("@").pop());
    if ((push?[dest.dest]:names.map(n=>path.dirname(n))).some(p=>/[*?\[]/.test(p))) return {reason:"원격 기준 경로에 패턴 문자 포함"};
    const result=await rpc(owner,{op:"hop",peer,user:other.user,expectedPeer:other.id});
    return {...result,peer};
  };
  const decision=await choose({...body,sourceEndpoint:a,destEndpoint:b,source,dest,large,check});
  if (decision.engine==="legacy" && a===b && a!=="local" && (!source.id || !dest.id))
    throw Error("서버 내부 복사 경로 검증에는 Perl이 필요합니다.");
  const {engine,route}=decision;
  const direction={push:"Push",pull:"Pull",same:"서버 내부",relay:"RAM 중계",upload:"Upload",download:"Download",local:"로컬",ssh:"SSH"}[route];
  const label=[title(source),...(route==="relay"?["Mac"]:[]),title(dest)].join(" → ")+
    " · "+(engine==="rsync"?"rsync":"기존 방식")+" · "+direction;
  const groups=new Map();
  for (const [i,item] of items.entries()) {
    const base=path.dirname(item.sourcePath);
    const key=engine==="rsync"?base:i;
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key).push({...item,initial:source.sources?.[i]});
  }
  const jobs=[...groups.values()].map(group=>{
    const plan={...decision,label,originalDest:destDir,source:compact(source),dest:compact(dest),
      sources:group.map(g=>g.initial),names:group.map(g=>path.basename(g.sourcePath)),destBase:dest.dest||destDir,
      sourceBase:path.dirname(group[0].sourcePath)};
    if (engine==="rsync") {
      const remoteBase=route==="download"?plan.sourceBase:route==="upload"?dest.dest:"";
      if (/[*?\[]/.test(remoteBase)) throw Error("원격 기준 폴더에 패턴 문자가 있습니다. 기존 방식을 선택하세요.");
    }
    return {...group[0],plan};
  });
  return {engine,route,label,reason:decision.reason||"",jobs,conflictPolicy:body.conflictPolicy||"ask"};
}

export function planner(registry) {
  const plans=new Map();
  return {
    async preview(body) {
      const info=await planTransfer(registry,body);
      const planId=newId();
      for (const [id,p] of plans) if(p.expires<Date.now()) plans.delete(id);
      if(plans.size>=32) plans.delete(plans.keys().next().value);
      plans.set(planId,{...info,expires:Date.now()+300000});
      const {engine,route,label,reason}=info;
      return {planId,engine,route,label,reason};
    },
    take(id) {
      const item=plans.get(id);
      plans.delete(id);
      if (!item || item.expires<Date.now()) throw Error("확인 기한이 지났거나 이미 시작된 전송입니다. 다시 선택하세요.");
      return item;
    }
  };
}
