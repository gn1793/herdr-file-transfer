//! Terminal Markdown. All output escape sequences originate in the renderer.
use crate::theme::{
    BODY, CODE, EMPH, FUNC, HEADING, KEYWORD, LINK, MUTED, NUMBER, RESET, RULE, SKY, STRING,
};
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;

macro_rules! re {
    ($pattern:expr) => {{
        static RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
        RE.get_or_init(|| regex::Regex::new($pattern).expect("valid Markdown expression"))
    }};
}

mod attachments;
mod inline;
mod table;
#[cfg(test)]
mod tests;

#[derive(Clone, Debug, PartialEq)]
pub enum Block {
    Line(String),
    Math(String),
    Image(String),
    File(String, String),
}

fn unsafe_char(c: char) -> bool {
    c.is_control() || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
}

/// Remove ANSI control strings, including clipboard and Kitty image sequences.
/// Keep useful line boundaries in transcripts, never terminal cursor controls.
pub fn plain(s: &str) -> String {
    if !s.chars().any(unsafe_char) {
        return s.to_owned();
    }
    let mut out = String::with_capacity(s.len());
    let mut it = s.chars().peekable();
    while let Some(c) = it.next() {
        match c {
            '\u{1b}' => match it.peek().copied() {
                Some('[') => {
                    it.next();
                    for ch in it.by_ref() {
                        if ('@'..='~').contains(&ch) {
                            break;
                        }
                    }
                }
                Some(']' | '_' | 'P' | '^' | 'X') => {
                    it.next();
                    while let Some(ch) = it.next() {
                        if ch == '\u{7}' || ch == '\u{9c}' {
                            break;
                        }
                        if ch == '\u{1b}' && it.peek() == Some(&'\\') {
                            it.next();
                            break;
                        }
                    }
                }
                _ => {}
            },
            '\r' => {
                if it.peek() == Some(&'\n') {
                    it.next();
                }
                out.push('\n');
            }
            '\n' | '\t' => out.push(c),
            _ if !unsafe_char(c) => out.push(c),
            _ => {}
        }
    }
    out
}

/// Width of a styled row in terminal cells. Don't count ANSI or split emoji.
pub fn cells(s: &str) -> usize {
    if s.as_bytes().iter().all(|b| (0x20..0x7f).contains(b)) {
        s.len()
    } else if s.chars().any(unsafe_char) {
        plain(s)
            .split(['\n', '\t'])
            .map(UnicodeWidthStr::width)
            .sum()
    } else {
        s.width()
    }
}

#[derive(Copy, Clone)]
struct Span<'a> {
    color: &'static str,
    attr: &'static str,
    text: &'a str,
}
fn span<'a>(color: &'static str, text: &'a str) -> Span<'a> {
    Span {
        color,
        attr: "",
        text,
    }
}

#[derive(Default)]
struct Row {
    value: String,
    used: usize,
    style: (&'static str, &'static str),
}
impl Row {
    fn add(&mut self, run: Span<'_>, text: &str, size: usize) {
        if text.is_empty() {
            return;
        }
        if self.style != (run.color, run.attr) {
            self.value.push_str(run.color);
            self.value.push_str(run.attr);
            self.style = (run.color, run.attr);
        }
        self.value.push_str(text);
        self.used += size;
    }
    fn flush(&mut self, lines: &mut Vec<String>) {
        if self.value.is_empty() {
            return;
        }
        self.value.push_str(RESET);
        lines.push(std::mem::take(&mut self.value));
        self.used = 0;
        self.style = ("", "");
    }
}

