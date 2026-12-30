import {sshArgs,alias,target as safeTarget,knownAliases,sshError} from "./ssh.mjs";
import {NativeChannel,available as nativeAvailable} from "./native-channel.mjs";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn, execFile } from "node:child_process";
import { pipeline } from "node:stream/promises";
import crypto from "node:crypto";
import {
  CHUNK_SIZE,
  REMOTE_AGENT_PL,
  FramedChannel,
  buildRemoteBootstrapCommand,
  createHashCounterTransform
} from "./framing.mjs";
import { isWindowsPath, joinEndpointPath, parentEndpointPath } from "../helpers.js";

export const HC_VIA_CHUNK_BYTES = 32 * 1024 * 1024; // 32 MiB
const MAX_LIST_ENTRIES = 5000;

function killProcessTree(proc) {
  if (!proc) return;
  try {
    if (process.platform === "win32" && proc.pid) {
      try {
        spawn("taskkill", ["/PID", String(proc.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true
        });
      } catch {
        // fallback below
      }
    }
    proc.kill("SIGTERM");
  } catch {
    // ignore already-exited process
  }
}

export class LocalTransport {
  async home() {
    return os.homedir();
  }

  async _windowsDrives() {
    if (process.platform !== "win32") return undefined;
    const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");
    const checks = await Promise.all(
      letters.map(async letter => {
        const root = `${letter}:\\`;
        try {
          await fsp.access(root);
          return root;
        } catch {
          return null;
        }
      })
    );
    return checks.filter(Boolean);
  }

  async list(dirPath, showHidden = false) {
    const target = dirPath && String(dirPath).trim() ? path.resolve(String(dirPath)) : os.homedir();
    const entries = [];
    let truncated = false;
    const dir = await fsp.opendir(target);
    try {
      for await (const dirent of dir) {
        const name = dirent.name;
        if (!showHidden && name.startsWith(".")) continue;
        if (entries.length >= MAX_LIST_ENTRIES) {
          truncated = true;
          break;
        }
        const full = path.join(target, name);
        const isLink = dirent.isSymbolicLink();
        let isDir = false;
        let targetDir = false;
        let size = 0;
        let mtime = 0;
        try {
          const st = await fsp.stat(full);
          isDir = st.isDirectory();
          targetDir = isDir;
          size = isDir ? 0 : st.size;
          mtime = Math.round(st.mtimeMs);
        } catch {
          try {
            const lst = await fsp.lstat(full);
            mtime = Math.round(lst.mtimeMs);
          } catch {
            // ignore vanished entry
          }
        }
        entries.push({
          name,
          dir: isDir,
          size,
          mtime,
          link: isLink,
          targetDir
        });
      }
    } finally {
      try {
        await dir.close();
      } catch {
        // opendir auto-closes when exhausted
      }
    }
    const drives = await this._windowsDrives();
    const out = {
      endpoint: "local",
      path: target,
      parent: parentEndpointPath(target),
      entries,
      truncated
    };
    if (drives) out.drives = drives;
    return out;
  }

  async stat(targetPath) {
    let lst;
    try {
      lst = await fsp.lstat(targetPath);
    } catch (err) {
      if (err?.code === "ENOENT") return { exists: false };
      throw err;
    }
    const isLink = lst.isSymbolicLink();
    try {
      const st = isLink ? await fsp.stat(targetPath) : lst;
      const dir = st.isDirectory();
      return {
        exists: true,
        dangling: false,
        link: isLink,
        dir,
        special: !dir && !st.isFile(),
        nlink: st.nlink,
        stamp: [st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs].join(":"),
        size: dir ? 0 : st.size,
        mtime: Math.round(st.mtimeMs),
        mode: st.mode & 0o777
      };
    } catch {
      return {
        exists: true,
        dangling: true,
        link: isLink,
        dir: false,
        size: 0,
        mtime: Math.round(lst.mtimeMs),
        mode: 0
      };
    }
  }

  async walk(rootPath) {
    const dirs = [];
    const files = [];
    let skippedSymlinks = 0;
    let skippedSpecial = 0;
    const stack = [{ relDir: "", absDir: rootPath }];
    while (stack.length > 0) {
      const { relDir, absDir } = stack.pop();
      if (relDir) dirs.push(relDir);
      const dirents = await fsp.readdir(absDir, { withFileTypes: true });
      for (const dirent of dirents) {
        if (dirent.isSymbolicLink()) {
          skippedSymlinks += 1;
          continue;
        }
        const absChild = path.join(absDir, dirent.name);
        const relChild = relDir ? `${relDir}/${dirent.name}` : dirent.name;
        if (dirent.isDirectory()) {
          stack.push({ relDir: relChild, absDir: absChild });
        } else if (dirent.isFile()) {
          const st = await fsp.stat(absChild);
          files.push({
            rel: relChild,
            size: st.size,
            stamp: [st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs].join(":"),
            mtime: Math.round(st.mtimeMs),
            mode: st.mode & 0o777
          });
        } else {
          skippedSpecial += 1;
        }
      }
    }
    return { dirs, files, skippedSymlinks, skippedSpecial };
  }

  async mkdir(dirPath) {
    await fsp.mkdir(dirPath, { recursive: true });
    return { ok: true, path: dirPath };
  }

  async rename(from, to) {
    await fsp.rename(from, to);
    return { ok: true, path: to };
  }

  async remove(paths) {
    let deleted = 0;
    for (const p of paths || []) {
      await fsp.rm(p, { recursive: true, force: false });
      deleted += 1;
    }
    return { ok: true, deleted };
  }

  openReadStream(filePath, offset = 0) {
    return fs.createReadStream(filePath, {
      flags: fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0),
      start: Math.max(0, Number(offset) || 0),
      highWaterMark: CHUNK_SIZE
    });
  }

  async verifyPart(req) {
    if (req.op === "HASH") {
      const hash = crypto.createHash("sha256");
      for await (const chunk of this.openReadStream(req.path)) hash.update(chunk);
      return { sha256: hash.digest("hex") };
    }
    if (req.op !== "PUBLISH") throw new Error("Invalid part operation");
    const st = await this.stat(req.path);
    if (!st.exists || st.link || st.dir || st.special || st.nlink !== 1 || st.size !== req.size) {
      throw new Error("Invalid partial file");
    }
    if (req.verifiedStamp && st.stamp!==req.verifiedStamp) throw Error("부분 파일이 변경되었습니다.");
    if (process.platform !== "win32" && req.mode) {
      const fd=await fsp.open(req.path,fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW||0) | fs.constants.O_NONBLOCK);
      try {
        const s=await fd.stat();
        if(!s.isFile() || s.nlink!==1 || [s.dev,s.ino,s.size,s.mtimeMs,s.ctimeMs].join(":")!==st.stamp)
          throw Error("부분 파일이 변경되었습니다.");
        await fd.chmod(req.mode & 0o777);
      } finally {await fd.close();}
    }
    if (req.replace) await fsp.rename(req.path, req.to);
    else {
      await fsp.link(req.path, req.to);
      await fsp.unlink(req.path);
    }
  }

  async writeStreamAtomic({ path: destPath, partPath, offset = 0, size, mtime, mode, expectedSha256, readable, onProgress }) {
    const parent = path.dirname(destPath);
    if (parent) await fsp.mkdir(parent, { recursive: true });
    const xform = createHashCounterTransform(bytes => {
      if (typeof onProgress === "function") onProgress(bytes);
    });
    const ws = fs.createWriteStream(partPath, {
      flags: fs.constants.O_WRONLY | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW || 0) |
        (offset > 0 ? fs.constants.O_APPEND : fs.constants.O_TRUNC),
      mode: 0o600,
      highWaterMark: CHUNK_SIZE
    });

    try {
      await pipeline(readable, xform, ws);
      if (typeof size === "number" && xform.totalBytes() !== size) {
        throw new Error(`Incomplete local write (${xform.totalBytes()} of ${size} bytes)`);
      }
      if (offset > 0 && typeof size === "number") {
        const pst = await fsp.stat(partPath);
        if (pst.size !== offset + size) {
          throw new Error(`Resumed part size mismatch (${pst.size} != ${offset + size})`);
        }
      }
      if (offset === 0 && expectedSha256) {
        const actual = xform.digestHex();
        if (actual !== expectedSha256) {
          throw new Error("SHA-256 mismatch");
        }
      }
      if (process.platform !== "win32" && typeof mode === "number" && mode > 0) {
        await fsp.chmod(partPath, mode).catch(() => {});
      }
      if (typeof mtime === "number" && mtime > 0) {
        const sec = mtime / 1000;
        await fsp.utimes(partPath, sec, sec).catch(() => {});
      }
      if (partPath !== destPath) await fsp.rename(partPath, destPath);
      return {
        ok: true,
        sha256: offset === 0 ? xform.digestHex() : null
      };
    } catch (err) {
      if (String(err?.message || "").includes("SHA-256 mismatch")) {
        await fsp.unlink(partPath).catch(() => {});
      }
      throw err;
    }
  }
}

