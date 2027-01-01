//! Read-only transcript selection and lazy retrieval for the Herdr popup.
//! A local log is verified and pinned by file descriptor for the entire view.
use std::env;
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};

use serde_json::Value;

mod bridge;
mod database;
mod identity;
#[cfg(target_os = "macos")]
mod native;
mod records;
mod stream;
#[cfg(test)]
mod tests;

type Rows = Vec<(String, String)>;
type Result<T> = std::result::Result<T, String>;
const LIMIT: usize = 4 << 20;
const PAGE: usize = 192 << 10;
const INVALID: &str = "세션 기록을 확인할 수 없습니다.";
const CHANGED: &str = "패널이나 대화가 변경되었습니다. 뷰어를 다시 여세요.";
const ATTACHMENT: &str = "작업 폴더 안의 6 MiB 이하 파일만 열 수 있습니다.";

macro_rules! re {
    ($pattern:literal) => {{
        static RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
        RE.get_or_init(|| regex::Regex::new($pattern).unwrap())
    }};
}
use re;

fn clean(text: &str) -> String {
    text.chars().filter(|&c| matches!(c, '\t'|'\n') ||
        !matches!(c, '\x00'..='\x1f'|'\x7f'..='\u{9f}'|'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')).collect()
}

fn title(text: &str) -> String {
    clean(text.lines().next().unwrap_or(""))
        .chars()
        .take(150)
        .collect()
}

fn word(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}
fn list(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or(&[])
}
fn uuid(s: &str) -> bool {
    re!(r"(?i)^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$").is_match(s)
}

