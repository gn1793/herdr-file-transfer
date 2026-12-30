import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import { Transform } from "node:stream";
import { identityCommand } from "./native-channel.mjs";

export const CHUNK_SIZE = 262144; // 256 KB

export function createHashCounterTransform(onBytes) {
  const hash = crypto.createHash("sha256");
  let bytes = 0;
  const transform = new Transform({
    highWaterMark: CHUNK_SIZE,
    transform(chunk, _encoding, callback) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      hash.update(buf);
      bytes += buf.length;
      if (typeof onBytes === "function") {
        try {
          onBytes(buf.length, bytes);
        } catch {
          // ignore observer errors
        }
      }
      callback(null, buf);
    }
  });
  let cachedDigest = null;
  transform.digestHex = () => {
    if (cachedDigest === null) cachedDigest = hash.digest("hex");
    return cachedDigest;
  };
  transform.totalBytes = () => bytes;
  return transform;
}

// Both programs are fixed at build time. Paths, hashes and operation
// parameters stay in framed records on stdin.
export const REMOTE_AGENT_PL = ["identity.pl","legacy-peer.pl"]
  .map(name=>readFileSync(new URL(name,import.meta.url),"utf8")).join("\n");

export const POSIX_SH_FALLBACK = `
umask 077
HAS_FULLBLOCK=0
if dd if=/dev/zero of=/dev/null bs=1 count=1 iflag=fullblock 2>/dev/null; then
  HAS_FULLBLOCK=1
fi

json_get() {
  printf '%s' "$1" | awk -v k="$2" '
    {
      pat = "\\"" k "\\"[[:space:]]*:[[:space:]]*\\""
      if (!match($0, pat)) exit
      s = substr($0, RSTART + RLENGTH)
      out = ""
      i = 1
      while (i <= length(s)) {
        c = substr(s, i, 1)
        if (c == "\\\\") {
          i++
          if (i <= length(s)) {
            nc = substr(s, i, 1)
            if (nc == "n") out = out "\\n"
            else if (nc == "r") out = out "\\r"
            else if (nc == "t") out = out "\\t"
            else out = out nc
          }
        } else if (c == "\\"") {
          break
        } else {
          out = out c
        }
        i++
      }
      printf "%s", out
    }
  '
}
json_num() {
  printf '%s' "$1" | sed -n "s/.*\\"$2\\"[[:space:]]*:[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p"
}
json_bool() {
  printf '%s' "$1" | grep -q "\\"$2\\"[[:space:]]*:[[:space:]]*true"
}
json_esc() {
  printf '%s' "$1" | awk '
    BEGIN { ORS="" }
    {
      if (NR > 1) printf "\\\\n"
      gsub(/\\\\/, "\\\\\\\\")
      gsub(/"/, "\\\\\\"")
      gsub(/\\t/, "\\\\t")
      printf "%s", $0
    }
  '
}
json_paths_lines() {
  printf '%s' "$1" | awk '
    {
      if (!match($0, /"paths"[[:space:]]*:[[:space:]]*\\[/)) exit
      s = substr($0, RSTART + RLENGTH)
      in_str = 0
      out = ""
      i = 1
      while (i <= length(s)) {
        c = substr(s, i, 1)
        if (!in_str) {
          if (c == "\\"") { in_str = 1; out = "" }
          else if (c == "]") break
        } else {
          if (c == "\\\\") {
            i++
            if (i <= length(s)) out = out substr(s, i, 1)
          } else if (c == "\\"") {
            in_str = 0
            print out
          } else {
            out = out c
          }
        }
        i++
      }
    }
  '
}
file_stat() {
  if stat -c '%s %Y %a' "$1" >/dev/null 2>&1; then
    stat -c '%s %Y %a' "$1"
  else
    stat -f '%z %m %Lp' "$1"
  fi
}
sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    printf ''
  fi
}
read_exact_to_file() {
  sz="$1"; out_file="$2"; append="$3"
  tmp_target="$out_file"
  if [ "$sz" -eq 0 ]; then
    if [ "$append" -eq 0 ]; then : > "$tmp_target"; fi
    return 0
  fi
  if [ "$HAS_FULLBLOCK" -eq 1 ]; then
    if [ "$append" -eq 1 ]; then
      dd bs=65536 count=$((sz / 65536)) iflag=fullblock 2>/dev/null >> "$tmp_target" || return 1
      rem=$((sz % 65536))
      if [ "$rem" -gt 0 ]; then
        dd bs="$rem" count=1 iflag=fullblock 2>/dev/null >> "$tmp_target" || return 1
      fi
    else
      dd bs=65536 count=$((sz / 65536)) iflag=fullblock 2>/dev/null > "$tmp_target" || return 1
      rem=$((sz % 65536))
      if [ "$rem" -gt 0 ]; then
        dd bs="$rem" count=1 iflag=fullblock 2>/dev/null >> "$tmp_target" || return 1
      fi
    fi
  else
    if [ "$append" -eq 1 ]; then
      dd bs=1 count="$sz" 2>/dev/null >> "$tmp_target" || return 1
    else
      dd bs=1 count="$sz" 2>/dev/null > "$tmp_target" || return 1
    fi
  fi
}
while IFS= read -r line; do
  [ -z "$line" ] && continue
  # This fallback cannot safely round-trip line separators in a shell argument.
  case "$line" in
    *'\\n'*|*'\\r'*) printf '{"ok":false,"error":"Newline paths require Perl"}\\n'; continue ;;
  esac
  op=$(json_get "$line" "op")
  case "$op" in
    PROBE)
      if [ -n "$(json_get "$line" "expected")" ]; then
        peer=$(${identityCommand} </dev/null)
        case "$peer" in
          'HERDR1 '*)
            peer=\${peer#HERDR1 }
            printf '{"ok":true,"noPerl":true,"id":"%s"}\\n' "\${peer%% *}"
            continue ;;
        esac
      fi
      printf '{"ok":true,"noPerl":true}\\n'
      ;;
    HOME)
      printf '{"ok":true,"path":"%s"}\\n' "$(json_esc "$HOME")"
      ;;
    MKDIR)
      p=$(json_get "$line" "path")
      if mkdir -p "$p"; then
        printf '{"ok":true,"path":"%s"}\\n' "$(json_esc "$p")"
      else
        printf '{"ok":false,"error":"mkdir failed"}\\n'
      fi
      ;;
    RENAME)
      f=$(json_get "$line" "from")
      t=$(json_get "$line" "to")
      if mv -f "$f" "$t"; then
        printf '{"ok":true,"path":"%s"}\\n' "$(json_esc "$t")"
      else
        printf '{"ok":false,"error":"rename failed"}\\n'
      fi
      ;;
    DELETE)
      deleted=0
      while IFS= read -r dp; do
        [ -z "$dp" ] && continue
        if [ -e "$dp" ] || [ -L "$dp" ]; then
          rm -rf -- "$dp" && deleted=$((deleted + 1))
        fi
      done <<EOF_DEL
$(json_paths_lines "$line")
EOF_DEL
      printf '{"ok":true,"deleted":%s}\\n' "$deleted"
      ;;
    STAT)
      p=$(json_get "$line" "path")
      if [ ! -e "$p" ] && [ ! -L "$p" ]; then
        printf '{"ok":true,"exists":false}\\n'
      elif [ -L "$p" ]; then
        printf '{"ok":true,"exists":true,"link":true}\\n'
      elif [ -d "$p" ]; then
        st=$(file_stat "$p" 2>/dev/null || echo "0 0 755")
        mt=$(printf '%s' "$st" | awk '{print $2 * 1000}')
        printf '{"ok":true,"exists":true,"dangling":false,"dir":true,"size":0,"mtime":%s,"mode":493}\\n' "$mt"
      elif [ ! -f "$p" ]; then
        printf '{"ok":true,"exists":true,"special":true}\\n'
      else
        st=$(file_stat "$p" 2>/dev/null || echo "0 0 644")
        sz=$(printf '%s' "$st" | awk '{print $1}')
        mt=$(printf '%s' "$st" | awk '{print $2 * 1000}')
        printf '{"ok":true,"exists":true,"dangling":false,"dir":false,"size":%s,"mtime":%s,"mode":420}\\n' "$sz" "$mt"
      fi
      ;;
    LIST)
      p=$(json_get "$line" "path")
      [ -z "$p" ] && p="$HOME"
      show_hidden=0
      if json_bool "$line" "hidden"; then show_hidden=1; fi
      if [ ! -d "$p" ]; then
        printf '{"ok":false,"error":"Not a directory"}\\n'
      else
        printf '{"ok":true,"path":"%s","entries":[' "$(json_esc "$p")"
        first=1
        count=0
        trunc=false
        for e in "$p"/* "$p"/.[!.]* "$p"/..?*; do
          [ -e "$e" ] || [ -L "$e" ] || continue
          nm=\${e##*/}
          if [ "$show_hidden" -eq 0 ] && [ "\${nm#.}" != "$nm" ]; then continue; fi
          if [ "$count" -ge 5000 ]; then trunc=true; break; fi
          is_dir=false; is_link=false; tdir=false; sz=0; mt=0
          [ -L "$e" ] && is_link=true
          if [ -d "$e" ]; then is_dir=true; tdir=true; fi
          st=$(file_stat "$e" 2>/dev/null || echo "0 0 644")
          if [ "$is_dir" = "false" ]; then sz=$(printf '%s' "$st" | awk '{print $1}'); fi
          mt=$(printf '%s' "$st" | awk '{print $2 * 1000}')
          [ "$first" -eq 0 ] && printf ','
          first=0
          count=$((count + 1))
          printf '{"name":"%s","dir":%s,"size":%s,"mtime":%s,"link":%s,"targetDir":%s}' "$(json_esc "$nm")" "$is_dir" "$sz" "$mt" "$is_link" "$tdir"
        done
        printf '],"truncated":%s}\\n' "$trunc"
      fi
      ;;
    WALK)
      root=$(json_get "$line" "path")
      if [ ! -d "$root" ]; then
        printf '{"ok":false,"error":"Not a directory"}\\n'
      else
        dirs_json=""
        files_json=""
        dfirst=1
        ffirst=1
        skipped=0
        special=0
        nl='
'
        cr=$(printf '\\r')
        entries=$(find "$root" -mindepth 1 \\( -name "*$nl*" -o -name "*$cr*" \\) -exec echo BAD_PATH \\; -o -print 2>/dev/null) ||
          { printf '{"ok":false,"error":"Folder scan failed"}\\n'; continue; }
        bad=0
        while IFS= read -r item; do
          [ -z "$item" ] && continue
          if [ "$item" = BAD_PATH ]; then bad=1; break; fi
          rel=\${item#"$root"/}
          if [ -L "$item" ]; then
            skipped=$((skipped + 1))
          elif [ -d "$item" ]; then
            [ "$dfirst" -eq 0 ] && dirs_json="$dirs_json,"
            dfirst=0
            dirs_json="$dirs_json\\"$(json_esc "$rel")\\""
          elif [ -f "$item" ]; then
            st=$(file_stat "$item" 2>/dev/null || echo "0 0 644")
            sz=$(printf '%s' "$st" | awk '{print $1}')
            mt=$(printf '%s' "$st" | awk '{print $2 * 1000}')
            [ "$ffirst" -eq 0 ] && files_json="$files_json,"
            ffirst=0
            files_json="$files_json{\\"rel\\":\\"$(json_esc "$rel")\\",\\"size\\":$sz,\\"mtime\\":$mt,\\"mode\\":420}"
          else
            special=$((special + 1))
          fi
        done <<EOF_WALK
$entries
EOF_WALK
        if [ "$bad" = 1 ]; then printf '{"ok":false,"error":"Newline paths require Perl"}\\n'; continue; fi
        printf '{"ok":true,"dirs":[%s],"files":[%s],"skippedSymlinks":%s,"skippedSpecial":%s}\\n' "$dirs_json" "$files_json" "$skipped" "$special"
      fi
      ;;
    HASH)
      p=$(json_get "$line" "path")
      if [ ! -L "$p" ] && [ -f "$p" ]; then
        printf '{"ok":true,"sha256":"%s"}\\n' "$(sha256_file "$p")"
      else
        printf '{"ok":false,"error":"Unsafe hash input"}\\n'
      fi
      ;;
    PUBLISH)
      p=$(json_get "$line" "path")
      dest=$(json_get "$line" "to")
      if [ -L "$p" ] || [ ! -f "$p" ] || [ -L "$dest" ] || [ -d "$dest" ]; then
        printf '{"ok":false,"error":"Unsafe publish target"}\\n'
      elif json_bool "$line" "replace"; then
        if mv -f "$p" "$dest"; then printf '{"ok":true}\\n'; else printf '{"ok":false,"error":"Publish failed"}\\n'; fi
      elif ln "$p" "$dest" && rm -f "$p"; then
        printf '{"ok":true}\\n'
      else
        printf '{"ok":false,"error":"Publish conflict"}\\n'
      fi
      ;;
    GET)
      p=$(json_get "$line" "path")
      if [ -L "$p" ] || [ ! -f "$p" ]; then printf '{"ok":false,"error":"Unsafe source file"}\\n'; continue; fi
      off=$(json_num "$line" "offset"); [ -z "$off" ] && off=0
      st=$(file_stat "$p" 2>/dev/null)
      if [ -z "$st" ]; then
        printf '{"ok":false,"error":"stat failed"}\\n'
      else
        tot=$(printf '%s' "$st" | awk '{print $1}')
        mt=$(printf '%s' "$st" | awk '{print $2 * 1000}')
        rem=$((tot - off))
        printf '{"ok":true,"size":%s,"mtime":%s,"mode":420}\\n' "$rem" "$mt"
        if [ "$off" -eq 0 ]; then
          cat "$p"
          h=$(sha256_file "$p")
          printf '{"ok":true,"sha256":"%s"}\\n' "$h"
        else
          tail -c +$((off + 1)) "$p"
        fi
      fi
      ;;
    PUT)
      dest=$(json_get "$line" "path")
      part=$(json_get "$line" "partPath")
      if [ -L "$part" ] || { [ -e "$part" ] && [ ! -f "$part" ]; }; then
        printf '{"ok":false,"error":"Unsafe partial file"}\\n'; exit 1
      fi
      off=$(json_num "$line" "offset"); [ -z "$off" ] && off=0
      sz=$(json_num "$line" "size"); [ -z "$sz" ] && sz=0
      mkdir -p "$(dirname "$dest")" 2>/dev/null || true
      app=0; [ "$off" -gt 0 ] && app=1
      if ! read_exact_to_file "$sz" "$part" "$app"; then
        printf '{"ok":false,"error":"PUT stream read failed"}\\n'
        continue
      fi
      if json_bool "$line" "verifySha256"; then
        IFS= read -r tr
        exp=$(json_get "$tr" "sha256")
        act=$(sha256_file "$part")
        if [ -z "$exp" ] || [ -z "$act" ] || [ "$exp" != "$act" ]; then
          rm -f "$part"
          printf '{"ok":false,"error":"SHA-256 mismatch"}\\n'
          continue
        fi
        [ "$part" = "$dest" ] || mv -f "$part" "$dest" || { printf '{"ok":false,"error":"Publish failed"}\\n'; continue; }
        printf '{"ok":true,"sha256":"%s"}\\n' "$act"
      else
        pst=$(file_stat "$part" 2>/dev/null || echo "0 0 644")
        psz=$(printf '%s' "$pst" | awk '{print $1}')
        if [ "$off" -gt 0 ] && [ "$psz" -ne $((off + sz)) ]; then
          printf '{"ok":false,"error":"Resumed part size mismatch"}\\n'
          continue
        fi
        [ "$part" = "$dest" ] || mv -f "$part" "$dest" || { printf '{"ok":false,"error":"Publish failed"}\\n'; continue; }
        printf '{"ok":true,"sha256":null}\\n'
      fi
      ;;
    *)
      printf '{"ok":false,"error":"Unsupported op in POSIX sh fallback"}\\n'
      ;;
  esac
done
`.trim();