export class SshDualChannelTransport {
  constructor(machine, { spawnImpl = spawn } = {}) {
    this.machine = machine;
    this.spawnImpl = spawnImpl;
    this.control = null;
    this.data = null;
  }

  _spawnChannel(role) {
    const target = this.machine?.target || this.machine?.name;
    const proc = this.spawnImpl(
      "ssh",
      [...sshArgs, "--", safeTarget(target), buildRemoteBootstrapCommand()],
      {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true
      }
    );
    let stderrTail = "";
    if (proc.stderr) {
      proc.stderr.on("data", d => {
        stderrTail = (stderrTail + d.toString("utf8")).slice(-4096);
      });
    }
    const state = { proc, channel: null, closed: false };
    const channel = new FramedChannel(proc.stdin, proc.stdout, () => {
      state.closed = true;
      if (role === "control" && this.control === state) this.control = null;
      if (role === "data" && this.data === state) this.data = null;
    });
    state.channel = channel;
    // stdout may end before child "close". Preserve the classified reason
    // for a failed preflight without exposing SSH's raw diagnostics.
    channel.sshFailure = async () => {
      // stdout can close before stderr delivers a host-key/authentication error.
      // Only wait on the failed path and never block on a lingering child.
      const stream = proc.stderr;
      if (stream && !stream.readableEnded && !stream.closed) {
        await new Promise(resolve => {
          const finish = () => {
            clearTimeout(timer);
            stream.off("end", finish);
            stream.off("close", finish);
            resolve();
          };
          const timer = setTimeout(finish, 250);
          stream.once("end", finish);
          stream.once("close", finish);
        });
      }
      return sshError(stderrTail);
    };
    proc.on("close", code => {
      if (!state.closed) {
        state.closed = true;
        const msg = sshError(stderrTail);
        channel.abort(new Error(msg));
        if (role === "control" && this.control === state) this.control = null;
        if (role === "data" && this.data === state) this.data = null;
      }
    });
    proc.on("error", err => {
      state.closed = true;
      channel.abort(err);
      if (role === "control" && this.control === state) this.control = null;
      if (role === "data" && this.data === state) this.data = null;
    });
    return state;
  }

