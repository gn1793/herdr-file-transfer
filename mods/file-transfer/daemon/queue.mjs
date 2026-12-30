import * as nativeIO from "./native-io.mjs";
import {runRsync,checkPlan,cleanup,recheck} from "./rsync.mjs";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import { CHUNK_SIZE } from "./framing.mjs";
import {
  isWindowsPath,
  joinEndpointPath,
  parentEndpointPath,
  basenameEndpointPath,
  nextConflictName,
  isSelfOrDescendant
} from "../helpers.js";

function computeDirection(sourceEndpoint, destEndpoint) {
  if (sourceEndpoint === "local" && destEndpoint === "local") return "local-to-local";
  if (sourceEndpoint === "local" && destEndpoint !== "local") return "upload";
  if (sourceEndpoint !== "local" && destEndpoint === "local") return "download";
  return "remote-to-remote";
}

function serializeJobForDisk(job) {
  const copy = { ...job };
  delete copy._completedRelSet;
  return copy;
}

export class TransferQueue {
  constructor({ registry, queueFilePath, maxHistory = 50 }) {
    this.registry = registry;
    this.queueFilePath = queueFilePath;
    this.maxHistory = maxHistory;
    this.jobs = [];
    this.nextSeq = 1;
    this.eventSeq = 0;
    this.recentEvents = [];
    this.batchApplyAll = new Map();
    this.conflictWaiters = new Map();
    this.activeControl = null;
    this.processing = false;
    this.lastFlushAt = 0;
    this._flushChain = Promise.resolve();
  }

  async loadFromDisk() {
    if (!this.queueFilePath) return;
    let raw;
    try {
      raw = await fsp.readFile(this.queueFilePath, "utf8");
    } catch (err) {
      if (err?.code === "ENOENT") return;
      throw err;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw Error("큐 파일이 손상되어 자동 덮어쓰기를 중지했습니다.");
    }
    if (!Array.isArray(parsed?.jobs)) throw Error("지원하지 않는 큐 형식입니다.");
    const loadedJobs = Array.isArray(parsed?.jobs) ? parsed.jobs : [];
    const reconciled = loadedJobs.map(job => {
      const copy = { ...job };
      if (["running","scanning","awaiting_conflict","verifying","queued"].includes(copy.status)) {
        const unresolved = copy.legacyPublish || copy.engine==="rsync" && ["run","commit"].includes(copy.phase) &&
          ["running","verifying"].includes(copy.status);
        copy.status = unresolved ? "unknown" : "paused";
        copy.conflict = null;
        copy.resumeFromPart = true;
        copy.speedBps = 0;
      }
      if (Array.isArray(copy.completedRels)) {
        copy._completedRelSet = new Set(copy.completedRels);
      }
      return copy;
    });
    this.jobs = this._trimHistory(reconciled);
    if (Number.isFinite(parsed?.nextSeq) && parsed.nextSeq > this.nextSeq) {
      this.nextSeq = parsed.nextSeq;
    }
  }

  _trimHistory(list) {
    const finished = [];
    for (let i = 0; i < list.length; i += 1) {
      const j = list[i];
      if (j.status === "completed" || j.status === "cancelled") {
        finished.push({ idx: i, ts: j.finishedAt ?? j.startedAt ?? 0 });
      }
    }
    if (finished.length <= this.maxHistory) return list;
    finished.sort((a, b) => a.ts - b.ts || a.idx - b.idx);
    const dropSet = new Set(finished.slice(0, finished.length - this.maxHistory).map(x => x.idx));
    return list.filter((_, i) => !dropSet.has(i));
  }

  flushToDisk() {
    if (!this.queueFilePath) return Promise.resolve();
    this.jobs = this._trimHistory(this.jobs);
    const payload = JSON.stringify(
      {
        nextSeq: this.nextSeq,
        jobs: this.jobs.map(serializeJobForDisk)
      },
      null,
      2
    );
    const run = this._flushChain.then(async () => {
      const dir = path.dirname(this.queueFilePath);
      if (dir) await fsp.mkdir(dir, { recursive: true });
      const tmp = `${this.queueFilePath}.tmp-${process.pid}`;
      await fsp.writeFile(tmp, payload, {encoding:"utf8",mode:0o600});
      await fsp.rename(tmp, this.queueFilePath);
      this.lastFlushAt = Date.now();
    });
    this._flushChain = run.catch(() => {});
    return run;
  }

  _maybeFlush(immediate = false) {
    if (!this.queueFilePath) return;
    const now = Date.now();
    if (immediate || now - this.lastFlushAt >= 1000) {
      this.lastFlushAt = now;
      this.flushToDisk().catch(() => {});
    }
  }

  hasPendingWork() {
    return this.jobs.some(
      j => j.status === "running" || j.status === "verifying" || j.status === "scanning" || j.status === "queued" || j.status === "awaiting_conflict"
    );
  }

