//! Python is used only for optional SSH, container and Antigravity sources.
//! The existing remote adapter owns the connection and exits at pipe EOF.
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::json;
use std::io::Write;
use std::os::fd::AsRawFd;
use std::os::unix::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

const PROGRAM: &str = r#"
import sys, json
sys.path.insert(0, sys.argv[1])
import source
pane,machine,agy=json.loads(sys.stdin.buffer.readline())
s=source.open_source(pane,machine)
def send(v):
    print(json.dumps(v,ensure_ascii=False),flush=True)
try:
    if not s.remote and not isinstance(s,source.Snapshot) and not (agy and isinstance(s,source.AgySource)):
        raise ValueError()
    send([s.machine,s.agent,s.title,s.cwd,s.remote,s.replace])
    for line in sys.stdin.buffer:
        method,arg=json.loads(line)
        if method=='activity':
            send(s.set_activity(arg))
        elif method=='page':
            send(s.fetch_page(arg))
        elif method=='attachment':
            try:
                send(s._rpc(['attachment',arg],timeout=7))
            except (ValueError,OSError):
                send([])
        else:
            rows={'poll':s.poll,'older':s.older}[method]()
            send([getattr(s,'page_ref',None),rows])
finally:
    s.close()
"#;
const FAILED: &str = "원격 연결 또는 보조 기록을 읽을 수 없습니다.";

