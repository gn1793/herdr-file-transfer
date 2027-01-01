//! Match only the popup's underlying pane. Never choose the newest log or
//! infer a session solely from its directory or the TUI log UUID.
use super::database::Db;
use super::*;
use serde_json::json;
use std::collections::HashSet;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::process::Command;
use std::time::Duration;

pub(super) fn hostname() -> String {
    let mut buf = [0u8; 256];
    // SAFETY: buf is writable for all 256 bytes.
    if unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) } != 0 {
        return "Local".into();
    }
    let n = buf
        .iter()
        .position(|b| *b == 0 || *b == b'.')
        .unwrap_or(buf.len());
    title(&String::from_utf8_lossy(&buf[..n]))
}
fn home() -> PathBuf {
    PathBuf::from(env::var_os("HOME").unwrap_or_default())
}
fn config(agent: Agent) -> PathBuf {
    let (name, dir) = if agent == Agent::Codex {
        ("CODEX_HOME", ".codex")
    } else {
        ("CLAUDE_CONFIG_DIR", ".claude")
    };
    env::var_os(name)
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .unwrap_or_else(|| home().join(dir))
}

fn herdr(pane: &str, method: &str) -> Result<Value> {
    const FAIL: &str = "선택한 Herdr 패널을 확인할 수 없습니다.";
    let raw = if let Some(path) = env::var_os("HERDR_SOCKET_PATH").filter(|v| !v.is_empty()) {
        let mut stream = UnixStream::connect(path).map_err(|_| FAIL)?;
        let limit = Some(Duration::from_millis(1500));
        stream.set_read_timeout(limit).map_err(|_| FAIL)?;
        stream.set_write_timeout(limit).map_err(|_| FAIL)?;
        let params = if method == "read" {
            json!({"pane_id":pane,"source":"visible","format":"text","strip_ansi":true})
        } else {
            json!({"pane_id":pane})
        };
        writeln!(
            stream,
            "{}",
            json!({"id":"rich-viewer","method":format!("pane.{method}"),"params":params})
        )
        .map_err(|_| FAIL)?;
        let mut line = Vec::new();
        BufReader::new(stream.take(2 << 20))
            .read_until(b'\n', &mut line)
            .map_err(|_| FAIL)?;
        line
    } else {
        let local = home().join(".local/bin/herdr");
        let binary = env::var_os("HERDR_BIN_PATH")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                if local.is_file() {
                    local
                } else {
                    "herdr".into()
                }
            });
        let mut cmd = Command::new(binary);
        cmd.arg("pane");
        match method {
            "get" => cmd.args(["get", pane]),
            "process_info" => cmd.args(["process-info", "--pane", pane]),
            "read" => cmd.args(["read", pane, "--source", "visible", "--format", "text"]),
            _ => return Err(FAIL.into()),
        };
        bridge::command(&mut cmd).ok_or(FAIL)?
    };
    let mut response: Value = serde_json::from_slice(&raw).map_err(|_| FAIL)?;
    let key = if method == "get" { "pane" } else { method };
    if response["result"][key]["pane_id"] != pane {
        return Err(FAIL.into());
    }
    Ok(response["result"][key].take())
}

fn foreground(info: &Value) -> &[Value] {
    list(&info["foreground_processes"])
}
fn pid_set(info: &Value) -> (Option<u64>, String, Vec<u64>) {
    let mut ids: Vec<_> = foreground(info)
        .iter()
        .filter_map(|p| p["pid"].as_u64())
        .collect();
    ids.sort_unstable();
    (
        info["foreground_process_group_id"].as_u64(),
        word(&info["tty"]).to_string(),
        ids,
    )
}
fn verify(pane: &Value, proc: &Value) -> Result<Value> {
    let id = word(&pane["pane_id"]);
    let now = herdr(id, "get")?;
    if ["terminal_id", "agent", "agent_session"]
        .iter()
        .any(|k| now[*k] != pane[*k])
        || (pane["agent_session"].is_null()
            && pid_set(&herdr(id, "process_info")?) != pid_set(proc))
    {
        return Err(CHANGED.into());
    }
    Ok(now)
}