  _getControl() {
    if (!this.control || this.control.closed) {
      this.control = this._spawnChannel("control");
    }
    return this.control.channel;
  }

  _getData() {
    if (!this.data || this.data.closed) {
      this.data = this._spawnChannel("data");
    }
    return this.data.channel;
  }

  async _probeChannel(channel, {sources, dest, expected}) {
    if (expected && this.identity && expected !== this.identity) throw Error("서버 또는 계정 신원 변경");
    let timer;
    // This read-only request shares the control channel. Never abort another
    // queued operation if the read times out. Its response is consumed in order.
    try {
      const result = await Promise.race([
        channel.requestJson({op:"PROBE", sources, dest, expected:expected || this.identity}),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(Error("사전 확인 시간 초과")), 35000);
        })
      ]);
      if (result.noPerl && !expected && !this.identity) return result;
      if (!/^[a-f0-9]{64}$/.test(result.id) || (expected && expected !== result.id) ||
          (this.identity && this.identity !== result.id)) throw Error("서버 또는 계정 신원 변경");
      channel.peerId = this.identity = result.id;
      return result;
    } catch (err) {
      if (!err.definite && (channel.ended || channel.abortedErr) && channel.sshFailure)
        throw Error(await channel.sshFailure());
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async connectNative() {
    if (!nativeAvailable || this.nativeUnsupported || this.spawnImpl!==spawn ||
        process.env.HERDR_NATIVE_SSH==="0") return null;
    if (this.connecting) return this.connecting;
    if (this.nativeSSH && !this.nativeSSH.closed) return this.nativeSSH;
    const peer=new NativeChannel(this.machine.target || this.machine.name);
    this.nativeSSH=peer;
    this.connecting=peer.handshake(this.identity).then(async supported=>{
      if (!supported) {
        this.nativeUnsupported=true;
        await peer.close();
        return null;
      }
      if (this.identity && this.identity!==peer.id) {
        await peer.close();
        throw Error("서버 또는 계정 신원 변경");
      }
      this.identity=peer.id;
      return peer;
    }).finally(()=>{this.connecting=null;});
    return this.connecting;
  }

  async probe(request) {
    const peer=await this.connectNative();
    if (peer && !peer.active) return peer.probe(request);
    return this._probeChannel(this._getControl(), request);
  }

  async _controlRequest(request) {
    const channel = this._getControl();
    if (this.identity && channel.peerId !== this.identity) await this._probeChannel(channel, {});
    return channel.requestJson(request);
  }

  async home() {
    const res = await this._controlRequest({ op: "HOME" });
    return res.path;
  }

  async list(dirPath, showHidden = false) {
    const peer=await this.connectNative();
    const res = peer && !peer.active ? await peer.list(dirPath,showHidden) : await this._controlRequest({
      op: "LIST",
      path: dirPath || "",
      hidden: Boolean(showHidden)
    });
    return {
      endpoint: this.machine.name,
      path: res.path,
      parent: parentEndpointPath(res.path),
      entries: res.entries || [],
      truncated: Boolean(res.truncated)
    };
  }

  async stat(targetPath) {
    const peer=this.nativeSSH;
    if (peer?.id && !peer.closed && !peer.active) return peer.stat(targetPath);
    return this._controlRequest({ op: "STAT", path: targetPath });
  }

  async verifyPart(req) {
    const peer=this.nativeSSH;
    if (req.op==="PUBLISH" && req.remoteOwner) {
      if (!peer?.id || peer.closed) throw Object.assign(Error("원격 적용 전 연결 종료"),{definite:true});
      return peer.publish(req);
    }
    if (req.op==="HASH" && peer?.id && !peer.closed && !peer.active) return peer.hash(req.path,req.size);
    return this._controlRequest(req);
  }

  async walk(rootPath) {
    return this._controlRequest({ op: "WALK", path: rootPath });
  }

  async mkdir(dirPath) {
    return this._controlRequest({ op: "MKDIR", path: dirPath });
  }

  async rename(from, to) {
    return this._controlRequest({ op: "RENAME", from, to });
  }

  async remove(paths) {
    return this._controlRequest({ op: "DELETE", paths: paths || [] });
  }

  async streamGet(req, writableFactory, opts) {
    const channel = this._getData();
    if (this.identity && channel.peerId !== this.identity) await this._probeChannel(channel, {});
    return channel.streamGet(req, writableFactory, opts);
  }

  async streamPut(req, readable, opts) {
    const channel = this._getData();
    if (this.identity && channel.peerId !== this.identity) {
      // An upload can open its source asynchronously during the identity check.
      let sourceError;
      const failed = e => { sourceError = e; };
      readable.on("error", failed);
      try {
        await this._probeChannel(channel, {});
        if (sourceError) throw sourceError;
      } catch (err) {
        readable.destroy();
        throw err;
      } finally {
        readable.off("error", failed);
      }
    }
    return channel.streamPut(req, readable, opts);
  }

  async recycleDataChannel() {
    if (!this.data) return;
    const state = this.data;
    this.data = null;
    state.closed = true;
    state.channel.abort(new Error("Data channel recycled"));
    killProcessTree(state.proc);
  }

  async close() {
    await this.nativeSSH?.close();
    await this.recycleDataChannel();
    if (this.control) {
      const state = this.control;
      this.control = null;
      state.closed = true;
      state.channel.abort(new Error("Transport closed"));
      killProcessTree(state.proc);
    }
  }
}

