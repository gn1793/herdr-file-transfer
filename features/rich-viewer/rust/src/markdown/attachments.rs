//! File references are hints only. The preview backend validates access on open.
use super::*;
use std::{borrow::Cow, collections::HashSet};

const EXTENSIONS: &str =
    "png jpg jpeg gif webp bmp tif tiff heic heif avif svg pdf csv tsv md markdown mdx \
txt text log py pyw pyx ipynb js jsx mjs cjs ts tsx json jsonl ndjson yaml yml \
toml css scss html htm xml sql sh bash zsh fish ps1 c cc cpp cxx h hpp m mm swift \
java kt kts go rs rb pl php r lua jl scala tex rst ini cfg conf diff patch gradle \
vue svelte dockerfile makefile";

fn path(ref_: &str) -> Option<String> {
    if ref_.is_empty() || ref_.len() > 4096 {
        return None;
    }
    let raw = if ref_.starts_with("file:///") {
        &ref_[7..]
    } else if ref_.starts_with("file:/") || ref_.starts_with("sandbox:/") {
        ref_.split_once(':')?.1
    } else {
        ref_.strip_prefix("./").unwrap_or(ref_)
    };
    let mut it = raw.bytes().peekable();
    let mut bytes = Vec::with_capacity(raw.len());
    while let Some(b) = it.next() {
        if b == b'%' {
            let mut hex = it.clone();
            if let (Some(hi), Some(lo)) = (hex.next(), hex.next()) {
                if let (Some(h), Some(l)) = ((hi as char).to_digit(16), (lo as char).to_digit(16)) {
                    it = hex;
                    bytes.push((h * 16 + l) as u8);
                    continue;
                }
            }
        }
        bytes.push(b);
    }
    let decoded = String::from_utf8(bytes).ok()?;
    if decoded.starts_with("//")
        || decoded.contains([':', '?', '*', '|', '\\', '<', '>'])
        || decoded.chars().any(unsafe_char)
    {
        return None;
    }
    Some(decoded)
}

#[derive(Default)]
pub(super) struct Files {
    images: HashSet<String>,
    refs: HashSet<String>,
}

impl Files {
    pub(super) fn image(&mut self, uri: &str) {
        if let Some(key) = path(uri) {
            self.images.insert(key);
        }
    }

    pub(super) fn remove_inline_duplicates(&self, blocks: &mut Vec<Block>) {
        if self.images.is_empty() || self.refs.is_empty() {
            return;
        }
        blocks.retain(|block| match block {
            Block::File(_, uri) => !path(uri).is_some_and(|key| self.images.contains(&key)),
            _ => true,
        });
    }

    /// Retain inline prose, but replace standalone links by the clickable file rows.
    pub(super) fn extract<'a>(&mut self, text: &'a str, out: &mut Vec<Block>) -> Cow<'a, str> {
        if !re!(r"(?:\.|%2[eE])[a-zA-Z%]|Makefile|Dockerfile|README|LICENSE").is_match(text) {
            return Cow::Borrowed(text);
        }
        let tokens = re!(concat!(
            r"\[[^\[\]]*\]\((?P<link>[^()]*(?:\([^()]*\)[^()]*)*)\)",
            r#"|<(?P<tag>file|image)\b[^<>]*?\bpath="(?P<path>[^"<>\n]+)"[^<>]*>(?:</(?:file|image)>)?"#,
            r#"|<(?P<angle>[^<>]+)>|`(?P<code>[^`]+)`|"(?P<quoted>[^"]+)""#,
            r#"|(?P<bare>[^\s`"'<>\[\](),;|]+)"#
        ));
        let separators = |c: char| " *-,|·".contains(c);
        let mut standalone = true;
        let mut end = 0;
        let mut tags = Vec::new();
        for c in tokens.captures_iter(text) {
            let token = c.get(0).unwrap();
            let candidate = if let Some(link) = c.name("link") {
                let url = link.as_str().trim();
                let url = re!(r#" +(?:"[^"]*"|'[^']*')$"#)
                    .find(url)
                    .map_or(url, |m| &url[..m.start()]);
                url.strip_prefix('<')
                    .and_then(|x| x.strip_suffix('>'))
                    .unwrap_or(url)
            } else if let Some(bare) = c.name("bare") {
                let name = bare
                    .as_str()
                    .trim_matches('*')
                    .trim_end_matches(['.', '!', '?', '。']);
                if !name.contains(['.', '%']) {
                    continue;
                }
                let particle = re!(r"(?:은|는|을|를|이|가|과|와|에서|으로|로|에|도|입니다)$");
                particle.find(name).map_or(name, |m| &name[..m.start()])
            } else {
                let src = c
                    .name("path")
                    .or_else(|| c.name("angle"))
                    .or_else(|| c.name("code"))
                    .or_else(|| c.name("quoted"))
                    .unwrap()
                    .as_str();
                if c.name("code").is_some() && re!(r"^(?:(?:cat|head|tail|less|open|vim|rm|python3?|sh|bash|node) +|\S+ +(?:[.~]?/|--?))").is_match(src) {continue;}
                src
            };
            let loc = re!(r"(?::\d+(?::\d+)?|#L?\d+(?:-L?\d+)?)$");
            let uri = loc
                .find(candidate)
                .map_or(candidate, |m| &candidate[..m.start()]);
            let Some(key) = path(uri) else {
                continue;
            };
            let name = key.rsplit('/').next().unwrap_or("");
            let known = name.rsplit_once('.').is_some_and(|(stem, ext)| {
                !stem.is_empty()
                    && EXTENSIONS
                        .split_ascii_whitespace()
                        .any(|x| x.eq_ignore_ascii_case(ext))
            });
            if !known
                && (c.name("bare").is_some()
                    || !matches!(name, "Makefile" | "Dockerfile" | "README" | "LICENSE"))
            {
                continue;
            }
            standalone &= text[end..token.start()].trim_matches(separators).is_empty();
            end = token.end();
            if c.name("tag").is_some() {
                tags.push(token.range());
            }
            if c.name("tag").is_some_and(|t| t.as_str() == "image") {
                if self.images.insert(key) {
                    out.push(Block::Image(uri.to_owned()));
                }
            } else {
                let name = name.to_owned();
                if self.refs.insert(key) {
                    out.push(Block::File(name, uri.to_owned()));
                }
            }
        }
        if standalone && end > 0 && text[end..].trim_matches(separators).is_empty() {
            Cow::Borrowed("")
        } else if !tags.is_empty() {
            let mut cleaned = String::new();
            let mut offset = 0;
            for tag in tags {
                cleaned.push_str(&text[offset..tag.start]);
                offset = tag.end;
            }
            cleaned.push_str(&text[offset..]);
            Cow::Owned(cleaned)
        } else {
            Cow::Borrowed(text)
        }
    }
}
