//! Bounded text previews. Only visible code/CSV rows are styled. Markdown
//! reflows once per terminal width and never follows nested attachments.

use super::attachment::Kind;
use crate::markdown::{cells, layout, plain, syntax, Block};
use crate::theme::{BODY, CODE, MUTED, RESET, RULE};
use regex::Regex;
use std::sync::LazyLock;
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;

pub(super) struct Text {
    content: Content,
    widest: usize,
    pub truncated: bool,
}

enum Content {
    Code {
        rows: Vec<String>,
        lang: String,
    },
    Markdown {
        source: String,
        width: usize,
        rows: Vec<String>,
    },
    Csv(Table),
}

fn decode(raw: &[u8]) -> Result<String, String> {
    if raw.starts_with(&[255, 254]) || raw.starts_with(&[254, 255]) {
        let read = if raw[0] == 255 {
            u16::from_le_bytes
        } else {
            u16::from_be_bytes
        };
        let units: Vec<_> = raw[2..]
            .chunks_exact(2)
            .map(|s| read([s[0], s[1]]))
            .collect();
        return Ok(plain(&String::from_utf16_lossy(&units)));
    }
    if raw.contains(&0) {
        return Err("바이너리 파일은 텍스트로 열 수 없습니다".into());
    }
    let text = String::from_utf8_lossy(raw);
    Ok(plain(text.trim_start_matches('\u{feff}')))
}

fn bounded(s: &str, max: usize, truncated: &mut bool) -> String {
    if let Some((cut, _)) = s.char_indices().nth(max) {
        *truncated = true;
        s[..cut].to_owned()
    } else {
        s.to_owned()
    }
}

struct Table {
    rows: Vec<Vec<String>>,
    widths: Vec<usize>,
    numeric: Vec<bool>,
    natural: usize,
}

impl Table {
    fn parse(text: &str, ext: &str, truncated: &mut bool) -> Result<Self, String> {
        static NUMBER: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"^[+−-]?[$₩€£¥]?\d[\d.,]*(?:[eE][+−-]?\d+)?(?: *[%\w/µ°]+)?$").unwrap()
        });
        let mut reader = csv::ReaderBuilder::new()
            .has_headers(false)
            .flexible(true)
            .delimiter(if ext == "tsv" { b'\t' } else { b',' })
            .from_reader(text.as_bytes());
        let (mut widths, mut numeric) = (Vec::new(), Vec::new());
        let mut rows = Vec::new();
        let mut n = 0;
        for row in reader.records() {
            let row = row.map_err(|_| "표 데이터를 읽을 수 없습니다")?;
            n += row.len();
            if rows.len() >= 10_000 || n > 64_000 {
                *truncated = true;
                break;
            }
            *truncated |= row.len() > 256;
            let mut values = Vec::new();
            for (i, field) in row.iter().take(256).enumerate() {
                let value = bounded(field, 512, truncated).replace(['\t', '\n'], " ");
                if i == widths.len() {
                    widths.push(1_usize);
                    numeric.push(true);
                }
                widths[i] = widths[i].max(cells(&value));
                if !rows.is_empty() && !value.is_empty() && !NUMBER.is_match(&value) {
                    numeric[i] = false;
                }
                values.push(value);
            }
            rows.push(values);
        }
        let natural = widths.iter().sum();
        Ok(Self {
            rows,
            widths,
            numeric,
            natural,
        })
    }

    fn gap(&self, width: usize) -> usize {
        let slots = self.widths.len().saturating_sub(1).max(1);
        (width.saturating_sub(self.natural) / slots).clamp(2, 10)
    }

    fn total(&self, width: usize) -> usize {
        self.natural + self.widths.len().saturating_sub(1) * self.gap(width)
    }

    fn row(&self, i: usize, left: usize, width: usize) -> String {
        let style = if i == 0 { MUTED } else { BODY };
        let gap = self.gap(width);
        let separation = " ".repeat(gap);
        let mut row = String::new();
        let mut skip = left;
        let mut used = 0;
        for (j, &size) in self.widths.iter().enumerate() {
            if skip >= size + gap {
                skip -= size + gap;
                continue;
            }
            if !row.is_empty() {
                row.push_str(&separation);
                used += gap;
            }
            row.push_str(style);
            let value = self.rows[i].get(j).map(String::as_str).unwrap_or("");
            let pad = " ".repeat(size.saturating_sub(cells(value)));
            if self.numeric[j] {
                row.push_str(&pad);
            }
            row.push_str(value);
            if !self.numeric[j] {
                row.push_str(&pad);
            }
            used += size;
            if used >= skip + width {
                break;
            }
        }
        crop(&row, skip, width)
    }
}

