// Only presentation lives here. The caller owns mouse events and queue actions.
import {formatBytes} from "../mods/file-transfer/helpers.js";

const mint = "1;38;2;140;226;203", bright = "1;38;2;242;245;247";
const muted = "38;2;163;175;191", rule = "38;2;70;81;93", normal = "38;2;198;207;216";
const warning = "38;2;255;219;144", error = "38;2;255;157;157";
const live = new Set(["running", "verifying", "scanning", "awaiting_conflict"]);
const activeActions = ["pause", "cancel"];
const states = new Map([
  ["running",           ["진행 중",    mint,     activeActions]],
  ["scanning",          ["확인 중",    mint,     activeActions]],
  ["verifying",         ["검증 중",    mint,     activeActions]],
  ["queued",            ["대기 중",    muted,    activeActions]],
  ["paused",            ["일시 정지",  warning,  ["resume", "cancel"]]],
  ["awaiting_conflict", ["이름 중복",  warning,  ["skip", "rename", "cancel"]]],
  ["unknown",           ["상태 미확인", warning, ["recheck"]]],
  ["failed",            ["실패",       error,    ["retry", "cancel"]]],
  ["cancelled",         ["취소됨",     muted,    ["retry"]]],
  ["completed",         ["완료",       mint,     []]],
  ["pausing",           ["정지 중",    muted,    []]],
  ["cancelling",        ["취소 중",    muted,    []]],
]);
export const actionLabels = {pause:"일시 정지", resume:"재개", retry:"재시도", cancel:"취소",
  skip:"건너뛰기", rename:"이름 변경", recheck:"재확인"};
// Static UI labels here contain only Hangul (two cells) and single-cell glyphs.
const labelWidth = s => s.length + (s.match(/[가-힣]/g)?.length || 0);
const endpoint = value => value === "local" ? "Local" : String(value || "").replace(/^ssh:/, "");

export function statusOf(job) {
  if (job.preflight) return job.cancelled ? ["취소 중", muted, []] : ["경로 확인", mint, ["cancel"]];
  if (live.has(job.status) && (job.phase === "commit" || job.legacyPublish))
    return ["적용 중", mint, []]; // Publishing temporarily disallows controls.
  if (job.status === "completed") {
    if (job.skippedFiles || job.skippedSymlinks || job.skippedSpecial) return ["일부 건너뜀", warning, []];
    if (job.verified) return ["✓ 검증 완료", mint, []];
  }
  return states.get(job.status) || ["대기 중", muted, []];
}

function priority(job) {
  if (live.has(job.status)) return 0;
  if (job.status === "queued") return 1;
  return job.status === "completed" || job.status === "cancelled" ? 3 : 2;
}

function describe(job) {
  const [label, style, actions] = statusOf(job);
  const name = job.conflict?.rel || (job.sourcePath || "").split("/").pop() || job.id;
  const count = !job.conflict && job.itemCount > 1 ? " +" + (job.itemCount - 1) : "";
  const route = job.sourceEndpoint && job.destEndpoint
    ? endpoint(job.sourceEndpoint) + " → " + endpoint(job.destEndpoint) : "";
  const total = Number.isFinite(job.totalBytes) && job.totalBytes > 0 ? job.totalBytes : null;
  const done = Number.isFinite(job.transferredBytes) && job.transferredBytes >= 0 ? job.transferredBytes : null;
  const ratio = label === "진행 중" && total && done != null ? Math.min(1, done / total) : null;
  const size = formatBytes(total ?? done);
  const part = done == null ? "—" : formatBytes(done);
  const sameUnit = part.split(" ")[1] === size.split(" ")[1];
  return {
    id:job.id, label, style, actions, name:name+count, route, ratio,
    size: total && job.status !== "completed" ? (sameUnit ? part.split(" ")[0] : part) + " / " + size
      : total == null && done == null ? "" : size,
    rate: job.status === "running" && job.speedBps > 0 ? formatBytes(job.speedBps) + "/s" : "",
    buttons: actions.reduce((n,a) => n + labelWidth(actionLabels[a]) + 2, 0)
  };
}