export class HcViaTransport {
  constructor(machine, { execFileImpl = execFile, spawnImpl = spawn } = {}) {
    this.machine = machine;
    this.execFileImpl = execFileImpl;
    this.spawnImpl = spawnImpl;
    this.aborted = false;
    this.active = new Set();
  }

  // hc exec is one-shot and may buffer until stdin EOF. Keep binary slices
  // bounded and send only a fixed Perl program in argv. All path arguments
  // stay inside JSON. Never include diagnostics/paths in user-visible errors.
  _request(req, payload, data=false) {
    return new Promise((resolve,reject)=>{
      const child=this.spawnImpl("hc",
        ["exec","--on",this.machine.name,"--","perl","-e",REMOTE_AGENT_PL],
        {stdio:["pipe","pipe","pipe"],shell:false,windowsHide:true});
      if(data) this.active.add(child);
      const chunks=[];
      let bytes=0, failed=false;
      const binary=req.op==="SLICE_GET";
      const fail=()=>{
        if(failed) return;
        failed=true;
        if(data) this.active.delete(child);
        if(child.exitCode===null&&!child.signalCode) killProcessTree(child);
        reject(Error("hc exec file transfer failed"));
      };
      child.stderr.resume();
      child.on("error",fail);
      child.stdin.on("error",fail);
      child.stdout.on("error",fail);
      child.stdout.on("data",chunk=>{
        bytes+=chunk.length;
        if(binary && bytes>req.size) { fail(); return; }
        chunks.push(chunk);
      });
      child.on("close",code=>{
        if(data) this.active.delete(child);
        if(failed) return;
        if(code!==0 || binary && bytes!==req.size) return fail();
        const result=Buffer.concat(chunks,bytes);
        if(binary) return resolve(result);
        let parsed;
        try { parsed=JSON.parse(result.toString("utf8")); } catch { return fail(); }
        if(!parsed?.ok) reject(Object.assign(Error(parsed?.error||"hc exec request failed"),{definite:true}));
        else resolve(parsed);
      });
      child.stdin.write(JSON.stringify(req)+"\n","utf8");
      child.stdin.end(payload);
    });
  }