// Only call this on our own generated SGR after removing untrusted controls.
fn crop(s: &str, left: usize, width: usize) -> String {
    let mut out = String::new();
    let end = left + width;
    let mut x = 0;
    let mut text = s;
    let mut current = "";
    while !text.is_empty() && x < end {
        if text.starts_with("\x1b[") {
            let Some(idx) = text.find('m') else { break };
            current = &text[..=idx];
            text = &text[idx + 1..];
            if x >= left {
                out.push_str(current);
            }
            continue;
        }
        let len = text.find('\x1b').unwrap_or(text.len());
        if len == 0 {
            break;
        }
        let part = &text[..len];
        text = &text[len..];
        for glyph in part.graphemes(true) {
            let next = x + glyph.width();
            if next > left {
                if out.is_empty() {
                    out.push_str(current);
                }
                if x >= left && next <= end {
                    out.push_str(glyph);
                } else {
                    out.push_str(&" ".repeat(end.min(next) - left.max(x)));
                }
            }
            x = next;
            if x >= end {
                break;
            }
        }
    }
    out.push_str(RESET);
    out
}

fn reflow(source: &str, width: usize) -> Vec<String> {
    let mut out = Vec::new();
    for item in layout("preview", source, width) {
        match item {
            Block::Line(line) => out.push(line),
            Block::Image(_) | Block::File(_, _) => {
                out.push(crop(&format!("{MUTED}[이미지]"), 0, width))
            }
            Block::Math(tex) => {
                let mut row = CODE.to_owned();
                let mut used = 0;
                for g in tex.replace('\n', " ").graphemes(true) {
                    let glyph = if g.width() > width { "·" } else { g };
                    if used + glyph.width() > width {
                        row.push_str(RESET);
                        out.push(row);
                        row = CODE.to_owned();
                        used = 0;
                    }
                    row.push_str(glyph);
                    used += glyph.width();
                }
                row.push_str(RESET);
                out.push(row);
            }
        }
    }
    out
}

impl Text {
    pub fn parse(kind: Kind, ext: &str, data: &[u8]) -> Result<Self, String> {
        let mut truncated = data.len() > kind.limit();
        let source = decode(&data[..data.len().min(kind.limit())])?;
        let mut widest = 0;
        let content = if kind == Kind::Csv {
            let table = Table::parse(&source, ext, &mut truncated)?;
            Content::Csv(table)
        } else {
            let limit = if kind == Kind::Markdown { 1024 } else { 4096 };
            let mut rows = Vec::new();
            for line in source.lines() {
                if rows.len() >= 10000 {
                    truncated = true;
                    break;
                }
                let value = bounded(&line.replace('\t', "    "), limit, &mut truncated);
                if kind != Kind::Markdown {
                    widest = widest.max(cells(&value));
                }
                rows.push(value);
            }
            if kind == Kind::Markdown {
                Content::Markdown {
                    source: rows.join("\n"),
                    width: 0,
                    rows: Vec::new(),
                }
            } else {
                Content::Code {
                    rows,
                    lang: ext.into(),
                }
            }
        };
        Ok(Self {
            content,
            widest,
            truncated,
        })
    }

    pub fn table_shape(&self) -> Option<(usize, usize)> {
        match &self.content {
            Content::Csv(table) => Some((table.rows.len().saturating_sub(1), table.widths.len())),
            _ => None,
        }
    }

    pub fn lines(
        &mut self,
        width: usize,
        height: usize,
        offset: usize,
        horizontal: usize,
    ) -> (Vec<String>, usize, usize) {
        if width == 0 || height == 0 {
            return (Vec::new(), 0, 0);
        }
        let (width, height) = (width.min(2048), height.min(1024));
        let widest = match &self.content {
            Content::Csv(table) => table.total(width),
            _ => self.widest,
        };
        let right = widest.saturating_sub(width);
        let left = horizontal.min(right);
        let mut out = Vec::new();
        let (count, header) = match &mut self.content {
            Content::Csv(table) if !table.rows.is_empty() => {
                out.push(table.row(0, left, width));
                if height >= 3 {
                    out.push(format!("{RULE}{}{RESET}", "─".repeat(widest.min(width))));
                }
                (table.rows.len(), 1)
            }
            Content::Csv(_) => (0, 0),
            Content::Markdown {
                source,
                width: last,
                rows,
            } => {
                if width != *last {
                    *rows = reflow(source, width);
                    *last = width;
                }
                (rows.len(), 0)
            }
            Content::Code { rows, .. } => (rows.len(), 0),
        };
        let available = height - out.len();
        let bottom = count.saturating_sub(header + available);
        let first = header + offset.min(bottom);
        for i in first..count.min(first + available) {
            out.push(match &self.content {
                Content::Code { rows, lang } => crop(&syntax(&rows[i], lang), left, width),
                Content::Csv(table) => table.row(i, left, width),
                Content::Markdown { rows, .. } => rows[i].clone(),
            });
        }
        (out, bottom, right)
    }
}
