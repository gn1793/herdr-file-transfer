//! Validate one selected attachment, including the boundary between local and
//! remote files. Remote callers pass bytes, never a path to be resolved here.

use base64::{engine::general_purpose::STANDARD, Engine};
use regex::Regex;
use std::ffi::CString;
use std::fs::File;
use std::io::{self, Read};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::ffi::OsStrExt;
use std::path::{Component, Path, PathBuf};
use std::sync::LazyLock;

const UNKNOWN: &str = "지원하지 않는 파일 형식";
const TOO_BIG: &str = "첨부 용량 초과";
const BAD_PATH: &str = "파일 경로 확인 불가";
const BAD_SVG: &str = "외부 참조가 있거나 지원하지 않는 SVG입니다";
pub(super) const MAX_IMAGE: usize = 12 << 20;
const MAX_PDF: usize = 32 << 20;
const TEXT: usize = 512 << 10;

pub(super) enum Data {
    File(File),
    Bytes(Vec<u8>),
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Kind {
    Pdf,
    Image,
    Svg,
    Text,
    Markdown,
    Csv,
}

impl Kind {
    pub(super) fn name(self) -> &'static str {
        match self {
            Self::Pdf => "pdf",
            Self::Image | Self::Svg => "image",
            Self::Text => "text",
            Self::Markdown => "markdown",
            Self::Csv => "csv",
        }
    }

    pub(super) fn limit(self) -> usize {
        match self {
            Self::Pdf => MAX_PDF,
            Self::Image => MAX_IMAGE,
            Self::Svg => 2 << 20,
            Self::Markdown => 65536,
            Self::Csv | Self::Text => TEXT,
        }
    }
}

pub(super) fn type_of(name: &str) -> Result<(Kind, String), String> {
    let mut ext = Path::new(name)
        .extension()
        .and_then(|x| x.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if ext.is_empty()
        && matches!(
            name.to_ascii_lowercase().as_str(),
            "makefile" | "dockerfile" | "readme" | "license"
        )
    {
        ext = "txt".to_owned();
    }
    let kind = match ext.as_str() {
        "pdf" => Kind::Pdf,
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "tif" | "tiff" | "heic" | "heif"
        | "avif" => Kind::Image,
        "svg" => Kind::Svg,
        "md" | "markdown" | "mdx" => Kind::Markdown,
        "csv" | "tsv" => Kind::Csv,
        "txt" | "text" | "log" | "py" | "pyw" | "pyx" | "ipynb" | "js" | "jsx" | "mjs" | "cjs"
        | "ts" | "tsx" | "json" | "jsonl" | "ndjson" | "yaml" | "yml" | "toml" | "css" | "scss"
        | "html" | "htm" | "xml" | "sql" | "sh" | "bash" | "zsh" | "fish" | "ps1" | "c" | "cc"
        | "cpp" | "cxx" | "h" | "hpp" | "m" | "mm" | "swift" | "java" | "kt" | "kts" | "go"
        | "rs" | "rb" | "pl" | "php" | "r" | "lua" | "jl" | "scala" | "tex" | "rst" | "ini"
        | "cfg" | "conf" | "diff" | "patch" | "gradle" | "vue" | "svelte" | "dockerfile"
        | "makefile" => Kind::Text,
        _ => return Err(UNKNOWN.into()),
    };
    Ok((kind, ext))
}

fn decode(value: &str) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(value.len());
    let mut input = value.bytes();
    while let Some(ch) = input.next() {
        if ch == b'%' {
            let mut hex = || {
                input
                    .next()
                    .and_then(|h| (h as char).to_digit(16))
                    .ok_or(BAD_PATH)
            };
            out.push((hex()? * 16 + hex()?) as u8);
        } else {
            out.push(ch);
        }
    }
    Ok(out)
}