export function buildRemoteBootstrapCommand() {
  const quote = script => "'" + script.replaceAll("'","'\\''") + "'";
  return "command -v perl >/dev/null 2>&1 && exec perl -e " + quote(REMOTE_AGENT_PL) +
    " || exec sh -c " + quote(POSIX_SH_FALLBACK);
}

export class FramedChannel {
  constructor(stdin, stdout, onClose) {
    this.stdin = stdin;
    this.stdout = stdout;
    this.onClose = onClose;
    this.chunks = [];
    this.bufferedBytes = 0;
    this.ended = false;
    this.abortedErr = null;
    this.waiter = null;
    this._mutex = Promise.resolve();

    this._onData = chunk => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (buf.length === 0) return;
      this.chunks.push(buf);
      this.bufferedBytes += buf.length;
      // Bound relay memory when the receiver is slower than the sender.
      if (this.readingPayload && this.bufferedBytes >= 8 * CHUNK_SIZE) this.stdout.pause();
      this._wake();
    };
    this._onEnd = () => {
      this.ended = true;
      this._wake();
      if (typeof this.onClose === "function") this.onClose();
    };
    this._onError = err => {
      this.abort(err);
    };

    this.stdout.on("data", this._onData);
    this.stdout.on("end", this._onEnd);
    this.stdout.on("close", this._onEnd);
    this.stdout.on("error", this._onError);
    if (this.stdin && typeof this.stdin.on === "function") {
      this.stdin.on("error", this._onError);
    }
  }

  _wake() {
    if (this.waiter) {
      const fn = this.waiter;
      this.waiter = null;
      fn();
    }
  }

  _waitMore() {
    if (this.abortedErr) return Promise.reject(this.abortedErr);
    if (this.ended) return Promise.reject(new Error("Remote channel closed unexpectedly"));
    return new Promise((resolve, reject) => {
      this.waiter = () => {
        if (this.abortedErr) reject(this.abortedErr);
        else resolve();
      };
    });
  }

  _consumeBytes(n) {
    const out = [];
    let rem = n;
    while (rem > 0 && this.chunks.length > 0) {
      const head = this.chunks[0];
      if (head.length <= rem) {
        out.push(head);
        this.chunks.shift();
        this.bufferedBytes -= head.length;
        rem -= head.length;
      } else {
        out.push(head.subarray(0, rem));
        this.chunks[0] = head.subarray(rem);
        this.bufferedBytes -= rem;
        rem = 0;
      }
    }
    if (this.readingPayload && this.bufferedBytes < 4 * CHUNK_SIZE && this.stdout.isPaused()) this.stdout.resume();
    return out.length === 1 ? out[0] : Buffer.concat(out);
  }

  async _readLine() {
    while (true) {
      if (this.abortedErr) throw this.abortedErr;
      let offsetBefore = 0;
      for (let i = 0; i < this.chunks.length; i += 1) {
        const idx = this.chunks[i].indexOf(0x0a);
        if (idx >= 0) {
          const totalToNewline = offsetBefore + idx;
          const lineBuf = this._consumeBytes(totalToNewline);
          this._consumeBytes(1); // consume 0x0a
          const text = lineBuf.toString("utf8");
          return text.endsWith("\r") ? text.slice(0, -1) : text;
        }
        offsetBefore += this.chunks[i].length;
      }
      if (this.ended) {
        throw new Error("Remote channel closed before completing JSON line");
      }
      await this._waitMore();
    }
  }

  async _readJsonLine() {
    const line = await this._readLine();
    return JSON.parse(line);
  }

  async _writeLine(obj) {
    const payload = `${JSON.stringify(obj)}\n`;
    await this._writeRaw(Buffer.from(payload, "utf8"));
  }

  async _writeRaw(buf) {
    if (this.abortedErr) throw this.abortedErr;
    const ok = this.stdin.write(buf);
    if (!ok) {
      await new Promise((resolve, reject) => {
        const onDrain = () => {
          cleanup();
          resolve();
        };
        const onErr = err => {
          cleanup();
          reject(err);
        };
        const cleanup = () => {
          this.stdin.off("drain", onDrain);
          this.stdin.off("error", onErr);
          this.stdin.off("close", onErr);
        };
        this.stdin.on("drain", onDrain);
        this.stdin.on("error", onErr);
        this.stdin.on("close", onErr);
      });
    }
  }

  _enqueueOp(fn) {
    const run = this._mutex.then(fn, fn);
    this._mutex = run.catch(() => {});
    return run;
  }

  requestJson(payload) {
    return this._enqueueOp(async () => {
      if (this.abortedErr) throw this.abortedErr;
      await this._writeLine(payload);
      const res = await this._readJsonLine();
      if (!res?.ok) {
        throw Object.assign(new Error(res?.error || "Remote request failed"), {definite:true});
      }
      return res;
    });
  }

  streamGet(req, writableFactory, { onChunk } = {}) {
    return this._enqueueOp(async () => {
      if (this.abortedErr) throw this.abortedErr;
      const offset = Number(req.offset || 0);
      let inFrame = false;
      let writable = null;
      try {
        await this._writeLine({ op: "GET", path: req.path, offset });
        const header = await this._readJsonLine();
        if (!header?.ok) {
          throw new Error(header?.error || "Remote GET failed");
        }
        inFrame = true;
        const size = Number(header.size) || 0;
        this.readingPayload = true;
        writable = await writableFactory(header);
        const hash = offset === 0 ? crypto.createHash("sha256") : null;
        let remaining = size;

        const writeToTarget = buf =>
          new Promise((resolve, reject) => {
            if (writable.destroyed) {
              reject(new Error("Destination stream destroyed"));
              return;
            }
            const ok = writable.write(buf);
            if (ok) resolve();
            else {
              const onDrain = () => {
                cleanup();
                resolve();
              };
              const onErr = err => {
                cleanup();
                reject(err);
              };
              const cleanup = () => {
                writable.off("drain", onDrain);
                writable.off("error", onErr);
              };
              writable.on("drain", onDrain);
              writable.on("error", onErr);
            }
          });

        while (remaining > 0) {
          if (this.abortedErr) throw this.abortedErr;
          if (this.bufferedBytes === 0) {
            await this._waitMore();
            continue;
          }
          const take = Math.min(remaining, this.bufferedBytes);
          const chunk = this._consumeBytes(take);
          if (hash) hash.update(chunk);
          await writeToTarget(chunk);
          if (typeof onChunk === "function") onChunk(chunk.length);
          remaining -= chunk.length;
        }

        this.readingPayload = false;
        let remoteSha = null;
        if (offset === 0) {
          const trailer = await this._readJsonLine();
          if (!trailer?.ok) {
            throw new Error(trailer?.error || "Remote GET trailer error");
          }
          remoteSha = trailer.sha256 || null;
          const localSha = hash.digest("hex");
          if (!remoteSha || remoteSha !== localSha) {
            throw new Error("SHA-256 mismatch on GET");
          }
        }
        inFrame = false;

        await new Promise((resolve, reject) => {
          if (writable.writableFinished) {
            resolve();
            return;
          }
          const onFinish = () => {
            cleanup();
            resolve();
          };
          const onErr = err => {
            cleanup();
            reject(err);
          };
          const cleanup = () => {
            writable.off("finish", onFinish);
            writable.off("error", onErr);
          };
          writable.on("finish", onFinish);
          writable.on("error", onErr);
          writable.end();
        });

        return {
          size,
          mtime: Number(header.mtime) || 0,
          mode: Number(header.mode) || 0,
          sha256: remoteSha || (hash ? hash.digest("hex") : null)
        };
      } catch (err) {
        if (writable && typeof writable.destroy === "function") {
          writable.once("error", () => {});
          writable.destroy(err);
        }
        if (inFrame) this.abort(err);
        throw err;
      }
    });
  }

  streamPut(req, readable, { computeSha256 = true, onChunk } = {}) {
    return this._enqueueOp(async () => {
      if (this.abortedErr) throw this.abortedErr;
      const offset = Number(req.offset || 0);
      const size = Number(req.size) || 0;
      const verifySha256 = Boolean(computeSha256 && offset === 0);
      let inFrame = false;
      try {
        await this._writeLine({
          op: "PUT",
          path: req.path,
          partPath: req.partPath,
          offset,
          size,
          mtime: req.mtime,
          mode: req.mode,
          verifySha256
        });
        inFrame = true;

        const hash = verifySha256 ? crypto.createHash("sha256") : null;
        let sent = 0;

        for await (const rawChunk of readable) {
          if (this.abortedErr) throw this.abortedErr;
          const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
          if (chunk.length === 0) continue;
          if (sent + chunk.length > size) {
            throw new Error("Source stream exceeded declared PUT size");
          }
          if (hash) hash.update(chunk);
          await this._writeRaw(chunk);
          sent += chunk.length;
          if (typeof onChunk === "function") onChunk(chunk.length);
        }

        if (sent !== size) {
          throw new Error(`Unexpected EOF on PUT source (sent ${sent} of ${size})`);
        }

        if (verifySha256) {
          const digest = req.overrideExpectedSha256 || hash.digest("hex");
          await this._writeLine({ sha256: digest });
        }

        const res = await this._readJsonLine();
        inFrame = false;
        if (!res?.ok) {
          throw new Error(res?.error || "Remote PUT failed");
        }
        return { ok: true, sha256: res.sha256 || null };
      } catch (err) {
        if (inFrame) this.abort(err);
        throw err;
      }
    });
  }

  abort(err) {
    if (this.abortedErr) return;
    this.abortedErr = err instanceof Error ? err : new Error(String(err || "Channel aborted"));
    this._wake();
    try {
      this.stdout.off("data", this._onData);
      this.stdout.off("end", this._onEnd);
      this.stdout.off("close", this._onEnd);
      this.stdout.off("error", this._onError);
    } catch {
      // ignore
    }
  }
}
