use super::*;
use serde_json::json;
use std::fs;
use std::io::Write;
use std::sync::atomic::{AtomicUsize, Ordering};

pub(super) const ID: &str = "12345678-abcd-0123-4567-112233445566";
pub(super) const OTHER: &str = "ffffffff-0123-1234-abcd-00778899aabb";

pub(super) struct Temp(pub PathBuf);
impl Temp {
    pub(super) fn new() -> Self {
        static INDEX: AtomicUsize = AtomicUsize::new(1);
        let path = env::temp_dir().join(format!(
            "hrv-session-test-{}-{}",
            std::process::id(),
            INDEX.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&path).unwrap();
        Self(path)
    }
    fn write(&self, items: Vec<Value>) -> PathBuf {
        let path = self.0.join("history.jsonl");
        let mut fp = File::create(&path).unwrap();
        for item in items {
            writeln!(fp, "{item}").unwrap()
        }
        path
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

pub(super) fn meta() -> Value {
    json!({"type":"session_meta","payload":{"id":ID,"cli_version":"0.180.0"}})
}
fn message(role: &str, s: &str) -> Value {
    json!({"type":"response_item","payload":{"type":"message","role":role,"content":[{"type":"text","text":s}]}})
}
fn question(s: &str) -> Value {
    json!({"type":"event_msg","payload":{"type":"item_completed","item":{"type":"UserMessage","content":[{"type":"text","text":s}]}}})
}
fn done(s: &str) -> Value {
    json!({"type":"event_msg","payload":{"type":"task_complete","last_agent_message":s}})
}
fn user(text: &str) -> (String, String) {
    ("user".into(), text.into())
}
fn answer(text: &str) -> (String, String) {
    ("assistant".into(), text.into())
}

#[test]
fn final_only_toggle_and_image_provenance() {
    let dir = Temp::new();
    let mut input = question("[Image #1][Image #2] 질문");
    input["payload"]["item"]["content"]
        .as_array_mut()
        .unwrap()
        .extend([
            json!({"type":"local_image","path":"img/result.png"}),
            json!({"type":"image","url":"data:image/png;base64,AQ=="}),
        ]);
    let path=dir.write(vec![meta(),input,message("user","질문"),message("assistant","진행 중"),
        json!({"type":"event_msg","payload":{"type":"item_completed","item":{"type":"AgentMessage","delivery":"async","content":[{"type":"Text","text":"알림"}]}}}),
        json!({"type":"response_item","payload":{"type":"function_call_output","output":[{"type":"input_image","image_url":"data:image/png;base64,AA=="}]}}),
        message("assistant","답변"),done("답변\n::browser-complete{title=\"끝\"}")]);
    let mut src = Source::log(&path, Agent::Codex, Some(ID)).unwrap();
    assert!(Source::log(&path, Agent::Codex, Some(OTHER)).is_err());
    let expected = vec![
        user("질문"),
        ("image".into(), "img/result.png".into()),
        ("image".into(), "data:image/png;base64,AQ==".into()),
        answer("답변"),
    ];
    assert_eq!(src.poll().unwrap(), expected);
    assert_eq!(src.title, "질문");
    let r = src.page_ref.unwrap();
    src.set_activity(true).unwrap();
    assert!(src.fetch_page(r).is_err());
    let rows = src.poll().unwrap();
    assert!(rows.contains(&answer("진행 중")) && rows.contains(&answer("알림")));
    assert!(rows.contains(&("image".into(), "data:image/png;base64,AA==".into())));
    src.set_activity(false).unwrap();
    assert_eq!(src.poll().unwrap(), expected);
    assert!(src.poll().unwrap().is_empty());
}

#[test]
fn live_append_is_atomic_and_read_handle_stays_pinned() {
    let dir = Temp::new();
    let file = dir.write(vec![meta(), question("Q")]);
    let mut src = Source::from_log(&file, "codex").unwrap();
    assert_eq!(src.poll().unwrap(), vec![user("Q")]);
    let mut writer = fs::OpenOptions::new().append(true).open(&file).unwrap();
    write!(writer, "{}", done("A")).unwrap();
    assert!(src.poll().unwrap().is_empty());
    writeln!(writer).unwrap();
    let old = dir.0.join("old");
    fs::rename(&file, &old).unwrap();
    dir.write(vec![meta(), question("different session")]);
    assert_eq!(src.poll().unwrap(), vec![answer("A")]);
    writer.set_len(0).unwrap();
    assert!(src.poll().is_err());
}

#[test]
fn sparse_navigation_and_refetch_preserve_every_record() {
    let dir = Temp::new();
    let path = dir.write(vec![meta()]);
    let mut writer = fs::OpenOptions::new().append(true).open(&path).unwrap();
    let hidden = message("assistant", &"x".repeat(48108)).to_string();
    let mut expected = Vec::new();
    for n in 0..12 {
        let q = format!("q{n}");
        let a = format!("a{n}");
        writeln!(writer, "{}", question(&q)).unwrap();
        for _ in 0..7 {
            writeln!(writer, "{hidden}").unwrap()
        }
        writeln!(writer, "{}", done(&a)).unwrap();
        expected.extend([user(&q), answer(&a)]);
    }
    let mut src = Source::from_log(&path, "codex").unwrap();
    let batch = src.poll().unwrap();
    assert!(batch.len() < expected.len());
    let mut pages = vec![src.page_ref.unwrap()];
    while !src.older().unwrap().is_empty() {
        pages.push(src.page_ref.unwrap());
    }
    let full: Rows = pages
        .iter()
        .rev()
        .flat_map(|p| src.fetch_page(*p).unwrap())
        .collect();
    assert_eq!(full, expected);
    for _ in 0..9 {
        writeln!(writer, "{hidden}").unwrap()
    }
    writeln!(writer, "{}", done("live")).unwrap();
    assert_eq!(src.poll().unwrap(), vec![answer("live")]);
    src.reload_tail().unwrap();
    assert_eq!(src.poll().unwrap(), vec![answer("live")]);
}

#[test]
fn clipped_huge_record_does_not_drop_neighbors() {
    let dir = Temp::new();
    let path = dir.write(vec![message("user", "Q")]);
    let mut writer = fs::OpenOptions::new().append(true).open(&path).unwrap();
    writeln!(writer, "{}", "x".repeat(LIMIT + 19)).unwrap();
    writeln!(writer, "{}", message("assistant", "A")).unwrap();
    let mut src = Source::from_log(&path, "codex").unwrap();
    let mut rows = src.poll().unwrap();
    loop {
        let mut old = src.older().unwrap();
        if old.is_empty() {
            break;
        }
        old.append(&mut rows);
        rows = old
    }
    assert_eq!(rows, vec![user("Q"), answer("A")]);
}

#[test]
fn legacy_classic_and_mixed() {
    let dir = Temp::new();
    let mut progress = message("assistant", "progress");
    progress["payload"]["phase"] = json!("commentary");
    let mut rows = vec![message("user", "Q"), progress, message("assistant", "A")];
    for extra in [
        None,
        Some(done("A")),
        Some(json!({"type":"event_msg","payload":{"type":"user_message","message":"Q"}})),
    ] {
        if let Some(item) = extra {
            if item["payload"]["type"] == "task_complete" {
                rows.push(item)
            } else {
                rows.insert(1, item)
            }
        }
        let path = dir.write(rows.clone());
        let mut src = Source::from_log(&path, "codex").unwrap();
        assert_eq!(src.poll().unwrap(), vec![user("Q"), answer("A")]);
    }
}

#[test]
fn claude_tool_and_private_data_not_in_final() {
    let dir = Temp::new();
    let path=dir.write(vec![
        json!({"sessionId":ID,"message":{"role":"user","content":"Q\u{1b}\u{07}"}}),
        json!({"message":{"role":"assistant","content":"working","stop_reason":"tool_use"}}),
        json!({"isSidechain":true,"message":{"role":"assistant","content":"private"}}),
        json!({"message":{"role":"user","content":[{"type":"tool_result","content":"result"}]}}),
        json!({"message":{"role":"assistant","stop_reason":"end_turn","content":[{"type":"thinking","thinking":"hidden"},{"type":"text","text":"A"}]}})]);
    let mut src = Source::log(&path, Agent::Claude, Some(ID)).unwrap();
    assert_eq!(src.poll().unwrap(), vec![user("Q"), answer("A")]);
    src.set_activity(true).unwrap();
    let full = src.poll().unwrap();
    assert!(full.contains(&answer("working")));
    assert!(!full.contains(&answer("private")));
    assert!(full.iter().any(|(r, _)| r == "tool"));
}

#[test]
fn local_attachment_cannot_escape() {
    let dir = Temp::new();
    let root = dir.0.join("cwd");
    fs::create_dir(&root).unwrap();
    fs::write(root.join("a b.txt"), b"ok").unwrap();
    fs::write(root.join(".hidden"), b"no").unwrap();
    fs::write(dir.0.join("private"), b"no").unwrap();
    std::os::unix::fs::symlink("../private", root.join("link")).unwrap();
    assert_eq!(local_attachment(&root, "a%20b.txt").unwrap().1, b"ok");
    for reference in [
        "link",
        "../private",
        ".hidden",
        "https://example.invalid/demo",
        "file://foreign/path",
        "%2Ehidden",
    ] {
        assert!(local_attachment(&root, reference).is_none());
    }
}

/// Process-local synthetic CLI: no environment mutations in other test threads
/// and no connection to any running Herdr server.
#[test]
fn selected_pane_roundtrip() {
    use std::os::unix::fs::PermissionsExt;
    const FIXTURE: &str = "HRV_TEST_SYNTHETIC_CLI";
    if let Ok(path) = env::var(FIXTURE) {
        // Only the subprocess below points at the freshly created test CLI.
        assert!(path.ends_with("/mock-herdr") && path.contains("hrv-session-test-"));
        assert_eq!(env::var("HERDR_BIN_PATH").unwrap(), path);
        let mut codex = Source::open(None, None).unwrap();
        assert!(!codex.remote && !codex.replace);
        assert_eq!(codex.poll().unwrap(), vec![user("codex"), answer("A")]);
        let mut claude = Source::open(Some("w1:p2"), None).unwrap();
        assert!(!claude.remote && !claude.replace);
        assert_eq!(claude.poll().unwrap(), vec![user("claude")]);
        assert!(Source::open(None, Some("missing")).is_err());
        return;
    }
    let tmp = Temp::new();
    let root = &tmp.0;
    let codex = root.join(".codex/sessions/2024/01/01");
    let claude = root.join(".claude/projects/tmp");
    fs::create_dir_all(&codex).unwrap();
    fs::create_dir_all(&claude).unwrap();
    fs::write(
        codex.join(format!("rollout-test-{ID}.jsonl")),
        format!("{}\n{}\n{}\n", meta(), question("codex"), done("A")),
    )
    .unwrap();
    fs::write(
        claude.join(format!("{OTHER}.jsonl")),
        format!(
            "{}\n",
            json!({"sessionId":OTHER,"message":{"role":"user","content":"claude"}})
        ),
    )
    .unwrap();
    let shell = root.join("mock-herdr");
    let mut script = String::from("#!/bin/sh\ncase \"$*\" in\n");
    for (pane, agent, id) in [("w1:p1", "codex", ID), ("w1:p2", "claude", OTHER)] {
        let info = json!({"result":{"pane":{"pane_id":pane,"tab_id":"w1:t1","workspace_id":"w1","terminal_id":pane,"agent":agent,
            "agent_session":{"agent":agent,"kind":"id","value":id}}}});
        let proc = json!({"result":{"process_info":{"pane_id":pane,"foreground_processes":[]}}});
        script.push_str(&format!("'pane get {pane}') echo '{info}' ;;\n'pane process-info --pane {pane}') echo '{proc}' ;;\n"));
    }
    script.push_str("*) exit 22 ;;\nesac\n");
    fs::write(&shell, script).unwrap();
    fs::set_permissions(&shell, fs::Permissions::from_mode(0o700)).unwrap();
    let output = std::process::Command::new(env::current_exe().unwrap())
        .args(["--exact", "source::tests::selected_pane_roundtrip"])
        .env_clear()
        .env("HOME", root)
        .env("PATH", "/usr/bin:/bin")
        .env("HERDR_ACTIVE_PANE_ID", "w1:p1")
        .env("HERDR_PANE_ID", "w1:p2")
        .env("HERDR_ACTIVE_WORKSPACE_ID", "w1")
        .env("HERDR_ACTIVE_TAB_ID", "w1:t1")
        .env(FIXTURE, &shell)
        .env("HERDR_BIN_PATH", &shell)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stdout)
    );
    assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
}