pub(super) fn inline(data: &str) -> Result<(String, Data), String> {
    let (head, body) = data
        .split_once(',')
        .filter(|(head, _)| head.len() < 128)
        .ok_or(UNKNOWN)?;
    let head = head.to_ascii_lowercase();
    let mime = head.split(';').next().unwrap_or("");
    let ext = match mime {
        "image/svg+xml" => "svg",
        "application/pdf" => "pdf",
        "text/csv" => "csv",
        "text/tab-separated-values" => "tsv",
        "text/plain" => "txt",
        "text/markdown" => "md",
        "application/json" => "json",
        _ => mime.strip_prefix("image/").ok_or(UNKNOWN)?,
    };
    if !ext.bytes().all(|ch| ch.is_ascii_alphanumeric()) {
        return Err(UNKNOWN.into());
    }
    let name = format!("attachment.{ext}");
    let kind = type_of(&name)?.0;
    if mime.starts_with("image/") && !matches!(kind, Kind::Image | Kind::Svg) {
        return Err(UNKNOWN.into());
    }
    let limit = kind.limit();
    let bytes = if head.ends_with(";base64") {
        if body.len() > 4 * limit.div_ceil(3) {
            return Err(TOO_BIG.into());
        }
        STANDARD.decode(body).map_err(|_| UNKNOWN)?
    } else {
        if body.len() > 3 * limit {
            return Err(TOO_BIG.into());
        }
        decode(body)?
    };
    if bytes.len() > limit {
        return Err(TOO_BIG.into());
    }
    Ok((name, Data::Bytes(bytes)))
}

