import fs from "node:fs/promises";
import path from "node:path";
import {setTimeout as wait} from "node:timers/promises";

export function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid<=1) return false;
  try {process.kill(pid,0);return true;} catch(e) {return e.code!=="ESRCH";}
}

// Serialize simultaneous --ensure calls made by two copies of the mod.
export async function withStartLock(lockfile,ensure) {
  await fs.mkdir(path.dirname(lockfile),{recursive:true});
  const guard=lockfile+".starting";
  let handle;
  for(let n=0;n<80;n++) {
    try {
      handle=await fs.open(guard,"wx",0o600);
      break;
    } catch(e) {
      if (e.code!=="EEXIST") throw e;
      const st=await fs.lstat(guard).catch(()=>null);
      if (st?.isFile() && Date.now()-st.mtimeMs>30000) {
        const pid=Number(await fs.readFile(guard,"utf8").catch(()=>"0"));
        if (!alive(pid)) await fs.unlink(guard).catch(()=>{});
      }
      await wait(100);
    }
  }
  if (!handle) throw Error("다른 창이 전송 데몬을 시작 중입니다.");
  try {
    await handle.writeFile(String(process.pid));
    return await ensure();
  } finally {
    await handle.close();
    await fs.unlink(guard).catch(()=>{});
  }
}