  async home() {
    const res = await this._request({ op: "HOME" });
    return res.path;
  }

  async list(dirPath, showHidden = false) {
    const res = await this._request({ op: "LIST", path: dirPath || "", hidden: Boolean(showHidden) });
    return {
      endpoint: this.machine.name,
      path: res.path,
      parent: parentEndpointPath(res.path),
      entries: res.entries || [],
      truncated: Boolean(res.truncated)
    };
  }

  stat(targetPath) {
    return this._request({ op: "STAT", path: targetPath });
  }

  verifyPart(req) { return this._request(req); }

  walk(rootPath) {
    return this._request({ op: "WALK", path: rootPath });
  }

  mkdir(dirPath) {
    return this._request({ op: "MKDIR", path: dirPath });
  }

  rename(from, to) {
    return this._request({ op: "RENAME", from, to });
  }

  remove(paths) {
    return this._request({ op: "DELETE", paths: paths || [] });
  }

  async streamGet(req, writableFactory, {onChunk}={}) {
    this.aborted=false;
    const st=await this.stat(req.path);
    if(!st.exists || st.link || st.dir || st.special) throw Error("Remote source file not available");
    const total=st.size, offset=Number(req.offset||0);
    if(!Number.isSafeInteger(total) || !Number.isSafeInteger(offset) || offset<0 || offset>total)
      throw Error("Invalid remote range");
    const meta={size:total-offset,mtime:st.mtime,mode:st.mode};
    const writable=await writableFactory({ok:true,...meta});
    const hash=offset===0?crypto.createHash("sha256"):null;
    let writeError;
    const failed=err=>{writeError=err;};
    writable.on("error",failed);
    try {
      for(let cursor=offset;cursor<total;){
        if(this.aborted) throw Error("Transfer aborted");
        const size=Math.min(HC_VIA_CHUNK_BYTES,total-cursor);
        const buf=await this._request({op:"SLICE_GET",path:req.path,offset:cursor,size},null,true);
        if(writeError) throw writeError;
        if(this.aborted) throw Error("Transfer aborted");
        hash?.update(buf);
        await new Promise((resolve,reject)=>{
          writable.write(buf,err=>err?reject(err):resolve());
        });
        cursor+=size;
        onChunk?.(size);
      }
      const sha256=hash?.digest("hex")??null;
      if(hash && (await this._request({op:"HASH",path:req.path},null,true)).sha256!==sha256)
        throw Error("SHA-256 mismatch on GET");
      const after=await this.stat(req.path);
      if(writeError) throw writeError;
      if(this.aborted || after.link || after.stamp!==st.stamp)
        throw Error("Transfer aborted or source changed");
      await new Promise((resolve,reject)=>writable.end(err=>err?reject(err):resolve()));
      return {...meta,sha256};
    } catch(err) {
      writable.once("error",()=>{});
      writable.destroy(err);
      throw err;
    } finally {
      writable.off("error",failed);
    }
  }

