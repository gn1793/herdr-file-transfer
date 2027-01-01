use super::*;
use crate::markdown::{cells, plain};
use base64::{engine::general_purpose::STANDARD, Engine};
use std::fs;
use std::os::unix::fs::symlink;
use std::sync::atomic::{AtomicUsize, Ordering};

const CELL: &str = "iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAIAAAA7ljmRAAAAE0lEQVR4nGP4z8AARGDiPwNODgDpPQv1DUjvYgAAAABJRU5ErkJggg==";
const WEBP: &str = "UklGRh4AAABXRUJQVlA4TBIAAAAvA8AAAA+w//Mf8x8VWhDR/wA=";
const JPEG: &str = concat!(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAoHBwgHBgoICAgLCgoLDhgQDg0NDh0VFhEYIx8lJCIfIiEmKzcv",
    "Jik0KSEiMEExNDk7Pj4+JS5ESUM8SDc9Pjv/2wBDAQoLCw4NDhwQEBw7KCIoOzs7Ozs7Ozs7Ozs7Ozs7Ozs7",
    "Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozv/wAARCAAEAAQDASIAAhEBAxEB/8QAFQABAQAAAAAA",
    "AAAAAAAAAAAAAAL/xAAZEAEAAgMAAAAAAAAAAAAAAAAAAgU0grP/xAAUAQEAAAAAAAAAAAAAAAAAAAAG/8QAGxEA",
    "AgEFAAAAAAAAAAAAAAAAAAEDBTI0gbL/2gAMAwEAAhEDEQA/ALqMaWnOAABLewDW8+TXKP/Z"
);