/// Wrap runs, preserving indentation in code. Every returned row is independently styled.
fn wrap(runs: &[Span<'_>], width: usize, literal: bool) -> Vec<String> {
    let width = width.max(1);
    let mut lines = Vec::new();
    let mut row = Row::default();
    let mut spaces = 0;
    for &run in runs {
        for token in re!(r" +|[^ ]+").find_iter(run.text) {
            let word = token.as_str();
            if !literal && word.starts_with(' ') {
                spaces += word.len();
                continue;
            }
            let n = word.width();
            if !literal && row.used > 0 && row.used + spaces + n > width {
                row.flush(&mut lines);
            }
            if row.used > 0 && spaces > 0 {
                row.value.push_str(&" ".repeat(spaces));
                row.used += spaces;
            }
            spaces = 0;
            if row.used + n <= width {
                row.add(run, word, n);
            } else if word.is_ascii() {
                let mut rest = word;
                while !rest.is_empty() {
                    if row.used >= width {
                        row.flush(&mut lines);
                    }
                    let take = rest.len().min(width - row.used);
                    row.add(run, &rest[..take], take);
                    rest = &rest[take..];
                }
            } else {
                for cluster in word.graphemes(true) {
                    let n = cluster.width();
                    let (glyph, size) = if n > width { ("·", 1) } else { (cluster, n) };
                    if row.used + size > width {
                        row.flush(&mut lines);
                    }
                    row.add(run, glyph, size);
                }
            }
        }
    }
    row.flush(&mut lines);
    lines
}

pub fn syntax(s: &str, lang: &str) -> String {
    let text = plain(s).replace('\t', "    ");
    let mut row = Row::default();
    for run in inline::tokens(&text, lang) {
        row.add(run, run.text, 0);
    }
    if !row.value.is_empty() {
        row.value.push_str(RESET);
    }
    row.value
}

struct Layout {
    blocks: Vec<Block>,
    width: usize,
    color: &'static str,
    attachments: Option<attachments::Files>,
}

impl Layout {
    fn line(&mut self, s: String) {
        if self.color == SKY && !s.is_empty() {
            let pad = self.width.saturating_sub(cells(&s));
            self.blocks.push(Block::Line(" ".repeat(pad) + &s));
        } else {
            self.blocks.push(Block::Line(s));
        }
    }

    fn paragraph(&mut self, s: &str) {
        let s = s.trim_end();
        if s.is_empty() {
            return;
        }
        let mut links = Vec::new();
        let mut cleaned = std::borrow::Cow::Borrowed(s);
        if let Some(files) = &mut self.attachments {
            cleaned = files.extract(s, &mut links);
        }
        let text = cleaned.as_ref();
        let heading = re!(r"^ {0,3}#{1,6} +(.+?)(?: +#+)?$");
        let list = re!(r"^( *)([-+*]|[0-9]{1,8}[.)]|>+) +(.+)$");
        let rule = re!(r"^ *(?:-{3,}|\*{3,}|_{3,}) *$");
        if let Some(c) = heading.captures(text) {
            for row in wrap(&inline::runs(&c[1], HEADING), self.width, false) {
                self.line(row);
            }
        } else if let Some(c) = list.captures(text) {
            let bullet = match &c[2] {
                "+" | "-" | "*" => "•",
                s if s.starts_with('>') => "│",
                s => s,
            };
            let mut prefix = format!("{}{} ", &c[1], bullet);
            if prefix.width() + 3 > self.width {
                prefix.clear();
            }
            let indent = prefix.width();
            for (i, row) in wrap(&inline::runs(&c[3], self.color), self.width - indent, false)
                .into_iter()
                .enumerate()
            {
                let lead = if i == 0 && indent > 0 {
                    format!("{HEADING}{prefix}")
                } else {
                    " ".repeat(indent)
                };
                self.line(lead + &row);
            }
        } else if rule.is_match(text) {
            self.line(format!("{RULE}{}{RESET}", "─".repeat(self.width.min(44))));
        } else if !text.is_empty() {
            for row in wrap(&inline::runs(text, self.color), self.width, false) {
                self.line(row);
            }
        }
        self.blocks.extend(links);
    }

    fn fenced(&mut self, lines: &[&str], lang: &str) {
        if matches!(lang, "math" | "tex" | "latex") {
            let tex = lines.join("\n");
            let mut body = tex.trim();
            for (open, close) in [("$$", "$$"), (r"\[", r"\]"), (r"\(", r"\)"), ("$", "$")] {
                if let Some(x) = body.strip_prefix(open).and_then(|x| x.strip_suffix(close)) {
                    body = x;
                    break;
                }
            }
            if !body.trim().is_empty() {
                self.blocks.push(Block::Math(body.into()));
            }
            return;
        }
        for label in wrap(&[span(MUTED, lang)], self.width, false) {
            self.line(label);
        }
        for &line in lines {
            if line.is_empty() {
                self.blocks.push(Block::Line(String::new()));
            } else {
                let rows = wrap(&inline::tokens(line, lang), self.width, true);
                self.blocks.extend(rows.into_iter().map(Block::Line));
            }
        }
    }
}

fn fence(s: &str) -> Option<(&str, &str)> {
    let t = s.trim_start();
    let ch = *t.as_bytes().first()?;
    if !matches!(ch, b'`' | b'~') {
        return None;
    }
    let n = t.bytes().take_while(|&c| c == ch).count();
    if n < 3 {
        return None;
    }
    Some((&t[..n], t[n..].split_whitespace().next().unwrap_or("")))
}

/// Format one message without reading files, starting processes or doing network I/O.
pub fn layout(role: &str, text: &str, width: usize) -> Vec<Block> {
    if role == "image" {
        return vec![Block::Image(plain(text.trim()))];
    }
    let mut view = Layout {
        blocks: Vec::new(),
        width: width.clamp(1, 16_384),
        color: match role {
            "user" => SKY,
            "tool" => MUTED,
            _ => BODY,
        },
        attachments: matches!(role, "user" | "assistant").then(attachments::Files::default),
    };
    let normalized = if text.chars().any(|c| c != '\n' && unsafe_char(c)) {
        let mut clean = plain(text);
        if clean.contains('\t') {
            clean = clean.replace('\t', "    ");
        }
        std::borrow::Cow::Owned(clean)
    } else {
        std::borrow::Cow::Borrowed(text)
    };
    let lines: Vec<_> = normalized.lines().collect();
    let mut i = 0;
    while i < lines.len() {
        let line = lines[i];
        if line.trim().is_empty() {
            if !view.blocks.is_empty()
                && !matches!(view.blocks.last(),Some(Block::Line(x)) if x.is_empty())
            {
                view.line(String::new());
            }
            i += 1;
        } else if let Some((marker, lang)) = fence(line) {
            let start = i + 1;
            i = start;
            while i < lines.len() {
                let tail = lines[i].trim();
                if tail.starts_with(marker) && tail.bytes().all(|c| c == marker.as_bytes()[0]) {
                    break;
                }
                i += 1;
            }
            view.fenced(&lines[start..i], &lang.to_ascii_lowercase());
            i += 1;
        } else if let Some(consumed) = table::render(&mut view, &lines[i..]) {
            i += consumed;
        } else {
            i = inline::atoms(&mut view, &lines, i) + 1;
        }
    }
    if let Some(files) = &view.attachments {
        files.remove_inline_duplicates(&mut view.blocks);
    }
    while matches!(view.blocks.last(),Some(Block::Line(x)) if x.is_empty()) {
        view.blocks.pop();
    }
    view.blocks
}