pub(super) struct Snapshot {
    pane: Value,
    proc: Value,
    last: Option<u64>,
}
impl Snapshot {
    pub(super) fn reset(&mut self) {
        self.last = None
    }
    pub(super) fn poll(&mut self) -> Result<Rows> {
        let id = word(&self.pane["pane_id"]);
        let now = herdr(id, "get")?;
        if ["terminal_id", "agent", "agent_session"]
            .iter()
            .any(|k| now[*k] != self.pane[*k])
        {
            return Err(CHANGED.into());
        }
        if self.last.is_some() && self.last == now["revision"].as_u64() {
            return Ok(vec![]);
        }
        let text = herdr(id, "read")?;
        if pid_set(&self.proc) != pid_set(&herdr(id, "process_info")?) {
            return Err(CHANGED.into());
        }
        self.last = text["revision"].as_u64();
        let value = clean(word(&text["text"]));
        Ok(vec![(
            "assistant".into(),
            if value.trim().is_empty() {
                "…".into()
            } else {
                value.trim().to_owned()
            },
        )])
    }
}
fn basename(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or("")
}
fn argv0(p: &Value) -> &str {
    basename(
        p["argv"][0]
            .as_str()
            .or_else(|| p["argv0"].as_str())
            .unwrap_or(word(&p["name"])),
    )
}
fn process_agent(p: &Value) -> Option<Agent> {
    Agent::parse(argv0(p)).or_else(|| Agent::parse(basename(word(&p["name"]))))
}
fn resume(args: &[&str], agent: Agent) -> Option<String> {
    let opts: &[&str] = match agent {
        Agent::Codex => &["resume"],
        Agent::Claude => &["--resume", "-r", "--session-id"],
        _ => return None,
    };
    let mut candidate = None;
    let mut flags = true;
    for (i, arg) in args.iter().enumerate().skip(1) {
        let (key, value) = arg.split_once('=').unwrap_or((arg, ""));
        if matches!(
            key,
            "--" | "--print" | "-p" | "--fork-session" | "fork" | "--continue" | "-c"
        ) {
            return None;
        }
        if opts.contains(&key) {
            if candidate.is_some() || !flags {
                return None;
            }
            let sid = if value.is_empty() {
                *args.get(i + 1)?
            } else {
                value
            };
            if !uuid(sid) {
                return None;
            }
            candidate = Some(sid.to_string());
        }
        if !arg.starts_with('-') {
            flags = false
        }
    }
    candidate
}
fn group_clients(output: &str, parents: &[u64], group: u64, tty: &str) -> Vec<u64> {
    let mut ids = Vec::new();
    for part in output.split("\np") {
        let mut lines = part.lines();
        let Some(pid) = lines
            .next()
            .and_then(|v| v.trim_start_matches('p').parse::<u64>().ok())
        else {
            continue;
        };
        let fields: HashSet<_> = lines.collect();
        if !fields.contains("ccodex") || !fields.contains(format!("g{group}").as_str()) {
            continue;
        }
        if !parents.is_empty()
            && !parents
                .iter()
                .any(|pid| fields.contains(format!("R{pid}").as_str()))
        {
            continue;
        }
        if fields.iter().any(|s| {
            re!(r"^n/dev/ttys\d+$").is_match(s) && (tty.is_empty() || basename(s) == basename(tty))
        }) {
            ids.push(pid);
        }
    }
    ids
}

fn child_clients(proc: &Value) -> Vec<u64> {
    let parents: Vec<_> = foreground(proc)
        .iter()
        .filter(|p| matches!(basename(word(&p["name"])), "node" | "codex" | "codex.js"))
        .filter_map(|p| p["pid"].as_u64())
        .collect();
    let group = proc["foreground_process_group_id"]
        .as_u64()
        .unwrap_or_else(|| if parents.len() == 1 { parents[0] } else { 0 });
    if group == 0 {
        return vec![];
    }
    #[cfg(target_os = "macos")]
    if let Some(ids) = super::native::children(group, &parents, word(&proc["tty"])) {
        return ids;
    }
    let Some(data) = bridge::command(Command::new("/usr/sbin/lsof").args([
        "-nP",
        "-a",
        "-g",
        &group.to_string(),
        "-c",
        "codex",
        "-FpcgRn",
    ])) else {
        return vec![];
    };
    group_clients(
        &String::from_utf8_lossy(&data),
        &parents,
        group,
        word(&proc["tty"]),
    )
}

