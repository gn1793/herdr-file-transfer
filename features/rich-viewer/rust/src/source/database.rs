//! Small read-only interface to the system SQLite. SQL is static; user and
//! machine values are always bound separately and never sent on argv.
use super::*;
use std::ffi::{c_char, c_int, c_void, CString};
use std::ptr;

#[link(name = "sqlite3")]
extern "C" {
    fn sqlite3_open_v2(
        path: *const c_char,
        db: *mut *mut c_void,
        flags: c_int,
        vfs: *const c_char,
    ) -> c_int;
    fn sqlite3_close(db: *mut c_void) -> c_int;
    fn sqlite3_busy_timeout(db: *mut c_void, ms: c_int) -> c_int;
    fn sqlite3_prepare_v2(
        db: *mut c_void,
        sql: *const c_char,
        len: c_int,
        stmt: *mut *mut c_void,
        tail: *mut *const c_char,
    ) -> c_int;
    fn sqlite3_bind_text(
        stmt: *mut c_void,
        index: c_int,
        value: *const c_char,
        n: c_int,
        drop: Option<unsafe extern "C" fn(*mut c_void)>,
    ) -> c_int;
    fn sqlite3_step(stmt: *mut c_void) -> c_int;
    fn sqlite3_column_count(stmt: *mut c_void) -> c_int;
    fn sqlite3_column_text(stmt: *mut c_void, col: c_int) -> *const u8;
    fn sqlite3_column_bytes(stmt: *mut c_void, col: c_int) -> c_int;
    fn sqlite3_finalize(stmt: *mut c_void) -> c_int;
}

pub(super) struct Db(*mut c_void);
struct Statement(*mut c_void);
impl Drop for Db {
    fn drop(&mut self) {
        unsafe {
            sqlite3_close(self.0);
        }
    }
}
impl Drop for Statement {
    fn drop(&mut self) {
        unsafe {
            sqlite3_finalize(self.0);
        }
    }
}
impl Db {
    pub(super) fn open(path: &Path) -> Option<Self> {
        if !path.is_file() {
            return None;
        }
        let text = path.to_str()?;
        let live = Path::new(&format!("{text}-wal")).exists()
            && Path::new(&format!("{text}-shm")).exists();
        let url = if live {
            text.to_owned()
        } else {
            let escaped = text
                .replace('%', "%25")
                .replace('?', "%3F")
                .replace('#', "%23");
            format!("file:{escaped}?immutable=1")
        };
        let filename = CString::new(url).ok()?;
        let mut raw = ptr::null_mut();
        // SAFETY: filename is NUL-terminated, raw is an out-parameter, and
        // any allocated database handle is closed on all return paths.
        unsafe {
            let result = sqlite3_open_v2(filename.as_ptr(), &mut raw, 1 | 0x40, ptr::null());
            if raw.is_null() {
                return None;
            }
            let db = Self(raw);
            if result != 0 {
                return None;
            }
            sqlite3_busy_timeout(db.0, 50);
            Some(db)
        }
    }
    pub(super) fn query(&self, sql: &str, args: &[&str]) -> Option<Vec<Vec<String>>> {
        let sql = CString::new(sql).ok()?;
        let params: Vec<CString> = args
            .iter()
            .map(|s| CString::new(*s))
            .collect::<std::result::Result<_, _>>()
            .ok()?;
        // SAFETY: statement is finalized before its borrowed db and params;
        // sqlite column data is copied before the next step or finalization.
        unsafe {
            let mut raw = ptr::null_mut();
            if sqlite3_prepare_v2(self.0, sql.as_ptr(), -1, &mut raw, ptr::null_mut()) != 0
                || raw.is_null()
            {
                return None;
            }
            let st = Statement(raw);
            for (i, v) in params.iter().enumerate() {
                if sqlite3_bind_text(st.0, i as c_int + 1, v.as_ptr(), -1, None) != 0 {
                    return None;
                }
            }
            let mut out = Vec::new();
            loop {
                match sqlite3_step(st.0) {
                    101 => return Some(out),
                    100 => {
                        let mut row = Vec::new();
                        for i in 0..sqlite3_column_count(st.0) {
                            let s = sqlite3_column_text(st.0, i);
                            let n = sqlite3_column_bytes(st.0, i);
                            if n > 3 << 20 {
                                return None;
                            }
                            let val = if s.is_null() {
                                String::new()
                            } else {
                                String::from_utf8_lossy(std::slice::from_raw_parts(s, n as usize))
                                    .into_owned()
                            };
                            row.push(val);
                        }
                        out.push(row)
                    }
                    _ => return None,
                }
            }
        }
    }
}

