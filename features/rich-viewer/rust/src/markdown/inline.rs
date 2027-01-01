use super::*;

pub(super) fn runs<'a>(text: &'a str, base: &'static str) -> Vec<Span<'a>> {
    if !text.contains(['\\', '`', '*', '_', '~', '[']) {
        return vec![span(base, text)];
    }
    let markup = re!(concat!(
        r"(?P<escape>\\[\\`*_$~|!\[\]])",
        r"|```(?P<code3>[^`]+)```|``(?P<code2>[^`]+)``|`(?P<code>[^`]+)`",
        r"|\*\*(?P<bold>\S.*?)\*\*|__(?P<strong>\S.*?)__",
        r"|\*(?P<italic>[^\s*_][^*_]*?)\*|_(?P<em>[^\s*_][^*_]*?)_",
        r"|~~(?P<strike>[^~]+)~~",
        r"|\[(?P<link>[^\[\]]+)\]\([^()]*(?:\([^()]*\)[^()]*)*\)"
    ));
    let mut out = Vec::new();
    let mut pos = 0;
    for c in markup.captures_iter(text) {
        let m = c.get(0).unwrap();
        let word = |ch: char| ch.is_alphanumeric() || ch == '_';
        if m.as_str().starts_with('_')
            && (text[..m.start()].chars().next_back().is_some_and(word)
                || text[m.end()..].chars().next().is_some_and(word))
        {
            continue;
        }
        if m.start() > pos {
            out.push(span(base, &text[pos..m.start()]));
        }
        let item = if c.name("escape").is_some() {
            span(base, &m.as_str()[1..])
        } else if let Some(src) = c
            .name("code")
            .or_else(|| c.name("code2"))
            .or_else(|| c.name("code3"))
        {
            span(CODE, src.as_str())
        } else if let Some(bold) = c.name("bold").or_else(|| c.name("strong")) {
            span(EMPH, bold.as_str().trim_matches('`'))
        } else if let Some(em) = c.name("italic").or_else(|| c.name("em")) {
            Span {
                attr: "\x1b[3m",
                ..span(base, em.as_str())
            }
        } else if let Some(strike) = c.name("strike") {
            Span {
                attr: "\x1b[9m",
                ..span(base, strike.as_str())
            }
        } else {
            span(LINK, c.name("link").unwrap().as_str())
        };
        out.push(item);
        pos = m.end();
    }
    if pos < text.len() {
        out.push(span(base, &text[pos..]));
    }
    out
}

pub(super) fn tokens<'a>(text: &'a str, lang: &str) -> Vec<Span<'a>> {
    let comment = match lang {
        "text" | "plain" | "plaintext" | "log" | "txt" => return vec![span(BODY, text)],
        "py" | "python" | "sh" | "bash" | "shell" | "zsh" | "yaml" | "yml" | "toml" | "ruby"
        | "r" | "ps1" | "fish" => "#",
        "sql" | "lua" | "haskell" => "--",
        _ => "//",
    };
    let token = re!(concat!(
        r#"(?P<string>"[^"\\]*(?:\\.[^"\\]*)*"|'[^'\\]*(?:\\.[^'\\]*)*'|`[^`]*`)"#,
        r"|#|//|--",
        r"|(?P<number>(?-u:\b(?:0[xX][\da-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)))",
        r"|[a-zA-Z_$][a-zA-Z_0-9$]*"
    ));
    let keywords = re!(concat!(
        r"^(?:as|async|await|break|case|catch|class|const|continue|def|default|defer|do|else|enum|",
        r"except|export|extends|false|False|finally|fn|for|from|func|function|guard|if|implements|",
        r"import|in|interface|is|lambda|let|match|mut|new|nil|None|null|of|package|pass|private|",
        r"pub|public|raise|return|self|static|struct|switch|this|throw|throws|true|True|try|type|",
        r"var|void|where|while|with|yield|and|or|not|elif|then|fi|done|echo|local|set|end|use|impl|mod)$"
    ));
    let mut out = Vec::new();
    let mut pos = 0;
    for c in token.captures_iter(text) {
        let m = c.get(0).unwrap();
        let s = m.as_str();
        let style = if s == comment || (lang.is_empty() && s == "#") {
            MUTED
        } else if c.name("string").is_some() {
            STRING
        } else if c.name("number").is_some() {
            NUMBER
        } else if keywords.is_match(s) {
            KEYWORD
        } else if text[m.end()..].starts_with('(') {
            FUNC
        } else {
            continue;
        };
        if pos < m.start() {
            out.push(span(BODY, &text[pos..m.start()]));
        }
        if style == MUTED {
            out.push(span(MUTED, &text[m.start()..]));
            return out;
        }
        out.push(span(style, s));
        pos = m.end();
    }
    if pos < text.len() {
        out.push(span(BODY, &text[pos..]));
    }
    out
}

