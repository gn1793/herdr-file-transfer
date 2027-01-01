import path from "node:path";
import { alias } from "../mods/file-transfer/daemon/ssh.mjs";
import { formatBytes } from "../mods/file-transfer/helpers.js";
import { bindInput } from "./mouse-input.mjs";
import { actionLabels, queueView, statusOf } from "./queue-view.mjs";

const ESC = "\x1b[";
const clean = value => String(value ?? "").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "?");
const wide = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe6f\uff01-\uff60\uffe0-\uffe6\p{Extended_Pictographic}\u{20000}-\u{3ffff}]/u;
const charWidth = ch => wide.test(ch) ? 2 : /\p{M}/u.test(ch) ? 0 : 1;
const measure = s => [...clean(s).normalize()].reduce((n,ch) => n + charWidth(ch), 0);
function cell(value, width, style = "") {
  let text = "", left = width;
  for (const ch of clean(value).normalize()) {
    const size = charWidth(ch);
    if (size > left) break;
    text += ch;
    left -= size;
  }
  text += " ".repeat(left);
  return style ? ESC + style + "m" + text + ESC + "0m" : text;
}
const edge="38;2;99;181;162", rule="38;2;70;81;93", dim="38;2;163;175;191";
const bright="1;38;2;242;245;247", normal="38;2;230;230;230", blue="38;2;163;217;255";
const accent="1;38;2;140;226;203", alert="1;38;2;255;219;144", red="38;2;255;157;157";
const button="38;2;198;207;216", selected=accent+";48;2;33;53;55", green=accent;
const host = e => e === "local" ? "Local" : e;
const clamp = (n, count) => Math.max(0, Math.min(count - 1, n));
const offset = (i, rows, count) => Math.max(0, Math.min(i - Math.floor(rows / 2), count - rows));

const pendingStatus = s => ["running","queued","scanning","verifying","pausing","cancelling"].includes(s);
const terminal = s => ["cancelled","completed","failed","unknown"].includes(s);
const location = p => p.endpoint + "\0" + p.path;
const join = (p,e) => path.posix.join(p.path,e.name);
const textViews = ["path","alias","find","mkdir","rename"];
const entryList = p => p.marked.size ? p.entries.filter(e=>p.marked.has(e.name)) : [p.entries[p.index]].filter(Boolean);
const fitTail = (s,width) => {
  let n=0, tail="";
  for(const c of [...clean(s)].reverse()){
    n+=charWidth(c);
    if(n>width) return "…"+[...tail].slice(1).join("");
    tail=c+tail;
  }
  return tail;
};
function stamp(v) {
  if(!v) return "";
  const d = new Date(v<1e11?v*1000:v);
  if(isNaN(d)) return "";
  const pad=x=>String(x).padStart(2,"0");
  return pad(d.getMonth()+1)+"."+pad(d.getDate())+" "+pad(d.getHours())+":"+pad(d.getMinutes());
}

function localPath(p) {
  const home = process.env.HOME;
  if (p.endpoint==="local" && home && (p.path===home || p.path?.startsWith(home+"/")))
    return "~"+p.path.slice(home.length);
  return p.path || "~";
}

function bordered(lines,w) {
  const border = s => cell(s,w+2,edge);
  const side = cell("│",1,edge);
  return [border("╭"+"─".repeat(w)+"╮"), ...lines.map(line=>side+line+side),
    border("╰"+"─".repeat(w)+"╯")].join("\r\n");
}