pub(super) fn answer_time(raw: &str) -> Option<i64> {
    let groups = re!(r"^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.(\d+))?Z$").captures(raw)?;
    let num = |i: usize| groups.get(i)?.as_str().parse::<i32>().ok();
    // SAFETY: libc::tm accepts an all-zero initialization; timegm normalizes
    // the local copy as UTC, independent of the user's system time zone.
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    tm.tm_year = num(1)? - 1900;
    tm.tm_mon = num(2)? - 1;
    tm.tm_mday = num(3)?;
    tm.tm_hour = num(4)?;
    tm.tm_min = num(5)?;
    tm.tm_sec = num(6)?;
    let millis = format!("{}000", groups.get(7).map_or("", |m| m.as_str()))[..3]
        .parse::<i64>()
        .ok()?;
    Some(unsafe { libc::timegm(&mut tm) } as i64 * 1000 + millis)
}

fn tui_answer(log: &Path) -> Result<Option<(String, i64)>> {
    use std::io::{Seek, SeekFrom};
    let mut f = File::open(log).map_err(|_| INVALID)?;
    let start = f
        .metadata()
        .map_err(|_| INVALID)?
        .len()
        .saturating_sub(256 << 10);
    f.seek(SeekFrom::Start(start)).map_err(|_| INVALID)?;
    let mut bytes = Vec::new();
    f.take(256 << 10)
        .read_to_end(&mut bytes)
        .map_err(|_| INVALID)?;
    let text = String::from_utf8_lossy(&bytes);
    let mut parts = Vec::new();
    let mut when = None;
    let mut boundary = start == 0;
    let Some((complete, _)) = text.rsplit_once('\n') else {
        return Ok(None);
    };
    for line in complete.lines().rev() {
        let Some((timestamp, rest)) = line.split_once(' ') else {
            continue;
        };
        let Some((_, event)) = rest.trim_start().split_once(' ') else {
            continue;
        };
        let event = event.trim_start();
        if event.starts_with("ConsolidateAgentMessage:") {
            if when.is_some() {
                boundary = true;
                break;
            }
            when = Some(answer_time(timestamp).ok_or(INVALID)?)
        } else if let Some(token) = event.strip_prefix("push_delta: ") {
            if when.is_some() {
                parts.push(serde_json::from_str::<String>(token).map_err(|_| INVALID)?)
            }
        }
    }
    if !boundary {
        return Ok(None);
    }
    parts.reverse();
    let joined = parts.concat();
    let value = joined.trim();
    Ok(when
        .filter(|_| !value.is_empty())
        .map(|t| (value.to_owned(), t)))
}

