use super::*;
use std::io::Write as _;
use std::time::{Duration, Instant};
use Key::*;

fn copy(text: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        use std::process::{Command, Stdio};
        let err = "클립보드에 접근할 수 없습니다";
        let mut child = Command::new("/usr/bin/pbcopy")
            .env("LC_ALL", "en_US.UTF-8")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| err)?;
        let ok = child
            .stdin
            .take()
            .unwrap()
            .write_all(text.as_bytes())
            .is_ok();
        let start = Instant::now();
        loop {
            if let Some(s) = child.try_wait().map_err(|_| err)? {
                return if s.success() && ok {
                    Ok(())
                } else {
                    Err(err.into())
                };
            }
            if start.elapsed() > Duration::from_secs(2) {
                let _ = child.kill();
                let _ = child.wait();
                return Err(err.into());
            }
            std::thread::sleep(Duration::from_millis(4));
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        use base64::{engine::general_purpose::STANDARD, Engine};
        if text.len() > 70_000 {
            return Err("원격 복사 길이 초과".into());
        }
        crate::terminal::write(&format!("\x1b]52;c;{}\x07", STANDARD.encode(text)))
            .map_err(|e| e.to_string())
    }
}
impl App {
    fn move_by(&mut self, n: isize) -> Result<(), String> {
        if self.follow && n > 0 {
            return Ok(());
        }
        let Some(mut at) = self.top else {
            return Ok(());
        };
        self.follow = false;
        self.focus = None;
        self.anchor = None;
        for _ in 0..n.unsigned_abs() {
            if let Some(next) = if n < 0 {
                self.prev(at)?
            } else {
                self.next(at)?
            } {
                at = next
            } else {
                self.follow = n > 0;
                break;
            }
        }
        self.top = Some(at);
        Ok(())
    }
    fn close_file(&mut self) {
        self.side = None;
        self.resize(self.size);
        if let Some((top, follow, focus)) = self.anchor.take() {
            self.top = top;
            self.follow = follow;
            self.focus = focus
        }
    }
    fn open_file(&mut self, target: &Target) -> Result<(), String> {
        let Some(link) = target.link.as_ref() else {
            return Ok(());
        };
        let file = self.history.file(link)?;
        if self.side.is_none() {
            self.anchor = Some((self.top, self.follow, self.focus))
        }
        self.side = Some(Sidebar::open(file, link.clone()));
        self.resize(self.size);
        if !self.follow && self.divider > 1 {
            let i = (target.at.0).0;
            let blocks = self.blocks(i)?;
            let hit = blocks
                .iter()
                .position(|b| match b {
                    Row::Links(v, _) => v.iter().any(|(_, l)| l == link),
                    Row::Image(l) => l == link,
                    _ => false,
                })
                .unwrap_or(0);
            self.top = Some((i, hit.saturating_sub(4)));
        }
        Ok(())
    }
    fn mouse(&mut self, x: usize, y: usize, b: u8) -> Result<(), String> {
        if let Some(side) = &mut self.side {
            if x >= self.divider {
                side.focus = true;
                if b >= 64 {
                    let key = if b == 64 { Up } else { Down };
                    let count = if side.file.kind == "pdf" { 1 } else { 3 };
                    for _ in 0..count {
                        side.key(key);
                    }
                } else if y == 2 {
                    if x >= self.size.w.saturating_sub(4) {
                        self.close_file()
                    } else if let Some(&(_, _, key)) =
                        side.buttons.iter().find(|(l, r, _)| x >= *l && x < *r)
                    {
                        side.key(key);
                    }
                }
                return Ok(());
            }
            side.focus = false;
        }
        if b >= 64 {
            return self.move_by(if b == 64 { -3 } else { 3 });
        }
        let clicked = self
            .targets
            .iter()
            .find(|t| y >= t.y && y < t.y + t.h && x >= t.x && x < t.x + t.w)
            .cloned();
        if let Some(t) = clicked {
            self.focus = Some(t.at);
            if t.link.is_some() {
                self.open_file(&t)?
            } else if self.history.activity() && self.history.message((t.at.0).0)?.0 == "tool" {
                self.tools = !self.tools;
                self.reflow()
            }
        } else if let Some(t) = self
            .targets
            .iter()
            .rev()
            .find(|t| y >= t.y && t.link.is_none())
        {
            self.focus = Some(t.at)
        }
        Ok(())
    }
    pub fn step(&mut self) {
        if self.seeking && self.history.seek() {
            self.top = Some((self.history.first, 0));
            self.focus = None;
            self.seeking = false;
        }
    }
    fn matcher(&self) -> Option<regex::Regex> {
        if self.query.is_empty() {
            return None;
        }
        regex::RegexBuilder::new(&regex::escape(&self.query))
            .case_insensitive(true)
            .build()
            .ok()
    }
    fn find(&mut self, back: bool) -> Result<(), String> {
        let Some(re) = self.matcher() else {
            return Ok(());
        };
        let mut i = self.hit.unwrap_or(if back {
            self.history.end
        } else {
            self.history.first - 1
        });
        self.anchor = None;
        loop {
            i += if back { -1 } else { 1 };
            if i >= self.history.end || (i < self.history.first && !self.history.older()) {
                self.status = "더 이상 일치하는 메시지가 없습니다".into();
                self.hit = None;
                return Ok(());
            }
            let msg = self.history.message(i)?;
            if msg.0 == "image" || !re.is_match(&msg.1) {
                continue;
            }
            if msg.0 == "tool" && !self.tools {
                self.tools = true;
                self.reflow()
            }
            let j = self
                .blocks(i)?
                .iter()
                .position(|b| match b {
                    Row::Text(t) | Row::Math(t) => re.is_match(&plain(t)),
                    Row::Links(v, _) => v.iter().any(|(n, r)| re.is_match(n) || re.is_match(r)),
                    Row::Image(_) => false,
                })
                .unwrap_or(0);
            self.top = Some((i, j));
            self.focus = Some(Focus((i, j), 0));
            self.hit = Some(i);
            self.follow = false;
            self.status = format!("검색  {}   n/N 이동", self.query);
            return Ok(());
        }
    }
    fn choose(&mut self, k: Key) {
        let v: Vec<_> = self
            .targets
            .iter()
            .filter(|t| k != Tab || t.link.is_some())
            .map(|t| t.at)
            .collect();
        if v.is_empty() {
            return;
        }
        let back = matches!(k, Left | Char('['));
        let next = if let Some(i) = v.iter().position(|&t| Some(t) == self.focus) {
            if back {
                (i + v.len() - 1) % v.len()
            } else {
                (i + 1) % v.len()
            }
        } else if back {
            v.len() - 1
        } else {
            0
        };
        self.focus = Some(v[next])
    }
    fn clipboard(&mut self, tex: bool) -> Result<(), String> {
        let selected = self
            .focus
            .or_else(|| {
                if tex {
                    self.targets.iter().find(|t| t.math).map(|t| t.at)
                } else {
                    self.targets
                        .iter()
                        .rev()
                        .find(|t| t.link.is_none())
                        .map(|t| t.at)
                }
            })
            .ok_or("[ ] 로 항목을 선택하세요")?;
        let Focus((i, j), _) = selected;
        if tex {
            let rows = self.blocks(i)?;
            match rows.get(j) {
                Some(Row::Math(s)) => copy(s)?,
                _ => return Err("[ ] 로 수식을 선택하세요".into()),
            }
            self.status = "LaTeX 복사 완료".into();
        } else {
            let item = self.history.message(i)?;
            if item.0 == "image" {
                return Err("이미지 본문은 복사할 수 없습니다".into());
            }
            copy(&item.1)?;
            self.status = "메시지 복사 완료".into()
        }
        Ok(())
    }
    pub fn key(&mut self, k: Key) -> Result<bool, String> {
        self.status.clear();
        self.seeking = false;
        if k == Quit {
            return Ok(true);
        }
        if let Some(q) = &mut self.search {
            match k {
                Esc => self.search = None,
                Enter => {
                    self.query = self.search.take().unwrap();
                    self.highlight = self.matcher();
                    self.hit = None;
                    self.find(true)?
                }
                Back => {
                    q.pop();
                }
                Char(c) if q.len() < 512 => q.push(c),
                _ => {}
            }
            return Ok(false);
        }
        if matches!(k, Char('q' | 'Q')) {
            return Ok(true);
        }
        if let Mouse(x, y, b) = k {
            self.mouse(x, y, b)?;
            return Ok(false);
        }
        if let Some(side) = &mut self.side {
            match k {
                Esc => {
                    self.close_file();
                    return Ok(false);
                }
                Tab => {
                    if self.divider != 1 {
                        side.focus = !side.focus;
                    }
                    return Ok(false);
                }
                Char('<' | '>') => {
                    let current = 100 * self.divider / self.size.w.max(1);
                    self.split = (if k == Char('<') {
                        current.saturating_sub(5)
                    } else {
                        current + 5
                    })
                    .clamp(35, 70);
                    self.resize(self.size);
                    return Ok(false);
                }
                _ => {}
            }
            if side.focus && side.key(k) {
                return Ok(false);
            }
            if self.divider == 1 && !matches!(k, Char('?' | 't' | 'T')) {
                return Ok(false);
            }
            if k == Char('/') {
                side.focus = false
            }
        }
        match k{
            Esc=>return Ok(true),
            Up|Char('k')=>self.move_by(-1)?,
            Down|Char('j')=>self.move_by(1)?,
            PgDown|PgUp|Char(' ')=>self.move_by(self.visible.saturating_sub(2).max(1) as isize*if k==PgUp{-1}else{1})?,
            Char('g')=>{self.follow=false;self.anchor=None;self.seeking=true;self.step()}
            Char('G')=>{
                if self.history.first<0{self.history.reload(false)?;self.reflow();self.hit=None;}
                self.follow=true;self.anchor=None;self.focus=None
            }
            Char('T'|'t')=>{
                if self.history.activity()&&k==Char('t'){self.tools=!self.tools}
                else{
                    self.history.reload(true)?;self.side=None;self.anchor=None;self.resize(self.size);
                    self.top=None;self.follow=true;self.tools=false;self.hit=None;self.query.clear();self.highlight=None;
                    self.status=if self.history.activity(){"전체 기록 · t 도구 펼치기".into()}else{"질문과 최종 답변".into()};
                }
                self.reflow();
            }
            Char('l'|'L')=>{self.raw=!self.raw;self.reflow()}
            Tab|Char('['|']')|Left|Right=>self.choose(k),
            Enter=>{
                let link=self.targets.iter().find(|t|t.link.is_some()&&(self.focus.is_none()||Some(t.at)==self.focus)).cloned();
                if let Some(t)=link{self.open_file(&t)?}
            }
            Char('/')=>self.search=Some(String::new()),
            Char('n'|'N')=>self.find(k==Char('n'))?,
            Char('c'|'C')=>self.clipboard(true)?,
            Char('y'|'Y')=>self.clipboard(false)?,
            Char('+'|'='|'-'|'0')=>{
                self.zoom=match k{Char('0')=>1.,Char('-')=>self.zoom-0.2,_=>self.zoom+0.2}.clamp(0.6,3.);
                self.pics.clear();self.status=format!("확대 {:.0}%",self.zoom*100.);
            }
            Char('?')=>self.status=if self.side.is_some(){"Tab 전환  < > 폭  hjkl 이동  −/+ 확대·축소  Esc 닫기  Q 종료"}else{"g/G 처음·끝   n/N 검색   [ ] 선택   Y 복사   C TeX 복사   L 원문   T 전체 기록   −/+ 확대·축소"}.into(),
            _=>{}
        }
        Ok(false)
    }
}