  async streamPut(req, readable, {computeSha256=true,onChunk}={}) {
    this.aborted=false;
    const offset=Number(req.offset||0),size=Number(req.size);
    if(!Number.isSafeInteger(size)||!Number.isSafeInteger(offset)||size<0||offset<0)
      throw Error("Invalid upload size");
    const hash=computeSha256&&!offset?crypto.createHash("sha256"):null;
    let parts=[],pending=0,written=0,owner;
    const flush=async()=>{
      if(this.aborted) throw Error("Transfer aborted");
      const payload=Buffer.concat(parts,pending);
      parts=[];
      const out=await this._request({op:"SLICE_PUT",partPath:req.partPath,
        offset:offset+written,size:pending,owner},payload,true);
      if(!/^\d+:\d+$/.test(out.owner) || owner && out.owner!==owner) throw Error("Remote partial changed");
      owner=out.owner;
      written+=pending;
      onChunk?.(pending);
      pending=0;
    };
    for await(const chunk of readable) {
      if(this.aborted) throw Error("Transfer aborted");
      const buf=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);
      if(written+pending+buf.length>size) throw Error("Source exceeds declared PUT size");
      hash?.update(buf);
      for(let i=0;i<buf.length;){
        const n=Math.min(buf.length-i,HC_VIA_CHUNK_BYTES-pending);
        parts.push(buf.subarray(i,i+n));
        pending+=n;
        i+=n;
        if(pending===HC_VIA_CHUNK_BYTES) await flush();
      }
    }
    if(written+pending!==size) throw Error("Unexpected EOF on PUT source");
    if(pending||!owner) await flush();
    if(this.aborted) throw Error("Transfer aborted");
    const sha256=hash ? req.overrideExpectedSha256||hash.digest("hex") : null;
    const out=await this._request({op:"SLICE_DONE",partPath:req.partPath,path:req.path,
      owner,size:size+offset,sha256,mode:req.mode,mtime:req.mtime},null,true);
    if(hash && out.sha256!==sha256) throw Error("SHA-256 mismatch on PUT");
    return out;
  }

  async recycleDataChannel() {
    this.aborted=true;
    for(const proc of this.active) killProcessTree(proc);
  }
  async close() { await this.recycleDataChannel(); }
}