fn visible_match(screen: &str, db: &Db, id: &str) -> Option<bool> {
    let compact = |s: &str| s.chars().filter(|c| !c.is_whitespace()).collect::<String>();
    let anchors: Vec<_> = screen
        .lines()
        .map(|s| compact(s.trim_start_matches([' ', '\t', '›', '❯', '•'])))
        .filter(|s| s.chars().count() >= 32)
        .collect();
    if anchors.is_empty() {
        return Some(false);
    }
    let rows = db.query(
        "SELECT item_json FROM thread_items WHERE thread_id=?
        AND item_type IN ('agentMessage','userMessage') AND length(item_json)<262144
        ORDER BY rollout_ordinal DESC LIMIT 6",
        &[id],
    )?;
    for row in rows {
        let msg: Value = serde_json::from_str(&row[0]).ok()?;
        let mut text = word(&msg["text"]).to_owned();
        if text.is_empty() {
            for part in list(&msg["content"]) {
                if part["type"] == "text" {
                    text.push_str(word(&part["text"]))
                }
            }
        }
        let value = compact(&text);
        if anchors.iter().any(|needle| value.contains(needle)) {
            return Some(true);
        }
    }
    Some(false)
}

fn ms(t: std::time::SystemTime) -> Option<i64> {
    t.duration_since(std::time::UNIX_EPOCH)
        .ok()
        .map(|d| d.as_millis() as i64)
}

