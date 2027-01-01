//! Viewport-sized graphics. A formula worker lives only while it is used.
//! No document conversion, image cache, browser, or transcript on disk.

mod attachment;
mod preview;
mod process;
#[cfg(test)]
mod tests;
mod text;

pub use preview::Preview;
use process::{run, Input, Pipe};
use regex::Regex;
use std::env;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{LazyLock, OnceLock};
use std::time::{Duration, Instant};

pub type Graphic = (usize, usize, Vec<u8>);
const PNG: &[u8] = b"\x89PNG\r\n\x1a\n";
const PIXELS: f64 = 6_000_000.0;
const SIZE: &str = "표시 크기 확인 불가";
const INVALID: &str = "수식 문법 확인";

fn root() -> &'static Path {
    static ROOT: OnceLock<PathBuf> = OnceLock::new();
    ROOT.get_or_init(|| {
        env::var_os("HRV_ROOT")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .or_else(|| env::current_exe().ok()?.parent().map(Path::to_path_buf))
            .unwrap_or_else(|| PathBuf::from("/nonexistent"))
    })
}

fn executable(path: &Path) -> bool {
    path.metadata()
        .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

fn dimensions(cols: usize, rows: usize, cw: usize, ch: usize) -> Result<(f64, f64), String> {
    if [cols, rows, cw, ch].contains(&0) {
        return Err(SIZE.into());
    }
    Ok((
        cols.checked_mul(cw).ok_or(SIZE)? as f64,
        rows.checked_mul(ch).ok_or(SIZE)? as f64,
    ))
}

fn png_size(data: &[u8]) -> Result<(f64, f64), String> {
    if data.len() < 24 || !data.starts_with(PNG) || &data[12..16] != b"IHDR" {
        return Err("PNG 변환 오류".into());
    }
    let w = u32::from_be_bytes(data[16..20].try_into().unwrap()) as f64;
    let h = u32::from_be_bytes(data[20..24].try_into().unwrap()) as f64;
    if w * h == 0. || w * h > 16_000_000. || w.max(h) > 32768. {
        return Err(SIZE.into());
    }
    Ok((w, h))
}

struct Worker {
    pipe: Pipe,
    native: bool,
}

impl Worker {
    fn start() -> Result<Self, String> {
        let directory = env::var_os("HRV_MATHJAX")
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| root().join("node_modules/mathjax/es5"));
        if !directory.is_absolute() {
            return Err("HRV_MATHJAX 절대 경로 확인".into());
        }
        let native_path = root().join("hrv-render");
        let native = executable(&native_path);
        let mut command = if native {
            Command::new(native_path)
        } else {
            let mut node = Command::new("node");
            node.arg(root().join("node-worker.cjs"));
            node
        };
        command.arg(root().join("engine.js")).current_dir(root());
        for module in [
            "startup",
            "core",
            "adaptors/liteDOM",
            "input/tex-base",
            "input/tex/extensions/ams",
            "input/tex/extensions/boldsymbol",
            "input/tex/extensions/braket",
            "input/tex/extensions/enclose",
            "input/tex/extensions/cancel",
            "input/tex/extensions/newcommand",
            "input/tex/extensions/mathtools",
            "output/svg",
            "output/svg/fonts/tex",
        ] {
            let path = directory.join(format!("{module}.js"));
            if !path.is_file() {
                return Err("MathJax 3.2.2 필요 · Viewer 설치 또는 HRV_MATHJAX 경로 확인".into());
            }
            command.arg(path);
        }
        let pipe =
            Pipe::spawn(&mut command, None).map_err(|_| "수식 렌더러를 시작할 수 없습니다")?;
        Ok(Self { pipe, native })
    }

    fn ask(&mut self, tex: &str) -> Result<String, String> {
        let mut line = serde_json::to_vec(tex.trim()).map_err(|_| INVALID)?;
        line.push(b'\n');
        self.pipe
            .send(&line)
            .and_then(|_| self.pipe.line(4 << 20))
            .map_err(|_| "수식 렌더러 응답 오류".into())
    }

    fn raster(&mut self, svg: &[u8]) -> Result<Vec<u8>, String> {
        if self.native {
            let len = self
                .pipe
                .send(svg)
                .and_then(|_| self.pipe.line(16))
                .map_err(|_| INVALID)?
                .parse::<usize>()
                .map_err(|_| INVALID)?;
            if len > 24 << 20 {
                return Err(SIZE.into());
            }
            if len > 0 {
                return self.pipe.bytes(len).map_err(|_| INVALID.to_owned());
            }
        }
        run(
            &mut Command::new("rsvg-convert"),
            Input::Bytes(svg),
            24 << 20,
        )
    }
}

pub struct Renderer {
    worker: Option<Worker>,
    last: Instant,
}

impl Renderer {
    pub fn new() -> Self {
        Self {
            worker: None,
            last: Instant::now(),
        }
    }

    pub fn idle(&mut self) {
        if self.worker.is_some() && self.last.elapsed() >= Duration::from_millis(1250) {
            self.worker.take();
        }
    }

