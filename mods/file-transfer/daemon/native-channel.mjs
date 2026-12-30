// One authenticated OpenSSH process per endpoint. Never send shell arguments
// derived from a file name. Unsupported peers opt out BEFORE the first request.
import {spawn} from "node:child_process";
import {createRequire} from "node:module";
import {readFileSync,closeSync,constants as F} from "node:fs";
import fs from "node:fs/promises";
import {sshArgs,sshError,target} from "./ssh.mjs";
import {stamp} from "./native-io.mjs";

let api;
if (process.platform==="darwin" && process.arch==="arm64") {
  try {api=createRequire(import.meta.url)("../bin/herdr-pump.node");} catch {}
}
export const available=!!api && ["openPair","shutdown","readLine","write","pump"].every(n=>typeof api[n]==="function");
const source=readFileSync(new URL("./native-agent.sh",import.meta.url),"utf8");
function shellCommand(script) {
  return "if command -v bash >/dev/null 2>&1; then exec bash --noprofile --norc -c '"+
    script.replaceAll("'","'\\''")+"' 2>/dev/null; else printf 'UNSUPPORTED\\n'; fi";
}
const command=shellCommand(source);
// A shell-only compatibility channel must prove the same identity before use.
export const identityCommand=shellCommand(source.split("# Each UTF-8 byte")[0]);
const hashTimeout=size=>Math.min(2_147_483_647,35000+Math.ceil(size/1048576)*1000);
const text=new TextDecoder("utf-8",{fatal:true});
const base64=s=>text.decode(Buffer.from(s,"base64"));
const pathToken=p=>{
  if(typeof p!=="string"||!p.startsWith("/")||!p.isWellFormed()||p.includes("\0")||p.split("/").includes("..")||Buffer.byteLength(p)>4096)
    throw Error("지원되지 않는 파일 경로입니다.");
  return Buffer.from(p).toString("hex").replace(/../g,b=>"\\x"+b);
};
const errors={PATH:"잘못된 경로",STAT:"파일 정보 확인 실패",CHANGED:"원본 또는 부분 파일이 변경되었습니다.",
  SOURCE:"원본 읽기 불가 또는 링크·특수 파일",DEST:"대상 폴더 쓰기 불가 또는 링크",EXISTS:"대상 충돌",
  OPEN:"파일 열기 실패",TIME:"수정 시각 적용 실패",HASH:"SHA-256 검사 실패",MODE:"파일 권한 변경 실패",
  PUBLISH:"파일 적용 실패",REMOVE:"임시 파일 정리에 실패했습니다."};
