// Only use native I/O with descriptors to a regular source and an exclusive,
// private staging file. No in-place writes. Do not retry a failed native write.
import {createRequire} from "node:module";
import fs from "node:fs/promises";
import {constants} from "node:fs";
import path from "node:path";
import {randomUUID} from "node:crypto";
let api;
if (process.platform==="darwin" && process.arch==="arm64" && process.env.HERDR_NATIVE_IO!=="0") {
  try { api=createRequire(import.meta.url)("../bin/herdr-io.node"); }
  catch { /* Unavailable or ABI mismatch: choose streams before any I/O. */ }
}
export const available=typeof api?.transfer==="function";
const block=Number(process.env.HERDR_IO_KIB);
const blockSize=([256,1024,4096,8192].includes(block)?block:1024)*1024;
const width=Number(process.env.HERDR_LOCAL_WORKERS);
const limit=[1,2,4,8].includes(width)?width:4;
const read=constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK;
const create=constants.O_RDWR|constants.O_EXCL|constants.O_CREAT|constants.O_NOFOLLOW;
export const stamp=s=>[s.dev,s.ino,s.size,s.mtimeMs,s.ctimeMs].join(":");
const shared=()=>new Int32Array(new SharedArrayBuffer(12));
function stop(ctrl){ if (ctrl?.aborted) throw Error("ABORTED"); }
async function io(file,out,state,size) {
  return api.transfer(file.fd,out?.fd??-1,state,Math.max(4096,Math.min(blockSize,size)));
}
export async function hashFile(name,ctrl) {
  const file=await fs.open(name,read);
  const state=shared();
  const abort=()=>Atomics.store(state,0,1);
  try {
    if (ctrl) ctrl.abortStream=abort;
    stop(ctrl);
    return await io(file,null,state,blockSize);
  } finally {
    if (ctrl?.abortStream===abort) ctrl.abortStream=null;
    await file.close();
  }
}

async function discard(name,owned) {
  if (!owned) return;
  const st=await fs.lstat(name).catch(e=>{if(e.code!=="ENOENT") throw e;});
  if(st && st.dev===owned.dev && st.ino===owned.ino) await fs.unlink(name);
}

// For resumable operations the public queue owns the partial file once opened.
// Small batches own their staging files and publish via atomic no-clobber links.
export async function stageCopy({srcPath,partPath,size,mtime,sourceStamp,ctrl,progress,verifyPhase,onCreated,mode,privateBatch=false}) {
  const input=await fs.open(srcPath,read);
  const state=shared();
  let out,owned,timer,reported=0;
  const abort=()=>Atomics.store(state,0,1);
  function poll(){
    const bytes=Math.min(size,Atomics.load(state,1)*1024);
    if (bytes>reported) {progress(bytes-reported); reported=bytes;}
    if (Atomics.load(state,2)) verifyPhase?.();
  }
  try {
    stop(ctrl);
    const initial=await input.stat();
    if (!initial.isFile() || stamp(initial)!==sourceStamp || initial.size!==size)
      throw Error("전송 전 원본이 변경됐습니다.");
    let cloneIno=false;
    const leaf=path.basename(partPath);
    if (size>=128*1024*1024 && !privateBatch && api.cloneStage &&
        process.env.HERDR_APFS_CLONE!=="0" && /^\.[a-f0-9-]{36}\.herdr-part$/.test(leaf)) {
      const parent=await fs.open(path.dirname(partPath),read|constants.O_DIRECTORY);
      try {
        stop(ctrl);
        cloneIno=api.cloneStage(input.fd,parent.fd,leaf);
      } finally {await parent.close();}
    }
    const cloned=cloneIno!==false;
    out=await fs.open(partPath,cloned ? read : create,0o600);
    const opened=await out.stat();
    if (cloned && (opened.dev!==initial.dev || !Number.isSafeInteger(opened.ino) ||
        BigInt(opened.ino)!==cloneIno || opened.nlink!==1 || opened.size!==size || !opened.isFile()))
      throw Error("복제 파일이 교체되었거나 상태를 확인할 수 없습니다.");
    owned=opened;
    onCreated?.(owned);
    if (!privateBatch) {
      ctrl.abortStream=abort;
      timer=setInterval(poll,65);
    }
    stop(ctrl);
    let sha256;
    if (cloned) {
      await out.chmod(0o600);
      verifyPhase?.();
      // Compare two independent digests even when APFS initially shares blocks.
      const pair=await Promise.allSettled([io(input,null,state,size),io(out,null,state,size)]);
      for (const result of pair) if(result.status==="rejected") throw result.reason;
      sha256=pair[0].value;
      if (sha256!==pair[1].value) throw Error("SHA-256 mismatch");
    } else sha256=await io(input,out,state,size);
    if (timer) clearInterval(timer);
    if (progress && size>reported) progress(size-reported);
    reported=size;
    if (privateBatch && mode) await out.chmod(mode & 0o777);
    if (mtime>0) await out.utimes(mtime/1000,mtime/1000);
    const checked=await out.stat();
    if (checked.nlink!==1 || checked.size!==size) throw Error("부분 파일 검증 실패");
    return {sha256,owned:checked,cloned};
  } catch (e) {
    if (privateBatch) await discard(partPath,owned);
    throw e;
  } finally {
    if (timer) clearInterval(timer);
    if (ctrl?.abortStream===abort) ctrl.abortStream=null;
    await Promise.all([input.close(),out?.close()]);
  }
}

// A batch never overwrites a file. Any collision goes through the usual UI.
// Only new, small local files qualify. Bounded groups keep pauses responsive.
export async function smallBatch(files,job,ctrl,done) {
  const run=async f=>{
    const srcPath=path.join(job.sourcePath,f.rel), dest=path.join(job.destPath,f.rel);
    if (await fs.lstat(dest).catch(e=>{if(e.code!=="ENOENT") throw e;})) return false;
    const partPath=path.join(path.dirname(dest),"."+randomUUID()+".herdr-part");
    const {owned}=await stageCopy({srcPath,partPath,size:f.size,mtime:f.mtime,mode:f.mode,sourceStamp:f.stamp,ctrl,privateBatch:true});
    try {
      stop(ctrl);
      const [src,part]=await Promise.all([fs.lstat(srcPath),fs.lstat(partPath)]);
      if (stamp(src)!==f.stamp || stamp(part)!==stamp(owned) || !part.isFile() || part.nlink!==1)
        throw Error("전송 후 파일 변경 감지");
      stop(ctrl);
      try {await fs.link(partPath,dest);}
      catch(e){if(e.code==="EEXIST") return false;throw e;}
      return true;
    } finally {await discard(partPath,owned);}
  };
  for(let i=0;i<files.length;i+=limit) {
    stop(ctrl);
    const group=files.slice(i,i+limit);
    const states=await Promise.allSettled(group.map(run));
    for(const [idx,res] of states.entries()){
      if(res.status==="fulfilled"){
        if(res.value) done(group[idx]);
      }
    }
    const error=states.find(r=>r.status==="rejected");
    if(error) throw error.reason;
    stop(ctrl);
  }
}