  enqueue(items, conflictPolicy = "ask") {
    if (!Array.isArray(items) || items.length === 0) {
      throw new Error("enqueue requires at least one item");
    }
    const validPolicies = new Set(["ask", "overwrite", "skip", "rename"]);
    const policy = validPolicies.has(conflictPolicy) ? conflictPolicy : "ask";

    for (const item of items) {
      if (!item?.sourceEndpoint || !item?.sourcePath || !item?.destEndpoint || !item?.destDir) {
        throw new Error("Invalid enqueue item: sourceEndpoint, sourcePath, destEndpoint, destDir are required");
      }
      if (item.sourceEndpoint === item.destEndpoint) {
        const isWin = isWindowsPath(item.sourcePath) || isWindowsPath(item.destDir);
        if (isSelfOrDescendant(item.sourcePath, item.destDir, isWin)) {
          throw new Error(`Cannot copy "${item.sourcePath}" into itself or its descendant "${item.destDir}"`);
        }
      }
    }

    const batchId = `batch_${this.nextSeq++}`;
    const jobIds = [];
    for (const item of items) {
      const id = `job_${this.nextSeq++}`;
      const name = basenameEndpointPath(item.sourcePath);
      const destPath = joinEndpointPath(item.destDir, name, item.destEndpoint);
      const job = {
        id,
        ...(item.plan ? {plan:item.plan,itemCount:item.plan.names?.length||1,engine:item.plan.engine,route:item.plan.route,label:item.plan.label} : {}),
        batchId,
        direction: computeDirection(item.sourceEndpoint, item.destEndpoint),
        sourceEndpoint: item.sourceEndpoint,
        destEndpoint: item.destEndpoint,
        sourcePath: item.sourcePath,
        destDir: item.destDir,
        destPath,
        kind: item.kind === "dir" ? "dir" : item.kind === "auto" ? "auto" : "file",
        status: "queued",
        conflictPolicy: policy,
        totalBytes: 0,
        transferredBytes: 0,
        totalFiles: item.kind === "dir" ? 0 : 1,
        completedFiles: 0,
        skippedFiles: 0,
        skippedSymlinks: 0,
        speedBps: 0,
        startedAt: null,
        elapsedMs: 0,
        currentFile: null,
        conflict: null,
        error: null,
        resumeFromPart: false,
        currentPartPath: null,
        completedRels: [],
        _completedRelSet: new Set()
      };
      this.jobs.push(job);
      jobIds.push(id);
    }

    this._maybeFlush(true);
    this._kick();
    return { jobIds };
  }

  async resolveConflict(jobId, resolution, applyAll = false) {
    const valid = new Set(["overwrite", "skip", "rename"]);
    if (!valid.has(resolution)) {
      throw new Error(`Invalid conflict resolution: ${resolution}`);
    }
    const job = this.jobs.find(j => j.id === jobId);
    if (!job) throw new Error(`Job not found: ${jobId}`);
    if (applyAll) {
      job.conflictPolicy = resolution;
      if (job.batchId) {
        this.batchApplyAll.set(job.batchId, resolution);
        for (const j of this.jobs) {
          if (
            j.batchId === job.batchId &&
            j.status !== "completed" &&
            j.status !== "cancelled"
          ) {
            j.conflictPolicy = resolution;
          }
        }
      }
    }
    const waiter = this.conflictWaiters.get(jobId);
    if (waiter) {
      this.conflictWaiters.delete(jobId);
      waiter(resolution);
    }
    this._maybeFlush(true);
  }