#[cfg(target_os = "macos")]
fn descriptors(pids: &[u64]) -> Vec<PathBuf> {
    if pids.is_empty() {
        return vec![];
    }
    if let Some(paths) = super::native::descriptors(pids) {
        return paths;
    }
    let list = pids
        .iter()
        .map(u64::to_string)
        .collect::<Vec<_>>()
        .join(",");
    let Some(data) =
        bridge::command(Command::new("/usr/sbin/lsof").args(["-nP", "-p", &list, "-Fn"]))
    else {
        return vec![];
    };
    String::from_utf8_lossy(&data)
        .lines()
        .filter(|l| l.starts_with("n/"))
        .map(|l| PathBuf::from(&l[1..]))
        .collect()
}
#[cfg(not(target_os = "macos"))]
fn descriptors(pids: &[u64]) -> Vec<PathBuf> {
    pids.iter()
        .flat_map(|id| entries(&PathBuf::from(format!("/proc/{id}/fd"))))
        .filter_map(|f| f.read_link().ok())
        .collect()
}
fn entries(dir: &Path) -> impl Iterator<Item = PathBuf> {
    fs::read_dir(dir)
        .into_iter()
        .flatten()
        .filter_map(|e| e.ok().map(|f| f.path()))
}
fn text_file(path: &Path) -> Option<Value> {
    let file = File::open(path).ok()?;
    if !file.metadata().ok()?.is_file() {
        return None;
    }
    serde_json::from_reader(file.take(65536)).ok()
}