export function queueView({jobs=[], summary={}, width, height, offset=0, cell, spaced=false}) {
  const lines = [], hits = [], buckets = [[], [], [], []];
  const step = spaced && height >= 5 ? 2 : 1;
  const available = Math.floor((height - 1) / step);
  let completed = 0;
  for (const job of jobs) {
    buckets[priority(job)].push(job);
    if (job.status === "completed") completed++;
  }
  offset = Math.max(0, Math.min(Math.trunc(offset) || 0, jobs.length - available));
  const rows = buckets.flat().slice(offset, offset + available).map(describe);
  const counts = [];
  const active = summary.activeCount ?? buckets[0].length;
  const queued = summary.queuedCount ?? buckets[1].length;
  if (summary.hasConflict) counts.push("이름 중복");
  if (active) counts.push("진행 중 " + active);
  if (queued) counts.push("대기 " + queued);
  if (summary.failedCount) counts.push("실패 " + summary.failedCount);
  if (summary.pausedCount) counts.push("일시 정지 " + summary.pausedCount);
  if (completed) counts.push("완료 " + completed);
  const range = jobs.length > available ? (offset+1) + "–" + (offset+rows.length) + "/" + jobs.length : "";
  const title = "전송 대기열", start = labelWidth(title) + 4;
  lines.push(cell(title, start, bright) + cell(counts.join("  ·  "), width-start-range.length, muted)
    + cell(range, range.length, muted));
  hits.push({x:0, y:0, w:width, action:"jobs", jobId:null});

  // Never clip a live action. Remove the route, speed, size, then progress
  // rail as space shrinks, keeping at least a filename and a status.
  const controls = Math.max(0, ...rows.map(r => r.buttons));
  let spare = width - controls - 12 - 12;
  const optional = (wanted, reserve) => {
    if (spare < wanted + reserve) return 0;
    spare -= wanted;
    return wanted;
  };
  const sizes = optional(Math.max(0,...rows.map(r=>r.size ? r.size.length+3 : 0)), 0);
  const rates = optional(Math.max(0,...rows.map(r=>r.rate ? r.rate.length+2 : 0)), 4);
  const route = rows.some(r=>r.route) ? optional(Math.min(24,Math.floor(width*.19)), 7) : 0;
  const progress = 12 + (rows.some(r=>r.ratio!=null) ? Math.max(0,Math.min(21,spare-4)) : 0);
  const names = width - controls - route - sizes - rates - progress;

  for (const r of rows) {
    if (step === 2) lines.push(cell("",width));
    let line = cell(r.name, names-1, r.ratio==null ? normal : bright) + " ";
    if (route) line += cell(r.route, route-1, r.ratio==null ? muted : normal) + " ";
    if (sizes) line += cell(r.size, sizes, r.ratio==null ? muted : normal);
    if (r.ratio == null) {
      line += cell(r.label,progress,r.style);
    } else {
      const rail=progress-7, filled=Math.floor(rail*r.ratio);
      line += cell("━".repeat(filled),filled,mint) + cell("━".repeat(rail-filled),rail-filled,rule);
      line += cell((Math.floor(100*r.ratio)+"%").padStart(6),7,mint);
    }
    if (rates) line += cell(r.rate.padStart(rates),rates,normal);
    let x = width-r.buttons;
    line += cell("",controls-r.buttons);
    for (const action of r.actions) {
      const text=actionLabels[action], w=labelWidth(text)+2;
      hits.push({x,y:lines.length,w,action,jobId:r.id});
      line += cell("  "+text,w,action==="cancel" ? error : normal);
      x+=w;
    }
    lines.push(line);
  }
  if (!jobs.length && height>1) lines.push(cell("전송 내역이 없습니다.",width,muted));
  while (lines.length<height) lines.push(cell("",width));
  return {lines,hits,offset};
}