function parseStat(fields) {
  const [dev,ino,length,mt,ct,attr,links]=fields;
  if (![dev,ino,length,links].every(s=>/^\d+$/.test(s)) || ![mt,ct].every(s=>/^-?\d+\.\d{9}$/.test(s)) ||
      !/^[\da-f]+$/i.test(attr) || !Number.isSafeInteger(Number(length))) throw Error("잘못된 원격 파일 정보");
  const mode=parseInt(attr,16),kind=mode&0o170000,dir=kind===0o040000;
  return {exists:true,dir,link:kind===0o120000,special:!dir&&kind!==0o100000,nlink:Number(links),
    size:dir?0:Number(length),mode:mode&0o7777,mtime:Math.trunc(Number(mt)*1000),
    stamp:[dev,ino,length,mt.replace(".",""),ct.replace(".","")].join(":")};
}
const validOwner=id=>typeof id==="string"&&/^\d+:\d+$/.test(id);
const hashOf=line=>{
  if(!/^HASH [a-f0-9]{64}$/.test(line))throw Error("원격 SHA-256 확인 불가");
  return line.slice(5);
};
export class NativeChannel {
  constructor(name, launch=spawn) {
    const args=[...sshArgs,"--",target(name),command];
    const [socket,child]=api.openPair();
    this.fd=socket; this.tail=""; this.closed=false; this.active=false;
    this.chain=Promise.resolve();
    try {
      this.proc=launch("ssh",args,{stdio:[child,child,"pipe"],shell:false,windowsHide:true});
    } catch(e) {closeSync(socket);throw e;}
    finally {closeSync(child);}
    this.proc.stderr.on("data",s=>{this.tail=(this.tail+s.toString()).slice(-4096);});
    this.proc.on("error",()=>this.close());
    this.proc.on("close",()=>this.close());
  }
  // Never close or reuse a descriptor while a worker is reading/writing it.
  close() {
    if(this.closed) return this.finished;
    this.closed=true;
    try {api.shutdown(this.fd);} catch {}
    if(this.proc.exitCode===null && !this.proc.signalCode) this.proc.kill("SIGTERM");
    this.finished=this.chain.then(()=>{closeSync(this.fd);});
    return this.finished;
  }
  serial(fn) {
    const run=this.chain.then(async()=>{
      if(this.closed) throw Error("SSH 연결이 끊겼습니다.");
      try {return await fn();}
      catch(e){this.close();throw e;}
    });
    this.chain=run.catch(()=>{});
    return run;
  }
  async line(max=65536,timeout=35000) {
    let line;
    const deadline=setTimeout(()=>this.close(),timeout);
    try {line=await api.readLine(this.fd,max);}
    finally {clearTimeout(deadline);}
    if(line.startsWith("ERR ")) throw Object.assign(Error(errors[line.slice(4)]||"원격 파일 작업 실패"),{definite:true});
    return line;
  }
  async request(tokens,max,timeout) {
    await api.write(this.fd,Buffer.from(tokens.join(" ")+"\n"));
    return this.line(max,timeout);
  }
  handshake(expected) {
    return this.serial(async()=>{
      let hello;
      try {hello=await this.line();}
      catch{throw Error(sshError(this.tail));}
      if(hello==="UNSUPPORTED")return false;
      const parts=/^HERDR1 ([a-f0-9]{64}) ([A-Za-z0-9_.-]+)$/.exec(hello);
      if(!parts||expected&&expected!==parts[1])throw Error("서버 또는 계정 신원 변경");
      this.id=parts[1];this.user=parts[2];
      return true;
    });
  }
  async probe({sources,dest,expected}) {
    if(expected && this.id!==expected) throw Error("서버 또는 계정 신원 변경");
    return this.serial(async()=>{
      const result={id:this.id,user:this.user,nativeSSH:true};
      const probe=async(op,p)=>{
        const [tag,...fields]=(await this.request([op,pathToken(p)])).split(" ");
        if(tag!=="PROBE"||fields.length!==8)throw Error("원격 경로 검사 실패");
        const resolved=base64(fields.pop());
        if(!resolved.endsWith("\0")||!resolved.startsWith("/"))throw Error("경로 해석 실패");
        const stat=parseStat(fields);
        return {...stat,path:resolved.slice(0,-1),mtime:stat.mtime/1000};
      };
      if(dest)result.dest=(await probe("DST",dest)).path;
      if(sources){
        result.sources=[];
        for(const p of sources)result.sources.push(await probe("SRC",p));
      }
      return result;
    });
  }
  stat(p) {
    return this.serial(async()=>{
      const line=await this.request(["STAT",pathToken(p)]);
      if(line==="MISSING")return {exists:false};
      if(!line.startsWith("STAT "))throw Error("잘못된 원격 응답");
      return parseStat(line.slice(5).split(" "));
    });
  }
  list(p,hidden) {
    return this.serial(async()=>{
      const [tag,name,payload]=(await this.request(["LIST",p?pathToken(p):"HOME",hidden?1:0],4*1024*1024)).split(" ");
      if(tag!=="LIST"||!name||payload===undefined)throw Error("파일 목록 확인 실패");
      const fields=base64(payload).split("\0");
      if(fields.pop()!==""||fields.length%6!==0)throw Error("불완전한 파일 목록");
      const entries=[];
      for(let i=0;i<fields.length&&entries.length<5000;i+=6){
        const [item,type,targetType,length,mtime,mode]=fields.slice(i,i+6);
        if(!item||item.includes("/")||!Number.isFinite(+mtime)||!Number.isSafeInteger(+length))throw Error("잘못된 파일 목록");
        const dir=type==="d" || type==="l"&&targetType==="d";
        entries.push({name:item,dir,link:type==="l",targetDir:dir,
          size:dir?0:Number(length),mtime:Math.trunc(Number(mtime)*1000),mode:parseInt(mode,8)});
      }
      return {path:base64(name),entries,truncated:fields.length>30000};
    });
  }
  hash(p,size) {
    return this.serial(async()=>({sha256:hashOf(await this.request(["HASH",pathToken(p)],undefined,
      Number.isSafeInteger(size)?hashTimeout(size):600000))}));
  }
  publish(req) {
    return this.serial(async()=>{
      const {path,to,remoteOwner,mode,size,replace,targetStamp}=req;
      if(!validOwner(remoteOwner)||!Number.isSafeInteger(size)||size<0)throw Error("임시 파일 신원 불일치");
      if(replace && !/^\d+:\d+:\d+:-?\d+:-?\d+$/.test(targetStamp)) throw Error("기존 대상 정보 불일치");
      const result=await this.request(["PUBLISH",pathToken(path),pathToken(to),remoteOwner,size,
        ((mode??0o600)&0o777).toString(8).padStart(3,"0"),replace?targetStamp:"NEW"]);
      if(result!=="OK")throw Error("원격 적용 상태 미확인");
    });
  }
  finishLink(p,to,id) {
    return this.serial(async()=>{
      if(!validOwner(id)||await this.request(["FINISH",pathToken(p),pathToken(to),id])!=="OK")
        throw Error("부분 파일 정리 상태 미확인");
    });
  }
  discard(p,id) {
    return this.serial(async()=>{
      if(!validOwner(id)||await this.request(["DROP",pathToken(p),id])!=="OK")throw Error("원격 임시 파일 확인 실패");
    });
  }
  transfer({upload,local,remote,size,mtime,offset,owner,sourceStamp,ctrl,onCreated,progress}) {
    return this.serial(async()=>{
      if(ctrl.aborted || ![size,offset].every(n=>Number.isSafeInteger(n)&&n>=0) || offset>size)throw Error("전송 중단 또는 범위 오류");
      if(upload && owner && !validOwner(owner.remote))throw Error("이전 부분 파일의 신원을 확인할 수 없습니다.");
      const flags=F.O_NOFOLLOW|F.O_NONBLOCK|(upload?F.O_RDONLY:F.O_RDWR|(owner?0:F.O_EXCL|F.O_CREAT));
      const file=await fs.open(local,flags,0o600);
      const state=new Int32Array(new SharedArrayBuffer(8));
      const stop=()=>{Atomics.store(state,0,1);this.close();};
      this.active=true;
      ctrl.abortStream=stop;
      let timer,reported=0;
      try {
        const st=await file.stat();
        if(!st.isFile()|| (upload ? stamp(st)!==sourceStamp || st.size!==size :
            st.nlink!==1 || st.size!==offset || (owner && (owner.dev!==st.dev || owner.ino!==st.ino))))throw Error("전송 전 파일 변경 감지");
        if(!upload)onCreated({dev:st.dev,ino:st.ino});
        if(ctrl.aborted)throw Error("ABORTED");
        const count=size-offset;
        const reply=await this.request([upload?"PUT":"GET",pathToken(remote),count,offset,
          Number.isSafeInteger(mtime)&&mtime>0?mtime:0,owner?.remote||"NEW"]);
        if(!reply.startsWith("GO "))throw Error("잘못된 SSH 전송 응답");
        const token=reply.slice(3);
        if(upload){
          if(!validOwner(token)||owner&&owner.remote!==token)throw Error("원격 부분 파일 교체 감지");
          onCreated({remote:token});
        } else if(token!==String(size))throw Error("전송 직전 크기 변경 감지");
        timer=setInterval(()=>{
          const done=Math.min(count,Atomics.load(state,1)*1024);
          if(done>reported){progress(done-reported);reported=done;}
        },75);
        const sent=await api.pump(this.fd,file.fd,upload,count,offset,state);
        clearInterval(timer);
        if(count>reported)progress(count-reported);
        const digest=hashOf(await this.line(undefined,hashTimeout(size)));
        if(!offset && sent!==digest)throw Error("SHA-256 mismatch");
        if(ctrl.aborted)throw Error("ABORTED");
        if(!upload&&mtime>0)await file.utimes(mtime/1000,mtime/1000);
        return {sha256:digest,received:upload?null:await file.stat()};
      } finally {
        this.active=false;
        clearInterval(timer);
        if(ctrl.abortStream===stop)ctrl.abortStream=null;
        await file.close();
      }
    });
  }
}
