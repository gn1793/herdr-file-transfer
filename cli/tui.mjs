import path from "node:path";
import { alias } from "../mods/file-transfer/daemon/ssh.mjs";
import { formatBytes } from "../mods/file-transfer/helpers.js";

const ESC = "\x1b[";
const clean = value => String(value ?? "").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "?");
const wide = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe6f\uff01-\uff60\uffe0-\uffe6\p{Extended_Pictographic}\u{20000}-\u{3ffff}]/u;
function cell(value, width, style = "") {
  let text = "", left = width;
  for (const ch of clean(value).normalize()) {
    const size = wide.test(ch) ? 2 : /\p{M}/u.test(ch) ? 0 : 1;
    if (size > left) break;
    text += ch;
    left -= size;
  }
  text += " ".repeat(left);
  return style ? ESC + style + "m" + text + ESC + "0m" : text;
}
const accent = "1;36", alert = "1;33";
const host = e => e === "local" ? "Local" : e;
const clamp = (n, count) => Math.max(0, Math.min(count - 1, n));
const offset = (i, rows, count) => Math.max(0, Math.min(i - Math.floor(rows / 2), count - rows));

import {bindInput} from "./mouse-input.mjs";
import {queueView} from "./queue-view.mjs";

const blue="1;38;5;117;48;5;24", dim="38;5;245", selected="1;38;5;231;48;5;24", muted="38;5;249;48;5;236";
const button="38;5;153;48;5;237", green="1;38;5;121;48;5;23", red="1;38;5;210;48;5;52";
const pendingStatus = s => ["running","queued","scanning","verifying","pausing","cancelling"].includes(s);
const terminal = s => ["cancelled","completed","failed","unknown"].includes(s);
const location = p => p.endpoint + "\0" + p.path;
const join = (p,e) => path.posix.join(p.path,e.name);
const textViews = ["path","alias","find","mkdir","rename"];
const entryList = p => p.marked.size ? p.entries.filter(e=>p.marked.has(e.name)) : [p.entries[p.index]].filter(Boolean);
const fitTail = (s,width) => {
  let n=0, tail="";
  for(const c of [...clean(s)].reverse()){
    n+=wide.test(c)?2:/\p{M}/u.test(c)?0:1;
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

export async function runTui(client,{left,right,aliases=[],input=process.stdin,out=process.stdout}){
  if(!input.isTTY||!out.isTTY) throw Error("Open hft in an interactive terminal.");
  const panes=[left,right].map(p=>({...p,index:0,top:0,entries:[],marked:new Set(),rev:0,anchor:null}));
  const hosts=["local",...aliases.map(a=>"ssh:"+a),null];
  let active=0, view="files", cursor=0, edit="", note="", busy="", draft=null, hits=[], gesture=null, lastClick=null;
  let jobs=[], summary={}, pending=[], next=0, qstart=0, qtop=0, qrows=0, nfiles=0, listRows=0;
  let timer, polling=false, pollAgain=false, finished=false, finish, lastFrame, pasting=false, cleanup;
  let conflict="rename", engine="auto", auto=true, jobStart=0;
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
    return task("Loading directory...",()=>load(p,folder,endpoint,hidden));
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
    if(!p.ready||!dest.ready||!files.length)throw Error("Select a file and connect both panes first.");
    if(p.endpoint===dest.endpoint&&p.path===destDir)throw Error("Choose another destination folder.");
    return files.map(e=>({sourceEndpoint:p.endpoint,sourcePath:join(p,e),destEndpoint:dest.endpoint,destDir,
      kind:e.dir?"dir":"file",size:e.size}));
  }
  async function send(side,files,destDir,immediate){
    const p=panes[side],dest=panes[1-side];
    let items;
    try{items=itemsFor(p,dest,files,destDir);}catch(e){note=e.message;draw();return;}
    const opts={items,conflictPolicy:immediate?conflict:"ask",engine,route:"auto"};
    if(!immediate)return task("Checking route...",async()=>{
      const plan=await client.plan(opts);
      if(!plan?.planId)throw Error(plan.reason||"No transfer route");
      draft={plan,items}; show("review");
    });
    const localId="preview-"+(++next);
    const request={...items[0],id:localId,itemCount:items.length,status:"scanning",totalBytes:0,transferredBytes:0,
      preflight:true,label:"Checking route",cancelled:false};
    pending.unshift(request);
    const selected=new Set(files.map(e=>e.name));
    for(const name of selected)p.marked.delete(name);
    qstart=0;note="Checking route…  "+files.length+" → "+destDir;draw();
    try{
      const plan=await client.plan(opts);
      if(request.cancelled||finished)return;
      if(!plan?.planId)throw Error(plan?.reason||"No transfer route");
      request.sending=true;
      const result=await client.enqueue({planId:plan.planId});
      if(request.cancelled){
        for(const jobId of result.jobIds||[])await client.queueAction({jobId,action:"cancel"});
      }else note=(plan.route==="relay"?"Mac relay  ·  ":"")+files.length+" item(s) sent to queue  →  "+host(items[0].destEndpoint);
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
        note="Cancellation requested";draw();
      }
      return;
    }
    if(!jobs.some(j=>j.id===id))return;
    try{
      if(action==="skip"||action==="rename")await client.resolveConflict({jobId:id,resolution:action});
      else await client.queueAction({jobId:id,action});
      note=action==="cancel"?"Cancellation requested":"";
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
    const w=width(),height=out.rows||24;
    hits=[];
    if(w<61||height<12){
      lastFrame=undefined;out.write(ESC+"H"+ESC+"J"+cell("Resize to 62 x 12 or larger. q exits.",w));return;
    }
    const lines=[];
    const hit=(x,y,wid,data)=>hits.push({x,y,w:wid,...data});
    const line=(s,style)=>lines.push(cell(s,w,style));
    const tools=(x,y,ww,side,buttons,rest="")=>{
      let row="",k=0;
      for(const [label,what,style=button] of buttons){
        const len=label.length+2;
        if(k+len>ww) continue;
        hit(x+k,y,len,{what,side});
        row+=cell(" "+label+" ",len,style);k+=len;
        if(k<ww){row+=" ";k++;}
      }
      return row+cell(rest,ww-k,dim);
    };
    const counts=(summary.activeCount||0)+" active · "+((summary.queuedCount||0)+pending.length)+" queued"+
      (summary.speedBps?" · "+formatBytes(summary.speedBps)+"/s":"");
    line(" HFT   /   "+view.toUpperCase()+"    "+counts+(summary.hasConflict?"   ! conflict":""),"1;37;44");
    let tip="Click to select · Double-click folder · Drag across to copy · Wheel to scroll";
    if(view==="files"){
      const between=panes.every(p=>p.endpoint!=="local");
      lines.push(tools(0,1,w,0,[[auto?"Auto drop ON":"Auto drop OFF","auto",auto?green:button],["Clash: "+conflict,"conflict"],["Engine: "+engine,"engine"],["Queue","jobs"],["Quit","quit"],["Clear done","clear"]],between?"SSH ↔ SSH · May relay via Mac":""));
      qrows=Math.min(9,Math.max(2,Math.floor(height*.20)),height-10);
      qtop=height-qrows-2; nfiles=qtop-5;
      const size=Math.floor((w-1)/2);
      const bodies=panes.map((p,side)=>{
        const x=side?size+1:0, ww=side?w-size-1:size, focus=active===side;
        const dest=gesture?.dragging&&gesture.to?.side===side;
        const body=[];
        const label=(focus?" > ":"   ")+host(p.endpoint)+"  ▾";
        const len=Math.min(ww,Math.max(12,label.length+2));
        hit(x,2,len,{what:"host",side});
        body.push(cell(label,len,dest?green:focus?blue:button)+cell("  "+p.entries.length+(p.truncated?"+":"")+" items · "+p.marked.size+" marked",ww-len,focus?accent:dim));
        const nav=tools(x,3,13,side,[["↑","parent"],["~","home"],["↻","refresh"]]);
        hit(x+13,3,ww-13,{what:"path",side});
        body.push(nav+cell(" "+fitTail(p.path||"~",ww-15),ww-13,dest?green:muted));
        const sendName=p.endpoint==="local"&&panes[1-side].endpoint!=="local"?"Upload":
          p.endpoint!=="local"&&panes[1-side].endpoint==="local"?"Download":"Copy";
        body.push(tools(x,4,ww,side,[[sendName+(side?" ←":" →"),"send",blue],["+Folder","mkdir"],["Find","find"],["Rename","rename"],["Dotfiles","hidden"],["Delete","delete",red]]));
        keepVisible(p,nfiles);
        for(let i=0;i<nfiles;i++){
          const idx=p.top+i, e=p.entries[idx];
          hit(x,5+i,ww,{what:"entry",side,idx,box:x});
          if(!e){body.push(cell(!idx?(p.ready?"  Empty folder":"  Not connected"):"",ww,dest?green:dim));continue;}
          const mark=p.marked.has(e.name),cursor=idx===p.index;
          const hover=dest&&gesture.to.idx===idx;
          const style=hover?green:cursor&&focus?selected:mark?"1;38;5;116;48;5;23":cursor?muted:e.dir?"38;5;117":"";
          const tail=ww>=57?13:0;
          const name=(mark?"[x] ":"[ ] ")+e.name+(e.link?"@":e.dir?"/":"");
          body.push(cell(name,ww-10-tail,style)+cell(e.dir?"":formatBytes(e.size),10,style)+
            (tail?cell(" "+stamp(e.mtime),tail,cursor||hover||mark?style:dim):""));
        }
        return body;
      });
      bodies[0].forEach((s,i)=>lines.push(s+cell("│",1,dim)+bodies[1][i]));
      const q=queueView({jobs:batch(),summary:{...summary,activeCount:(summary.activeCount||0)+pending.length},width:w,height:qrows,offset:qstart,cell});
      qstart=q.offset;lines.push(...q.lines);
      for(const h of q.hits)hit(h.x,qtop+h.y,h.w,{what:"queue",id:h.jobId,action:h.action});
      if(gesture?.dragging)tip="Release in the other pane to copy · Esc cancels the drag";
      else if(between)tip="SSH ↔ SSH  ·  Auto may relay via Mac  ·  Drop on folder to copy into it  ·  j queue";
      else tip="Tab pane  h host  Space mark  c preview  j queue  q quit  ·  Drop on a folder to copy into it";
    }else if(view==="hosts"){
      line(" Select a host for the "+(active?"right":"left")+" pane",accent);
      listRows=height-5;
      const start=offset(cursor,listRows,hosts.length);
      hosts.slice(start,start+listRows).forEach((e,i)=>{
        hit(0,lines.length,w,{what:"connect",idx:start+i});
        line("  "+(e??"+ Enter SSH alias"),cursor===start+i?selected:"");
      });
      tip="Click or Enter to connect    Esc back";
    }else if(textViews.includes(view)){
      line(" "+({path:"Directory on "+host(panes[active].endpoint),find:"Find in current folder",alias:"Enter SSH alias",mkdir:"New folder",rename:"Rename"})[view],accent);
      line(" > "+fitTail(edit,w-5)+"_");
      lines.push(tools(0,3,w,active,[["Apply","submit",green],["Back","back"]]));
      tip="Enter apply    Esc back";
    }else if(view==="jobs"){
      const j=jobs[cursor];
      line(" Transfer queue    /    "+jobs.length+" jobs  ·  latest first",accent);
      listRows=height-7;
      jobStart=offset(cursor,listRows,jobs.length);
      jobs.slice(jobStart,jobStart+listRows).forEach((job,i)=>{
        hit(0,lines.length,w,{what:"pickJob",idx:jobStart+i,id:job.id});
        line(" "+job.status.padEnd(17)+" "+(formatBytes(job.transferredBytes||0)+"/"+formatBytes(job.totalBytes||0)).padEnd(20)+" "+path.basename(job.sourcePath||"")+(job.itemCount>1?" +"+(job.itemCount-1):""),cursor===jobStart+i?selected:"");
      });
      if(j){
        line(" "+(j.verified?"Verified  ":"")+(j.label||"")+"  "+(j.sourcePath||"")+" → "+j.destDir,accent);
        line(" "+(j.error||j.conflict?.rel||j.destDir||""),j.error?alert:dim);
        const acts=j.status==="awaiting_conflict"?["skip","rename","cancel"]:j.status==="unknown"?["recheck"]:j.status==="failed"?["retry"]:j.status==="paused"?["resume","cancel"]:terminal(j.status)?[]:["pause","cancel"];
        lines.push(tools(0,lines.length,w,active,[["Back","back"],...acts.map(a=>[a,"job:"+a,a==="cancel"?red:button])]));
      }else lines.push(tools(0,lines.length,w,active,[["Back","back"]],"No jobs"));
      tip="x cancel  p pause  r resume  s skip  n rename  j files  q quit";
    }else if(view==="delete"){
      line(" Permanently delete from "+host(panes[active].endpoint)+"?  "+draft.files.length+" selected",alert);
      lines.push(tools(0,2,w,active,[["Back","back"],["Delete permanently","confirmDelete",red]]));
      draft.files.slice(0,height-5).forEach(e=>line(" "+e.name));
      tip="Deletion cannot be undone. Esc back.";
    }else{
      const {plan,items}=draft,first=items[0];
      line(" Review copy   /   "+items.length+" selected",accent);
      line(" "+plan.label);
      line(" From  "+first.sourceEndpoint+"  "+path.dirname(first.sourcePath));
      line(" To    "+first.destEndpoint+"  "+first.destDir);
      const relay=view==="relay";
      lines.push(tools(0,5,w,active,[[relay?"Use Mac relay":"Copy","submit",green],["Back","back"]]));
      listRows=height-8;
      const start=offset(cursor,listRows,items.length);
      items.slice(start,start+listRows).forEach((e,i)=>line(" "+path.basename(e.sourcePath),start+i===cursor?selected:""));
      tip=relay?"R approve Mac relay and enqueue   Esc cancel":"y confirm copy   Esc cancel";
    }
    while(lines.length<height-2)line("");
    const drag=gesture?.dragging?gesture:null;
    const status=drag?"Drag "+drag.files.length+"  →  "+(drag.to?host(panes[drag.to.side].endpoint)+" "+drag.dir:"other pane"):
      busy||note||(view==="files"?"Ready   "+(panes[active].entries[panes[active].index]?.name||""):"");
    line(" "+status,drag?green:note?alert:dim);
    if(view==="files")line(" "+tip,"38;5;117");
    else lines.push(tools(0,height-1,w,active,[["Back","back"]],tip));
    const frame=ESC+"H"+lines.join("\r\n")+ESC+"J";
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
      return task("Enqueuing...",async()=>{
        await client.enqueue({planId});p.marked.clear();await poll();show("jobs");
      });
    }
    if(view==="find"){
      const q=edit.normalize().toLowerCase(); show("files");
      if(q){
        note="No match";
        for(let i=1;i<=p.entries.length;i++){
          const k=(p.index+i)%p.entries.length;
          if(p.entries[k].name.normalize().toLowerCase().includes(q)){p.index=k;note="";break;}
        }
      }
      draw();return;
    }
    if(!textViews.includes(view))return;
    const mode=view,value=edit;
    return task("Connecting...",async()=>{
      if(mode==="alias")await load(p,"","ssh:"+alias(value.trim()));
      else if(mode==="path")await load(p,value?path.posix.resolve(p.path||"/",value):"");
      else {
        if(!value.trim()||value==="."||value===".."||value.includes("/")||clean(value)!==value)
          throw Error("Enter one valid file or folder name.");
        const to=path.posix.join(p.path,value);
        if(mode==="mkdir")await client.mkdir({endpoint:p.endpoint,path:to});
        else{
          const e=p.entries[p.index];
          if(!e||!p.ready)throw Error("Select one item.");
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
      case "jobs":show("jobs");break;
      case "clear":return task("Clearing history...",async()=>{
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
        return task("Deleting...",async()=>{await client.remove({endpoint:p.endpoint,paths});await load(p);});
      }
      case "send":active=s;return send(s,entryList(p),panes[1-s].path,auto);
    }
    draw();
  }
  function mouse(m){
    if(finished||pasting||width()<61||out.rows<12)return;
    const h=hits.find(h=>m.y===h.y&&m.x>=h.x&&m.x<h.x+h.w);
    if(m.type==="wheel"){
      if(busy)return;
      gesture=null;lastClick=null;
      if(view==="files"&&m.y>=qtop&&m.y<qtop+qrows)qstart+=m.delta;
      else if(view==="files"&&h?.what==="entry"){
        const p=panes[h.side];active=h.side;
        p.top=clamp(p.top+3*m.delta,p.entries.length-nfiles+1);
        p.index=Math.max(p.top,Math.min(p.index,p.top+nfiles-1));
      }else if(view==="hosts"||view==="jobs")cursor=clamp(cursor+m.delta,view==="hosts"?hosts.length:jobs.length);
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
      note="Drop cancelled";draw();return;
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
      else if(view!=="delete")cursor=clamp(cursor+step,view==="hosts"?hosts.length:view==="jobs"?jobs.length:draft.items.length);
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
    void task("Loading...",async()=>{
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