pub(super) struct Worker(Child);
impl Drop for Worker {
    fn drop(&mut self) {
        self.0.stdin.take();
        self.0.stdout.take();
        for _ in 0..20 {
            if self.0.try_wait().ok().flatten().is_some() {
                return;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        // SAFETY: this child was started in its own group and has not
        // been reaped. Include SSH/docker descendants if a bridge hangs.
        if let Ok(group) = i32::try_from(self.0.id()) {
            if group > 1 {
                unsafe {
                    libc::kill(-group, libc::SIGTERM);
                }
            }
        }
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

pub(super) fn open(pane: &str, machine: Option<&str>, agy: bool) -> Result<Source> {
    let root = env::var_os("HRV_ROOT")
        .map(PathBuf::from)
        .or_else(|| env::current_exe().ok()?.parent().map(Path::to_owned))
        .ok_or(FAILED)?;
    open_at(&root, pane, machine, agy)
}

fn open_at(root: &Path, pane: &str, machine: Option<&str>, agy: bool) -> Result<Source> {
    if !root.join("source.py").is_file() {
        return Err(FAILED.into());
    }
    let child = Command::new("python3")
        .args(["-I", "-B", "-u", "-c", PROGRAM])
        .arg(root)
        .process_group(0)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| FAILED)?;
    let mut worker = Worker(child);
    let v = worker.rpc(json!([pane, machine, agy]))?;
    if list(&v).len() != 6 {
        return Err(FAILED.into());
    }
    Ok(Source {
        machine: title(word(&v[0])),
        agent: title(word(&v[1])),
        title: title(word(&v[2])),
        cwd: v[3].as_str().map(PathBuf::from),
        remote: v[4] == true,
        replace: v[5] == true,
        page_ref: None,
        activity: false,
        origin: Origin::Worker(worker),
    })
}

impl Worker {
    fn rpc(&mut self, request: Value) -> Result<Value> {
        let input = self.0.stdin.as_mut().ok_or(FAILED)?;
        writeln!(input, "{request}").map_err(|_| FAILED)?;
        let buf = read_child(&mut self.0, 10 << 20, 10, true).ok_or(FAILED)?;
        serde_json::from_slice(&buf).map_err(|_| FAILED.into())
    }
    fn rows(v: &Value) -> Rows {
        list(v)
            .iter()
            .filter_map(|row| {
                let role = word(&row[0]);
                if !matches!(role, "user" | "assistant" | "image" | "tool") {
                    return None;
                }
                Some((role.to_owned(), clean(row[1].as_str()?)))
            })
            .collect()
    }
    pub(super) fn reset(&mut self, active: bool) -> Result<()> {
        if self.rpc(json!(["activity", active]))? == true {
            Ok(())
        } else {
            Err(FAILED.into())
        }
    }
    pub(super) fn load(&mut self, older: bool, activity: bool) -> Result<(Rows, Option<PageRef>)> {
        let method = if older { "older" } else { "poll" };
        let v = self.rpc(json!([method, null]))?;
        let page = v[0].as_u64().map(|start| PageRef {
            start,
            end: 0,
            skip: false,
            activity,
        });
        Ok((Self::rows(&v[1]), page))
    }
    pub(super) fn fetch(&mut self, index: u64) -> Result<Rows> {
        let v = self.rpc(json!(["page", index]))?;
        Ok(Self::rows(&v))
    }
    pub(super) fn attachment(&mut self, reference: &str) -> Result<(String, Vec<u8>)> {
        if reference.len() > 4096 {
            return Err(ATTACHMENT.into());
        }
        let v = self.rpc(json!(["attachment", reference]))?;
        let name = word(&v[0]);
        if name.is_empty()
            || name.len() > 512
            || clean(name) != name
            || name.contains(['\n', '\t', '/'])
            || name.starts_with('.')
        {
            return Err(ATTACHMENT.into());
        }
        let data = STANDARD
            .decode(v[1].as_str().ok_or(ATTACHMENT)?)
            .map_err(|_| ATTACHMENT)?;
        if data.len() > 6 << 20 {
            return Err(ATTACHMENT.into());
        }
        Ok((name.to_owned(), data))
    }
}

fn read_child(child: &mut Child, limit: usize, seconds: u64, single_line: bool) -> Option<Vec<u8>> {
    let pipe = child.stdout.as_mut()?;
    let mut fds = libc::pollfd {
        fd: pipe.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    };
    let deadline = Instant::now() + Duration::from_secs(seconds);
    let mut buf = vec![0; 32768];
    let mut out = Vec::new();
    while out.len() < limit {
        let remaining = deadline.checked_duration_since(Instant::now())?.as_millis() as i32;
        // SAFETY: fds is a single initialized pollfd borrowing the open pipe.
        let n = unsafe { libc::poll(&mut fds, 1, remaining) };
        if n < 0 && std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted {
            continue;
        }
        if n <= 0 {
            return None;
        }
        let size = pipe.read(&mut buf).ok()?;
        if size == 0 {
            return (!single_line).then_some(out);
        }
        out.extend_from_slice(&buf[..size]);
        if single_line && out.last() == Some(&b'\n') {
            return Some(out);
        }
    }
    None
}

pub(super) fn command(cmd: &mut Command) -> Option<Vec<u8>> {
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let data = read_child(&mut child, 2 << 20, 3, false);
    if data.is_none() {
        let _ = child.kill();
    }
    let status = child.wait().ok()?;
    if status.success() {
        data
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn isolated_worker_rpc_roundtrip() {
        let tmp = crate::source::tests::Temp::new();
        std::fs::write(
            tmp.0.join("source.py"),
            r#"
class Stub:
    machine,agent,title,cwd='mock','Codex','test',None
    remote,replace=True,False
    page_ref=2
    def poll(self): return [('user','Q'),('assistant','A'),('unknown','skip')]
    def older(self): return []
    def set_activity(self, enabled): return True
    def fetch_page(self,ref):
        assert ref==2
        return self.poll()
    def _rpc(self,params,timeout):
        return ['a.txt','b2s='] if params==['attachment','a.txt'] else []
    def close(self): pass
def open_source(pane,machine):
    assert machine=='mock' and pane=='w1:p1'
    return Stub()
"#,
        )
        .unwrap();
        let mut src = open_at(&tmp.0, "w1:p1", Some("mock"), false).unwrap();
        let rows = src.poll().unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(src.fetch_page(src.page_ref.unwrap()).unwrap(), rows);
        assert!(src.older().unwrap().is_empty());
        src.set_activity(true).unwrap();
        assert!(src.activity);
        assert_eq!(
            src.read_attachment("a.txt").unwrap(),
            ("a.txt".into(), b"ok".to_vec())
        );
        assert!(src.read_attachment("other").is_err());
    }
}
