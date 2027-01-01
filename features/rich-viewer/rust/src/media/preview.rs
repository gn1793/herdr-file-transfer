//! A selected local file, embedded URI or remote byte snapshot. Keep a seekable
//! handle to local PDFs, letting CoreGraphics read one page at a time.

use super::attachment::{self, Data, Kind, MAX_IMAGE};
use super::process::{run, Input};
use super::text::Text;
use super::{dimensions, executable, png_size, root, Graphic, PIXELS, PNG, SIZE};
use crate::markdown::plain;
use std::path::{Path, PathBuf};
use std::process::Command;

const PDF_REQUIRED: &str = "PDF 미리보기에는 macOS용 hrv-image가 필요합니다";
const PAGE: &str = "표시할 페이지가 없습니다";

enum Content {
    Text(Text),
    Picture(Data),
}

pub struct Preview {
    pub title: String,
    pub kind: String,
    pub pages: usize,
    pub fit_width: bool,
    pub max_offset: usize,
    pub max_horizontal: usize,
    content: Content,
    helper: Option<PathBuf>,
    svg: bool,
}

fn raster(data: &[u8]) -> bool {
    [
        PNG,
        b"\xff\xd8\xff",
        b"GIF87a",
        b"GIF89a",
        b"BM",
        b"II*\0",
        b"MM\0*",
    ]
    .iter()
    .any(|s| data.starts_with(s))
        || (data.starts_with(b"RIFF") && data.get(8..12) == Some(b"WEBP"))
        || (data.get(4..8) == Some(b"ftyp")
            && matches!(
                data.get(8..12),
                Some(b"heic" | b"heix" | b"mif1" | b"avif" | b"heif")
            ))
}

fn bound(w: f64, h: f64) -> (usize, usize) {
    let scale = 1_f64.min(4096. / w.max(h)).min((PIXELS / (w * h)).sqrt());
    ((w * scale).max(1.) as usize, (h * scale).max(1.) as usize)
}

impl Data {
    fn input(&self) -> Input<'_> {
        match self {
            Self::File(f) => Input::File(f),
            Self::Bytes(b) => Input::Bytes(b),
        }
    }
}

impl Preview {
    pub fn open(reference: &str, cwd: Option<&Path>) -> Result<Self, String> {
        let (name, data) = if reference
            .get(..5)
            .is_some_and(|s| s.eq_ignore_ascii_case("data:"))
        {
            attachment::inline(&reference[5..])?
        } else {
            attachment::local(reference, cwd)?
        };
        Self::new(&name, data)
    }

    pub fn from_bytes(name: &str, data: Vec<u8>) -> Result<Self, String> {
        let name = Path::new(name)
            .file_name()
            .and_then(|v| v.to_str())
            .ok_or("첨부 파일 이름 오류")?;
        Self::new(name, Data::Bytes(data))
    }

    fn new(name: &str, data: Data) -> Result<Self, String> {
        let (kind, ext) = attachment::type_of(name)?;
        let mut title = plain(name)
            .replace(['\t', '\n'], " ")
            .chars()
            .take(240)
            .collect::<String>();
        let mut pages = 1;
        let mut helper = None;
        let content = if matches!(kind, Kind::Pdf | Kind::Image | Kind::Svg) {
            let path = root().join("hrv-image");
            if executable(&path) {
                helper = Some(path);
            }
            if let Data::Bytes(bytes) = &data {
                if bytes.len() > kind.limit() {
                    return Err("첨부 용량 초과".into());
                }
                if kind == Kind::Svg {
                    attachment::safe_svg(bytes)?;
                }
                if kind == Kind::Image && !raster(bytes) {
                    return Err("이미지 형식 확인 불가".into());
                }
            }
            if kind == Kind::Pdf {
                let path = helper.as_ref().ok_or(PDF_REQUIRED)?;
                let raw = run(Command::new(path).arg("pdf-count"), data.input(), 32)?;
                pages = std::str::from_utf8(&raw)
                    .ok()
                    .and_then(|s| s.trim().parse().ok())
                    .filter(|&n| n > 0)
                    .ok_or(PAGE)?;
            }
            Content::Picture(data)
        } else {
            let Data::Bytes(bytes) = data else {
                return Err("텍스트 읽기 오류".into());
            };
            let text = Text::parse(kind, &ext, &bytes)?;
            if text.truncated {
                title.push_str(" · 일부 표시");
            }
            Content::Text(text)
        };
        Ok(Self {
            title,
            kind: kind.name().to_string(),
            pages,
            fit_width: false,
            max_offset: 0,
            max_horizontal: 0,
            content,
            helper,
            svg: kind == Kind::Svg,
        })
    }

    /// Body row count (without the pinned header), followed by column count.
    pub fn table_shape(&self) -> Option<(usize, usize)> {
        match &self.content {
            Content::Text(t) => t.table_shape(),
            _ => None,
        }
    }

