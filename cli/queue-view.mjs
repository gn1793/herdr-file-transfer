// The caller owns the terminal, mouse coordinates, and queue actions. Column
// widths here are display cells. User-provided names always pass through cell.
const cyan = "1;36", muted = "2", warning = "1;33", error = "1;31", green = "32";
const live = new Set(["running", "verifying", "scanning", "awaiting_conflict"]);
const activeActions = ["pause", "cancel"];
const states = new Map([
  ["running",           ["Running",   cyan,    activeActions]],
  ["scanning",          ["Scanning",  cyan,    activeActions]],
  ["verifying",         ["Verifying", cyan,    activeActions]],
  ["queued",            ["Queued",    muted,   activeActions]],
  ["paused",            ["Paused",    warning, ["resume", "cancel"]]],
  ["awaiting_conflict", ["Conflict",  warning, ["skip", "rename", "cancel"]]],
  ["unknown",           ["Unknown",   warning, ["recheck"]]],
  ["failed",            ["Failed",    error,   ["retry", "cancel"]]],
  ["cancelled",         ["Cancelled", muted,   ["retry"]]],
  ["completed",         ["Completed", green,   []]],
]);

function statusOf(job) {
  if (job.preflight) return job.cancelled ? ["Cancelling", muted, []] : ["Checking", cyan, ["cancel"]];
  if (live.has(job.status) && (job.phase === "commit" || job.legacyPublish))
    return ["Applying", cyan, []]; // The daemon temporarily rejects controls during publication.
  if (job.status === "completed") {
    if (job.skippedFiles || job.skippedSymlinks || job.skippedSpecial) return ["With skips", warning, []];
    if (job.verified) return ["Verified", green, []];
  }
  return states.get(job.status) || ["Waiting", muted, []];
}

function priority(job) {
  if (live.has(job.status)) return 0;
  if (job.status === "queued") return 1;
  return job.status === "completed" || job.status === "cancelled" ? 3 : 2;
}

function bytes(value) {
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB", "EiB"];
  let i = 0;
  while (value >= 1024 && i < units.length - 1) { value /= 1024; i++; }
  return Number(value.toFixed(i && value < 10 ? 1 : 0)) + units[i];
}
const endpoint = value => value === "local" ? "Local" : String(value || "").replace(/^ssh:/, "");
const speed = n => Number.isFinite(n) && n > 0 ? bytes(n) + "/s" : "";

function describe(job) {
  const [label, style, actions] = statusOf(job);
  const buttons = actions.map(action => ({
    action, text: "[" + action[0].toUpperCase() + action.slice(1) + "]"
  }));
  const name = job.conflict?.rel || (job.sourcePath || "").split("/").pop() || job.id;
  const count = !job.conflict && job.itemCount > 1 ? " +" + (job.itemCount - 1) : "";
  const route = job.sourceEndpoint && job.destEndpoint
    ? endpoint(job.sourceEndpoint) + " → " + endpoint(job.destEndpoint) : "";
  const total = Number.isFinite(job.totalBytes) && job.totalBytes > 0 ? job.totalBytes : null;
  const done = Number.isFinite(job.transferredBytes) && job.transferredBytes >= 0 ? job.transferredBytes : null;
  const ratio = total && done != null ? Math.min(1, done / total) : null;
  const pct = ratio == null ? "" : Math.min(100, Math.floor((100 * done) / total)) + "%";
  const size = total ? (done == null ? "—" : bytes(done)) + "/" + bytes(total)
    : done ? bytes(done) : job.status === "completed" && done === 0 ? "0B" : "";
  return {
    id: job.id, label, style, buttons, name: name + count, route, ratio, pct, size,
    buttonWidth: buttons.map(b => b.text).join(" ").length,
    rate: job.status === "running" ? speed(job.speedBps) : ""
  };
}

