use crate::{
    history::History,
    sidebar::Sidebar,
    terminal::{clip, Frame, Key, Raster, Size},
};
use hrv::{
    markdown::{self, cells, plain, Block},
    media::Renderer,
    theme::*,
};
use std::{collections::VecDeque, rc::Rc};
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;

mod controls;
type Loc = (isize, usize);
#[derive(Clone, Copy, PartialEq, Debug)]
struct Focus(Loc, usize);
#[derive(Clone)]
struct Target {
    at: Focus,
    x: usize,
    y: usize,
    w: usize,
    h: usize,
    link: Option<Rc<str>>,
    math: bool,
}
enum Row {
    Text(String),
    Links(Vec<(String, Rc<str>)>, bool),
    Math(String),
    Image(Rc<str>),
}
struct Shown {
    loc: Loc,
    text: String,
    pic: Option<Rc<Raster>>,
    links: Vec<(usize, usize, Rc<str>)>,
    math: bool,
}
impl Shown {
    fn height(&self) -> usize {
        self.pic.as_ref().map_or(1, |p| p.h)
    }
}
struct Layout {
    index: isize,
    rows: Rc<Vec<Row>>,
    bytes: usize,
}
type Picture = Result<Rc<Raster>, String>;
pub struct App {
    history: History,
    size: Size,
    split: usize,
    divider: usize,
    width: usize,
    left: usize,
    height: usize,
    layouts: VecDeque<Layout>,
    pics: VecDeque<(Loc, Picture)>,
    pub renderer: Renderer,
    top: Option<Loc>,
    follow: bool,
    focus: Option<Focus>,
    targets: Vec<Target>,
    visible: usize,
    tools: bool,
    raw: bool,
    zoom: f64,
    side: Option<Sidebar>,
    anchor: Option<(Option<Loc>, bool, Option<Focus>)>,
    query: String,
    highlight: Option<regex::Regex>,
    search: Option<String>,
    hit: Option<isize>,
    status: String,
    unread: bool,
    pub seeking: bool,
}
impl App {
    pub fn notice(&mut self, e: String) {
        self.status = e;
    }
    pub fn new(history: History) -> Self {
        Self {
            history,
            size: Size::default(),
            split: 0,
            divider: 0,
            width: 1,
            left: 1,
            height: 1,
            layouts: VecDeque::new(),
            pics: VecDeque::new(),
            renderer: Renderer::new(),
            top: None,
            follow: true,
            focus: None,
            targets: vec![],
            visible: 0,
            tools: false,
            raw: false,
            zoom: 1.,
            side: None,
            anchor: None,
            query: String::new(),
            highlight: None,
            search: None,
            hit: None,
            status: String::new(),
            unread: false,
            seeking: false,
        }
    }
    pub fn slow(&self) -> bool {
        self.history.slow()
    }
    pub fn poll(&mut self) -> bool {
        let (changed, replaced) = self.history.poll();
        if replaced {
            self.top = None;
            self.anchor = None;
            self.reflow()
        }
        if changed && self.follow {
            self.focus = None
        }
        if changed && !self.follow {
            self.unread = true
        }
        changed
    }
    fn reflow(&mut self) {
        self.layouts.clear();
        self.pics.clear();
        self.targets.clear();
        self.focus = None;
        if let Some(loc) = self.top.as_mut() {
            loc.1 = 0
        }
    }
    pub fn resize(&mut self, s: Size) -> bool {
        let div = if self.side.is_none() {
            s.w
        } else if s.w < 90 {
            1
        } else {
            let pct = if self.split > 0 {
                self.split
            } else if s.w >= 110 {
                54
            } else {
                50
            };
            (s.w * pct / 100).clamp(40, s.w - 40)
        };
        if div == self.divider && s == self.size {
            return false;
        }
        self.divider = div;
        self.size = s;
        if div == 1 {
            if let Some(side) = &mut self.side {
                side.focus = true
            }
        }
        self.width = div
            .saturating_sub(if div >= 64 { 8 } else { 6 })
            .clamp(4, 88);
        self.height = s.h.saturating_sub(6).max(1);
        self.left = 1 + div.saturating_sub(self.width) / 2;
        self.reflow();
        true
    }
    fn blocks(&mut self, i: isize) -> Result<Rc<Vec<Row>>, String> {
        if let Some(page) = self.layouts.iter().find(|p| p.index == i) {
            return Ok(page.rows.clone());
        }
        let item = self.history.message(i)?;
        let (role, body) = &*item;
        let mut rows = Vec::new();
        let mut bytes = body.len();
        let width = self.width;
        if role == "tool" && !self.tools {
            rows.push(Row::Text(format!(
                "{MUTED}  ▸ {}",
                clip(body.lines().next().unwrap_or("tool"), width - 4)
            )));
        } else {
            if role == "tool" {
                rows.push(Row::Text(format!("{MUTED}  ▾ Tool")))
            }
            let mut used = 0;
            for block in markdown::layout(role, body, width) {
                match block {
                    Block::Line(text) => {
                        bytes += text.len();
                        rows.push(Row::Text(text))
                    }
                    Block::File(name, refstr) => {
                        let label = clip(&name, width);
                        let n = cells(&label);
                        if let Some(Row::Links(files, _)) = rows.last_mut() {
                            if used + n + 4 <= width {
                                files.push((label, refstr.into()));
                                used += n + 4;
                                continue;
                            }
                        }
                        used = n;
                        rows.push(Row::Links(vec![(label, refstr.into())], role == "user"));
                    }
                    Block::Math(t) if self.raw => {
                        for part in t.lines() {
                            let mut s = String::from(SKY);
                            let mut w = 0;
                            for g in part.graphemes(true) {
                                if w + g.width() > width {
                                    rows.push(Row::Text(s));
                                    s = SKY.into();
                                    w = 0
                                }
                                s.push_str(g);
                                w += g.width();
                            }
                            rows.push(Row::Text(s));
                        }
                    }
                    Block::Math(t) => rows.push(Row::Math(t)),
                    Block::Image(t) => rows.push(Row::Image(t.into())),
                }
            }
            rows.push(Row::Text(String::new()));
        }
        bytes += std::mem::size_of::<Row>() * rows.len();
        let rows = Rc::new(rows);
        self.layouts.push_back(Layout {
            index: i,
            rows: rows.clone(),
            bytes,
        });
        while self.layouts.len() > 1
            && (self.layouts.len() > 40
                || self.layouts.iter().map(|r| r.bytes).sum::<usize>() > 3 << 20)
        {
            self.layouts.pop_front();
        }
        Ok(rows)
    }
    fn prev(&mut self, (i, j): Loc) -> Result<Option<Loc>, String> {
        if j > 0 {
            return Ok(Some((i, j - 1)));
        }
        if i <= self.history.first && !self.history.older() {
            return Ok(None);
        }
        Ok(Some((i - 1, self.blocks(i - 1)?.len() - 1)))
    }
    fn next(&mut self, (i, j): Loc) -> Result<Option<Loc>, String> {
        if j + 1 < self.blocks(i)?.len() {
            return Ok(Some((i, j + 1)));
        }
        Ok((i + 1 < self.history.end).then_some((i + 1, 0)))
    }
    fn raster(&mut self, loc: Loc, s: &str, math: bool) -> Picture {
        if let Some(p) = self.pics.iter().find(|p| p.0 == loc) {
            return p.1.clone();
        }
        let Size { cw, ch, .. } = self.size;
        let result = if math {
            self.renderer
                .formula(s, self.width, self.height, cw, ch, self.zoom)
        } else if self.history.src.as_ref().is_some_and(|src| src.remote)
            && !s.starts_with("data:image/")
        {
            Err(format!(
                "{}  ›",
                s.rsplit('/').next().unwrap_or("원격 이미지")
            ))
        } else {
            self.history.file(s).and_then(|mut f| {
                if f.kind != "image" {
                    return Err("이미지 형식 확인".into());
                }
                f.render(
                    self.width,
                    (self.height / 2).clamp(1, 16),
                    cw,
                    ch,
                    0,
                    self.zoom,
                    0.,
                    0.,
                )
            })
        }
        .map(Raster::new);
        self.pics.push_back((loc, result.clone()));
        while self.pics.len() > 1
            && (self.pics.len() > 22
                || self
                    .pics
                    .iter()
                    .filter_map(|(_, r)| r.as_ref().ok())
                    .map(|p| p.bytes.len())
                    .sum::<usize>()
                    > 4 << 20)
        {
            self.pics.pop_front();
        }
        result
    }
    fn show(&mut self, loc: Loc) -> Result<Shown, String> {
        let blocks = self.blocks(loc.0)?;
        let mut row = Shown {
            loc,
            text: String::new(),
            pic: None,
            links: vec![],
            math: false,
        };
        match blocks.get(loc.1).ok_or("범위를 벗어난 대화입니다")? {
            Row::Text(s) => {
                row.text = s.clone();
                if !self.query.is_empty() {
                    let text = plain(s);
                    if let Some(re) = &self.highlight {
                        if re.is_match(&text) {
                            row.text = re.replace_all(&text, "\x1b[7m$0\x1b[27m").into_owned();
                        }
                    }
                }
            }
            Row::Links(links, right) => {
                let total = links.iter().map(|(n, _)| cells(n) + 4).sum::<usize>() - 4;
                let mut x = if *right {
                    self.width.saturating_sub(total)
                } else {
                    0
                };
                row.text.push_str(&" ".repeat(x));
                for (idx, (name, r)) in links.iter().enumerate() {
                    if idx > 0 {
                        row.text.push_str("    ");
                        x += 4;
                    }
                    let selected = self.side.as_ref().is_some_and(|side| side.reference == *r);
                    let highlight = self.focus == Some(Focus(loc, idx))
                        && !self.side.as_ref().is_some_and(|s| s.focus);
                    row.text.push_str(if selected {
                        ACTIVE
                    } else if highlight {
                        LINK
                    } else {
                        SKY
                    });
                    row.text.push_str(name);
                    row.text.push_str(RESET);
                    let w = cells(name);
                    row.links.push((self.left + x, w, r.clone()));
                    x += w;
                }
            }
            Row::Math(tex) => {
                row.math = true;
                match self.raster(loc, tex, true) {
                    Ok(pic) => row.pic = Some(pic),
                    Err(_) => row.text = format!("{SKY}{}", clip(tex, self.width)),
                }
            }
            Row::Image(uri) => {
                let (x, w) = match self.raster(loc, uri, false) {
                    Ok(pic) => {
                        let w = pic.w;
                        row.pic = Some(pic);
                        (self.left + self.width.saturating_sub(w) / 2, w)
                    }
                    Err(e) => {
                        row.text = format!("{MUTED}{}", clip(&e, self.width));
                        (self.left, cells(&row.text))
                    }
                };
                row.links.push((x, w, uri.clone()));
            }
        }
        Ok(row)
    }
    fn window(&mut self) -> Result<Vec<Shown>, String> {
        let mut shown = Vec::new();
        if self.history.end <= self.history.first || self.divider == 1 {
            return Ok(shown);
        }
        let last = self.history.end - 1;
        let mut at = if self.follow {
            (last, self.blocks(last)?.len() - 1)
        } else {
            self.top.unwrap_or((self.history.first, 0))
        };
        at.0 = at.0.clamp(self.history.first, last);
        at.1 = at.1.min(self.blocks(at.0)?.len() - 1);
        let mut free = self.height;
        while free > 0 {
            let row = self.show(at)?;
            if row.height() > free {
                break;
            }
            free -= row.height();
            shown.push(row);
            if free == 0 {
                break;
            }
            match if self.follow {
                self.prev(at)?
            } else {
                self.next(at)?
            } {
                Some(v) => at = v,
                None => {
                    if !self.follow
                        && self.history.first != self.history.end
                        && self.top != Some((self.history.first, 0))
                    {
                        self.follow = true;
                        return self.window();
                    }
                    break;
                }
            }
        }
        if self.follow {
            shown.reverse();
            self.unread = false;
        }
        self.top = shown.first().map(|s| s.loc);
        Ok(shown)
    }
    pub fn draw(&mut self) -> Frame {
        let size = self.size;
        let Size { w, h, .. } = size;
        let mut f = Frame::make(size, self.divider);
        if w < 32 || h < 10 {
            f.line(1, 1, w, "창을 넓혀 주세요 · Q");
            return f;
        }
        f.chrome();
        self.targets.clear();
        let rows = match self.window() {
            Ok(rows) => rows,
            Err(e) => {
                self.history.error = e;
                vec![]
            }
        };
        self.visible = rows.len();
        if self.divider > 1 {
            self.header(&mut f)
        }
        if rows.is_empty() && self.divider > 1 {
            let msg = if self.history.error.is_empty() {
                "대화가 기록되기를 기다리는 중…"
            } else {
                &self.history.error
            };
            f.line(
                self.left,
                5,
                self.width,
                format!("{MUTED}{}", clip(msg, self.width)),
            );
        }
        let mut y = 4;
        let mut last = None;
        for row in &rows {
            let height = row.height();
            if let Some(pic) = &row.pic {
                f.image(
                    self.left + (self.width.saturating_sub(pic.w)) / 2,
                    y,
                    pic.clone(),
                );
            } else {
                f.line(self.left, y, self.width, row.text.clone())
            }
            if !row.links.is_empty() {
                for (n, (x, width, r)) in row.links.iter().enumerate() {
                    self.targets.push(Target {
                        at: Focus(row.loc, n),
                        x: *x,
                        y,
                        w: *width,
                        h: height,
                        link: Some(r.clone()),
                        math: false,
                    });
                }
            } else if row.math || (!row.text.is_empty() && Some(row.loc.0) != last) {
                self.targets.push(Target {
                    at: Focus(row.loc, 0),
                    x: self.left,
                    y,
                    w: self.width,
                    h: height,
                    link: None,
                    math: row.math,
                });
            }
            if !row.text.is_empty() || row.pic.is_some() {
                last = Some(row.loc.0);
            }
            if self.focus.map(|i| i.0) == Some(row.loc)
                && !self.side.as_ref().is_some_and(|s| s.focus)
            {
                f.line(2, y + height / 2, 1, format!("{MINT}›"));
            }
            y += height;
        }
        if let Some(side) = &mut self.side {
            side.draw(&mut f)
        }
        self.footer(&mut f);
        f
    }
    fn header(&self, f: &mut Frame) {
        let width = self.divider - 6;
        let (machine, agent, title) = if let Some(s) = &self.history.src {
            (s.machine.as_str(), s.agent.as_str(), s.title.as_str())
        } else if !self.history.demo.is_empty() {
            ("Local", "Codex", "예시 대화")
        } else {
            ("Herdr", "Viewer", "세션 확인 필요")
        };
        let screen = self
            .history
            .src
            .as_ref()
            .is_some_and(|s| s.replace && s.title.contains("화면만"));
        let label = if screen {
            "화면만 보기 · 세션 기록 미확인"
        } else if self.history.activity() {
            "전체 기록"
        } else if self.seeking {
            "처음으로 이동 중"
        } else if self.unread {
            "↓ 새 답변  G"
        } else if self.follow {
            "최신"
        } else if self.top == Some((self.history.first, 0)) && self.history.eof {
            "처음"
        } else {
            "↑ 이전"
        };
        let badge = if self.side.is_none() && width > 48 || screen || self.history.activity() {
            label
        } else {
            ""
        };
        let right = if !badge.is_empty() {
            cells(badge) + 2
        } else {
            0
        };
        let room = width.saturating_sub(right + 12);
        let crumb = format!("{}  /  {}  /  ", clip(machine, 15), clip(agent, 16));
        let mut title_text = if cells(&crumb) + 6 <= room {
            format!(
                "{MUTED}{crumb}{HEADING}{}",
                clip(
                    if title.is_empty() { "대화" } else { title },
                    room - cells(&crumb)
                )
            )
        } else {
            format!("{HEADING}{}", clip(&format!("{machine} / {agent}"), room))
        };
        title_text.push_str(&format!("  {MINT}READ ONLY"));
        let space = width.saturating_sub(cells(&title_text) + cells(badge));
        f.line(
            4,
            2,
            width,
            format!("{title_text}{}{MUTED}{badge}", " ".repeat(space)),
        );
    }
    fn footer(&self, f: &mut Frame) {
        let w = self.size.w - 6;
        let text = if let Some(query) = &self.search {
            format!("{SKY}/ {}▏", clip(query, w - 4))
        } else if !self.status.is_empty() {
            format!("{EMPH}{}", clip(&self.status, w))
        } else if !self.history.error.is_empty() {
            format!("{EMPH}{}", clip(&self.history.error, w))
        } else {
            let file = self.side.is_some();
            let long =
                self.side
                    .as_ref()
                    .map(|s| s.hints())
                    .unwrap_or(if self.history.activity() {
                        "T 대화   t 도구 펼침·접기   / 검색   Y 복사   Q 종료"
                    } else {
                        "/ 검색   Y 복사   Tab 파일 선택   Enter 열기   T 작업 기록   Q 종료"
                    });
            let tip = if cells(long) + 12 <= w {
                long
            } else if file && self.divider == 1 {
                "Esc 대화로   Q 종료"
            } else if file {
                "Tab 전환   Esc 닫기   Q 종료"
            } else if w > 51 {
                "/ 검색   Tab 파일   T 기록   Q 종료"
            } else {
                "/ 검색   Q 종료"
            };
            let mut s = String::new();
            for (i, p) in tip.split("   ").enumerate() {
                if i != 0 {
                    s.push_str("   ")
                }
                let (key, label) = p.split_once(' ').unwrap_or((p, ""));
                s += &format!("{HEADING}{key} {MUTED}{label}");
            }
            s += &" ".repeat(w.saturating_sub(cells(&s) + 8));
            s += &format!("{HEADING}? {MUTED}도움말");
            s
        };
        f.line(4, self.size.h - 1, w, text);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::terminal::Screen;
    use hrv::{media::Preview, source::Source};
    use serde_json::json;
    use std::fs::{self, OpenOptions};
    use std::io::Write;

    fn viewport() -> Size {
        Size {
            w: 128,
            h: 36,
            cw: 17,
            ch: 34,
        }
    }

    #[test]
    fn history_search_and_updates_across_evicted_pages() {
        let path =
            std::env::temp_dir().join(format!("hrv-navigation-{}.jsonl", std::process::id()));
        let mut output = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .unwrap();
        let log = Source::from_log(&path, "codex").unwrap();
        // Both file descriptors now refer to a private, unlinked fixture.
        fs::remove_file(&path).unwrap();
        let mut append = |i: usize| {
            writeln!(
                output,
                "{}",
                json!({"type":"event_msg","payload":{"type":"item_completed","item":{
                "type":"UserMessage","content":[{"type":"text","text":format!("query-{i:04}")}]}}})
            )
            .unwrap();
            writeln!(output,"{}",json!({"type":"response_item","payload":{"type":"function_call","name":"internal","arguments":"x".repeat(960)}})).unwrap();
            writeln!(output,"{}",json!({"type":"event_msg","payload":{"type":"task_complete","last_agent_message":format!("answer-{i:04}")}})).unwrap();
        };
        for i in 0..1000 {
            append(i);
        }
        let mut app = App::new(History::new(Ok(log)));
        app.resize(viewport());
        assert!(app.poll());
        let render = |app: &mut App| Screen::default().render(app.draw());
        let tail = render(&mut app);
        assert!(tail.contains("answer-0999") && !tail.contains("internal"));
        app.key(Key::Char('g')).unwrap();
        while app.seeking {
            app.step();
        }
        assert!(render(&mut app).contains("query-0000"));
        append(1000);
        assert!(app.poll());
        let first = render(&mut app);
        assert!(first.contains("새 답변") && !first.contains("answer-1000"));
        app.key(Key::Char('G')).unwrap();
        assert!(render(&mut app).contains("answer-1000"));
        for c in "/query-000".chars() {
            app.key(Key::Char(c)).unwrap();
        }
        app.key(Key::Enter).unwrap();
        let hit = app.hit.unwrap();
        assert_eq!(app.history.message(hit).unwrap().1, "query-0009");
        app.key(Key::Char('n')).unwrap();
        assert_eq!(
            app.history.message(app.hit.unwrap()).unwrap().1,
            "query-0008"
        );
        app.key(Key::Char('N')).unwrap();
        assert_eq!(app.hit, Some(hit));
        app.key(Key::Char('T')).unwrap();
        assert!(render(&mut app).contains("internal"));
        app.key(Key::Char('T')).unwrap();
        assert!(!render(&mut app).contains("internal"));
        assert!(app.history.error.is_empty());
    }

    #[test]
    fn resizing_with_a_file_keeps_the_same_selection_and_returns_to_chat() {
        let mut app = App::new(History::example("normal"));
        app.resize(viewport());
        app.draw();
        let csv = Preview::from_bytes("results.csv", b"item,value\nselected,5\n".to_vec()).unwrap();
        app.side = Some(Sidebar::open(csv, "results.csv".into()));
        for w in [128, 89, 32, 12, 90, 128] {
            app.resize(Size { w, ..viewport() });
            let text = Screen::default().render(app.draw());
            if w >= 32 {
                assert!(text.contains("selected"));
                assert_eq!(text.contains("Model B"), w >= 90);
            }
        }
        assert!(!app.key(Key::Esc).unwrap());
        assert!(app.side.is_none());
        assert!(Screen::default().render(app.draw()).contains("Model B"));
        assert!(app.key(Key::Esc).unwrap());
    }
}