struct Target {
    sid: String,
    path: Option<PathBuf>,
    root: PathBuf,
}
fn identify(
    pane: &Value,
    proc: &Value,
    agent: Agent,
    cwd: Option<&Path>,
) -> Result<Option<Target>> {
    let root = config(agent);
    let reference = &pane["agent_session"];
    if !reference.is_null() {
        if Agent::parse(word(&reference["agent"])) != Some(agent) {
            return Err("패널과 기록의 에이전트가 다릅니다.".into());
        }
        let value = word(&reference["value"]);
        if reference["kind"] == "path" {
            let Some(m) = re!(r"([0-9a-fA-F-]{36})\.jsonl$").captures(value) else {
                return Ok(None);
            };
            return Ok(Some(Target {
                sid: m[1].to_owned(),
                path: Some(value.into()),
                root,
            }));
        }
        return Ok(Some(Target {
            sid: value.into(),
            path: None,
            root,
        }));
    }

    let mut ids = HashSet::new();
    let mut pids = Vec::new();
    for p in foreground(proc)
        .iter()
        .filter(|p| process_agent(p) == Some(agent))
    {
        let Some(pid) = p["pid"].as_u64().filter(|n| *n > 0) else {
            continue;
        };
        pids.push(pid);
        let args: Vec<_> = list(&p["argv"]).iter().map(word).collect();
        if let Some(sid) = resume(&args, agent) {
            ids.insert(sid);
        }
        if agent == Agent::Claude {
            if let Some(doc) = text_file(&root.join("sessions").join(format!("{pid}.json"))) {
                let sid = word(&doc["sessionId"]);
                if doc["pid"] == pid && uuid(sid) {
                    ids.insert(sid.into());
                }
            }
        }
    }
    let mut logs = HashSet::new();
    if agent == Agent::Codex {
        for pass in 0..2 {
            let clients = if pass == 0 {
                pids.clone()
            } else {
                child_clients(proc)
            };
            for f in descriptors(&clients) {
                let file = f.to_string_lossy();
                if let Some(m) =
                    re!(r"/thread-writer-locks/([0-9a-fA-F-]{36})\.lock$").captures(&file)
                {
                    if uuid(&m[1]) {
                        ids.insert(m[1].to_owned());
                    }
                }
                if re!(r"/log/tui/[0-9a-fA-F-]{36}\.\d+\.log$").is_match(&file) {
                    logs.insert(f);
                }
            }
            if !ids.is_empty() || !logs.is_empty() || !cfg!(target_os = "macos") {
                break;
            }
        }
    }
    if ids.len() > 1 {
        return Err("패널의 세션을 하나로 확인할 수 없습니다.".into());
    }
    if let Some(sid) = ids.into_iter().next() {
        return Ok(Some(Target {
            sid,
            path: None,
            root,
        }));
    }
    if logs.len() != 1 {
        return Ok(None);
    }
    let log = logs.iter().next().unwrap();
    let Some(base) = log.ancestors().nth(3) else {
        return Ok(None);
    };
    if base != root
        && !(base.parent() == Some(home().as_path())
            && re!(r"^\.codex(?:[-_][\w.-]+)?$").is_match(basename(&base.to_string_lossy())))
    {
        return Ok(None);
    }
    let Some(cwd) = cwd else { return Ok(None) };
    let found = database::match_client(log, base, cwd, || {
        let result = herdr(word(&pane["pane_id"]), "read").ok()?;
        Some(word(&result["text"]).to_owned())
    });
    Ok(found.map(|(sid, path)| Target {
        sid,
        path: Some(path),
        root: base.to_owned(),
    }))
}
fn find_path(dir: &Path, agent: Agent, sid: &str) -> Option<PathBuf> {
    let mut dirs = vec![dir.to_owned()];
    for _ in 0..if agent == Agent::Codex { 3 } else { 1 } {
        dirs = dirs
            .into_iter()
            .flat_map(|d| entries(&d).collect::<Vec<_>>())
            .filter(|p| !p.is_symlink() && p.is_dir())
            .collect()
    }
    let suffix = format!("-{sid}.jsonl");
    let file = format!("{sid}.jsonl");
    let mut found = None;
    for d in dirs {
        for f in entries(&d) {
            let name = f.file_name()?.to_string_lossy();
            if (agent == Agent::Codex && name.starts_with("rollout-") && name.ends_with(&suffix))
                || (agent == Agent::Claude && name == file)
            {
                if found.is_some() {
                    return None;
                }
                found = Some(f)
            }
        }
    }
    found
}
fn resolve(mut target: Target, agent: Agent, caption: &str) -> Option<Source> {
    if !uuid(&target.sid) {
        return None;
    }
    let dir = target
        .root
        .join(if agent == Agent::Codex {
            "sessions"
        } else {
            "projects"
        })
        .canonicalize()
        .ok()?;
    let mut caption = title(caption);
    if agent == Agent::Codex {
        if let Some(row) = Db::open(&target.root.join("state_5.sqlite"))
            .and_then(|db| {
                db.query(
                    "SELECT rollout_path,substr(title,1,150) FROM threads WHERE id=? LIMIT 1",
                    &[&target.sid],
                )
            })
            .and_then(|rows| rows.into_iter().next())
        {
            if target.path.is_none() && Path::new(&row[0]).is_file() {
                target.path = Some(row[0].clone().into())
            }
            if !row[1].is_empty() {
                caption = title(&row[1]);
            }
        }
    }
    let path = target
        .path
        .or_else(|| find_path(&dir, agent, &target.sid))?
        .canonicalize()
        .ok()?;
    if !path.starts_with(&dir)
        || !path
            .to_string_lossy()
            .ends_with(&format!("{}.jsonl", target.sid))
    {
        return None;
    }
    let mut src = Source::log(&path, agent, Some(&target.sid)).ok()?;
    src.title = caption;
    Some(src)
}

