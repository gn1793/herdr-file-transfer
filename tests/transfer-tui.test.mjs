import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";
import { stripVTControlCharacters } from "node:util";
import { setImmediate as next } from "node:timers/promises";
import { runTui } from "../cli/tui.mjs";

const cols = text => [...text].reduce((n,c)=>n+(/[가-힣]/.test(c)?2:1),0);
const MB = 1024**2;

async function terminal(t, columns=128, rows=36) {
  const input = new PassThrough(), out = new EventEmitter();
  input.isTTY=out.isTTY=true;
  input.setRawMode = v=>{input.isRaw=v;};
  const calls=[];
  let frame=[];
  Object.assign(out,{columns,rows,write(s){
    if(s.startsWith("\x1b[H"))frame=stripVTControlCharacters(s).split("\r\n");
    return true;
  }});
  const job = {sourceEndpoint:"local",destEndpoint:"ssh:archive",totalBytes:480*MB};
  const client={
    list: async ({endpoint,path,showHidden})=>{
      calls.push({endpoint,path,showHidden});
      const names=endpoint==="local"?["assets/","reports/","dataset.zip","결과.csv","notes.md"]:["backups/","docs/","archive.zip"];
      return {path:path||"/",parent:"/",entries:names.map(name=>({
        name:name.replace(/\/$/,""),dir:name.endsWith("/"),size:480*MB,mtime:1700000000
      }))};
    },
    queue: async ()=>({jobs:[
      {...job,id:"past",sourcePath:"figures.tar.gz",status:"completed",verified:true,totalBytes:24*MB,transferredBytes:24*MB},
      {...job,id:"live",sourcePath:"dataset.zip",status:"running",transferredBytes:312*MB,speedBps:24*MB}
    ],summary:{activeCount:1}}),
    queueAction: async event=>calls.push(event),
    plan: async plan=>{calls.push(plan);return {planId:"demo",label:"Direct"};},
    enqueue: async data=>{calls.push(data);return {jobIds:["demo"]};},
    remove: async data=>calls.push({remove:data})
  };
  const done=runTui(client,{input,out,left:{endpoint:"local",path:"/Projects"},
    right:{endpoint:"ssh:archive",path:"/srv/exports"},aliases:["archive"]});
  t.after(async()=>{input.write("\x03");await done;input.destroy();});
  await next();
  const keys=async s=>{input.write(s);await next();};
  const at=(text,from=0)=>{
    const y=frame.findIndex((line,i)=>i>=from&&line.includes(text));
    assert.notEqual(y,-1,text+" missing\n"+frame.join("\n"));
    return [cols(frame[y].slice(0,frame[y].indexOf(text)))+1,y+1];
  };
  const mouse=(kind,[x,y],button=0)=>"\x1b[<"+button+";"+x+";"+y+kind;
  const click=async (text,from)=>{
    const where=at(text,from);
    await keys(mouse("M",where)+mouse("m",where));
  };
  return {calls,keys,click,at,mouse,resize(w,h){Object.assign(out,{columns:w,rows:h});out.emit("resize");},
    get lines(){return frame;}, get text(){return frame.join("\n");}};
}

test("File Transfer balances the border and columns from the minimum popup to a wide screen",async t=>{
  const ui=await terminal(t);
  assert.match(ui.text,/312 \/ 480 MB.+65%.+24 MB\/s/);
  assert.match(ui.text,/✓ 검증 완료/);
  for(const [w,h] of [[62,12],[66,16],[80,24],[88,19],[94,29],[96,30],[101,31],[110,31],[128,36],[190,60]]) {
    ui.resize(w,h);
    assert.equal(ui.lines.length,h);
    for(const line of ui.lines)assert.equal(cols(line),w-1,JSON.stringify(line));
    assert.match(ui.text,/File Transfer/);
    assert.match(ui.text,/전송 →.+← 전송/);
    assert.match(ui.text,/Tab.+Space.+q 종료/);
    assert.match(ui.text,/일시 정지.+취소/);
  }
});

test("queue actions, shortcuts, file marks and More keep independent screen coordinates",async t=>{
  const ui=await terminal(t);
  await ui.click("일시 정지");
  assert.deepEqual(ui.calls.at(-1),{jobId:"live",action:"pause"});
  await ui.click("전송 대기열");
  assert.match(ui.text,/최신순/);
  await ui.keys("j");
  await ui.click("dataset.zip");
  await ui.keys(" ");
  assert.match(ui.text,/✓ dataset.zip/);
  await ui.click("c 미리보기");
  assert.match(ui.text,/전송 미리보기/);
  assert.equal(ui.calls.at(-1).items[0].sourcePath,"/Projects/dataset.zip");
  assert.equal(ui.calls.at(-1).conflictPolicy,"ask");
  await ui.click("뒤로");
  await ui.click("더보기");
  await ui.click("삭제…");
  assert.match(ui.text,/되돌릴 수 없습니다/);
  await ui.click("뒤로");
  assert.equal(ui.calls.some(x=>x.remove),false);
  await ui.click("더보기");
  await ui.click("숨김 파일 표시");
  assert.equal(ui.calls.at(-1).showHidden,true);
  await ui.click("Tab 패널 전환");
  assert.match(ui.text,/› archive/);
  await ui.click("h 호스트");
  assert.match(ui.text,/오른쪽 패널 호스트/);
});

test("dragging across panes targets the hovered folder after resizing",async t=>{
  const ui=await terminal(t,80,24);
  const from=ui.at("assets/"),to=ui.at("backups/");
  await ui.keys(ui.mouse("M",from)+ui.mouse("M",to,32)+ui.mouse("m",to));
  assert.equal(ui.calls.at(-2).items[0].destDir,"/srv/exports/backups");
  assert.deepEqual(ui.calls.at(-1),{planId:"demo"});
  ui.resize(62,12);
  await ui.click("자동 전송 켜짐");
  assert.match(ui.text,/자동 전송 꺼짐/);
  await ui.click("전송 →");
  assert.match(ui.text,/전송 미리보기/);
  assert.equal(ui.calls.at(-1).conflictPolicy,"ask");
});