struct Temp(PathBuf);
impl Temp {
    fn make() -> Self {
        static ID: AtomicUsize = AtomicUsize::new(0);
        let path = env::temp_dir().join(format!(
            "hrv-fixture-{}-{}",
            std::process::id(),
            ID.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&path).unwrap();
        Self(path)
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn paths_are_bound_to_the_session() {
    let root = Temp::make();
    let base = root.0.join("workspace");
    fs::create_dir(&base).unwrap();
    let path = base.join("한 글.md");
    fs::write(&path, "# Heading").unwrap();
    for name in [
        "한%20글.md".to_string(),
        format!("file://{}", path.display()),
        format!("sandbox:{}", path.display()),
        format!("file://localhost{}", path.display()),
    ] {
        let mut p = Preview::open(&name, Some(&base)).unwrap();
        assert_eq!(p.title, "한 글.md");
        assert_eq!(p.kind, "markdown");
        assert_eq!(plain(&p.lines(28, 4, 0, 0)[0]), "Heading");
    }
    fs::write(root.0.join("other.md"), "other").unwrap();
    symlink("../other.md", base.join("link.md")).unwrap();
    for name in [
        "../other.md",
        "%2e%2e/other.md",
        "link.md",
        "file://server/other.md",
        "https://example.invalid/other.png",
        "//server/other.md",
        "invalid%00.txt",
    ] {
        assert!(Preview::open(name, Some(&base)).is_err(), "{name}");
    }
    assert!(Preview::open(path.to_str().unwrap(), None).is_err());
    let mut remote = Preview::from_bytes(path.to_str().unwrap(), b"remote data".to_vec()).unwrap();
    assert_eq!(plain(&remote.lines(40, 3, 0, 0)[0]), "remote data");
}

#[cfg(target_os = "macos")]
#[test]
fn clipboard_exception_is_narrow() {
    let root = Temp::make();
    let path = env::temp_dir().join(format!("codex-clipboard-{}.png", std::process::id()));
    let mut output = fs::File::create_new(&path).unwrap();
    std::io::Write::write_all(&mut output, &STANDARD.decode(CELL).unwrap()).unwrap();
    let result = Preview::open(path.to_str().unwrap(), Some(&root.0));
    fs::remove_file(&path).unwrap();
    assert!(result.is_ok());
    let outside = root.0.join("elsewhere.png");
    fs::write(&outside, STANDARD.decode(CELL).unwrap()).unwrap();
    symlink(&outside, &path).unwrap();
    let base = Temp::make();
    let result = Preview::open(path.to_str().unwrap(), Some(&base.0));
    fs::remove_file(&path).unwrap();
    assert!(result.is_err());
}

#[test]
fn image_data_and_bad_types() {
    let mut p = Preview::open(&format!("data:image/png;base64,{CELL}"), None).unwrap();
    assert_eq!(p.kind, "image");
    let (w, h, bytes) = p.render(40, 20, 10, 20, 0, 1., 0., 0.).unwrap();
    assert_eq!((w, h), (40, 15));
    assert!(bytes.starts_with(PNG));
    for uri in [
        "data:image/png;base64,***",
        "data:text/html,blocked",
        "data:image/png,not-a-png",
        "data:image/txt,data",
    ] {
        assert!(Preview::open(uri, None).is_err(), "{uri}");
    }
    for (name, data) in [
        ("test.pptx", "PK"),
        ("test.xlsx", "PK"),
        ("test.docx", "PK"),
        ("a.txt", "a\0b"),
        ("a.png", "%PDF-"),
    ] {
        assert!(Preview::from_bytes(name, data.as_bytes().to_vec()).is_err());
    }
    let mut bounded = Preview::from_bytes("log.txt", b"line\n".repeat(11000)).unwrap();
    assert!(bounded.title.contains("일부"));
    assert_eq!(bounded.lines(12, 2, usize::MAX, 0).len(), 2);
}

#[test]
fn sticky_header_and_horizontal_scroll() {
    for (ext, sep) in [("csv", ","), ("tsv", "\t")] {
        let text = "\u{feff}모델|N\n\"A\nB\"|100\nC|9\nD|92\nE|5\n".replace('|', sep);
        let mut p = Preview::from_bytes(&format!("table.{ext}"), text.into_bytes()).unwrap();
        let first = p.lines(40, 4, 0, 0);
        let last = p.lines(40, 4, 100, 0);
        assert_eq!(p.kind, "csv");
        assert_eq!(p.table_shape(), Some((4, 2)));
        assert!(first[0].contains(crate::theme::MUTED));
        assert!(first.iter().all(|s| !s.contains('│')));
        assert!(plain(&first[2]).contains("A B"));
        assert_eq!(first[..2], last[..2]);
        assert!(plain(last.last().unwrap()).ends_with("  5"));
        assert_eq!(cells(&first[2]), cells(&first[3]));
        assert_eq!(p.max_offset, 2);
        let narrow = p.lines(3, 3, 0, 999);
        assert!(narrow.iter().all(|s| cells(s) <= 3));
        assert!(plain(&narrow[2]).contains("100"));
    }
}

#[test]
fn sanitized_text_and_wide_cells() {
    for ext in ["py", "txt", "md", "csv"] {
        let text = "def f(x):\n  return \"한글!\"\n\x1b]52;c;bad\x07\u{9b}2J\n";
        let mut p =
            Preview::from_bytes(&format!("sample.{ext}"), text.as_bytes().to_vec()).unwrap();
        for width in [1, 2, 3, 12, 45] {
            for left in [0, 2, 100] {
                let rows = p.lines(width, 20, 0, left);
                assert!(
                    rows.iter().all(|s| cells(s) <= width),
                    "{ext} {width} {left}: {rows:?}"
                );
                let rows = rows.join("");
                assert!(!rows.contains("52;c;bad"));
                assert!(!rows.contains('\u{9b}'));
            }
        }
    }
}

#[test]
fn svg_rejects_non_static_resources() {
    for body in [
        r#"<script/>"#,
        r#"<image href="https://example.invalid/"/>"#,
        r#"<use href="file:///etc/passwd"/>"#,
        r#"<rect fill="url(https://example.invalid/)"/>"#,
        r#"<style>@import "bad.css"</style>"#,
        r#"<path onload="message()"/>"#,
        r#"<foreignObject/>"#,
        r#"<rect style="fill:url(&#102;ile:///abc)"/>"#,
    ] {
        let svg = format!("<svg>{body}</svg>");
        assert!(
            Preview::from_bytes("sample.svg", svg.into_bytes()).is_err(),
            "{body}"
        );
    }
    assert!(Preview::from_bytes(
        "sample.svg",
        br#"<!DOCTYPE svg [<!ENTITY e "hi">]><svg>&e;</svg>"#.to_vec()
    )
    .is_err());
    assert!(Preview::from_bytes(
        "sample.svg",
        br##"<svg><rect fill="url(#gradient)"/></svg>"##.to_vec()
    )
    .is_ok());
}

#[test]
fn static_svg() {
    if Command::new("rsvg-convert")
        .arg("--version")
        .output()
        .is_err()
    {
        return;
    }
    let svg=br##"<svg xmlns="http://www.w3.org/2000/svg" width="80" height="30"><rect width="80" height="30" fill="#cc3300"/></svg>"##;
    let mut p = Preview::from_bytes("example.svg", svg.to_vec()).unwrap();
    let (w, h, data) = p.render(45, 8, 15, 30, 0, 1., 0., 0.).unwrap();
    assert!(w <= 45 && h <= 8 && data.starts_with(PNG));
}

fn sample_pdf() -> Vec<u8> {
    let page = |angle| {
        format!("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 200] /Resources << >> /Contents 5 0 R /Rotate {angle} >>")
    };
    let stream = "1 0 0 rg 0 0 200 200 re f 0 0 1 rg 200 0 200 200 re f";
    let objects = [
        "<< /Type /Catalog /Pages 2 0 R >>".into(),
        "<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>".into(),
        page(0),
        page(90),
        format!(
            "<< /Length {} >>\nstream\n{stream}\nendstream",
            stream.len()
        ),
    ];
    let mut data = "%PDF-1.4\n".to_owned();
    let mut table = "xref\n0 6\n0000000000 65535 f \n".to_string();
    for (i, obj) in objects.iter().enumerate() {
        table.push_str(&format!("{:010} 00000 n \n", data.len()));
        data.push_str(&format!("{} 0 obj\n{obj}\nendobj\n", i + 1));
    }
    format!(
        "{data}{table}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n{}\n%%EOF\n",
        data.len()
    )
    .into_bytes()
}

#[test]
fn pdf_pages_zoom_and_pan() {
    if !executable(&root().join("hrv-image")) {
        return;
    }
    let root = Temp::make();
    let path = root.0.join("sample.pdf");
    fs::write(&path, sample_pdf()).unwrap();
    let local = Preview::open("sample.pdf", Some(&root.0)).unwrap();
    fs::remove_file(&path).unwrap();
    let remote = Preview::from_bytes("remote.pdf", sample_pdf()).unwrap();
    for mut p in [local, remote] {
        assert_eq!(p.pages, 2);
        for (page, size) in [(0, (40, 10)), (1, (20, 20))] {
            let (w, h, _) = p.render(40, 20, 10, 20, page, 1., 0., 0.).unwrap();
            assert_eq!((w, h), size);
        }
        let left = p.render(20, 10, 10, 20, 0, 3., -1., 0.).unwrap();
        let right = p.render(20, 10, 10, 20, 0, 3., 1., 0.).unwrap();
        assert_eq!((left.0, left.1), (20, 10));
        assert!(left.2 != right.2);
        assert!(p.render(40, 20, 10, 20, 2, 1., 0., 0.).is_err());
    }
    assert!(Preview::from_bytes("invalid.pdf", b"bad pdf".to_vec()).is_err());
}

#[test]
fn photo_formats() {
    if !executable(&root().join("hrv-image"))
        && Command::new("ffmpeg").arg("-version").output().is_err()
    {
        return;
    }
    for (name, data) in [("photo.webp", WEBP), ("photo.jpg", JPEG)] {
        let mut p = Preview::from_bytes(name, STANDARD.decode(data).unwrap()).unwrap();
        let (_, _, png) = p.render(10, 8, 12, 24, 0, 1., 0., 0.).unwrap();
        assert!(png.starts_with(PNG));
    }
}

#[test]
fn formula_wrapping_and_filters() {
    let wrapped = multiline(r"y=\frac{a+b}{x}+c+d", 2).unwrap();
    assert!(wrapped.contains(r"\frac{a+b}{x}"));
    assert!(wrapped.contains(r"\begin{aligned}"));
    assert!(multiline(r"\begin{matrix}a+b\end{matrix}", 2).is_none());
    assert!(multiline(r"\frac{a+b}{x}", 2).is_none());
    let mut r = Renderer::new();
    assert!(r.formula(r"\require{html}", 40, 20, 17, 34, 1.).is_err());
    assert!(r.worker.is_none());
}

#[test]
fn mathjax_dimensions_and_worker_lifetime() {
    if !root().join("engine.js").is_file() {
        return;
    }
    let mut renderer = Renderer::new();
    for (tex, size) in [
        (r"x=\frac{-b\pm\sqrt{b^2-4ac}}{2a}", (19, 3)),
        (
            r"A=\begin{pmatrix}1 & x_1 & x_1^2 \\ 1 & x_2 & x_2^2 \\ 1 & x_3 & x_3^2\end{pmatrix}",
            (17, 5),
        ),
        (
            r"\int_{-\infty}^{\infty} e^{-x^2}\,dx = \sqrt{\pi}",
            (16, 3),
        ),
        (
            r"\text{평균 오차}=\frac{1}{n}\sum_{i=1}^{n}\left|y_i-\hat{y}_i\right|",
            (24, 4),
        ),
    ] {
        let (w, h, png) = renderer.formula(tex, 80, 16, 17, 34, 1.).unwrap();
        assert_eq!((w, h), size);
        assert!(png.starts_with(PNG));
    }
    // A long expression wraps at top-level operators on small viewports.
    let long = r"\alpha+\beta+\gamma=6+7+8+9+10+11+12+13+14+15+16+17+18+19+20+21+22";
    for (columns, rows, zoom) in [(42, 12, 1.25), (120, 32, 0.75)] {
        let (nc, nr, png) = renderer.formula(long, columns, rows, 17, 34, zoom).unwrap();
        assert!(nc <= columns && nr <= rows);
        assert!(png.starts_with(PNG));
    }
    assert!(renderer.worker.is_some());
    renderer.last = Instant::now() - Duration::from_secs(2);
    renderer.idle();
    assert!(renderer.worker.is_none());
}