  async action(actionName, jobId) {
    const findJob = () => {
      const j = this.jobs.find(x => x.id === jobId);
      if (!j) throw new Error(`Job not found: ${jobId}`);
      return j;
    };

    if (jobId && actionName!=="recheck" && findJob().status==="unknown")
      throw Error("상태 재조회가 먼저 필요합니다.");
    if (jobId && this.activeControl?.jobId===jobId && this.activeControl.publishing)
      throw Error("검증된 파일을 적용 중입니다. 완료까지 기다려 주세요.");
    switch (actionName) {
      case "recheck": {
        const job=findJob();
        if (job.status!=="unknown") return;
        const state=job.legacyPublish ? await this._recheckPublish(job) : await recheck(job);
        job.status=state;
        job.error=job.partialPublication?"일부 파일 적용 후 중단됨. 대상 파일을 확인하세요.":
          state==="failed"?"파일 적용 실패. 기존 파일을 확인하세요.":null;
        if(state==="completed") {
          job.verified=true;
          job.completedFiles=job.totalFiles;
          job.finishedAt=Date.now();
          job.prepared=false;
          delete job.files;
          this._recordEvent("completed",job);
        }
        await this.flushToDisk();
        this._kick();
        return;
      }
      case "pause": {
        const job = findJob();
        if (this.activeControl?.jobId === job.id) {
          this.activeControl.pauseRequested = true;
          this.activeControl.aborted = true;
          if (typeof this.activeControl.abortStream === "function") {
            this.activeControl.abortStream();
          }
          const waiter = this.conflictWaiters.get(job.id);
          if (waiter) {
            this.conflictWaiters.delete(job.id);
            waiter("__paused__");
          }
          await this.registry.recycleDataChannel(job.sourceEndpoint);
          await this.registry.recycleDataChannel(job.destEndpoint);
        } else if (job.status === "queued" || job.status === "awaiting_conflict") {
          job.status = "paused";
          job.speedBps = 0;
          const waiter = this.conflictWaiters.get(job.id);
          if (waiter) {
            this.conflictWaiters.delete(job.id);
            waiter("__paused__");
          }
        }
        this._maybeFlush(true);
        return;
      }
      case "resume": {
        const job = findJob();
        if (job.status === "paused" || job.status === "failed") {
          job.status = "queued";
          job.error = null;
          job.resumeFromPart = true;
          this._maybeFlush(true);
          this._kick();
        }
        return;
      }
      case "retry": {
        const job = findJob();
        if (job.status === "failed" || job.status === "cancelled") {
          const wasFailed = job.status === "failed";
          if (!wasFailed && job.engine==="rsync") {
            for(const key of ["files","stage","runId","phase","signature","receipt","policyAtStart"]) delete job[key];
          }
          job.status = "queued";
          job.error = null;
          job.resumeFromPart = wasFailed;
          this._maybeFlush(true);
          this._kick();
        }
        return;
      }
      case "cancel": {
        const job = findJob();
        if (this.activeControl?.jobId === job.id) {
          this.activeControl.cancelRequested = true;
          this.activeControl.aborted = true;
          if (typeof this.activeControl.abortStream === "function") {
            this.activeControl.abortStream();
          }
          const waiter = this.conflictWaiters.get(job.id);
          if (waiter) {
            this.conflictWaiters.delete(job.id);
            waiter("__cancelled__");
          }
          await this.registry.recycleDataChannel(job.sourceEndpoint);
          await this.registry.recycleDataChannel(job.destEndpoint);
        } else if (job.status !== "completed" && job.status !== "cancelled") {
          // Dequeue synchronously, before an await can let _kick start it.
          if (job.status==="queued") job.status="paused";
          if(job.engine==="rsync") await cleanup(job);
          const partPath = job.currentPartPath;
          await this._deletePartQuietly(job.destEndpoint, partPath,job.legacyPart?.owner,job.plan?.dest?.id);
          job.currentPartPath = null;
          job.status = "cancelled";
          job.finishedAt = Date.now();
          job.speedBps = 0;
          job.conflict = null;
        }
        this._maybeFlush(true);
        return;
      }
      case "move-up": {
        const idx = this.jobs.findIndex(j => j.id === jobId);
        if (idx > 0 && this.jobs[idx].status === "queued" && this.jobs[idx - 1].status === "queued") {
          [this.jobs[idx - 1], this.jobs[idx]] = [this.jobs[idx], this.jobs[idx - 1]];
          this._maybeFlush(true);
        }
        return;
      }
      case "move-down": {
        const idx = this.jobs.findIndex(j => j.id === jobId);
        if (idx >= 0 && idx + 1 < this.jobs.length && this.jobs[idx].status === "queued" && this.jobs[idx + 1].status === "queued") {
          [this.jobs[idx], this.jobs[idx + 1]] = [this.jobs[idx + 1], this.jobs[idx]];
          this._maybeFlush(true);
        }
        return;
      }
      case "pause-all": {
        for (const j of this.jobs) {
          if (j.status === "running" || j.status === "verifying" || j.status === "scanning" || j.status === "queued" || j.status === "awaiting_conflict") {
            await this.action("pause", j.id);
          }
        }
        return;
      }
      case "resume-all": {
        for (const j of this.jobs) {
          if (j.status === "paused" || j.status === "failed") {
            j.status = "queued";
            j.error = null;
            j.resumeFromPart = true;
          }
        }
        this._maybeFlush(true);
        this._kick();
        return;
      }
      case "cancel-active": {
        for (const j of [...this.jobs]) {
          if (j.status === "running" || j.status === "verifying" || j.status === "scanning" || j.status === "queued" || j.status === "awaiting_conflict") {
            await this.action("cancel", j.id);
          }
        }
        return;
      }
      case "clear-done": {
        this.jobs = this.jobs.filter(j => j.status !== "completed" && j.status !== "cancelled");
        this._maybeFlush(true);
        return;
      }
      default:
        throw new Error(`Unknown queue action: ${actionName}`);
    }
  }

  async _recheckPublish(job) {
    const {target,sha256,size,rel} = job.legacyPublish;
    if (job.plan?.source) await checkPlan(job.plan,this.registry);
    const dst = await this.registry.get(job.destEndpoint);
    const st = await dst.stat(target);
    let part = await dst.stat(job.currentPartPath);
    const id=job.legacyPart?.owner?.remote;
    if (id && part.nlink===2 && st.nlink===2 && !part.link && !st.link &&
        st.stamp?.startsWith(id+":") && st.stamp===part.stamp && st.size===size &&
        dst.nativeSSH?.id && dst.nativeSSH.id===job.plan?.dest?.id &&
        (await dst.verifyPart({op:"HASH",path:target,size})).sha256===sha256) {
      await dst.nativeSSH.finishLink(job.currentPartPath,target,id);
      part=await dst.stat(job.currentPartPath);
    }
    if (part.exists || !st.exists || st.link || st.dir || st.special || st.size !== size ||
        (await dst.verifyPart({op:"HASH",path:target,size})).sha256 !== sha256) {
      throw new Error("파일 적용 여부를 확인할 수 없습니다. 대상과 부분 파일을 확인하세요.");
    }
    job.currentPartPath = null;
    job.legacyPart = null;
    job.legacyPublish = null;
    if (job.kind !== "dir") return "completed";
    job._completedRelSet.add(rel);
    job.completedRels = [...job._completedRelSet];
    job.completedFiles = job.completedRels.length;
    return job.completedFiles === job.totalFiles ? "completed" : "paused";
  }

