import {readFileSync, existsSync} from "node:fs";
import {spawn} from "node:child_process";
import {deflateSync} from "node:zlib";
import {fileURLToPath} from "node:url";
import {sshArgs,target,sshError} from "./ssh.mjs";

const source=name=>readFileSync(new URL("./"+name+".pl",import.meta.url),"utf8");
const identity=source("identity");
const program = [identity,source("manifest"),source("runner"),
  "$main::identity_code=MIME::Base64::decode_base64('"+Buffer.from(identity).toString("base64")+"');",
  source("driver")].join("\n");
const payload = deflateSync(program).toString("base64");
// Constant bootstrap only. No endpoint, path or job data is shell-expanded.
const bootstrap = 'eval uncompress(decode_base64(shift)); die $@ if $@';
const perlFlags=["-MMIME::Base64","-MCompress::Zlib"];
const worker = "perl "+perlFlags.join(" ")+" -e '"+bootstrap+"' -- "+payload;
const bundled = fileURLToPath(new URL("../bin/rsync",import.meta.url));
// A GUI may have a different PATH from the terminal that ran the installer.
// Only a local worker uses the local rsync selection.
function installedRsync() {
  const record = new URL("../.herdr-install.json",import.meta.url);
  try {
    const {rsync} = JSON.parse(readFileSync(record,"utf8"));
    if (typeof rsync === "string" && rsync.startsWith("/") && !/[\r\n\0]/.test(rsync)) return rsync;
  } catch { /* Unmanaged installations use regular discovery. */ }
  return existsSync(bundled) ? bundled : undefined;
}

function startWorker(node) {
  if (node.via) throw Error("hc via 연결은 기존 방식만 지원합니다.");
  const remote = node.endpoint !== "local";
  const env = {...process.env};
  if (!remote && !env.HERDR_RSYNC && process.platform==="darwin") {
    const rsync=installedRsync();
    if (rsync) env.HERDR_RSYNC=rsync;
  }
  for(const k of ["PERL5OPT","PERL5LIB","PERLLIB","PERL_UNICODE","PERLIO"])delete env[k];
  return spawn(remote?"ssh":"/usr/bin/perl", remote ?
    [...sshArgs,"--",target(node.target),worker] : [...perlFlags,"-e",bootstrap,"--",payload],
    {shell:false,stdio:["pipe","pipe","pipe"],env});
}

export function rpc(node, request, ctrl, progress) {
  const remote = node.endpoint !== "local";
  const running = request.op === "run";
  if (node.via) throw Error("hc via 연결은 기존 방식만 지원합니다.");
  return new Promise((resolve,reject)=>{
    const child=startWorker(node);
    let pending="", diagnostic="", result, failure, stopped=false, deadline;
    const timeout = ["probe","hop","status","stop"].includes(request.op) ? 35000 : 0;
    if (timeout) deadline=setTimeout(()=>{failure=Error("사전 확인 시간 초과");child.kill();},timeout);
    const stop=()=>{
      if (stopped) return;
      stopped=true;
      child.stdin.end("STOP\n");
      deadline=setTimeout(()=>child.kill(),15000);
    };
    if (running && ctrl) ctrl.abortStream=stop;
    child.stderr.setEncoding("utf8").on("data",s=>{diagnostic=(diagnostic+s).slice(-8192);});
    child.stdout.setEncoding("utf8").on("data",s=>{
      pending+=s;
      let pos;
      while ((pos=pending.indexOf("\n"))>=0) {
        let line=pending.slice(0,pos); pending=pending.slice(pos+1);
        try {
          const data=JSON.parse(line);
          if (data.progress) progress?.(data.progress);
          else if (data.error) failure=Error(data.error);
          else if (data.result) result=data.result;
        } catch {failure=Error("엔드포인트 응답 형식 오류");}
      }
    });
    child.on("error",()=>{failure=Error(remote?"SSH 실행 실패":"로컬 Perl 실행 실패");});
    child.stdin.on("error",()=>{});
    child.on("close",code=>{
      clearTimeout(deadline);
      if (ctrl?.abortStream===stop) ctrl.abortStream=null;
      if (failure) return reject(failure);
      if (result && code===0) return resolve(result);
      const missing = /perl.*(not found|No such file|command not found)|Can't locate .+\.pm in @INC/i.test(diagnostic);
      const err = Error(missing?"Perl 또는 필수 모듈 미설치":remote?sshError(diagnostic):"로컬 작업 상태 미확인");
      if (missing) err.noPerl=true;
      reject(err);
    });
    child.stdin.write(JSON.stringify({...request,expected:node.id})+"\n");
    if (!running) child.stdin.end();
    else if (ctrl?.aborted) stop();
  });
}

// A bounded lifetime: one job, one node object per channel. Identity is
// verified afresh by the driver on every operation. A lost write is NEVER
// replayed. run, stop, status and receipt keep their independent transports.
export function metadataSession(){
  const workers=new Map();
  function connect(node){
    const child=startWorker(node);
    let pending=null, buffer="", diagnostic="", closed=false;
    function fail(error){
      closed=true;
      if(pending){clearTimeout(pending.timer);pending.reject(error);pending=null;}
      child.stdin.end();
    }
    child.stderr.setEncoding("utf8").on("data",s=>{diagnostic=(diagnostic+s).slice(-8192);});
    child.stdout.setEncoding("utf8").on("data",s=>{
      buffer+=s;
      const end=buffer.indexOf("\n");
      if(end<0) return;
      if(!pending || end!==buffer.length-1) return fail(Error("지원하지 않는 응답"));
      let res;
      try {res=JSON.parse(buffer);} catch {return fail(Error("엔드포인트 응답 형식 오류"));}
      buffer="";
      const reply=pending;
      pending=null;
      clearTimeout(reply.timer);
      if(res?.error || !res?.result) reply.reject(Error(res?.error||"작업 상태 미확인"));
      else reply.resolve(res.result);
    });
    child.stdin.on("error",()=>fail(Error("엔드포인트 쓰기 오류")));
    child.on("error",()=>fail(Error("검사 프로세스를 실행할 수 없습니다.")));
    child.on("close",()=>fail(Error(node.endpoint==="local"?"로컬 작업 상태 미확인":sshError(diagnostic))));
    return {
      call(req) {
        if(closed || pending) throw Error("작업 연결 상태를 확인하세요.");
        const line=JSON.stringify({...req,expected:node.id,session:true})+"\n";
        return new Promise((resolve,reject)=>{
          const timer=["probe","hop"].includes(req.op) ? setTimeout(()=>{
            fail(Error("사전 확인 시간 초과"));child.kill();
          },35000) : null;
          pending={resolve,reject,timer};
          child.stdin.write(line);
        });
      },
      close(){if(!closed) child.stdin.end();}
    };
  }
  return {
    call(node,req){
      if(!node.id || !["probe","hop","scan","inspect","prepare","hash","commit"].includes(req.op))
        throw Error("검증되지 않은 메타데이터 요청");
      if(!workers.has(node)) workers.set(node,connect(node));
      return workers.get(node).call(req);
    },
    close(){for(const worker of workers.values()) worker.close();workers.clear();}
  };
}