pub(super) fn open(id: &str) -> Result<Source> {
    let pane = herdr(id, "get")?;
    if env::var("HERDR_ACTIVE_PANE_ID").as_deref() == Ok(id) {
        for (key, name) in [
            ("tab_id", "HERDR_ACTIVE_TAB_ID"),
            ("workspace_id", "HERDR_ACTIVE_WORKSPACE_ID"),
        ] {
            if env::var(name).is_ok_and(|v| !v.is_empty() && pane[key] != v) {
                return Err(CHANGED.into());
            }
        }
    }
    let proc = herdr(id, "process_info")?;
    let agent = Agent::parse(word(&pane["agent"]))
        .or_else(|| Agent::parse(word(&pane["display_agent"])))
        .or_else(|| {
            let mut keys = foreground(&proc).iter().filter_map(process_agent);
            let first = keys.next()?;
            keys.all(|v| v == first).then_some(first)
        });
    let wrapper = foreground(&proc)
        .iter()
        .any(|p| matches!(argv0(p), "docker" | "ssh" | "podman"));
    if wrapper || agent == Some(Agent::Agy) {
        let src = bridge::open(id, None, !wrapper)?;
        verify(&pane, &proc)?;
        return Ok(src);
    }
    let agent = agent.ok_or("선택한 패널에서 지원하는 에이전트를 찾지 못했습니다.")?;
    let cwd = pane["foreground_cwd"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| foreground(&proc).iter().find_map(|p| p["cwd"].as_str()))
        .or_else(|| pane["cwd"].as_str())
        .map(PathBuf::from);
    let caption = ["title", "terminal_title_stripped", "label"]
        .iter()
        .filter_map(|k| pane[*k].as_str())
        .find(|v| !v.is_empty())
        .unwrap_or("");
    if let Some(mut src) =
        identify(&pane, &proc, agent, cwd.as_deref())?.and_then(|t| resolve(t, agent, caption))
    {
        verify(&pane, &proc)?;
        src.cwd = cwd;
        return Ok(src);
    }
    Ok(Source {
        machine: hostname(),
        agent: agent.name().into(),
        title: "화면만 보기 · 세션 기록 미확인".into(),
        cwd: None,
        remote: false,
        replace: true,
        activity: false,
        page_ref: None,
        origin: Origin::Pane(Snapshot {
            pane,
            proc,
            last: None,
        }),
    })
}

#[cfg(test)]
mod test {
    use super::*;
    use crate::source::tests::{meta, Temp, ID, OTHER};
    #[test]
    fn ambiguous_or_forked_sessions_are_rejected() {
        assert_eq!(
            resume(&["codex", "resume", ID], Agent::Codex).as_deref(),
            Some(ID)
        );
        assert_eq!(
            resume(&["claude", "-r", ID], Agent::Claude).as_deref(),
            Some(ID)
        );
        for args in [
            vec!["claude", "--resume", ID, "--fork-session"],
            vec!["claude", "--resume", ID, "-r", OTHER],
            vec!["claude", "--print", "--resume", ID],
        ] {
            assert!(resume(&args, Agent::Claude).is_none());
        }
        assert!(resume(&["codex", "resume", "--last"], Agent::Codex).is_none());
    }
    #[test]
    fn require_parent_group_tty() {
        let data="p122\ng120\nR120\nccodex\nn/dev/ttys007\np141\ng120\nR121\nccodex\nn/dev/ttys007\np161\ng120\nR120\nccodex\nn/dev/ttys009\np178\ng121\nR120\nccodex\nn/dev/ttys007\n";
        assert_eq!(group_clients(data, &[120], 120, "/dev/ttys007"), vec![122]);
    }
    #[test]
    fn only_exact_rollout_path_and_header() {
        let dir = Temp::new();
        let root = dir.0.join("sessions/2026/01/01");
        fs::create_dir_all(&root).unwrap();
        let path = root.join(format!("rollout-first-{ID}.jsonl"));
        fs::write(&path, format!("{}\n", meta())).unwrap();
        let target = |path| Target {
            sid: ID.into(),
            path,
            root: dir.0.clone(),
        };
        assert!(resolve(target(None), Agent::Codex, "").is_some());
        let duplicate = root.join(format!("rollout-second-{ID}.jsonl"));
        fs::copy(&path, &duplicate).unwrap();
        assert!(resolve(target(None), Agent::Codex, "").is_none());
        assert!(resolve(target(Some(path.clone())), Agent::Codex, "").is_some());
        let outside = dir.0.join(format!("rollout-outside-{ID}.jsonl"));
        fs::copy(&path, &outside).unwrap();
        assert!(resolve(target(Some(outside)), Agent::Codex, "").is_none());
        let mut wrong = meta();
        wrong["payload"]["id"] = json!(OTHER);
        fs::write(&path, format!("{wrong}\n")).unwrap();
        assert!(resolve(target(Some(path)), Agent::Codex, "").is_none());
    }
}
