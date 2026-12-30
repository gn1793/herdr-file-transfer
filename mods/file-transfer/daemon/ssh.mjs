import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const sshArgs = ["-T", ...[
  "BatchMode=yes", "StrictHostKeyChecking=yes", "UpdateHostKeys=no", "ForwardAgent=no",
  "ConnectTimeout=8", "ConnectionAttempts=1", "ControlPath=none", "ControlMaster=no",
  "ClearAllForwardings=yes", "ServerAliveInterval=15", "ServerAliveCountMax=3"
].flatMap(o => ["-o", o])];

export function alias(s) {
  if (typeof s !== "string" || !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,254}$/.test(s))
    throw Error("OpenSSH 별칭을 입력하세요 (영문·숫자·점·밑줄·하이픈).");
  return s;
}
export function target(s) {
  if (typeof s !== "string" || !/^(?:[\w.-]+@)?[\w][\w.-]*$/.test(s) || s.startsWith("-"))
    throw Error("지원되지 않는 SSH 대상입니다. 기존 별칭을 사용하세요.");
  return s;
}
export function sshError(detail) {
  if (/HOST IDENTIFICATION HAS CHANGED|offending .*key|host key .*changed|POSSIBLE DNS SPOOFING/i.test(detail))
    return "호스트 키 변경 감지. 전송 중단. 서버 담당자에게 확인하세요.";
  if (/host key verification|no .*host key is known/i.test(detail))
    return "호스트 키 미등록 또는 검증 불가. 해당 노드에서 신뢰 정보를 직접 확인하세요.";
  if (/permission denied|authentication failed/i.test(detail))
    return "SSH 인증 실패. 해당 노드에서 기존 계정과 키를 확인하세요.";
  if (/timed out|connection reset|connection refused|broken pipe/i.test(detail)) return "SSH 연결 끊김 또는 시간 초과";
  return "SSH 연결 실패. 별칭과 비대화형 로그인을 확인하세요.";
}

// Discovery is strictly a hint, never an SSH config interpreter. OpenSSH handles
// User/Match/Include/ProxyJump/agent settings when a specific alias is selected.
export async function knownAliases() {
  const root = path.join(os.homedir(), ".ssh");
  const names = new Set(), seen = new Set();
  async function read(file) {
    if (seen.has(file) || seen.size >= 64) return;
    seen.add(file);
    try {
      const stat = await fs.stat(file);
      if (!stat.isFile() || stat.size > 2e6) return;
      const content = await fs.readFile(file, "utf8");
      for (const line of content.split(/\r?\n/)) {
        const m = line.match(/^\s*(Host|Include)\s*(?:=|\s)\s*([^#]+)/i);
        if (!m) continue;
        for (const word of m[2].trim().split(/\s+/)) {
          const name = word.replace(/^["']|["']$/g,"");
          if (m[1].toLowerCase() === "host") {
            try { names.add(alias(name)); } catch {}
          } else if (typeof fs.glob === "function") {
            // Only enumerate conventional config snippets, never key material.
            const glob = path.resolve(root, name.replace(/^~\//, os.homedir()+"/"));
            if (!glob.startsWith(root+"/") || glob.includes("**")) continue;
            for await (const p of fs.glob(glob)) {
              if (/\.conf$|\/config(?:\.d\/[^/]+)?$/i.test(p) && !/\/(id_|known_hosts|authorized_keys)/i.test(p)) await read(p);
            }
          }
        }
      }
    } catch {}
  }
  await read(path.join(root,"config"));
  return [...names];
}