fn local_path(reference: &str) -> Result<PathBuf, String> {
    static SCHEME: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[A-Za-z][A-Za-z0-9+.-]*:").unwrap());
    if reference.len() > 8192 {
        return Err(BAD_PATH.into());
    }
    let mut value = reference;
    if let Some(scheme) = SCHEME.find(value) {
        let file = scheme.as_str().eq_ignore_ascii_case("file:");
        if !file && !scheme.as_str().eq_ignore_ascii_case("sandbox:") {
            return Err("외부 주소는 열 수 없습니다".into());
        }
        value = value[scheme.end()..].split(['?', '#']).next().unwrap_or("");
        if let Some(rest) = value.strip_prefix("//") {
            let end = rest.find('/').ok_or(BAD_PATH)?;
            if end > 0 && !(file && rest[..end].eq_ignore_ascii_case("localhost")) {
                return Err(BAD_PATH.into());
            }
            value = &rest[end..];
        }
    }
    let value = String::from_utf8(decode(value)?).map_err(|_| BAD_PATH)?;
    if value.is_empty()
        || value.starts_with("//")
        || value.chars().any(|c| {
            c.is_control() || matches!(c,'\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
    {
        return Err(BAD_PATH.into());
    }
    if let Some(path) = value.strip_prefix("~/") {
        return Ok(PathBuf::from(std::env::var_os("HOME").ok_or(BAD_PATH)?).join(path));
    }
    Ok(PathBuf::from(value))
}

// Walk again with openat after canonicalization. A concurrent symlink swap
// cannot retarget the read outside the validated directory tree.
fn open_regular(path: &Path) -> io::Result<File> {
    let mut fd = File::open("/")?;
    let mut parts = path.components().peekable();
    while let Some(part) = parts.next() {
        let Component::Normal(name) = part else {
            continue;
        };
        let name = CString::new(name.as_bytes())?;
        let flags = libc::O_RDONLY
            | libc::O_CLOEXEC
            | libc::O_NOFOLLOW
            | if parts.peek().is_some() {
                libc::O_DIRECTORY
            } else {
                libc::O_NONBLOCK
            };
        // SAFETY: fd is a live directory and name is a NUL-terminated single component.
        let next = unsafe { libc::openat(fd.as_raw_fd(), name.as_ptr(), flags) };
        if next < 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: the successful openat returned a fresh, owned file descriptor.
        fd = unsafe { File::from_raw_fd(next) };
    }
    if !fd.metadata()?.is_file() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    Ok(fd)
}

#[cfg(target_os = "macos")]
fn clipboard_path(path: &Path, resolved: &Path) -> bool {
    static CLIP: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^codex-clipboard-[a-z0-9_-]+\.(png|jpe?g|webp|gif|heic)$").unwrap()
    });
    path.file_name() == resolved.file_name()
        && !path.is_symlink()
        && path
            .file_name()
            .and_then(|s| s.to_str())
            .is_some_and(|s| CLIP.is_match(s))
        && [PathBuf::from("/tmp"), std::env::temp_dir()]
            .iter()
            .any(|dir| dir.canonicalize().ok().as_deref() == resolved.parent())
}

pub(super) fn local(reference: &str, cwd: Option<&Path>) -> Result<(String, Data), String> {
    let base = cwd
        .filter(|p| p.is_absolute())
        .and_then(|p| p.canonicalize().ok())
        .ok_or("작업 폴더를 확인할 수 없습니다")?;
    let path = base.join(local_path(reference)?);
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or(BAD_PATH)?
        .to_owned();
    let kind = type_of(&name)?.0;
    let resolved = path.canonicalize().map_err(|_| BAD_PATH)?;
    let trusted = base != Path::new("/") && resolved.starts_with(&base);
    if !trusted {
        #[cfg(target_os = "macos")]
        if !clipboard_path(&path, &resolved) {
            return Err("작업 폴더 밖의 파일입니다".into());
        }
        #[cfg(not(target_os = "macos"))]
        return Err("작업 폴더 밖의 파일입니다".into());
    }
    let file = open_regular(&resolved).map_err(|_| BAD_PATH)?;
    let metadata = file.metadata().map_err(|_| BAD_PATH)?;
    #[cfg(target_os = "macos")]
    if !trusted {
        use std::os::unix::fs::MetadataExt;
        // SAFETY: getuid takes no parameters. Check the descriptor after opening.
        if metadata.nlink() != 1 || metadata.uid() != unsafe { libc::getuid() } {
            return Err("작업 폴더 밖의 파일입니다".into());
        }
    }
    let size = metadata.len();
    if kind == Kind::Pdf {
        if size > 128 << 20 {
            return Err(TOO_BIG.into());
        }
        return Ok((name, Data::File(file)));
    }
    let mut data = Vec::with_capacity((size as usize).min(kind.limit() + 1));
    file.take((kind.limit() + 1) as u64)
        .read_to_end(&mut data)
        .map_err(|_| BAD_PATH)?;
    Ok((name, Data::Bytes(data)))
}

pub(super) fn safe_svg(data: &[u8]) -> Result<(), String> {
    static LOCAL: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"(?i)url\(\s*['"]?#[\w.-]+['"]?\s*\)"#).unwrap());
    static UNSAFE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)@|\\|/\*|url\s*\(|<!DOCTYPE|<!ENTITY|<\?xml-stylesheet").unwrap()
    });
    let source = std::str::from_utf8(data)
        .map_err(|_| BAD_SVG)?
        .trim_start_matches('\u{feff}');
    if source.len() > (2 << 20)
        || source.contains('\0')
        || source.contains("<!DOCTYPE")
        || source.contains("<!ENTITY")
    {
        return Err(BAD_SVG.into());
    }
    // Keep the native XML parser and this preflight on the same UTF-8 input.
    if source.starts_with("<?xml") {
        let header = source
            .split_once("?>")
            .ok_or(BAD_SVG)?
            .0
            .to_ascii_lowercase();
        if header.contains("encoding") && !header.contains("utf-8") {
            return Err(BAD_SVG.into());
        }
    }
    let options = roxmltree::ParsingOptions {
        allow_dtd: false,
        nodes_limit: 20000,
        ..Default::default()
    };
    let doc = roxmltree::Document::parse_with_options(source, options).map_err(|_| BAD_SVG)?;
    if doc.root_element().tag_name().name() != "svg" {
        return Err(BAD_SVG.into());
    }
    let unsafe_css = |s: &str| UNSAFE.is_match(&LOCAL.replace_all(s, ""));
    for node in doc.descendants() {
        if node.is_pi() {
            return Err(BAD_SVG.into());
        }
        if !node.is_element() {
            continue;
        }
        match node.tag_name().name().to_ascii_lowercase().as_str() {
            "image" | "feimage" | "script" | "foreignobject" | "include" => {
                return Err(BAD_SVG.into())
            }
            "style" => {
                let css = node
                    .descendants()
                    .filter(|n| n.is_text())
                    .filter_map(|n| n.text())
                    .collect::<String>();
                if unsafe_css(&css) {
                    return Err(BAD_SVG.into());
                }
            }
            _ => (),
        }
        for a in node.attributes() {
            let key = a.name().to_ascii_lowercase();
            let value = a.value();
            if key.starts_with("on")
                || matches!(key.as_str(), "base" | "src")
                || (key == "href"
                    && !value.strip_prefix('#').is_some_and(|s| {
                        !s.is_empty() && s.chars().all(|c| c.is_alphanumeric() || "_.-".contains(c))
                    }))
                || unsafe_css(value)
            {
                return Err(BAD_SVG.into());
            }
        }
    }
    Ok(())
}