/// Locate a math delimiter, stopping at code fences and escaped closers.
fn closing(lines: &[&str], i: usize, start: usize, close: &str) -> Option<(usize, usize)> {
    let single = close == "$";
    let count = if single { 1 } else { 512 };
    for (j, &line) in lines.iter().enumerate().skip(i).take(count) {
        if j > i && fence(line).is_some() {
            return None;
        }
        let offset = if i == j { start } else { 0 };
        for (index, _) in line[offset..].match_indices(close) {
            let end = offset + index;
            if line[..end]
                .bytes()
                .rev()
                .take_while(|c| *c == b'\\')
                .count()
                % 2
                == 1
            {
                continue;
            }
            if single
                && (index == 0
                    || line[..end].ends_with(char::is_whitespace)
                    || line[start..end].contains('`')
                    || line.as_bytes().get(end + 1).is_some_and(u8::is_ascii_digit))
            {
                return None;
            }
            return Some((j, end));
        }
    }
    None
}

/// Consume a logical paragraph and its images/math. Code spans and escaped
/// dollars are skipped here and passed intact to the inline formatter.
pub(super) fn atoms(view: &mut Layout, lines: &[&str], mut i: usize) -> usize {
    if !lines[i].contains(['\\', '$', '!']) {
        view.paragraph(lines[i]);
        return i;
    }
    let delimiters = re!(concat!(
        r"`{1,3}[^`\n]+`{1,3}|\\[\\$!]",
        r"|!\[[^\[\]\n]*\]\((?: *<(?P<angle>[^>\n]+)> *|(?P<path>[^()\n]*(?:\([^()\n]*\)[^()\n]*)*))\)",
        r"|(?P<op>\$\$|\$|\\\[|\\\(|\\begin\{(?P<env>(?:align(?:ed|at|edat)?|gather(?:ed)?|",
        r"equation|multline|[bpBvV]?matrix|array|cases|split|displaymath|smallmatrix)\*?)\})"
    ));
    let (mut start, mut pos) = (0, 0);
    let mut failed = Vec::<String>::new();
    while let Some(c) = delimiters.captures_at(lines[i], pos) {
        let line = lines[i];
        let m = c.get(0).unwrap();
        pos = m.end();
        if let Some(p) = c.name("angle").or_else(|| c.name("path")) {
            let path = re!(r#" +".*"$"#).replace(p.as_str().trim(), "");
            if path.is_empty() {
                continue;
            }
            view.paragraph(&line[start..m.start()]);
            if let Some(files) = &mut view.attachments {
                files.image(&path);
            }
            view.blocks.push(Block::Image(path.into_owned()));
            start = pos;
            continue;
        }
        let Some(op) = c.name("op") else {
            continue;
        };
        let env = c.name("env");
        let end_tag;
        let close = match op.as_str() {
            "$" if line[pos..].starts_with(char::is_whitespace) => continue,
            "$" => "$",
            "$$" => "$$",
            r"\[" => r"\]",
            r"\(" => r"\)",
            _ => {
                end_tag = format!("\\end{{{}}}", env.unwrap().as_str());
                &end_tag
            }
        };
        if failed.iter().any(|s| s == close) {
            continue;
        }
        let Some((j, end)) = closing(lines, i, pos, close) else {
            if close != "$" {
                failed.push(close.to_owned());
            }
            continue;
        };
        let (lo, hi) = if env.is_some() {
            (m.start(), end + close.len())
        } else {
            (pos, end)
        };
        let tex = if j == i {
            line[lo..hi].to_owned()
        } else {
            let mut tex = line[lo..].to_owned();
            for text in &lines[i + 1..j] {
                tex.push('\n');
                tex.push_str(text);
            }
            tex.push('\n');
            tex.push_str(&lines[j][..hi]);
            tex
        };
        if tex.trim().is_empty() {
            continue;
        }
        view.paragraph(&line[start..m.start()]);
        view.blocks.push(Block::Math(tex));
        i = j;
        failed.clear();
        start = end + close.len();
        pos = start;
    }
    view.paragraph(&lines[i][start..]);
    i
}
