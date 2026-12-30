import fs from "node:fs/promises";
import path from "node:path";
// The local-only path must work without external executables.
export async function localCheck(paths,dir) {
  await fs.access(dir,fs.constants.W_OK|fs.constants.X_OK);
  if (!(await fs.lstat(dir)).isDirectory()) throw Error("대상 기준 폴더가 심볼릭 링크이거나 폴더가 아닙니다.");
  const dest=await fs.realpath(dir);
  const sources=[];
  for (const file of paths) {
    const s=await fs.lstat(file,{bigint:true});
    if (!(s.isDirectory()||s.isFile())) throw Error("심볼릭 링크와 특수 파일은 선택할 수 없습니다.");
    await fs.access(file,fs.constants.R_OK);
    const real=await fs.realpath(file);
    const to=path.join(dest,path.basename(file));
    const existing=await fs.lstat(to,{bigint:true}).catch(e=>{if(e.code!=="ENOENT") throw e;});
    if ((existing && existing.dev===s.dev && existing.ino===s.ino) || dest===real ||
        dest.startsWith(real+"/") || to===real) throw Error("자기 자신이나 하위 폴더 복사는 허용하지 않습니다.");
    sources.push({path:real,dir:s.isDirectory(),size:Number(s.size),stamp:[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(":")});
  }
  return {dest,sources};
}