    pub fn lines(
        &mut self,
        width: usize,
        height: usize,
        offset: usize,
        horizontal: usize,
    ) -> Vec<String> {
        if let Content::Text(text) = &mut self.content {
            let (rows, down, right) = text.lines(width, height, offset, horizontal);
            self.max_offset = down;
            self.max_horizontal = right;
            rows
        } else {
            Vec::new()
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn render(
        &mut self,
        cols: usize,
        rows: usize,
        cw: usize,
        ch: usize,
        page: usize,
        zoom: f64,
        pan_x: f64,
        pan_y: f64,
    ) -> Result<Graphic, String> {
        let Content::Picture(data) = &self.content else {
            return Err(PAGE.into());
        };
        if page >= self.pages {
            return Err(PAGE.into());
        }
        if !(zoom.is_finite() && pan_x.is_finite() && pan_y.is_finite()) {
            return Err(SIZE.into());
        }
        let (full_w, full_h) = dimensions(cols, rows, cw, ch)?;
        let (w, h) = bound(full_w, full_h);
        let zoom = zoom.clamp(0.1, 16.);
        let (x, y) = (pan_x.clamp(-1., 1.), pan_y.clamp(-1., 1.));
        let svg;
        let input = if self.svg {
            let (sw, sh) = bound(w as f64 * zoom.max(1.), h as f64 * zoom.max(1.));
            svg = run(
                Command::new("rsvg-convert").args([
                    "-a",
                    "-w",
                    &sw.to_string(),
                    "-h",
                    &sh.to_string(),
                ]),
                data.input(),
                32 << 20,
            )?;
            png_size(&svg)?;
            Input::Bytes(&svg)
        } else {
            data.input()
        };
        let (png, unscaled) = if let Some(path) = self
            .helper
            .as_ref()
            .filter(|_| !self.svg || !matches!(input,Input::Bytes(b) if b.len() > MAX_IMAGE))
        {
            let mut cmd = Command::new(path);
            cmd.arg(if self.fit_width && self.kind == "pdf" {
                "pdf-width"
            } else {
                &self.kind
            })
            .arg((page + 1).to_string())
            .arg(w.to_string())
            .arg(h.to_string())
            .arg(zoom.to_string())
            .arg(x.to_string())
            .arg(y.to_string());
            (run(&mut cmd, input, 32 << 20)?, false)
        } else if let Input::Bytes(b) = input {
            fallback(b, w, h, zoom, x, y)?
        } else {
            return Err(PDF_REQUIRED.into());
        };
        let (iw, ih) = png_size(&png)?;
        let fit = (full_w / iw).min(full_h / ih);
        let scale = if unscaled {
            fit * zoom.min(1.)
        } else {
            fit.min((full_w / w as f64).max(full_h / h as f64))
        };
        let nc = ((iw * scale / cw as f64).round_ties_even() as usize).clamp(1, cols);
        let nr = ((ih * scale / ch as f64).round_ties_even() as usize).clamp(1, rows);
        Ok((nc, nr, png))
    }
}

// Without the native helper, display ordinary PNGs directly. For other
// raster formats or a zoomed crop, use one frame over pipes. Restrict FFmpeg
// to the image demuxer and the pipe protocol; never pass a file name or URL.
fn fallback(
    b: &[u8],
    w: usize,
    h: usize,
    zoom: f64,
    x: f64,
    y: f64,
) -> Result<(Vec<u8>, bool), String> {
    let png = b.starts_with(PNG);
    if png && zoom <= 1.0 {
        return Ok((b.to_vec(), true));
    }
    let fit = format!("min({w}/iw,{h}/ih)*{zoom}");
    let filter=format!(
        "crop=w='min(iw,{w}/({fit}))':h='min(ih,{h}/({fit}))':x='(iw-ow)*{}':y='(ih-oh)*{}':exact=1,scale={}:{}:force_original_aspect_ratio=decrease:flags=lanczos",
        (1.+x)/2.,(1.+y)/2.,((w as f64*zoom.min(1.)).round() as usize).max(1),
        ((h as f64*zoom.min(1.)).round() as usize).max(1));
    let mut cmd = Command::new("ffmpeg");
    cmd.args([
        "-nostdin",
        "-loglevel",
        "error",
        "-protocol_whitelist",
        "pipe",
        "-max_alloc",
        "128000000",
        "-threads",
        "1",
        "-f",
        "image2pipe",
        "-i",
        "pipe:0",
        "-frames:v",
        "1",
        "-filter_threads",
        "1",
        "-vf",
        &filter,
        "-threads",
        "1",
        "-c:v",
        "png",
        "-f",
        "image2pipe",
        "pipe:1",
    ]);
    match run(&mut cmd, Input::Bytes(b), 32 << 20) {
        Ok(output) => Ok((output, false)),
        Err(_) if png => Ok((b.to_vec(), true)),
        Err(msg) => Err(msg),
    }
}