export async function runTui(client,{left,right,aliases=[],input=process.stdin,out=process.stdout}){
  if(!input.isTTY||!out.isTTY) throw Error("Open hft in an interactive terminal.");
  const panes=[left,right].map(p=>({...p,index:0,top:0,entries:[],marked:new Set(),rev:0,anchor:null}));
  const hosts=["local",...aliases.map(a=>"ssh:"+a),null];
  let active=0, view="files", cursor=0, edit="", note="", busy="", draft=null, hits=[], gesture=null, lastClick=null;
  let jobs=[], summary={}, pending=[], next=0, qstart=0, qtop=0, qrows=0, nfiles=0, listRows=0;
  let timer, polling=false, pollAgain=false, finished=false, finish, lastFrame, pasting=false, cleanup;
  let conflict="rename", engine="auto", auto=true, jobStart=0;
  const moreActions = () => [
    ["홈 폴더","home"], ["새로고침","refresh"], ["이름 변경","rename"],
    [panes[active].hidden?"숨김 파일 감추기":"숨김 파일 표시","hidden"],
    ["삭제…","delete"], ["전송 엔진  ·  "+(engine==="auto"?"자동":engine),"engine"],
    ["완료된 전송 기록 지우기","clear"]
  ];
  const done=new Promise(resolve=>{finish=()=>{finished=true; resolve();};});
  const dirty=new Set();
  const show=(mode,i=0)=>{view=mode;cursor=i;gesture=null;lastClick=null;note="";edit="";};
  const width=()=>Math.max(1,out.columns-1);
  const batch=()=>[...pending,...jobs];
  const prompt=m=>{show(m);if(m==="rename") edit=panes[active].entries[panes[active].index]?.name||"";};
  async function load(p,folder=p.path,endpoint=p.endpoint,hidden=p.hidden,refresh=false){
    const token=++p.rev;
    const listing=await client.list({endpoint,path:folder,showHidden:!!hidden});
    if(finished||token!==p.rev) return;
    if(refresh && (gesture || view!=="files" || busy)){dirty.add(location(p));return;}
    const entries=listing.entries.sort((a,b)=>Number(!!b.dir)-Number(!!a.dir)||a.name.localeCompare(b.name));
    const same=endpoint===p.endpoint&&p.path===listing.path;
    const name=p.entries[p.index]?.name;
    const index=same?Math.max(0,entries.findIndex(e=>e.name===name)):0;
    const marked=refresh?new Set(entries.filter(e=>p.marked.has(e.name)).map(e=>e.name)):new Set();
    Object.assign(p,{...listing,endpoint,entries,hidden,index,marked,ready:true,anchor:null,top:same?p.top:0});
  }
  async function task(label,act){
    busy=label; note="";gesture=null;draw();
    try{await act();}catch(e){note=String(e.message||e);}
    finally{busy="";draw();}
  }
  function openPane(side,folder,endpoint,hidden){
    const p=panes[side]; active=side;lastClick=null;
    return task("폴더 읽는 중…",()=>load(p,folder,endpoint,hidden));
  }
  function refreshDirty(){
    if(finished||view!=="files"||gesture||busy||!dirty.size)return;
    for(const key of [...dirty]){
      dirty.delete(key);
      for(const p of panes) if(location(p)===key){
        void load(p,p.path,p.endpoint,p.hidden,true).catch(e=>{note=e.message;}).finally(draw);
      }
    }
  }
  let initialized=false;
  async function poll(){
    if(finished)return;
    if(polling){pollAgain=true;return;}
    polling=true;
    clearTimeout(timer);
    try{
      const snap=await client.queue(), id=jobs[cursor]?.id, prior=new Map(jobs.map(j=>[j.id,j.status]));
      jobs=snap.jobs.slice().reverse(); summary=snap.summary||{};
      if(view==="jobs")cursor=Math.max(0,jobs.findIndex(j=>j.id===id));
      if(initialized) for(const j of jobs) if(terminal(j.status)&&prior.get(j.id)!==j.status)
        dirty.add(j.destEndpoint+"\0"+j.destDir);
      initialized=true;
      refreshDirty();
    }catch(e){note=e.message;}
    finally{
      polling=false;draw();
      if(!finished){
        const ms=pollAgain?0:pending.length||jobs.some(j=>pendingStatus(j.status))?400:1700;
        pollAgain=false;timer=setTimeout(poll,ms);
      }
    }
  }
  function itemsFor(p,dest,files,destDir=dest.path){
    if(!p.ready||!dest.ready||!files.length)throw Error("양쪽 패널을 연결한 뒤 파일을 선택하세요.");
    if(p.endpoint===dest.endpoint&&p.path===destDir)throw Error("다른 도착 폴더를 선택하세요.");
    return files.map(e=>({sourceEndpoint:p.endpoint,sourcePath:join(p,e),destEndpoint:dest.endpoint,destDir,
      kind:e.dir?"dir":"file",size:e.size}));
  }
  async function send(side,files,destDir,immediate){
    const p=panes[side],dest=panes[1-side];
    let items;
    try{items=itemsFor(p,dest,files,destDir);}catch(e){note=e.message;draw();return;}
    const opts={items,conflictPolicy:immediate?conflict:"ask",engine,route:"auto"};
    if(!immediate)return task("전송 경로 확인 중…",async()=>{
      const plan=await client.plan(opts);
      if(!plan?.planId)throw Error(plan.reason||"사용 가능한 전송 경로가 없습니다.");
      draft={plan,items}; show("review");
    });
    const localId="preview-"+(++next);
    const request={...items[0],id:localId,itemCount:items.length,status:"scanning",totalBytes:0,transferredBytes:0,
      preflight:true,label:"Checking route",cancelled:false};
    pending.unshift(request);
    const selected=new Set(files.map(e=>e.name));
    for(const name of selected)p.marked.delete(name);
    qstart=0;note="전송 경로 확인 중…  "+files.length+" → "+destDir;draw();
    try{
      const plan=await client.plan(opts);
      if(request.cancelled||finished)return;
      if(!plan?.planId)throw Error(plan?.reason||"사용 가능한 전송 경로가 없습니다.");
      request.sending=true;
      const result=await client.enqueue({planId:plan.planId});
      if(request.cancelled){
        for(const jobId of result.jobIds||[])await client.queueAction({jobId,action:"cancel"});
      }else note=(plan.route==="relay"?"Mac 경유  ·  ":"")+files.length+"개를 대기열에 추가했습니다  →  "+host(items[0].destEndpoint);
    }catch(e){if(!request.cancelled)note=e.message;}
    finally{pending=pending.filter(j=>j.id!==localId);await poll();draw();}
  }
  async function control(id,action){
    if(action==="jobs"){show(view==="jobs"?"files":"jobs");draw();return;}
    const pre=pending.find(j=>j.id===id);
    if(pre){
      if(action==="cancel"){
        pre.cancelled=true;
        if(!pre.sending)pending=pending.filter(j=>j!==pre);
        note="취소를 요청했습니다.";draw();
      }
      return;
    }
    if(!jobs.some(j=>j.id===id))return;
    try{
      if(action==="skip"||action==="rename")await client.resolveConflict({jobId:id,resolution:action});
      else await client.queueAction({jobId:id,action});
      note=action==="cancel"?"취소를 요청했습니다.":"";
    }catch(e){note=e.message;}
    finally{await poll();draw();}
  }
  function keepVisible(p,n){
    if(p.index<p.top)p.top=p.index;
    if(p.index>=p.top+n)p.top=p.index-n+1;
    p.top=clamp(p.top,Math.max(1,p.entries.length-n+1));
  }
  function draw(){
    if(finished)return;
    // Work in the interior coordinate system. Mouse events are translated once.
    const w=width()-2, height=(out.rows||24)-2;
    hits=[];
    if(w<59||height<10){
      lastFrame=undefined;out.write(ESC+"H"+ESC+"J"+cell("최소 62 × 12칸이 필요합니다.  q 종료",width()));return;
    }
    const lines=[];
    const hit=(x,y,wid,data)=>hits.push({x,y,w:wid,...data});
    const line=(s,style=normal)=>lines.push(cell(s,w,style));
    const pad=w>=100?3:1;
    const divider=()=>line(" ".repeat(pad-1)+"─".repeat(w-2*pad+2),rule);
    const tools=(x,y,ww,side,buttons,rest="")=>{
      let row="",k=0;
      for(const [label,what,style=button] of buttons){
        const len=measure(label)+2;
        if(k+len>ww) continue;
        hit(x+k,y,len,{what,side});
        row+=cell(" "+label+" ",len,style);k+=len;
        if(k<ww){row+=" ";k++;}
      }
      return row+cell(rest,ww-k,dim);
    };
    let tip="";
    if(view==="files"){
      const between=panes.every(p=>p.endpoint!=="local");
      const roomy=height>=29, compact=height<16;
      const autoText=auto?"자동 전송 켜짐":"자동 전송 꺼짐";
      const clash="중복 시 "+({rename:"이름 변경",skip:"건너뛰기",ask:"질문"})[conflict];
      const a=measure(autoText), b=measure(clash), gap=w>=80?7:3;
      const start=w-pad-a-gap-b;
      hit(start,0,a,{what:"auto"});
      hit(w-pad-b,0,b,{what:"conflict"});
      lines.push(cell(" ".repeat(pad)+"File Transfer",start,bright)
        +cell(autoText,a,auto?dim:alert)+cell(" ".repeat((gap-1)/2)+"·",gap,dim)+cell(clash,b,dim)+cell("",pad));
      if(!compact)divider();

      // File rows, queue and click targets all use the same live geometry.
      qrows=roomy?Math.min(11,2*Math.floor(height/8)+1):Math.max(2,Math.floor(height*.2));
      qtop=height-qrows-(compact?2:3);
      const first=lines.length+2+Number(!compact)+(roomy?2:0);
      const end=qtop-(roomy?2:compact?0:1);
      const actionsY=end-(roomy?2:1);
      nfiles=actionsY-first-Number(roomy);
      const size=Math.floor((w-1)/2);
      const bodies=panes.map((p,side)=>{
        const x=side?size+1:0, ww=side?w-size-1:size, focus=active===side;
        const dest=gesture?.dragging&&gesture.to?.side===side;
        const body=[], inset=ww>=49?2:1, span=ww-inset*2;
        const blank=()=>body.push(cell("",ww));
        const inside=s=>body.push(cell("",inset)+s+cell("",inset));
        if(roomy)blank();
        const title=(focus?"› ":"  ")+host(p.endpoint).replace(/^ssh:/,"");
        const badge=p.marked.size?p.marked.size+"개 선택":p.truncated?p.entries.length+"개 이상":
          p.hidden?"숨김 표시":p.endpoint==="local"?"":"SSH";
        const info=badge?measure(badge)+1:0;
        const hostCols=Math.min(Math.floor(span*.4),measure(title)+(span>=40?3:1));
        const pathCols=span-hostCols-info;
        const y=lines.length+body.length;
        hit(x+inset,y,hostCols,{what:"host",side});
        hit(x+inset+hostCols,y,pathCols,{what:"path",side});
        inside(cell(title,hostCols,focus||dest?accent:bright)+cell(fitTail(localPath(p),pathCols),pathCols,normal)
          +cell(badge?" "+badge:"",info,dim));
        if(roomy)blank();

        const dateCols=span>=42?Math.min(18,span-29):0;
        const sizeCols=span>=36?10:8, nameCols=span-sizeCols-dateCols;
        const right=(s,n)=>" ".repeat(Math.max(0,n-measure(s)))+s;
        const row=(name,amount,date,style,substyle)=>{
          inside(cell(name,nameCols,style)+cell(right(amount,sizeCols),sizeCols,substyle)
            +(dateCols?cell(right(date,dateCols),dateCols,substyle):""));
        };
        row("  이름","크기","수정한 날짜",dim,dim);
        if(!compact)inside(cell("─".repeat(span),span,rule));

        keepVisible(p,nfiles);
        for(let i=0;i<nfiles;i++){
          const idx=p.top+i, e=p.entries[idx];
          hit(x,first+i,ww,{what:"entry",side,idx,box:x+inset-2});
          if(!e){inside(cell(!idx?(p.ready?"  빈 폴더":"  연결 대기"):"",span,dest?accent:dim));continue;}
          const mark=p.marked.has(e.name), cursor=idx===p.index&&focus;
          const hover=dest&&gesture.to.idx===idx;
          const style=hover||cursor?selected:mark?accent:e.dir?blue:normal;
          const name=(mark?"✓ ":cursor?"› ":"  ")+e.name+(e.link?"@":e.dir?"/":"");
          row(name,e.dir?"":formatBytes(e.size),stamp(e.mtime),style,hover||cursor?selected:mark?accent:dim);
        }
        if(roomy)blank();

        const short=span<42;
        const actions=[[short?"상위":"상위 폴더","parent"],[short?"새폴더":"새 폴더","mkdir"],
          ["찾기","find"],[short?"⋯":"더보기","more"]];
        const sendLabel=side?"← 전송":"전송 →";
        const sendWidth=measure(sendLabel);
        const separation=short?1:span>=52?4:2;
        let toolbar=short?"":"  ", pos=toolbar.length;
        for(const [label,what] of actions){
          const n=measure(label);
          hit(x+inset+pos,actionsY,n,{what,side});
          toolbar+=cell(label,n,dim)+" ".repeat(separation);
          pos+=n+separation;
        }
        hit(x+inset+span-sendWidth,actionsY,sendWidth,{what:"send",side});
        inside(toolbar+cell("",span-sendWidth-pos)+cell(sendLabel,sendWidth,focus?accent:dim));
        if(roomy)blank();
        return body;
      });
      bodies[0].forEach((s,i)=>lines.push(s+cell("│",1,rule)+bodies[1][i]));
      if(!compact)divider();
      if(roomy)line("");
      const q=queueView({jobs:batch(),summary:{...summary,activeCount:(summary.activeCount||0)+pending.length},
        width:w-2*pad,height:qrows,offset:qstart,cell,spaced:roomy});
      qstart=q.offset;
      for(const s of q.lines)lines.push(cell("",pad)+s+cell("",pad));
      for(const h of q.hits)hit(pad+h.x,qtop+h.y,h.w,{what:"queue",id:h.jobId,action:h.action});
      if(gesture?.dragging)tip="다른 패널에 놓아 복사   Esc 취소";
      else if(between)tip="SSH → SSH 전송에서 Mac을 경유할 수 있습니다.";
    }else if(view==="more"){
      line(" File Transfer    /    "+host(panes[active].endpoint),bright);
      line(" 더보기",accent);
      const actions=moreActions();
      listRows=height-4;
      const start=offset(cursor,listRows,actions.length);
      actions.slice(start,start+listRows).forEach(([label],i)=>{
        hit(0,lines.length,w,{what:"option",idx:start+i,side:active});
        line((cursor===start+i?" › ":"   ")+label,cursor===start+i?selected:button);
      });
      tip="↑↓ 이동   Enter 선택   Esc 뒤로";
    }else{
      line(" File Transfer    /    "+host(panes[active].endpoint),bright);
      if(view==="hosts"){
        line((active?" 오른쪽":" 왼쪽")+" 패널 호스트 선택",accent);
        listRows=height-5;
        const start=offset(cursor,listRows,hosts.length);
        hosts.slice(start,start+listRows).forEach((e,i)=>{
          hit(0,lines.length,w,{what:"connect",idx:start+i});
          line("  "+(e??"+ SSH 별칭 입력"),cursor===start+i?selected:normal);
        });
        tip="Enter 연결    Esc 뒤로";
      }else if(textViews.includes(view)){
        line(" "+({path:"폴더 경로",find:"현재 폴더에서 찾기",alias:"SSH 별칭 입력",mkdir:"새 폴더",rename:"이름 변경"})[view],accent);
        line(" > "+fitTail(edit,w-5)+"_");
        lines.push(tools(0,3,w,active,[["적용","submit",green],["뒤로","back"]]));
        tip="Enter 적용    Esc 뒤로";
      }else if(view==="jobs"){
        const j=jobs[cursor];
        line(" 전송 대기열    /    "+jobs.length+"개  ·  최신순",accent);
        listRows=height-7;
        jobStart=offset(cursor,listRows,jobs.length);
        jobs.slice(jobStart,jobStart+listRows).forEach((job,i)=>{
          hit(0,lines.length,w,{what:"pickJob",idx:jobStart+i,id:job.id});
          const [label]=statusOf(job);
          const amount=formatBytes(job.transferredBytes||0)+" / "+formatBytes(job.totalBytes||0);
          const name=path.basename(job.sourcePath||"")+(job.itemCount>1?" +"+(job.itemCount-1):"");
          line(" "+label+" ".repeat(15-measure(label))+amount.padEnd(22)+name,cursor===jobStart+i?selected:normal);
        });
        if(j){
          line(" "+(j.verified?"검증 완료  ":"")+(j.label||"")+"  "+(j.sourcePath||"")+" → "+j.destDir,accent);
          line(" "+(j.error||j.conflict?.rel||j.destDir||""),j.error?alert:dim);
          const acts=j.status==="awaiting_conflict"?["skip","rename","cancel"]:j.status==="unknown"?["recheck"]:j.status==="failed"?["retry"]:j.status==="paused"?["resume","cancel"]:terminal(j.status)?[]:["pause","cancel"];
          lines.push(tools(0,lines.length,w,active,[["뒤로","back"],...acts.map(a=>[actionLabels[a],"job:"+a,a==="cancel"?red:button])]));
        }else lines.push(tools(0,lines.length,w,active,[["뒤로","back"]],"전송 내역이 없습니다."));
        tip="x 취소  p 정지  r 재개  s 건너뛰기  n 이름 변경  j 파일  q 종료";
      }else if(view==="delete"){
        line(" "+host(panes[active].endpoint)+"에서 선택한 "+draft.files.length+"개를 영구 삭제할까요?",alert);
        lines.push(tools(0,2,w,active,[["뒤로","back"],["영구 삭제","confirmDelete",red]]));
        draft.files.slice(0,height-5).forEach(e=>line(" "+e.name));
        tip="이 작업은 되돌릴 수 없습니다.    Esc 뒤로";
      }else{
        const {plan,items}=draft,first=items[0];
        line(" 전송 미리보기   /   "+items.length+"개 선택",accent);
        line(" "+plan.label);
        line(" 출발  "+first.sourceEndpoint+"  "+path.dirname(first.sourcePath));
        line(" 도착  "+first.destEndpoint+"  "+first.destDir);
        const relay=view==="relay";
        lines.push(tools(0,5,w,active,[[relay?"Mac 경유 전송":"전송","submit",green],["뒤로","back"]]));
        listRows=height-8;
        const start=offset(cursor,listRows,items.length);
        items.slice(start,start+listRows).forEach((e,i)=>line(" "+path.basename(e.sourcePath),start+i===cursor?selected:""));
        tip=relay?"R Mac 경유 승인 후 대기열에 추가   Esc 취소":"y 전송 확인   Esc 취소";
      }
    }
    while(lines.length<height-(view==="files"&&height>=16?3:2))line("");
    const drag=gesture?.dragging?gesture:null;
    const status=drag?"복사 "+drag.files.length+"개  →  "+(drag.to?host(panes[drag.to.side].endpoint)+" "+drag.dir:"반대쪽 패널"):
      busy||note||(view==="files"?tip:"");
    line(" ".repeat(pad)+status,drag?green:note?alert:dim);
    if(view==="files"){
      if(height>=16)divider();
      const short=w<80, gap=w>=95?4:2;
      const shortcuts=[["Tab",short?"전환":"패널 전환"],["Space","선택"],["h","호스트"],
        ["c",short?"확인":"미리보기"],["j",short?"큐":"대기열"],["q","종료"]];
      let bar=" ".repeat(pad), k=pad;
      shortcuts.forEach(([key,label],idx)=>{
        const len=key.length+measure(label)+1;
        hit(k,height-1,len,{what:"shortcut",idx});
        bar+=cell(key,key.length,bright)+cell(" "+label,len-key.length,dim);
        k+=len;
        if(idx<shortcuts.length-1){bar+=" ".repeat(gap);k+=gap;}
      });
      lines.push(bar+cell("",w-k));
    }else lines.push(tools(0,height-1,w,active,[["뒤로","back"]],tip));
    const frame=ESC+"H"+bordered(lines,w)+ESC+"J";
    if(frame!==lastFrame)out.write(frame);
    lastFrame=frame;
  }
  function connectHost(idx){
    const e=hosts[idx];
    if(e==null){prompt("alias"); draw();return;}
    show("files"); return openPane(active,"",e);
  }
  function submit(){
    const p=panes[active];
    if(view==="review"||view==="relay"){
      if(view==="review"&&draft.plan.route==="relay"){show("relay");draw();return;}
      const planId=draft.plan.planId; draft=null;show("files");
      return task("대기열에 추가 중…",async()=>{
        await client.enqueue({planId});p.marked.clear();await poll();show("jobs");
      });
    }
    if(view==="find"){
      const q=edit.normalize().toLowerCase(); show("files");
      if(q){
        note="검색 결과가 없습니다.";
        for(let i=1;i<=p.entries.length;i++){
          const k=(p.index+i)%p.entries.length;
          if(p.entries[k].name.normalize().toLowerCase().includes(q)){p.index=k;note="";break;}
        }
      }
      draw();return;
    }
    if(!textViews.includes(view))return;
    const mode=view,value=edit;
    return task("연결 중…",async()=>{
      if(mode==="alias")await load(p,"","ssh:"+alias(value.trim()));
      else if(mode==="path")await load(p,value?path.posix.resolve(p.path||"/",value):"");
      else {
        if(!value.trim()||value==="."||value===".."||value.includes("/")||clean(value)!==value)
          throw Error("유효한 파일명 또는 폴더명 하나를 입력하세요.");
        const to=path.posix.join(p.path,value);
        if(mode==="mkdir")await client.mkdir({endpoint:p.endpoint,path:to});
        else{
          const e=p.entries[p.index];
          if(!e||!p.ready)throw Error("항목을 하나 선택하세요.");
          if(e.name!==value)await client.rename({endpoint:p.endpoint,from:join(p,e),to});
        }
        await load(p);
        p.index=Math.max(0,p.entries.findIndex(e=>e.name===value));
      }
      show("files");
    });
  }
  function back(){if(view==="files")panes[active].marked.clear();draft=null;show("files");draw();}
  function click(h){
    const s=h.side??active,p=panes[s];
    if(h.what==="queue")return control(h.id,h.action);
    if(h.what.startsWith("job:"))return control(h.jobId,h.what.slice(4));
    switch(h.what){
      case "shortcut":{
        const key=["tab"," ","h","c","j","q"][h.idx];
        return keypress(key,{name:key});
      }
      case "more":active=s;show("more");break;
      case "option":{
        const [,what]=moreActions()[h.idx];
        show("files");
        return click({what,side:s});
      }
      case "jobs":show("jobs");break;
      case "clear":return task("완료 내역 지우는 중…",async()=>{
        await client.queueAction({action:"clear-done"});qstart=0;await poll();
      });
      case "pickJob":cursor=Math.max(0,jobs.findIndex(j=>j.id===h.id));break;
      case "quit":return finish();
      case "back":return back();
      case "submit":return submit();
      case "auto":auto=!auto;break;
      case "conflict":conflict=({rename:"skip",skip:"ask",ask:"rename"})[conflict];break;
      case "engine":engine=({auto:"rsync",rsync:"legacy",legacy:"auto"})[engine];break;
      case "connect":return connectHost(h.idx);
      case "host":active=s;show("hosts",Math.max(0,hosts.indexOf(p.endpoint)));break;
      case "home":return openPane(s,"");
      case "parent":if(p.parent)return openPane(s,p.parent);break;
      case "refresh":return openPane(s);
      case "hidden":return openPane(s,p.path,p.endpoint,!p.hidden);
      case "find":case "path":case "mkdir":case "rename":
        active=s;
        if(!p.ready&&h.what!=="path")break;
        if(h.what==="rename"&&!p.entries[p.index])break;
        prompt(h.what);break;
      case "delete":{
        active=s;
        const files=entryList(p);
        if(p.ready&&files.length){draft={files};show("delete");}
        break;
      }
      case "confirmDelete":{
        const paths=draft.files.map(e=>join(p,e)); draft=null;show("files");
        return task("삭제 중…",async()=>{await client.remove({endpoint:p.endpoint,paths});await load(p);});
      }
      case "send":active=s;return send(s,entryList(p),panes[1-s].path,auto);
    }
    draw();
  }
  function mouse(m){
    if(finished||pasting||width()<61||out.rows<12)return;
    m={...m,x:m.x-1,y:m.y-1};
    const h=hits.find(h=>m.y===h.y&&m.x>=h.x&&m.x<h.x+h.w);
    if(m.type==="wheel"){
      if(busy)return;
      gesture=null;lastClick=null;
      if(view==="files"&&m.y>=qtop&&m.y<qtop+qrows)qstart+=m.delta;
      else if(view==="files"&&h?.what==="entry"){
        const p=panes[h.side];active=h.side;
        p.top=clamp(p.top+3*m.delta,p.entries.length-nfiles+1);
        p.index=Math.max(p.top,Math.min(p.index,p.top+nfiles-1));
      }else if(view==="hosts"||view==="jobs"||view==="more")
        cursor=clamp(cursor+m.delta,view==="hosts"?hosts.length:view==="more"?moreActions().length:jobs.length);
      draw();return;
    }
    if(m.button!==0){gesture=null;return;}
    if(m.type==="down"){
      gesture=null;
      if(!h||(busy&&!(h.what==="queue"&&h.id)))return;
      gesture={...h,x0:m.x,y0:m.y,jobId:jobs[cursor]?.id};
      if(h.what==="entry"){
        active=h.side;const p=panes[active],e=p.entries[h.idx];
        note="";
        if(!e){p.marked.clear();gesture=null;draw();return;}
        const prev=p.index;
        p.index=h.idx;
        if(m.shift){
          const anchor=p.anchor??prev;
          for(let i=Math.min(anchor,h.idx);i<=Math.max(anchor,h.idx);i++)p.marked.add(p.entries[i].name);
        }else if(m.x<h.box+4||m.ctrl||m.alt){
          if(!p.marked.delete(e.name))p.marked.add(e.name);
          p.anchor=h.idx;
        }else{
          if(!p.marked.has(e.name))p.marked.clear();
          p.anchor=h.idx;
          gesture.files=entryList(p);
          gesture.source=location(p);gesture.dest=location(panes[1-active]);
        }
        gesture.entry=e;
      }
      draw();return;
    }
    if(!gesture)return;
    const g=gesture;
    if(m.type==="drag"){
      if(!g.files)return;
      if(m.x===g.x0&&m.y===g.y0&&!g.dragging)return;
      g.dragging=true;
      const to=m.x>0&&h?.what==="entry"&&h.side!==g.side?h:null;
      if(g.to?.side===to?.side&&g.to?.idx===to?.idx&&g.drawn)return;
      g.drawn=true;
      g.to=to;
      if(to){
        const other=panes[to.side],e=other.entries[to.idx];
        g.dir=e?.dir&&!e.link?join(other,e):other.path;
      }
      draw();return;
    }
    if(m.type!=="up")return;
    gesture=null;
    if(g.dragging){
      lastClick=null;
      const dest=panes[1-g.side];
      if(m.x>0&&h?.what==="entry"&&h.side!==g.side&&g.files?.length&&
          g.source===location(panes[g.side])&&g.dest===location(dest)&&!busy){
        const e=dest.entries[h.idx];
        return send(g.side,g.files,e?.dir&&!e.link?join(dest,e):dest.path,auto);
      }
      note="끌어놓기가 취소되었습니다.";draw();return;
    }
    if(busy&&g.what!=="queue")return;
    if(!h||h.what!==g.what||h.side!==g.side||h.idx!==g.idx||h.action!==g.action||h.id!==g.id){draw();return;}
    if(h.what.startsWith("job:")&&g.jobId!==jobs[cursor]?.id)return;
    if(h.what==="entry"){
      const p=panes[h.side];
      if(g.files&&g.entry===p.entries[h.idx]&&g.entry.dir&&lastClick?.entry===g.entry&&Date.now()-lastClick.time<480){
        lastClick=null;return openPane(h.side,join(p,g.entry));
      }
      lastClick={entry:g.entry,time:Date.now()};draw();return;
    }
    lastClick=null;
    return click(g);
  }
  function keypress(text,key={}){
    if(finished)return;
    const k=key.name;
    if(k==="paste-start"){pasting=true;gesture=null;return;}
    if(k==="paste-end"){pasting=false;draw();return;}
    if(pasting){
      if(!busy&&textViews.includes(view)&&text&&clean(text)===text)edit+=text;
      return;
    }
    if(key.ctrl&&k==="c")return finish();
    if(text==="q"&&!textViews.includes(view))return finish();
    if(busy||width()<61||out.rows<12)return;
    gesture=null;lastClick=null;
    const p=panes[active],entry=p.entries[p.index];
    if(k==="escape")return back();
    if(textViews.includes(view)){
      if(k==="return")return submit();
      if(k==="backspace")edit=[...edit].slice(0,-1).join("");
      else if(key.ctrl&&k==="u")edit="";
      else if(text&&!key.ctrl&&!key.meta&&clean(text)===text)edit+=text;
    }else if(["up","down","pageup","pagedown"].includes(k)){
      const n=view==="files"?nfiles:listRows;
      const step={up:-1,down:1,pageup:-n,pagedown:n}[k];
      if(view==="files")p.index=clamp(p.index+step,p.entries.length);
      else if(view!=="delete")cursor=clamp(cursor+step,view==="hosts"?hosts.length:view==="jobs"?jobs.length:view==="more"?moreActions().length:draft.items.length);
    }else if(view==="more"){
      if(k==="return")return click({what:"option",idx:cursor});
    }else if(view==="hosts"){
      if(k==="return")return connectHost(cursor);
    }else if(view==="jobs"){
      const j=jobs[cursor];
      if(text==="j")show("files");
      else if(j){
        const action=({s:"skip",n:"rename",p:"pause",r:"resume",x:"cancel"})[text];
        if(action&&(!["skip","rename"].includes(action)||j.status==="awaiting_conflict"))return control(j.id,action);
      }
    }else if(view==="review"||view==="relay"){
      if(text===(view==="relay"?"R":"y"))return submit();
    }else if(view==="files"){
      note="";
      if(k==="tab")active=1-active;
      else if(k==="return"&&entry?.dir)return openPane(active,join(p,entry));
      else if(k==="backspace"&&p.parent)return openPane(active,p.parent);
      else if(text==="r")return openPane(active);
      else if(text===".")return openPane(active,p.path,p.endpoint,!p.hidden);
      else if(text==="g")prompt("path");
      else if(text==="/")prompt("find");
      else if(text==="h")show("hosts",Math.max(0,hosts.indexOf(p.endpoint)));
      else if(text==="m")show("more");
      else if(text==="j")show("jobs",Math.max(0,jobs.findIndex(j=>j.status==="awaiting_conflict")));
      else if(text===" "&&entry){
        if(!p.marked.delete(entry.name))p.marked.add(entry.name);
        p.index=clamp(p.index+1,p.entries.length);
      }else if(text==="c"||k==="f5")return send(active,entryList(p),panes[1-active].path,false);
    }
    draw();
  }
  const wasRaw=Boolean(input.isRaw),signals=["SIGINT","SIGHUP","SIGTERM"];
  const resize=()=>{gesture=null;lastClick=null;draw();};
  try{
    input.setRawMode(true);
    cleanup=bindInput(input,keypress,mouse);
    input.resume();
    out.on("resize",resize);
    signals.forEach(s=>process.on(s,finish));
    out.write(ESC+"?1049h"+ESC+"?25l"+ESC+"?2004h"+ESC+"?1002h"+ESC+"?1006h");
    void poll();
    void task("불러오는 중…",async()=>{
      const results=await Promise.allSettled(panes.map(p=>load(p)));
      note=results.find(r=>r.status==="rejected")?.reason.message||"";
    });
    await done;
  }finally{
    finished=true;clearTimeout(timer);
    signals.forEach(s=>process.off(s,finish));
    out.off("resize",resize);cleanup?.();input.setRawMode(wasRaw);input.pause();
    out.write(ESC+"?1006l"+ESC+"?1002l"+ESC+"?2004l"+ESC+"0m"+ESC+"?25h"+ESC+"?1049l");
  }
}