export function queueView({ jobs = [], summary = {}, width, height, offset = 0, cell }) {
  const lines = [], hits = [];
  const available = height - 1;
  const buckets = [[], [], [], []];
  for (const job of jobs) buckets[priority(job)].push(job);
  const ordered = buckets.flat();
  offset = Math.max(0, Math.min(Math.trunc(offset) || 0, jobs.length - available));
  const rows = ordered.slice(offset, offset + available).map(describe);

  const more = "[All · j]";
  const range = jobs.length > available ? (offset + 1) + "–" + (offset + rows.length) + "/" + jobs.length + "  " : "";
  const right = width - 1 - more.length;
  const headWidth = right - range.length;
  const active = summary.activeCount ?? buckets[0].length;
  const queued = summary.queuedCount ?? buckets[1].length;
  const fields = [active + " active", queued + " queued"];
  if (summary.hasConflict) fields.push("Conflict");
  if (summary.failedCount) fields.push(summary.failedCount + " failed");
  if (summary.pausedCount) fields.push(summary.pausedCount + " paused");
  const rate = speed(summary.speedBps) || rows.find(r => r.rate)?.rate;
  if (rate) fields.push(rate);
  let heading = " Transfers";
  for (const field of fields) {
    if (heading.length + field.length + 4 <= headWidth) heading += "  " + field;
  }
  lines.push(cell(heading, headWidth, cyan) + cell(range, range.length, muted)
    + cell(more, more.length, cyan) + cell("", 1));
  hits.push({ x:right, y:0, w:more.length, action:"jobs", jobId:null });

  // Keep controls right aligned. Remove optional columns on narrow screens
  // before decreasing the space reserved for filenames and progress.
  const controls = Math.max(0, ...rows.map(r => r.buttonWidth));
  const sizeWidth = Math.max(0, ...rows.map(r => r.size ? r.size.length + 2 : 0));
  const rateWidth = Math.max(0, ...rows.map(r => r.rate ? r.rate.length + 2 : 0));
  const hasProgress = rows.some(r => r.ratio != null);
  const pctWidth = hasProgress ? 6 : 0;
  let free = width - 12 - controls - 1 - pctWidth;
  const sizeCols = free >= sizeWidth + 10 ? sizeWidth : 0;
  free -= sizeCols;
  const rateCols = free >= rateWidth + 21 ? rateWidth : 0;
  free -= rateCols;
  const routeCols = free >= 48 && rows.some(r => r.route) ? Math.min(30, Math.floor(free / 3)) : 0;
  free -= routeCols;
  const barCols = hasProgress && free >= 16 ? Math.min(18, Math.floor(free / 3)) : 0;
  const nameCols = free - barCols;

  for (const r of rows) {
    const filled = Math.floor((r.ratio || 0) * barCols);
    let line = cell(" " + r.label, 12, r.style) + cell(r.name, nameCols - 1) + cell("", 1);
    if (routeCols) line += cell(r.route, routeCols - 1, muted) + cell("", 1);
    if (barCols) {
      if (r.ratio == null) line += cell("", barCols);
      else {
        if (filled) line += cell("━".repeat(filled), filled, r.style);
        if (filled < barCols) line += cell("─".repeat(barCols - filled), barCols - filled, muted);
      }
    }
    if (pctWidth) line += cell(r.pct.padStart(5) + " ", pctWidth, r.style);
    if (sizeCols) line += cell(r.size.padStart(sizeCols - 2) + "  ", sizeCols);
    if (rateCols) line += cell(r.rate.padStart(rateCols - 2) + "  ", rateCols, cyan);
    const {buttonWidth} = r;
    let x = width - 1 - buttonWidth;
    if (buttonWidth < controls) line += cell("", controls - buttonWidth);
    for (const {text, action} of r.buttons) {
      hits.push({x, y:lines.length, w:text.length, action, jobId:r.id});
      line += cell(text, text.length, action === "cancel" ? "31" : cyan) + cell("", 1);
      x += text.length + 1;
    }
    if (!buttonWidth) line += cell("", 1);
    lines.push(line);
  }
  if (!jobs.length) lines.push(cell(" No transfers yet", width, muted));
  while (lines.length < height) lines.push(cell("", width));
  return { lines, hits, offset };
}