    pub fn formula(
        &mut self,
        tex: &str,
        cols: usize,
        rows: usize,
        cw: usize,
        ch: usize,
        zoom: f64,
    ) -> Result<Graphic, String> {
        static BLOCKED: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"\\(?:require|href|style|class|cssId|includegraphics|url|def|newcommand)\b")
                .unwrap()
        });
        if tex.len() > 48000 || tex.chars().count() > 12000 || BLOCKED.is_match(tex) {
            return Err("지원하지 않는 수식".into());
        }
        let (width, height) = dimensions(cols, rows, cw, ch)?;
        if !zoom.is_finite() || zoom <= 0.0 {
            return Err(SIZE.into());
        }
        if self.worker.is_none() {
            self.worker = Some(Worker::start()?);
        }
        let worker = self.worker.as_mut().unwrap();
        let output = (|| {
            let mut svg = worker.ask(tex)?;
            let mut rect = viewbox(&svg)?;
            let desired = 0.96 * ch as f64 * zoom / 1000.;
            let demand = (rect[2] + 200.) * desired / width;
            if demand > 1.32 && rows >= 5 {
                if let Some(wrapped) = multiline(tex, demand.ceil() as usize) {
                    let alternative = worker.ask(&wrapped)?;
                    if let Ok(other) = viewbox(&alternative) {
                        let fit = |r: [f64; 4]| (width / (r[2] + 200.)).min(height / (r[3] + 200.));
                        if fit(other) > fit(rect) {
                            svg = alternative;
                            rect = other;
                        }
                    }
                }
            }
            // Center the SVG in a whole number of cells. Increase the canvas, not
            // the glyphs, for rounding and extra Korean font bearings.
            let [x, y, w, h] = rect;
            let pad = if svg.contains("<text") { 165. } else { 100. };
            let scale = desired
                .min(width / (w + 2. * pad))
                .min(height / (h + 2. * pad));
            if scale <= 0. || !scale.is_finite() {
                return Err(SIZE.to_owned());
            }
            let nc = (((w + 2. * pad) * scale / cw as f64).ceil() as usize).clamp(1, cols);
            let nr = (((h + 2. * pad) * scale / ch as f64).ceil() as usize).clamp(1, rows);
            let (wp, hp) = ((nc * cw) as f64, (nr * ch) as f64);
            if wp * hp > PIXELS {
                return Err(SIZE.to_owned());
            }
            let factor = 1.5_f64.min((PIXELS / (wp * hp)).sqrt());
            let (sw, sh) = (
                (wp * factor).round_ties_even(),
                (hp * factor).round_ties_even(),
            );
            let (vw, vh) = (wp / scale, hp / scale);
            let (x, y) = (x - (vw - w) / 2., y - (vh - h) / 2.);
            let tail = svg.split_once('>').ok_or(INVALID)?.1.replace(
                "font-family=\"serif\"",
                "font-family=\"Apple SD Gothic Neo, Noto Sans CJK KR, sans-serif\"",
            );
            let image = format!("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"{sw}\" height=\"{sh}\" viewBox=\"{x} {y} {vw} {vh}\">{tail}\n");
            let png = worker.raster(image.as_bytes())?;
            png_size(&png)?;
            Ok((nc, nr, png))
        })();
        self.last = Instant::now();
        if output.is_err() {
            self.worker.take();
        }
        output
    }
}

fn viewbox(svg: &str) -> Result<[f64; 4], String> {
    if !svg.starts_with("<svg ") || !svg.ends_with("</svg>") {
        return Err(INVALID.into());
    }
    let content = svg
        .split_once("viewBox=\"")
        .and_then(|(_, s)| s.split_once('"'))
        .ok_or(INVALID)?
        .0;
    let mut numbers = content.split_ascii_whitespace();
    let mut out = [0_f64; 4];
    for dst in &mut out {
        *dst = numbers
            .next()
            .ok_or(INVALID)?
            .parse()
            .map_err(|_| INVALID)?;
        if !dst.is_finite() {
            return Err(INVALID.into());
        }
    }
    if numbers.next().is_some() || out[2] < 0. || out[3] < 0. {
        return Err(INVALID.into());
    }
    Ok(out)
}

// Reflow only ungrouped operators. The user's TeX is never modified for copy.
fn multiline(tex: &str, desired: usize) -> Option<String> {
    static TOKENS: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\\(?:[a-zA-Z]+|.)|[{}()\[\]+=-]").unwrap());
    if [
        r"\begin", r"\end", r"\\", r"\left", r"\right", "&", "%", "#",
    ]
    .iter()
    .any(|s| tex.contains(s))
    {
        return None;
    }
    let mut depth = 0_i32;
    let mut cuts = Vec::new();
    for token in TOKENS.find_iter(tex) {
        match token.as_str() {
            "{" | "(" | "[" => depth += 1,
            "}" | ")" | "]" => {
                depth -= 1;
                if depth < 0 {
                    return None;
                }
            }
            "+" | "-" | "=" | r"\pm" | r"\leq" | r"\geq" | r"\approx" | r"\equiv" if depth == 0 => {
                if tex[..token.start()]
                    .trim_end()
                    .chars()
                    .next_back()
                    .is_some_and(|c| !"^_+=-,\\eE".contains(c))
                {
                    cuts.push(token.start());
                }
            }
            _ => (),
        }
    }
    let n = desired.min(cuts.len() + 1).min(10);
    if n < 2 || depth != 0 {
        return None;
    }
    let mut last = 0;
    let mut parts = Vec::new();
    for i in 1..n {
        let Some(at) = cuts
            .iter()
            .copied()
            .filter(|&k| k > last)
            .min_by_key(|k| (k * n).abs_diff(tex.len() * i))
        else {
            break;
        };
        parts.push(tex[last..at].trim());
        last = at;
    }
    parts.push(tex[last..].trim());
    if parts.iter().any(|s| s.is_empty()) {
        return None;
    }
    Some(format!(
        r"\begin{{aligned}}&{}\end{{aligned}}",
        parts.join(r"\\[4pt]&{}")
    ))
}