  async _deletePartQuietly(endpoint, partPath,owner,expected) {
    if (!partPath) return;
    try {
      const dst = await this.registry.get(endpoint);
      if (owner?.remote) {
        const peer=await dst.connectNative();
        if (expected && peer?.id===expected) await peer.discard(partPath,owner.remote);
        return;
      }
      const st=await dst.stat(partPath);
      if (owner) {
        const current=await fsp.lstat(partPath);
        if (endpoint!=="local" || current.dev!==owner.dev || current.ino!==owner.ino || current.nlink!==1) return;
        if(current.isFile()) await fsp.unlink(partPath);
      } else if (st.exists && !st.dir && !st.link && !st.special) await dst.remove([partPath]);
    } catch {
      // ignore missing part file
    }
  }

  _recordEvent(type, job) {
    this.eventSeq += 1;
    const title = basenameEndpointPath(job.sourcePath);
    this.recentEvents.push({
      seq: this.eventSeq,
      type,
      jobId: job.id,
      title,
      destEndpoint: job.destEndpoint,
      destDir: job.destDir
    });
    if (this.recentEvents.length > 50) {
      this.recentEvents.shift();
    }
  }

  snapshot() {
    let activeCount = 0;
    let queuedCount = 0;
    let pausedCount = 0;
    let completedCount = 0;
    let failedCount = 0;
    let hasConflict = false;
    let speedBps = 0;
    let totalBytes = 0;
    let transferredBytes = 0;

    for (const j of this.jobs) {
      if (j.status === "running" || j.status === "verifying" || j.status === "scanning") {
        activeCount += 1;
        speedBps = j.speedBps || 0;
      } else if (j.status === "queued") {
        queuedCount += 1;
      } else if (j.status === "paused") {
        pausedCount += 1;
      } else if (j.status === "awaiting_conflict") {
        activeCount += 1;
        hasConflict = true;
      } else if (j.status === "completed") {
        completedCount += 1;
      } else if (j.status === "failed" || j.status === "unknown") {
        failedCount += 1;
      }

      if (j.status !== "cancelled") {
        totalBytes += j.totalBytes || 0;
        transferredBytes += j.transferredBytes || 0;
      }
    }

    const overallPct =
      totalBytes > 0
        ? Math.min(100, Math.round((transferredBytes / totalBytes) * 100))
        : activeCount > 0 || queuedCount > 0
          ? 0
          : completedCount > 0
            ? 100
            : 0;

    return {
      jobs: this.jobs.map(job=>{
        const {plan,files,legacyPart,...visible}=serializeJobForDisk(job);
        return visible;
      }),
      summary: {
        activeCount,
        queuedCount,
        pausedCount,
        completedCount,
        failedCount,
        overallPct,
        speedBps,
        hasConflict
      },
      eventSeq: this.eventSeq,
      recentEvents: [...this.recentEvents]
    };
  }

  _kick() {
    if (this.processing) return;
    this.processing = true;
    queueMicrotask(async () => {
      try {
        while (true) {
          const next = this.jobs.find(j => j.status === "queued" &&
            !this.jobs.some(block=>block.status==="unknown" && block.destEndpoint===j.destEndpoint));
          if (!next) break;
          await this._runJob(next);
        }
      } finally {
        this.processing = false;
      }
    });
  }