export class TransportRegistry {
  constructor({ spawnImpl = spawn, execFileImpl = execFile } = {}) {
    this.spawnImpl = spawnImpl;
    this.execFileImpl = execFileImpl;
    this.local = new LocalTransport();
    this.remotes = new Map();
    this.machineCache = null;
    this.machineCacheAt = 0;
  }

  async listMachines(refresh = false) {
    const now = Date.now();
    if (!refresh && this.machineCache && now - this.machineCacheAt < 10_000) {
      return this.machineCache;
    }
    const raw = await new Promise(resolve => {
      this.execFileImpl(
        "hc",
        ["machine", "ls", "--json"],
        { encoding: "utf8", timeout: 8000, windowsHide: true },
        (err, stdout) => {
          if (err) {
            resolve(null);
            return;
          }
          try {
            resolve(JSON.parse(stdout || "{}"));
          } catch {
            resolve(null);
          }
        }
      );
    });

    const list = Array.isArray(raw?.machines)
      ? raw.machines
          .filter(m => m && !m.temporary)
          .map(m => ({
            name: m.name,
            host: m.host || m.name,
            target: m.target || m.name,
            state: m.state || "unknown",
            via: Boolean(m.via),
            version: m.version || null
          }))
      : [];

    for (const name of await knownAliases()) {
      if (!list.some(m => m.name === name && m.target === name && !m.via))
        list.push({name:"ssh:"+name, host:name, target:name, via:false, state:"unknown"});
    }
    this.machineCache = { machines: list };
    this.machineCacheAt = now;
    return this.machineCache;
  }

  async get(endpoint) {
    if (!endpoint || endpoint === "local") return this.local;
    if (this.remotes.has(endpoint)) return this.remotes.get(endpoint);
    if (endpoint.startsWith("ssh:")) {
      const transport = new SshDualChannelTransport({ name:endpoint, target:alias(endpoint.slice(4)) }, {spawnImpl:this.spawnImpl});
      this.remotes.set(endpoint,transport);
      return transport;
    }
    let { machines } = await this.listMachines(false);
    let machine = machines.find(m => m.name === endpoint);
    if (!machine) {
      ({ machines } = await this.listMachines(true));
      machine = machines.find(m => m.name === endpoint);
    }
    if (!machine) {
      throw new Error(`Unknown remote endpoint: ${endpoint}`);
    }
    const transport = machine.via
      ? new HcViaTransport(machine, { execFileImpl: this.execFileImpl, spawnImpl: this.spawnImpl })
      : new SshDualChannelTransport(machine, { spawnImpl: this.spawnImpl });
    this.remotes.set(endpoint, transport);
    return transport;
  }

  async recycleDataChannel(endpoint) {
    if (!endpoint || endpoint === "local") return;
    const t = this.remotes.get(endpoint);
    if (t && typeof t.recycleDataChannel === "function") {
      await t.recycleDataChannel();
    }
  }

  async closeAll() {
    const closing = [];
    for (const t of this.remotes.values()) {
      if (typeof t.close === "function") closing.push(t.close());
    }
    this.remotes.clear();
    await Promise.allSettled(closing);
  }
}
