use super::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Protocol {
    Events,
    Classic,
    Mixed,
    Legacy,
    Unknown,
}
impl Protocol {
    pub(super) fn detect(sample: &[u8]) -> Self {
        let sample = String::from_utf8_lossy(sample);
        if re!(r#""type"\s*:\s*"UserMessage""#).is_match(&sample) {
            Self::Events
        } else if re!(r#""type"\s*:\s*"user_message""#).is_match(&sample) {
            Self::Classic
        } else if re!(r#""cli_version"\s*:\s*"0\.(?:1[89]\d|[2-9]\d\d)\."#).is_match(&sample) {
            Self::Events
        } else if sample.contains("\"task_complete\"") || sample.contains("\"task_started\"") {
            Self::Mixed
        } else if sample.contains("\"response_item\"") {
            Self::Legacy
        } else {
            Self::Unknown
        }
    }
    pub(super) fn candidate(self, bytes: &[u8]) -> bool {
        static RE: std::sync::OnceLock<regex::bytes::Regex> = std::sync::OnceLock::new();
        self != Self::Events
            || RE
                .get_or_init(|| {
                    regex::bytes::Regex::new(r#""(?:UserMessage|task_complete)""#).unwrap()
                })
                .is_match(bytes)
    }
}

fn tool(rows: &mut Rows, name: &str, value: &Value) {
    let raw;
    let text = if let Some(t) = value.as_str() {
        t
    } else {
        raw = value.to_string();
        &raw
    };
    let mut s = format!("{name}\n");
    let mut it = text.chars();
    s.extend(it.by_ref().take(12000));
    if it.next().is_some() {
        s.push_str("\n…")
    }
    rows.push(("tool".into(), clean(&s)));
}

fn text(rows: &mut Rows, role: &str, raw: &str, activity: bool, attached: bool) {
    if raw.trim().is_empty() {
        return;
    }
    let mut s = clean(raw);
    if !activity {
        s=re!(r"(?m)^[ \t]*(?:::browser-complete\{[^\n]*\}|</?image>|\[Image #?\d+\]|<\|image(?:_\d+)?\|>)[ \t]*(?:\n|$)")
          .replace_all(&s,"").trim_matches('\n').to_owned();
        if attached {
            s = re!(r"^(?:\[Image #\d+\]\s*)+").replace(&s, "").into_owned();
        }
    }
    if s.trim().is_empty() {
        return;
    }
    if role == "user" {
        const PREFIXES: &[&str] = &[
            "# AGENTS.md instructions",
            "<environment_context>",
            "<permissions instructions>",
            "<turn_aborted>",
            "<subagent_notification>",
            "<system-reminder>",
            "<local-command-",
        ];
        const SYSTEM: &[&str] = &[
            "<command-name>",
            "<user_instructions>",
            "<skill>",
            "<collaboration_mode>",
        ];
        let t = s.trim_start();
        if PREFIXES.iter().any(|p| t.starts_with(p))
            || (!activity && SYSTEM.iter().any(|p| t.starts_with(p)))
        {
            return;
        }
    }
    if role == "tool" {
        tool(rows, "result", &Value::String(s))
    } else {
        rows.push((role.to_owned(), s))
    }
}
fn image(rows: &mut Rows, uri: &str) {
    if uri.starts_with("data:image/") {
        rows.push(("image".to_owned(), clean(uri)))
    }
}
fn content(rows: &mut Rows, role: &str, data: &Value, activity: bool) {
    if let Some(msg) = data.as_str() {
        text(rows, role, msg, activity, false);
        return;
    }
    let parts = list(data);
    let attached = role == "user"
        && parts
            .iter()
            .any(|p| matches!(word(&p["type"]), "image" | "local_image" | "input_image"));
    for part in parts {
        let kind = word(&part["type"]);
        match kind {
            "input_text" | "output_text" | "text" | "Text" => {
                text(rows, role, word(&part["text"]), activity, attached)
            }
            "local_image" if role == "user" => {
                let path = word(&part["path"]);
                if !path.is_empty() && clean(path) == path && !path.contains('\n') {
                    rows.push(("image".into(), path.into()));
                }
            }
            "image" | "input_image" | "output_image" => {
                let src = &part["source"];
                if src["type"] == "base64" {
                    let uri = format!(
                        "data:{};base64,{}",
                        word(&src["media_type"]),
                        word(&src["data"])
                    );
                    image(rows, &uri);
                } else {
                    image(
                        rows,
                        part["image_url"]
                            .as_str()
                            .unwrap_or_else(|| word(&part["url"])),
                    )
                }
            }
            "tool_use" | "server_tool_use" if activity => tool(
                rows,
                part["name"].as_str().unwrap_or("tool"),
                &part["input"],
            ),
            "tool_result" if activity => tool(rows, "result", &part["content"]),
            _ => {}
        }
    }
}

fn claude(item: &Value, activity: bool, out: &mut Rows) {
    if item["isSidechain"] == true
        || item["isMeta"] == true
        || (!activity && item["isApiErrorMessage"] == true)
    {
        return;
    }
    let msg = &item["message"];
    let role = word(&msg["role"]);
    if !matches!(role, "user" | "assistant") {
        return;
    }
    if !activity {
        if role == "assistant"
            && !matches!(word(&msg["stop_reason"]), "" | "end_turn" | "stop_sequence")
        {
            return;
        }
        if list(&msg["content"]).iter().any(|p| {
            matches!(
                word(&p["type"]),
                "tool_use" | "server_tool_use" | "tool_result"
            )
        }) {
            return;
        }
    }
    content(out, role, &msg["content"], activity);
}

pub(super) fn decode(item: &Value, agent: Agent, format: Protocol, activity: bool, out: &mut Rows) {
    if agent == Agent::Claude {
        return claude(item, activity, out);
    }
    let data = &item["payload"];
    let typ = word(&data["type"]);
    if item["type"] == "event_msg" {
        let msg = &data["item"];
        match typ {
            "item_completed" if !activity && msg["type"] == "UserMessage" => {
                content(out, "user", &msg["content"], false)
            }
            "item_completed"
                if activity && msg["type"] == "AgentMessage" && msg["delivery"] == "async" =>
            {
                for p in list(&msg["content"]) {
                    if p["type"] == "Text" {
                        text(out, "assistant", word(&p["text"]), true, false)
                    }
                }
            }
            "task_complete" if !activity && data["delivery"] != "async" => {
                content(out, "assistant", &data["last_agent_message"], false);
            }
            "user_message" if !activity && format == Protocol::Classic => {
                content(out, "user", &data["message"], false);
                for path in list(&data["local_images"]).iter().filter_map(Value::as_str) {
                    if clean(path) == path && !path.is_empty() && !path.contains('\n') {
                        out.push(("image".into(), path.into()))
                    }
                }
                for uri in list(&data["images"]).iter().filter_map(Value::as_str) {
                    image(out, uri)
                }
            }
            _ => {}
        }
        return;
    }
    if item["type"] != "response_item" {
        return;
    }
    if typ == "message" {
        let role = word(&data["role"]);
        if !matches!(role, "user" | "assistant") {
            return;
        }
        if !activity {
            if data["delivery"] == "async" {
                return;
            }
            if role == "user" && !matches!(format, Protocol::Mixed | Protocol::Legacy) {
                return;
            }
            if role == "assistant"
                && (format != Protocol::Legacy
                    || !matches!(word(&data["phase"]), "" | "final_answer")
                    || !matches!(word(&data["status"]), "" | "completed"))
            {
                return;
            }
        }
        content(out, role, &data["content"], activity);
    } else if activity {
        match typ {
            "function_call" | "custom_tool_call" | "local_shell_call" | "web_search_call" => {
                let arg = data
                    .get("arguments")
                    .or_else(|| data.get("input"))
                    .unwrap_or(&data["action"]);
                tool(out, data["name"].as_str().unwrap_or(typ), arg)
            }
            "function_call_output" | "custom_tool_call_output" => {
                if data["output"].is_array() {
                    content(out, "tool", &data["output"], true)
                } else {
                    tool(out, "result", &data["output"])
                }
            }
            "image_generation_call" => {
                if let Some(b64) = data["result"].as_str() {
                    image(out, &format!("data:image/png;base64,{b64}"))
                }
            }
            _ => {}
        }
    }
}