#[derive(Clone, Copy, Eq, PartialEq, Debug, Hash)]
enum Agent {
    Codex,
    Claude,
    Agy,
}
impl Agent {
    fn parse(name: &str) -> Option<Self> {
        match name
            .to_ascii_lowercase()
            .replace(['-', ' ', '_'], "")
            .as_str()
        {
            "codex" | "codexcli" | "openai" => Some(Self::Codex),
            "claude" | "claudecode" => Some(Self::Claude),
            "antigravity" | "antigravitycli" | "agy" => Some(Self::Agy),
            _ => None,
        }
    }
    fn name(self) -> &'static str {
        match self {
            Self::Codex => "Codex",
            Self::Claude => "Claude Code",
            Self::Agy => "Antigravity CLI",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct PageRef {
    start: u64,
    end: u64,
    skip: bool,
    activity: bool,
}

enum Origin {
    Log(stream::Log),
    Pane(identity::Snapshot),
    Worker(bridge::Worker),
}

pub struct Source {
    pub machine: String,
    pub agent: String,
    pub title: String,
    pub cwd: Option<PathBuf>,
    pub remote: bool,
    pub replace: bool,
    pub activity: bool,
    pub page_ref: Option<PageRef>,
    origin: Origin,
}

impl Source {
    pub fn open(pane: Option<&str>, machine: Option<&str>) -> Result<Self> {
        if machine.is_some() && pane.is_none() {
            return Err("원격 머신에는 --pane ID가 필요합니다.".into());
        }
        let id = pane
            .map(str::to_owned)
            .or_else(|| {
                env::var("HERDR_ACTIVE_PANE_ID")
                    .ok()
                    .filter(|v| !v.is_empty())
            })
            .or_else(|| env::var("HERDR_PANE_ID").ok())
            .unwrap_or_default();
        if !re!(r"^[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$").is_match(&id) {
            return Err("Herdr 팝업을 열거나 --pane ID를 지정하세요.".into());
        }
        if machine.is_some() {
            return bridge::open(&id, machine, false);
        }
        identity::open(&id)
    }

    pub fn from_log(path: &Path, kind: &str) -> Result<Self> {
        let agent = Agent::parse(kind)
            .filter(|a| *a != Agent::Agy)
            .ok_or(INVALID)?;
        Self::log(path, agent, None)
    }

    fn log(path: &Path, agent: Agent, sid: Option<&str>) -> Result<Self> {
        let log = stream::Log::open(path, agent, sid)?;
        Ok(Self {
            machine: identity::hostname(),
            agent: agent.name().into(),
            title: String::new(),
            cwd: None,
            remote: false,
            replace: false,
            activity: false,
            page_ref: None,
            origin: Origin::Log(log),
        })
    }

    pub fn poll(&mut self) -> Result<Rows> {
        self.load(false)
    }
    pub fn older(&mut self) -> Result<Rows> {
        self.load(true)
    }

    fn load(&mut self, older: bool) -> Result<Rows> {
        let (rows, reference) = match &mut self.origin {
            Origin::Log(log) if older => log.older(self.activity)?,
            Origin::Log(log) => log.poll(self.activity)?,
            Origin::Pane(_) if older => (vec![], None),
            Origin::Pane(pane) => (pane.poll()?, None),
            Origin::Worker(worker) => worker.load(older, self.activity)?,
        };
        self.page_ref = reference;
        if self.title.is_empty() {
            if let Some((_, text)) = rows.iter().find(|(r, _)| r == "user") {
                self.title = title(text);
            }
        }
        Ok(rows)
    }

    pub fn fetch_page(&mut self, reference: PageRef) -> Result<Rows> {
        if reference.activity != self.activity {
            return Err(CHANGED.into());
        }
        match &mut self.origin {
            Origin::Log(log) => log.fetch(reference),
            Origin::Worker(worker) => worker.fetch(reference.start),
            Origin::Pane(_) => Err(INVALID.into()),
        }
    }

    pub fn reload_tail(&mut self) -> Result<()> {
        match &mut self.origin {
            Origin::Log(log) => log.reset(),
            Origin::Pane(pane) => pane.reset(),
            Origin::Worker(worker) => worker.reset(self.activity)?,
        }
        self.page_ref = None;
        Ok(())
    }

    pub fn set_activity(&mut self, active: bool) -> Result<()> {
        if matches!(self.origin, Origin::Pane(_)) {
            return Err("화면만 보기에서는 작업 기록을 전환할 수 없습니다.".into());
        }
        let previous = self.activity;
        self.activity = active;
        if let Err(error) = self.reload_tail() {
            self.activity = previous;
            return Err(error);
        }
        Ok(())
    }

    pub fn read_attachment(&mut self, reference: &str) -> Result<(String, Vec<u8>)> {
        if self.remote {
            if let Origin::Worker(worker) = &mut self.origin {
                return worker.attachment(reference);
            }
            return Err(ATTACHMENT.into());
        }
        let root = self.cwd.as_deref().ok_or(ATTACHMENT)?;
        local_attachment(root, reference).ok_or_else(|| ATTACHMENT.into())
    }
}

fn local_attachment(root: &Path, reference: &str) -> Option<(String, Vec<u8>)> {
    use std::ffi::CString;
    use std::os::fd::{AsRawFd, FromRawFd};
    use std::os::unix::ffi::OsStrExt;
    if !root.is_absolute() || reference.len() > 4096 {
        return None;
    }
    let root = root.canonicalize().ok()?;
    if root.parent().is_none() || !root.is_dir() {
        return None;
    }
    let reference = if reference.starts_with("file:///") {
        &reference[7..]
    } else if reference.starts_with("sandbox:/") || reference.starts_with("file:/") {
        reference.split_once(':')?.1
    } else {
        reference
    };
    let mut bytes = Vec::new();
    let mut input = reference.as_bytes().iter().copied();
    while let Some(byte) = input.next() {
        bytes.push(if byte == b'%' {
            let high = char::from(input.next()?).to_digit(16)?;
            let low = char::from(input.next()?).to_digit(16)?;
            (high * 16 + low) as u8
        } else {
            byte
        });
    }
    let decoded = String::from_utf8(bytes).ok()?;
    if decoded.starts_with("//")
        || decoded.contains([':', '\n', '\t'])
        || clean(&decoded) != decoded
    {
        return None;
    }
    let path = root.join(decoded).canonicalize().ok()?;
    if path
        .strip_prefix(&root)
        .ok()?
        .iter()
        .any(|c| c.as_bytes().starts_with(b"."))
    {
        return None;
    }
    let name = path.file_name()?.to_str()?.to_owned();
    let mut file = File::open("/").ok()?;
    let mut parts = path.strip_prefix("/").ok()?.iter().peekable();
    while let Some(part) = parts.next() {
        let c = CString::new(part.as_bytes()).ok()?;
        let flags = libc::O_RDONLY
            | libc::O_CLOEXEC
            | libc::O_NOFOLLOW
            | libc::O_NONBLOCK
            | if parts.peek().is_some() {
                libc::O_DIRECTORY
            } else {
                0
            };
        // SAFETY: c is a single NUL-terminated component; file owns the live directory fd.
        let fd = unsafe { libc::openat(file.as_raw_fd(), c.as_ptr(), flags) };
        if fd < 0 {
            return None;
        }
        // SAFETY: openat returned a fresh descriptor, transferred exactly once.
        file = unsafe { File::from_raw_fd(fd) };
    }
    let stat = file.metadata().ok()?;
    if !stat.is_file() || stat.len() > 6 << 20 {
        return None;
    }
    let mut bytes = Vec::with_capacity(stat.len() as usize);
    file.take((6 << 20) + 1).read_to_end(&mut bytes).ok()?;
    (bytes.len() <= 6 << 20).then_some((name, bytes))
}
