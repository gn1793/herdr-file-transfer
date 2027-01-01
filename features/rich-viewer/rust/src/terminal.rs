//! Own terminal state only for the popup. Frames contain native text and visible Kitty placements.
use base64::{engine::general_purpose::STANDARD, Engine};
use hrv::{
    markdown::{cells, plain},
    media::Graphic,
    theme::*,
};
use std::{
    collections::{BTreeMap, HashMap},
    fmt::Write as _,
    io::{self, Read, Write},
    rc::Rc,
    sync::atomic::{AtomicBool, AtomicU32, Ordering},
};
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;
pub static STOP: AtomicBool = AtomicBool::new(false);
extern "C" fn stop(_: i32) {
    STOP.store(true, Ordering::Relaxed);
}
pub fn write(s: &str) -> io::Result<()> {
    let mut out = io::stdout().lock();
    out.write_all(s.as_bytes())?;
    out.flush()
}
const START: &str = "\x1b[?2026h";
const END: &str = "\x1b[?2026l";
const ENTER: &str = "\x1b[?1049h\x1b[?25l\x1b[?7l\x1b[?1000h\x1b[?1006h";
const EXIT: &str = "\x1b[?1006l\x1b[?1000l\x1b[?7h\x1b[?25h\x1b[?1049l";
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Size {
    pub w: usize,
    pub h: usize,
    pub cw: usize,
    pub ch: usize,
}
impl Size {
    pub fn read() -> Self {
        let mut s: libc::winsize = unsafe { std::mem::zeroed() };
        unsafe {
            libc::ioctl(1, libc::TIOCGWINSZ, &mut s);
        }
        let (w, h) = (s.ws_col as usize, s.ws_row as usize);
        let (mut cw, mut ch) = (
            (s.ws_xpixel as usize + w / 2) / w.max(1),
            (s.ws_ypixel as usize + h / 2) / h.max(1),
        );
        if !(6..=72).contains(&cw)
            || !(10..=120).contains(&ch)
            || 10 * ch < 12 * cw
            || 10 * ch > 32 * cw
        {
            cw = 17;
            ch = 34
        }
        Self {
            w: w.min(2000),
            h: h.min(1000),
            cw,
            ch,
        }
    }
}
pub fn clip(s: &str, w: usize) -> String {
    if w == 0 {
        return String::new();
    }
    let clean = plain(s).replace(['\n', '\t', '\r'], " ");
    if cells(&clean) <= w {
        return clean;
    }
    let mut out = String::new();
    let mut n = 0;
    for g in clean.graphemes(true) {
        n += g.width();
        if n >= w {
            break;
        }
        out.push_str(g)
    }
    out.push('…');
    out
}
static NEXT: AtomicU32 = AtomicU32::new(1);
#[derive(Debug)]
pub struct Raster {
    pub id: u32,
    pub w: usize,
    pub h: usize,
    pub bytes: Vec<u8>,
}
impl Raster {
    pub fn new((w, h, bytes): Graphic) -> Rc<Self> {
        let id = std::process::id()
            .wrapping_mul(65537)
            .wrapping_add(NEXT.fetch_add(1, Ordering::Relaxed))
            .max(1);
        Rc::new(Self { id, w, h, bytes })
    }
}
type Pos = (usize, usize);
#[derive(Default)]
pub struct Frame {
    pub size: Size,
    pub divider: usize,
    text: BTreeMap<Pos, (usize, String)>,
    images: Vec<(usize, usize, Rc<Raster>)>,
}
impl Frame {
    pub fn make(size: Size, divider: usize) -> Self {
        Self {
            size,
            divider,
            ..Default::default()
        }
    }
    pub fn line(&mut self, x: usize, y: usize, w: usize, s: impl Into<String>) {
        if x == 0 || y == 0 || x > self.size.w || y > self.size.h || w == 0 {
            return;
        }
        let w = w.min(self.size.w + 1 - x);
        let mut s = s.into();
        if cells(&s) > w {
            s = clip(&s, w)
        }
        if !s.is_empty() {
            self.text.insert((x, y), (w, s));
        }
    }
    pub fn image(&mut self, x: usize, y: usize, r: Rc<Raster>) {
        if x > 0 && y > 0 && x + r.w <= self.size.w && y + r.h <= self.size.h {
            self.images.push((x, y, r));
        }
    }
    pub fn chrome(&mut self) {
        let Size { w, h, .. } = self.size;
        self.line(1, 1, w, format!("{EDGE}╭{}╮", "─".repeat(w - 2)));
        self.line(1, h, w, format!("{EDGE}╰{}╯", "─".repeat(w - 2)));
        for y in 2..h {
            self.line(1, y, 1, format!("{EDGE}│"));
            self.line(w, y, 1, format!("{EDGE}│"));
            if y == 3 || y == h - 2 {
                self.line(2, y, w - 2, format!("{RULE}{}", "─".repeat(w - 2)));
            } else if self.divider > 1 && self.divider < w && y < h - 2 {
                self.line(self.divider, y, 1, format!("{RULE}│"));
            }
        }
    }
}
fn pos(s: &mut String, x: usize, y: usize) {
    let _ = write!(s, "\x1b[{y};{x}H");
}
fn delete(s: &mut String, id: u32) {
    let _ = write!(s, "\x1b_Ga=d,d=I,i={id},q=2\x1b\\");
}
fn place(s: &mut String, r: &Raster, move_only: bool) {
    let Raster { id, w, h, bytes } = r;
    if move_only {
        let _ = write!(s, "\x1b_Ga=p,i={id},p=1,c={w},r={h},C=1,q=2\x1b\\");
        return;
    }
    // 3072 input bytes make a single 4096-byte base64 packet.
    for (k, c) in bytes.chunks(3072).enumerate() {
        if k == 0 {
            let _ = write!(s, "\x1b_Ga=T,q=2,f=100,i={id},p=1,c={w},r={h},C=1,");
        } else {
            s.push_str("\x1b_Gq=2,");
        }
        s.push_str(if (k + 1) * 3072 < bytes.len() {
            "m=1;"
        } else {
            "m=0;"
        });
        STANDARD.encode_string(c, s);
        s.push_str("\x1b\\");
    }
}
#[derive(Default)]
pub struct Screen {
    old: Frame,
    placements: HashMap<u32, Pos>,
}
impl Screen {
    pub fn render(&mut self, mut f: Frame) -> String {
        let clear = self.old.size != f.size || self.old.divider != f.divider;
        let mut s = String::from(START);
        let mut now = HashMap::new();
        let mut display = Vec::new();
        for (x, y, r) in f.images.drain(..) {
            now.insert(r.id, (x, y));
            match self.placements.get(&r.id) {
                Some(&prev) if !clear && prev == (x, y) => continue,
                Some(_) if !clear && std::env::var_os("HRV_RETRANSMIT").is_none() => {
                    let _ = write!(s, "\x1b_Ga=d,d=i,i={},q=2\x1b\\", r.id);
                    display.push((x, y, r, true));
                }
                _ => {
                    if self.placements.contains_key(&r.id) {
                        delete(&mut s, r.id)
                    }
                    display.push((x, y, r, false))
                }
            }
        }
        for id in self.placements.keys() {
            if !now.contains_key(id) {
                delete(&mut s, *id)
            }
        }
        if clear {
            s.push_str("\x1b[0m\x1b[H\x1b[2J")
        } else {
            for (&(x, y), (w, _)) in &self.old.text {
                if !f.text.contains_key(&(x, y)) {
                    pos(&mut s, x, y);
                    s.push_str(&" ".repeat(*w))
                }
            }
        }
        for (&(x, y), item) in &f.text {
            if !clear && self.old.text.get(&(x, y)) == Some(item) {
                continue;
            }
            pos(&mut s, x, y);
            s.push_str(&item.1);
            s.push_str(RESET);
            if !clear {
                if let Some((w, _)) = self.old.text.get(&(x, y)) {
                    s.push_str(&" ".repeat(w.saturating_sub(cells(&item.1))))
                }
            }
        }
        for (x, y, r, mv) in display {
            pos(&mut s, x, y);
            place(&mut s, &r, mv)
        }
        s.push_str("\x1b[1;1H");
        s.push_str(END);
        self.placements = now;
        self.old = f;
        s
    }
    fn release(&mut self) -> String {
        let mut s = String::from(START);
        for (id, _) in self.placements.drain() {
            delete(&mut s, id)
        }
        s.push_str(RESET);
        s.push_str(EXIT);
        s.push_str(END);
        s
    }
}
pub struct Terminal {
    saved: libc::termios,
    pub screen: Screen,
    input: Vec<u8>,
}
impl Terminal {
    pub fn enter() -> io::Result<Self> {
        // Save the original settings before changing the local pseudo-terminal.
        let mut saved = unsafe { std::mem::zeroed() };
        unsafe {
            if libc::isatty(1) != 1 || libc::tcgetattr(0, &mut saved) != 0 {
                return Err(io::Error::other("TTY 필요"));
            }
            for sig in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
                libc::signal(sig, stop as *const () as libc::sighandler_t);
            }
            let mut raw = saved;
            libc::cfmakeraw(&mut raw);
            if libc::tcsetattr(0, libc::TCSANOW, &raw) != 0 {
                return Err(io::Error::last_os_error());
            }
        }
        let t = Self {
            saved,
            screen: Screen::default(),
            input: vec![],
        };
        write(ENTER)?;
        Ok(t)
    }
    pub fn paint(&mut self, f: Frame) -> io::Result<()> {
        write(&self.screen.render(f))
    }
    pub fn events(&mut self, timeout: i32) -> io::Result<Vec<Key>> {
        let mut result = vec![];
        let mut ms = timeout;
        loop {
            let mut p = libc::pollfd {
                fd: 0,
                events: libc::POLLIN,
                revents: 0,
            };
            let n = unsafe { libc::poll(&mut p, 1, ms) };
            if n < 0 {
                let e = io::Error::last_os_error();
                if e.kind() == io::ErrorKind::Interrupted {
                    break;
                }
                return Err(e);
            }
            if n == 0 {
                if self.input == b"\x1b" {
                    result.push(Key::Esc);
                }
                self.input.clear();
                break;
            }
            let mut chunk = [0; 8192];
            let count = io::stdin().read(&mut chunk)?;
            if count == 0 {
                result.push(Key::Quit);
                break;
            }
            self.input.extend_from_slice(&chunk[..count]);
            let used = parse(&self.input, &mut result);
            self.input.drain(..used);
            if self.input.is_empty() {
                break;
            }
            if self.input.len() > 128 {
                self.input.clear();
                break;
            }
            ms = 24;
        }
        Ok(result)
    }
}
impl Drop for Terminal {
    fn drop(&mut self) {
        let _ = write(&self.screen.release());
        unsafe {
            libc::tcsetattr(0, libc::TCSANOW, &self.saved);
        }
    }
}
#[derive(Debug, Copy, Clone, Eq, PartialEq)]
pub enum Key {
    Char(char),
    Esc,
    Enter,
    Tab,
    Up,
    Down,
    Left,
    Right,
    PgUp,
    PgDown,
    Back,
    Quit,
    Mouse(usize, usize, u8),
}
pub fn parse(input: &[u8], out: &mut Vec<Key>) -> usize {
    use Key::*;
    let mut i = 0;
    while i < input.len() {
        let s = &input[i..];
        if s[0] == 27 {
            if s.len() == 1 {
                break;
            }
            if s[1] != b'[' && s[1] != b'O' {
                out.push(Esc);
                i += 1;
                continue;
            }
            let Some(k) = s[2..].iter().position(|b| (0x40..=0x7e).contains(b)) else {
                break;
            };
            let cmd = std::str::from_utf8(&s[2..3 + k]).unwrap_or_default();
            i += k + 3;
            match cmd {
                "A" => out.push(Up),
                "B" => out.push(Down),
                "C" => out.push(Right),
                "D" => out.push(Left),
                "H" | "1~" | "7~" => out.push(Char('g')),
                "F" | "4~" | "8~" => out.push(Char('G')),
                "5~" => out.push(PgUp),
                "6~" => out.push(PgDown),
                _ if cmd.starts_with('<') && cmd.ends_with('M') => {
                    let mut parts = cmd[1..cmd.len() - 1].split(';');
                    if let (Some(b), Some(x), Some(y)) = (
                        parts.next().and_then(|v| v.parse().ok()),
                        parts.next().and_then(|v| v.parse().ok()),
                        parts.next().and_then(|v| v.parse().ok()),
                    ) {
                        if matches!(b, 0 | 64 | 65) {
                            out.push(Mouse(x, y, b))
                        }
                    }
                }
                _ => {}
            }
            continue;
        }
        let n = match s[0] {
            0..=127 => 1,
            194..=223 => 2,
            224..=239 => 3,
            240..=244 => 4,
            _ => {
                i += 1;
                continue;
            }
        };
        if n > s.len() {
            break;
        }
        if let Ok(c) = std::str::from_utf8(&s[..n]) {
            let c = c.chars().next().unwrap();
            match c {
                '\x03' => out.push(Quit),
                '\r' | '\n' => out.push(Enter),
                '\t' => out.push(Tab),
                '\x08' | '\x7f' => out.push(Back),
                _ if !c.is_control() => out.push(Char(c)),
                _ => {}
            }
        }
        i += n;
    }
    i
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn keys_split_and_mouse() {
        let mut v = vec![];
        let s = "\x1b[<0;45;6M\x1b[<0;45;6m가\x1b[D\x1b[";
        assert_eq!(parse(s.as_bytes(), &mut v), s.len() - 2);
        assert_eq!(v, vec![Key::Mouse(45, 6, 0), Key::Char('가'), Key::Left]);
    }
    #[test]
    fn graphics_lifecycle() {
        let mut screen = Screen::default();
        let size = Size {
            w: 100,
            h: 42,
            cw: 17,
            ch: 34,
        };
        let pic = Raster::new((10, 5, vec![0; 6000]));
        for (y, cmd) in [(3, "a=T,"), (4, "a=p,"), (4, ""), (0, "d=I,")] {
            let mut f = Frame::make(size, 55);
            if y > 0 {
                f.image(10, y, pic.clone());
            }
            let out = screen.render(f);
            assert!(out.contains(cmd));
            if cmd.is_empty() {
                assert!(!out.contains("_G"))
            }
        }
        assert!(screen.placements.is_empty());
    }
}