  async _runJob(job) {
    const runStart = Date.now();
    const baseElapsed = job.elapsedMs || 0;
    job.startedAt = job.startedAt || runStart;
    job.error = null;
    const ctrl = {
      jobId: job.id,
      aborted: false,
      pauseRequested: false,
      cancelRequested: false,
      currentPartPath: null,
      abortStream: null
    };
    this.activeControl = ctrl;

    let ewmaSpeed = 0;
    let lastSampleAt = Date.now();
    let sampleBytes = 0;

    const recordProgress = (fileRel, fileSize, fileBytesRef, delta) => {
      fileBytesRef.value += delta;
      job.transferredBytes += delta;
      job.currentFile = {
        rel: fileRel,
        size: fileSize,
        transferredBytes: fileBytesRef.value
      };
      const now = Date.now();
      job.elapsedMs = baseElapsed + (now - runStart);
      sampleBytes += delta;
      const dt = now - lastSampleAt;
      if (dt >= 250) {
        const inst = (sampleBytes / dt) * 1000;
        ewmaSpeed = ewmaSpeed > 0 ? ewmaSpeed * 0.65 + inst * 0.35 : inst;
        job.speedBps = Math.round(ewmaSpeed);
        sampleBytes = 0;
        lastSampleAt = now;
      }
      this._maybeFlush(false);
    };

    try {
      if (job.engine==="rsync") {
        await runRsync(this,job,ctrl,runStart,baseElapsed);
      } else {
      if (job.plan?.source) {
        job.status="scanning";
        await checkPlan(job.plan,this.registry);
        if(ctrl.aborted) throw Error("ABORTED");
      }
      const srcTransport = await this.registry.get(job.sourceEndpoint);
      let dstTransport = await this.registry.get(job.destEndpoint);
      if (job.sourceEndpoint!=="local" && srcTransport===dstTransport && dstTransport.machine) {
        // GET must not monopolize the one channel that also handles PUT.
        const {SshDualChannelTransport}=await import("./transports.mjs");
        if (dstTransport instanceof SshDualChannelTransport) {
          dstTransport=new SshDualChannelTransport(dstTransport.machine,{spawnImpl:dstTransport.spawnImpl});
          ctrl.extra=dstTransport;
        }
      }

      // A planned transfer owns a private file until verification passes. Keep the
      // historical deterministic name for callers using the original queue API.
      const planned = Boolean(job.plan);
      const stampOf = st => st.stamp || [st.size, st.mtime].join(":");
      const safeDir = async p => {
        if (ctrl.aborted) throw new Error("ABORTED");
        if (planned) {
          const st = await dstTransport.stat(p);
          if (st.link || st.special || (st.exists && !st.dir)) throw new Error("대상 폴더가 링크이거나 일반 파일입니다");
          if (st.exists) return;
        }
        await dstTransport.mkdir(p);
      };
      const transferOneFile = async ({ srcPath, destFilePath, size, mtime, mode, rel, stamp }) => {
        if (ctrl.aborted) throw new Error("ABORTED");
        let targetFilePath = destFilePath;
        const previous = planned && job.currentPartPath ? job.legacyPart : null;
        const sourceStamp = stamp || stampOf({size,mtime});
        if (previous && (previous.srcPath !== srcPath || previous.sourceStamp !== sourceStamp ||
            previous.policy !== job.conflictPolicy || previous.dest !== destFilePath)) {
          throw new Error("원본, 대상 또는 충돌 정책이 변경되어 재개할 수 없습니다");
        }
        if (previous) targetFilePath = previous.target;

        // Check conflict at destination
        const dstStat = await dstTransport.stat(targetFilePath);
        if (planned && (dstStat.dir || dstStat.link || dstStat.special)) throw new Error("링크, 폴더, 특수 파일에는 덮어쓸 수 없습니다");
        if (previous && (dstStat.exists ? stampOf(dstStat) : null) !== previous.targetStamp) {
          throw new Error("대상이 변경되어 재개할 수 없습니다");
        }
        if (!previous && dstStat.exists && !dstStat.dir) {
          let policy = this.batchApplyAll.get(job.batchId) || job.conflictPolicy || "ask";
          if (policy === "ask") {
            job.status = "awaiting_conflict";
            job.speedBps = 0;
            job.conflict = {
              rel,
              sourceSize: size,
              sourceMtime: mtime,
              destSize: dstStat.size || 0,
              destMtime: dstStat.mtime || 0
            };
            this._maybeFlush(true);
            const decision = await new Promise(resolve => {
              this.conflictWaiters.set(job.id, resolve);
            });
            job.conflict = null;
            if (decision === "__paused__" || ctrl.pauseRequested) {
              ctrl.pauseRequested = true;
              ctrl.aborted = true;
              throw new Error("PAUSED");
            }
            if (decision === "__cancelled__" || ctrl.cancelRequested) {
              ctrl.cancelRequested = true;
              ctrl.aborted = true;
              throw new Error("CANCELLED");
            }
            job.status = "running";
            policy = decision;
          }

          if (policy === "skip") {
            job.completedFiles += 1;
            job.skippedFiles += 1;
            job.transferredBytes += size;
            return;
          }
          if (policy === "rename") {
            const parentDir = parentEndpointPath(targetFilePath) || job.destDir;
            const origBase = basenameEndpointPath(targetFilePath);
            const listRes = await dstTransport.list(parentDir, true);
            const existingSet = new Set((listRes.entries || []).map(e => e.name));
            let newName = nextConflictName(origBase, existingSet);
            let candidatePath = joinEndpointPath(parentDir, newName, job.destEndpoint);
            if (listRes.truncated) {
              for (let probe = 0; probe < 1000; probe++) {
                const probeStat = await dstTransport.stat(candidatePath);
                if (!probeStat?.exists) break;
                existingSet.add(newName);
                newName = nextConflictName(origBase, existingSet);
                candidatePath = joinEndpointPath(parentDir, newName, job.destEndpoint);
              }
            }
            targetFilePath = candidatePath;
          }
        }

        let partPath = targetFilePath + ".herdr-part";
        if (planned) {
          const parent = parentEndpointPath(targetFilePath);
          const replace = dstStat.exists && (previous || targetFilePath === destFilePath);
          const partName = previous?.partName || "." + globalThis.crypto.randomUUID() + ".herdr-part";
          partPath = joinEndpointPath(parent, partName, job.destEndpoint);
          if (previous && partPath !== job.currentPartPath) throw new Error("부분 파일 경로 불일치");
          if (!previous && (await dstTransport.stat(partPath)).exists) throw new Error("부분 파일 이름 충돌");
          job.legacyPart = {
            partName, owner:previous?.owner, srcPath, sourceStamp, dest: destFilePath, target: targetFilePath,
            policy: job.conflictPolicy, targetStamp: replace ? stampOf(dstStat) : null
          };
        }
        if (ctrl.aborted) throw new Error("ABORTED");
        const useNative=planned && nativeIO.available && !previous && job.sourceEndpoint==="local" &&
          job.destEndpoint==="local" && !Object.hasOwn(srcTransport,"openReadStream");
        const upload=job.sourceEndpoint==="local";
        const peer=(upload?dstTransport:srcTransport).nativeSSH;
        const fast=job.plan?.route==="ssh" && job.kind==="file" && peer?.id && !peer.closed &&
          peer.id===(upload?job.plan.dest:job.plan.source)?.id && (!previous || previous.owner);
        if (previous?.owner?.remote && !fast) throw Error("원격 부분 파일의 신원을 확인할 수 없습니다.");
        const ownPart=()=>{
          ctrl.currentPartPath = partPath;
          job.currentPartPath = partPath;
        };
        if (!useNative && !fast) ownPart();
        let offset = 0;
        if (job.resumeFromPart && (!planned || previous)) {
          const pst = await dstTransport.stat(partPath);
          if (previous?.owner?.remote) {
            if (!pst.stamp?.startsWith(previous.owner.remote+":")) throw Error("원격 부분 파일이 교체되었습니다.");
          } else if (previous?.owner) {
            const current=await fsp.lstat(partPath);
            if (previous.owner.dev!==current.dev || previous.owner.ino!==current.ino)
              throw Error("부분 파일이 교체되었습니다.");
          }
          if (pst.link || pst.dir || pst.special || pst.nlink > 1) throw new Error("안전하지 않은 부분 파일");
          if (pst.exists && !pst.dir && pst.size > 0 && (pst.size < size || fast && pst.size===size)) {
            offset = pst.size;
            job.transferredBytes += offset;
          }
        }
        job.resumeFromPart = false;
        const output = planned ? partPath : targetFilePath;
        const originalMode = mode;
        if (planned) mode = 0o600;
        let result;
        let nativePart;
        if (ctrl.aborted) throw new Error("ABORTED");

        const fileBytesRef = { value: offset };
        job.currentFile = { rel, size, transferredBytes: offset };

        if (fast) {
          result=await peer.transfer({upload,local:upload?srcPath:partPath,remote:upload?partPath:srcPath,
            size,offset,mtime,sourceStamp,owner:previous?.owner,ctrl,
            onCreated:owner=>{job.legacyPart.owner=owner;ownPart();},
            progress:delta=>recordProgress(rel,size,fileBytesRef,delta)});
          job.nativeSSH=true;
        } else if (useNative) {
          result=await nativeIO.stageCopy({srcPath,partPath,size,mtime,sourceStamp,ctrl,
            onCreated:({dev,ino})=>{job.legacyPart.owner={dev,ino};ownPart();},
            progress:delta=>recordProgress(rel,size,fileBytesRef,delta),
            verifyPhase:()=>{job.status="verifying";job.speedBps=0;}});
          nativePart=result.owned;
          if (result.cloned) job.apfsClone=true;
          job.nativeIO=true;
        } else if (job.sourceEndpoint === "local" && job.destEndpoint === "local") {
          const rs = srcTransport.openReadStream(srcPath, offset);
          ctrl.abortStream = () => rs.destroy(new Error("ABORTED"));
          result = await dstTransport.writeStreamAtomic({
            path: output,
            partPath,
            offset,
            size: size - offset,
            mtime,
            mode,
            readable: rs,
            onProgress: delta => recordProgress(rel, size, fileBytesRef, delta)
          });
        } else if (job.sourceEndpoint === "local" && job.destEndpoint !== "local") {
          const rs = srcTransport.openReadStream(srcPath, offset);
          ctrl.abortStream = () => {
            rs.destroy(new Error("ABORTED"));
            dstTransport.recycleDataChannel?.();
          };
          result = await dstTransport.streamPut(
            {
              path: output,
              partPath,
              offset,
              size: size - offset,
              mtime,
              mode
            },
            rs,
            {
              computeSha256: offset === 0,
              onChunk: delta => recordProgress(rel, size, fileBytesRef, delta)
            }
          );
        } else if (job.sourceEndpoint !== "local" && job.destEndpoint === "local") {
          const parentDir = path.dirname(targetFilePath);
          if (parentDir) await fsp.mkdir(parentDir, { recursive: true });
          let ws = null;
          ctrl.abortStream = () => {
            srcTransport.recycleDataChannel?.();
            if (ws) ws.destroy(new Error("ABORTED"));
          };
          try {
            result = await srcTransport.streamGet(
              { path: srcPath, offset },
              () => {
                ws = fs.createWriteStream(partPath, {
                  flags: fs.constants.O_WRONLY | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW || 0) |
                    (offset > 0 ? fs.constants.O_APPEND : fs.constants.O_TRUNC),
                  mode: 0o600,
                  highWaterMark: CHUNK_SIZE
                });
                return ws;
              },
              {
                onChunk: delta => recordProgress(rel, size, fileBytesRef, delta)
              }
            );
            if (offset > 0) {
              const pst = await fsp.stat(partPath);
              if (pst.size !== size) {
                throw new Error(`Resumed part size mismatch (${pst.size} != ${size})`);
              }
            }
            if (process.platform !== "win32" && typeof mode === "number" && mode > 0) {
              await fsp.chmod(partPath, mode).catch(() => {});
            }
            if (typeof mtime === "number" && mtime > 0) {
              const sec = mtime / 1000;
              await fsp.utimes(partPath, sec, sec).catch(() => {});
            }
            if (!planned) await fsp.rename(partPath, targetFilePath);
          } catch (err) {
            if (String(err?.message || "").includes("SHA-256 mismatch")) {
              await fsp.unlink(partPath).catch(() => {});
            }
            throw err;
          }
        } else {
          // Remote A -> RAM PassThrough -> Remote B (zero local temp files)
          const relay = new PassThrough({ highWaterMark: CHUNK_SIZE });
          ctrl.abortStream = () => {
            relay.destroy(new Error("ABORTED"));
            srcTransport.recycleDataChannel?.();
            dstTransport.recycleDataChannel?.();
          };
          const [get, put] = await Promise.all([
            srcTransport.streamGet({ path: srcPath, offset }, () => relay),
            dstTransport.streamPut(
              {
                path: output,
                partPath,
                offset,
                size: size - offset,
                mtime,
                mode
              },
              relay,
              {
                computeSha256: offset === 0,
                onChunk: delta => recordProgress(rel, size, fileBytesRef, delta)
              }
            )
          ]);
          if (planned && !offset && get.sha256 !== put.sha256) throw new Error("SHA-256 mismatch");
          result = put;
        }

        if (planned) {
          ctrl.abortStream = null;
          job.status = "verifying";
          job.speedBps = 0;
          const hash = async (transport, p) => (await transport.verifyPart({ op: "HASH", path: p, size })).sha256;
          // Fresh GET/PUT already compares inline hashes. Offsets need both full
          // hashes, including the previously written prefix, before publication.
          const [expected, actual] = await Promise.all([
            offset ? hash(srcTransport, srcPath) : result.sha256,
            nativePart ? result.sha256 :
              job.destEndpoint==="local" && nativeIO.available ? nativeIO.hashFile(partPath,ctrl) :
              offset || job.destEndpoint === "local" ? hash(dstTransport, partPath) : result.sha256
          ]);
          if (!/^[a-f0-9]{64}$/.test(expected) || expected !== actual) {
            throw new Error("SHA-256 mismatch");
          }
          if (result.received) nativePart=result.received;
          const [sourceNow, targetNow] = await Promise.all([srcTransport.stat(srcPath), dstTransport.stat(targetFilePath)]);
          if (nativePart) {
            const current=await fsp.lstat(partPath);
            if (nativeIO.stamp(current)!==nativeIO.stamp(nativePart))
              throw Error("검증 후 부분 파일이 변경되었습니다");
          }
          if (sourceNow.link || !sourceNow.exists || stampOf(sourceNow) !== sourceStamp) {
            throw new Error("전송 중 원본이 변경되었습니다");
          }
          if (targetNow.link || (targetNow.exists ? stampOf(targetNow) : null) !== job.legacyPart.targetStamp) {
            throw new Error("전송 중 대상이 변경되었습니다");
          }
          if (ctrl.aborted) throw new Error("ABORTED");
          // The last acknowledgement can be lost after the rename. Persist
          // evidence first so restart cannot silently launch a second write.
          ctrl.publishing = true;
          job.legacyPublish = {target:targetFilePath,sha256:expected,size,rel};
          let sent = false;
          try {
            // Only a remote publisher can outlive this process. Local atomic
            // publication uses periodic queue checkpoints for small trees.
            if (job.destEndpoint !== "local") await this.flushToDisk();
            sent = true;
            await dstTransport.verifyPart({
              op: "PUBLISH", path: partPath, to: targetFilePath, size,
              mode: originalMode, replace: Boolean(targetNow.exists),sha256:expected,targetStamp:job.legacyPart.targetStamp,
              ...(fast && upload ? {remoteOwner:job.legacyPart.owner.remote} : {}),
              ...(nativePart ? {verifiedStamp:nativeIO.stamp(nativePart)} : {})
            });
          } catch (err) {
            if (sent && job.destEndpoint !== "local" && !err.definite) {
              throw Object.assign(new Error("원격 파일 적용 상태 미확인. 재조회하세요."), {unknown:true});
            }
            job.legacyPublish = null;
            throw err;
          } finally {
            ctrl.publishing = false;
          }
          job.legacyPublish = null;
          job.legacyPart = null;
          job.verified = true;
          job.status = "running";
        }

        ctrl.abortStream = null;
        ctrl.currentPartPath = null;
        job.currentPartPath = null;
        job.completedFiles += 1;
      };

      let autoSt;
      if (planned || job.kind === "auto") {
        autoSt = await srcTransport.stat(job.sourcePath);
        if (autoSt.link || autoSt.special) throw new Error("심볼릭 링크와 특수 파일은 전송할 수 없습니다");
        if (!autoSt.exists || autoSt.dangling) {
          throw new Error(`Source not accessible: ${job.sourcePath}`);
        }
        job.kind = autoSt.dir ? "dir" : "file";
        if (planned) {
          const base = await dstTransport.stat(job.destDir);
          if (!base.exists || !base.dir || base.link) throw new Error("대상 기준 폴더를 확인하세요");
        }
      }

      if (job.kind === "file") {
        job.status = "scanning";
        const st = autoSt || await srcTransport.stat(job.sourcePath);
        if (!st.exists || st.dangling) {
          throw new Error(`Source not accessible: ${job.sourcePath}`);
        }
        job.totalFiles = 1;
        job.totalBytes = st.size || 0;
        job.transferredBytes = 0;
        job.status = "running";
        this._maybeFlush(true);

        await transferOneFile({
          srcPath: job.sourcePath,
          destFilePath: job.destPath,
          size: st.size || 0,
          stamp: st.stamp,
          mtime: st.mtime || 0,
          mode: st.mode || 0o644,
          rel: basenameEndpointPath(job.sourcePath)
        });
      } else {
        job.status = "scanning";
        this._maybeFlush(true);
        const walkRes = await srcTransport.walk(job.sourcePath);
        if (ctrl.aborted) throw new Error("ABORTED");
        job.skippedSymlinks = walkRes.skippedSymlinks || 0;
        job.skippedSpecial = walkRes.skippedSpecial || 0;
        const files = walkRes.files || [];
        const dirs = walkRes.dirs || [];
        if (planned) {
          const unsafe = p => !p || p.split("/").some(x => !x || x === "." || x === "..");
          if (dirs.some(unsafe) || files.some(f => unsafe(f.rel))) throw new Error("잘못된 상대 경로");
          const {createHash} = await import("node:crypto");
          const tree = createHash("sha256").update(JSON.stringify([
            [...dirs].sort(), files.map(f => [f.rel,stampOf(f)]).sort()
          ])).digest("hex");
          if (job.sourceTree && job.sourceTree !== tree) throw new Error("원본 폴더가 변경되어 재개할 수 없습니다");
          job.sourceTree = tree;
        }
        job.totalFiles = files.length;
        job.totalBytes = files.reduce((acc, f) => acc + (f.size || 0), 0);
        if (!job._completedRelSet) job._completedRelSet = new Set(job.completedRels || []);

        await safeDir(job.destPath);
        for (const relDir of dirs) {
          const segments = relDir.split("/").filter(Boolean);
          let acc = job.destPath;
          for (const seg of segments) {
            acc = joinEndpointPath(acc, seg, job.destEndpoint);
          }
          await safeDir(acc);
        }

        let alreadyDoneBytes = 0;
        for (const f of files) {
          if (job._completedRelSet.has(f.rel)) {
            alreadyDoneBytes += f.size || 0;
          }
        }
        job.transferredBytes = alreadyDoneBytes;
        job.completedFiles = job._completedRelSet.size;
        job.status = "running";
        this._maybeFlush(true);

        if (planned && nativeIO.available && !job.currentPartPath && job.sourceEndpoint==="local" &&
            job.destEndpoint==="local" && files.length>1 && !Object.hasOwn(srcTransport,"openReadStream")) {
          const small=files.filter(f=>!job._completedRelSet.has(f.rel) && f.size<=262144 && f.stamp);
          await nativeIO.smallBatch(small,job,ctrl,f=>{
            job._completedRelSet.add(f.rel);
            job.completedRels.push(f.rel);
            job.completedFiles++;
            job.verified=true;
            job.nativeIO=true;
            recordProgress(f.rel,f.size,{value:0},f.size);
          });
        }
        for (const f of files) {
          if (job._completedRelSet.has(f.rel)) continue;
          const segments = f.rel.split("/").filter(Boolean);
          let srcFile = job.sourcePath;
          let dstFile = job.destPath;
          for (const seg of segments) {
            srcFile = joinEndpointPath(srcFile, seg, job.sourceEndpoint);
            dstFile = joinEndpointPath(dstFile, seg, job.destEndpoint);
          }
          await transferOneFile({
            srcPath: srcFile,
            destFilePath: dstFile,
            size: f.size || 0,
            stamp: f.stamp,
            mtime: f.mtime || 0,
            mode: f.mode || 0o644,
            rel: f.rel
          });
          job._completedRelSet.add(f.rel);
          job.completedRels.push(f.rel);
        }
      }

      }
      job.elapsedMs = baseElapsed + (Date.now() - runStart);
      job.speedBps = 0;
      job.currentFile = null;
      if (this.activeControl === ctrl) {
        this.activeControl = null;
      }
      job.status = "completed";
      job.finishedAt = Date.now();
      this._recordEvent("completed", job);
      await this.flushToDisk().catch(() => {});
    } catch (err) {
      job.elapsedMs = baseElapsed + (Date.now() - runStart);
      job.speedBps = 0;
      job.currentFile = null;
      if(err.unknown) {
        job.status="unknown";
        job.error=err.message;
        this._recordEvent("unknown",job);
      } else if (ctrl.cancelRequested) {
        if(job.engine==="rsync") await cleanup(job).catch(()=>{job.error="임시 데이터 정리 미확인";});
        await this._deletePartQuietly(job.destEndpoint, ctrl.currentPartPath || job.currentPartPath,job.legacyPart?.owner,job.plan?.dest?.id);
        if (this.activeControl === ctrl) {
          this.activeControl = null;
        }
        job.currentPartPath = null;
        job.status = "cancelled";
        job.finishedAt = Date.now();
      } else if (ctrl.pauseRequested) {
        if (this.activeControl === ctrl) {
          this.activeControl = null;
        }
        job.status = "paused";
        job.resumeFromPart = true;
      } else {
        await this.registry.recycleDataChannel(job.sourceEndpoint).catch(() => {});
        await this.registry.recycleDataChannel(job.destEndpoint).catch(() => {});
        if (this.activeControl === ctrl) {
          this.activeControl = null;
        }
        job.status = "failed";
        job.resumeFromPart = true;
        job.error = String(err?.message || err);
        this._recordEvent("failed", job);
      }
      await this.flushToDisk().catch(() => {});
    } finally {
      if (ctrl.extra) await ctrl.extra.close().catch(()=>{});
      if (this.activeControl === ctrl) {
        this.activeControl = null;
      }
    }
  }
}