/// The daemon owns every thread lock, so only trust exact content from the
/// selected TUI. A silent resume additionally requires a matching marker file.
pub(super) fn match_client(
    log: &Path,
    root: &Path,
    cwd: &Path,
    screen: impl FnOnce() -> Option<String>,
) -> Option<(String, PathBuf)> {
    if log.is_symlink()
        || !log
            .canonicalize()
            .ok()?
            .starts_with(root.canonicalize().ok()?)
    {
        return None;
    }
    let state = Db::open(&root.join("state_5.sqlite"))?;
    let history = Db::open(&root.join("thread_history_1.sqlite"))?;
    let answer = tui_answer(log).ok()?;
    let when = match &answer {
        Some((_, t)) => *t,
        None => ms(log.metadata().ok()?.created().ok()?)?,
    };
    let resolved = cwd.canonicalize().unwrap_or_else(|_| cwd.to_owned());
    let entries = state.query(
        "SELECT id,rollout_path FROM threads
        WHERE archived=0 AND originator='codex-tui' AND source IN ('cli','vscode')
        AND cwd IN (?,?) AND created_at_ms <= CAST(? AS INTEGER)
        AND (updated_at_ms >= CAST(? AS INTEGER) OR CAST(? AS INTEGER)) LIMIT 33",
        &[
            cwd.to_str()?,
            resolved.to_str()?,
            &(when + 2000).to_string(),
            &(when - 2000).to_string(),
            if answer.is_some() { "0" } else { "1" },
        ],
    )?;
    if entries.len() > 32 {
        return None;
    }
    let mut found = None;
    let mut screen = Some(screen);
    let mut visible = None;
    for row in entries {
        let sid = &row[0];
        if !uuid(sid) || row[1].is_empty() {
            continue;
        }
        let matched = if let Some((text, _)) = &answer {
            let candidates = history.query(
                "SELECT item_json,completed_at_ms FROM thread_items
                WHERE thread_id=? AND item_type='agentMessage' AND length(item_json)<524288
                ORDER BY rollout_ordinal DESC LIMIT 4",
                &[sid],
            )?;
            candidates.iter().any(|c| {
                c[1].parse::<i64>()
                    .ok()
                    .is_some_and(|time| time.abs_diff(when) <= 2000)
                    && serde_json::from_str::<Value>(&c[0])
                        .ok()
                        .is_some_and(|v| word(&v["text"]).trim() == text)
            })
        } else {
            let marker = root.join("tui-thread-reference-capabilities").join(sid);
            if !marker.is_file()
                || ms(marker.metadata().ok()?.modified().ok()?)?.abs_diff(when) > 1000
            {
                continue;
            }
            if visible.is_none() {
                visible = Some(screen.take()?()?)
            }
            visible_match(visible.as_deref()?, &history, sid)?
        };
        if matched {
            if found.is_some() {
                return None;
            }
            found = Some((sid.to_string(), PathBuf::from(&row[1])));
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::source::tests::{Temp, ID, OTHER};
    use std::{fs, process::Command};
    #[test]
    fn utc_and_complete_token_boundaries() {
        let tmp = Temp::new();
        let log = tmp.0.join("tui.log");
        let sample="2024-01-01T00:00:01.001236Z TRACE push_delta: \"session \"\n2024-01-01T00:00:01.003000Z TRACE push_delta: \"answer\\n\"\n2024-01-01T00:00:01.100000Z DEBUG ConsolidateAgentMessage: done\n2024-01-01T00:00:03.003000Z TRACE push_delta: \"unfinished\"\npartial";
        fs::write(&log, sample).unwrap();
        assert_eq!(
            tui_answer(&log).unwrap(),
            Some(("session answer".into(), 1704067201100))
        );
        fs::write(&log, format!("{}\n{sample}", "x".repeat(300000))).unwrap();
        assert!(tui_answer(&log).unwrap().is_none());
        assert_eq!(answer_time("2024-01-01T00:00:01.1Z"), Some(1704067201100));
        assert!(answer_time("bad timestamp").is_none());
    }
    fn fixture(path: &Path, sql: &str) {
        let status = Command::new("sqlite3")
            .args(["-init", "/dev/null"])
            .arg(path)
            .arg(sql)
            .status()
            .unwrap();
        assert!(status.success());
    }
    #[test]
    fn exact_daemon_match_or_none() {
        let tmp = Temp::new();
        let log = tmp.0.join(format!("{OTHER}.1.log"));
        let state = tmp.0.join("state_5.sqlite");
        let history = tmp.0.join("thread_history_1.sqlite");
        assert!(Db::open(&state).is_none());
        assert!(!state.exists());
        let text = "sufficiently long answer with more than thirty-two characters";
        fs::write(&log,format!("2024-01-01T00:00:01.003000Z TRACE push_delta: \"{text}\"\n2024-01-01T00:00:01.100000Z DEBUG ConsolidateAgentMessage: done\n")).unwrap();
        fixture(&state,&format!("CREATE TABLE threads(id,rollout_path,cwd,created_at_ms,updated_at_ms,source,originator,archived);
            INSERT INTO threads VALUES('{ID}','a','/tmp',1,1704067201150,'vscode','codex-tui',0);
            INSERT INTO threads VALUES('{OTHER}','b','/tmp',1,1704067201150,'vscode','codex-tui',0);"));
        fixture(
            &history,
            &format!(
                r#"CREATE TABLE thread_items(thread_id,item_json,item_type,completed_at_ms,rollout_ordinal);
            INSERT INTO thread_items VALUES('{ID}','{{"text":"{text}"}}','agentMessage',1704067201093,2);
            INSERT INTO thread_items VALUES('{OTHER}','{{"text":"other"}}','agentMessage',1704067201093,1);"#
            ),
        );
        let resolve = || match_client(&log, &tmp.0, Path::new("/tmp"), || None);
        assert_eq!(resolve().unwrap().0, ID);
        assert!(match_client(&log, &tmp.0, Path::new("/elsewhere"), || None).is_none());
        fixture(
            &history,
            &format!(r#"UPDATE thread_items SET item_json='{{"text":"{text}"}}';"#),
        );
        assert!(resolve().is_none());
        fixture(&history, "UPDATE thread_items SET completed_at_ms=1;");
        assert!(resolve().is_none());
        fs::write(&log, "").unwrap();
        let marker = tmp.0.join("tui-thread-reference-capabilities");
        fs::create_dir(&marker).unwrap();
        fs::write(marker.join(ID), []).unwrap();
        assert!(match_client(&log, &tmp.0, Path::new("/tmp"), || Some("short".into())).is_none());
        if log.metadata().unwrap().created().is_ok() {
            assert_eq!(
                match_client(&log, &tmp.0, Path::new("/tmp"), || Some(text.into()))
                    .unwrap()
                    .0,
                ID
            );
        }
    }
}
