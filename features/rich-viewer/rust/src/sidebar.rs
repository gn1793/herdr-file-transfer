use crate::terminal::{clip, Frame, Key, Raster};
use hrv::{markdown::cells, media::Preview, theme::*};
use std::rc::Rc;

pub struct Sidebar {
    pub file: Preview,
    pub focus: bool,
    pub reference: Rc<str>,
    page: usize,
    zoom: f64,
    dx: f64,
    dy: f64,
    line: usize,
    left: usize,
    rows: usize,
    graphic: Option<(usize, usize, usize, usize, Rc<Raster>)>,
    pub buttons: Vec<(usize, usize, Key)>,
}
impl Sidebar {
    pub fn open(mut file: Preview, reference: Rc<str>) -> Self {
        file.fit_width = file.kind == "pdf";
        let dy = if file.fit_width { -1. } else { 0. };
        Self {
            file,
            reference,
            focus: true,
            page: 0,
            zoom: 1.,
            dx: 0.,
            dy,
            line: 0,
            left: 0,
            rows: 1,
            graphic: None,
            buttons: vec![],
        }
    }
    pub fn key(&mut self, k: Key) -> bool {
        use Key::*;
        let pdf = self.file.kind == "pdf";
        let picture = pdf || self.file.kind == "image";
        let delta = match k {
            Up | Char('k') | Left | Char('h') | PgUp => -1,
            _ => 1,
        };
        match k {
            Char('w') if pdf => {
                self.file.fit_width = true;
                self.zoom = 1.;
                self.dx = 0.;
                self.dy = -1.;
            }
            Char('+' | '=' | '-' | '0') if picture => {
                if k == Char('0') {
                    self.file.fit_width = false
                }
                self.zoom = match k {
                    Char('0') => 1.,
                    Char('-') => self.zoom - 0.2,
                    _ => self.zoom + 0.2,
                }
                .clamp(0.4, 4.);
                if self.zoom < 1.01 {
                    self.dx = 0.;
                    self.dy = if self.file.fit_width { -1. } else { 0. };
                }
            }
            Left | Right | PgUp | PgDown | Char('g' | 'G') if pdf => {
                let target = match k {
                    Char('g') => 0,
                    Char('G') => self.file.pages - 1,
                    _ => self
                        .page
                        .saturating_add_signed(delta)
                        .min(self.file.pages - 1),
                };
                if target == self.page {
                    return true;
                }
                self.page = target;
                self.dx = 0.;
                self.dy = if self.file.fit_width { -1. } else { 0. };
            }
            Left | Right | Char('h' | 'l') => {
                if picture {
                    self.dx = (self.dx + delta as f64 * 0.25).clamp(-1., 1.);
                } else {
                    self.left = self
                        .left
                        .saturating_add_signed(delta * 8)
                        .min(self.file.max_horizontal);
                }
            }
            Up | Down | PgUp | PgDown | Char('k' | 'j' | ' ' | 'g' | 'G') => {
                if pdf && !self.file.fit_width && self.zoom <= 1.01 {
                    return self.key(if delta < 0 { Left } else { Right });
                }
                if picture {
                    self.dy = (self.dy + delta as f64 * 0.25).clamp(-1., 1.);
                } else {
                    let max = self.file.max_offset;
                    let step = if matches!(k, PgUp | PgDown | Char(' ')) {
                        self.rows.saturating_sub(2).max(1)
                    } else {
                        1
                    };
                    self.line = match k {
                        Char('g') => 0,
                        Char('G') => max,
                        _ => self
                            .line
                            .saturating_add_signed(delta * step as isize)
                            .min(max),
                    };
                }
            }
            _ => return false,
        }
        self.graphic = None;
        true
    }
    pub fn hints(&self) -> &'static str {
        if !self.focus {
            return "Tab 파일로   ↑↓ 대화 이동   Enter 열기   Esc 파일 닫기";
        }
        match self.file.kind.as_str() {
            "pdf" => "←→ 페이지   −/+ 확대·축소   0 쪽 맞춤   w 너비   Tab 대화로   Esc 파일 닫기",
            "image" => "hjkl 이동   −/+ 확대·축소   0 맞춤   Tab 대화로   Esc 파일 닫기",
            _ => "↑↓ 행 이동   ←→ 열 이동   g/G 처음·끝   Tab 대화로   Esc 파일 닫기",
        }
    }
    pub fn draw(&mut self, f: &mut Frame) {
        let s = f.size;
        let x = f.divider + 2;
        let width = s.w - x - 1;
        let rows = s.h - 6;
        self.rows = rows;
        self.buttons.clear();
        let pdf = self.file.kind == "pdf";
        let image = pdf || self.file.kind == "image";
        let mut label = if pdf {
            format!("‹ {} / {} ›", self.page + 1, self.file.pages)
        } else if let Some((r, c)) = self.file.table_shape() {
            format!("{r}행   {c}열")
        } else {
            String::new()
        };
        if image && width > 38 {
            if self.file.fit_width && (self.zoom - 1.).abs() < 0.01 {
                label += "   − 너비 맞춤 +"
            } else {
                label += &format!("   − {:.0}% +", self.zoom * 100.)
            }
        }
        let w = cells(&label);
        if width > w + 14 {
            let start = s.w - 6 - w;
            f.line(start, 2, w, format!("{MUTED}{label}"));
            if pdf {
                self.buttons.push((start, start + 2, Key::Left));
                let end = start + cells(label.split(" ›").next().unwrap()) + 1;
                self.buttons.push((end - 1, end + 2, Key::Right));
            }
            if label.contains('−') {
                let z = start + cells(label.split('−').next().unwrap());
                self.buttons.push((z, z + 2, Key::Char('-')));
                self.buttons.push((z + 2, s.w - 8, Key::Char('0')));
                self.buttons.push((s.w - 8, s.w - 5, Key::Char('+')));
            }
        }
        let available = if width > w + 14 {
            width - w - 7
        } else {
            width - 5
        };
        let title = clip(&self.file.title, available.saturating_sub(2));
        let mark = if self.focus { "›" } else { " " };
        f.line(x, 2, available, format!("{MINT}{mark} {HEADING}{title}"));
        f.line(s.w - 3, 2, 1, format!("{BODY}×"));
        if image {
            if self
                .graphic
                .as_ref()
                .is_none_or(|(a, b, c, d, _)| (*a, *b, *c, *d) != (width, rows, s.cw, s.ch))
            {
                self.graphic = None;
                match self.file.render(
                    width, rows, s.cw, s.ch, self.page, self.zoom, self.dx, self.dy,
                ) {
                    Ok(g) => self.graphic = Some((width, rows, s.cw, s.ch, Raster::new(g))),
                    Err(e) => f.line(x, 4, width, format!("{EMPH}{}", clip(&e, width))),
                }
            }
            if let Some((_, _, _, _, pic)) = &self.graphic {
                f.image(
                    x + width.saturating_sub(pic.w) / 2,
                    4 + rows.saturating_sub(pic.h) / 2,
                    pic.clone(),
                );
            }
        } else {
            let csv = self.file.kind == "csv";
            let lines = self.file.lines(width, rows, self.line, self.left);
            self.line = self.line.min(self.file.max_offset);
            self.left = self.left.min(self.file.max_horizontal);
            for (r, line) in lines.into_iter().take(rows).enumerate() {
                if csv && self.focus && r == 2 {
                    f.line(x - 1, r + 4, 1, format!("{MINT}›"));
                }
                f.line(x, 4 + r, width, line);
            }
        }
    }
}
