//! Message indices survive cache eviction. The log stays pinned to the selected pane.
use hrv::media::Preview;
use hrv::source::{PageRef, Source};
use std::collections::{BTreeMap, VecDeque};
use std::rc::Rc;
use std::time::{Duration, Instant};
pub type Message = (String, String);
struct Page {
    reference: Option<PageRef>,
    len: usize,
    batch: Option<Vec<Rc<Message>>>,
}
pub struct History {
    pub src: Option<Source>,
    pub first: isize,
    pub end: isize,
    pub eof: bool,
    pages: BTreeMap<isize, Page>,
    recent: VecDeque<isize>,
    pub error: String,
    pub demo: String,
}
impl History {
    pub fn new(result: Result<Source, String>) -> Self {
        let (src, error) = match result {
            Ok(s) => (Some(s), String::new()),
            Err(e) => (None, e),
        };
        Self {
            src,
            first: 0,
            end: 0,
            eof: false,
            pages: BTreeMap::new(),
            recent: VecDeque::new(),
            error,
            demo: String::new(),
        }
    }
    pub fn example(mode: &str) -> Self {
        let mut h = Self::new(Err(String::new()));
        h.demo = mode.into();
        h.eof = true;
        let examples: BTreeMap<String, Vec<Message>> =
            serde_json::from_str(include_str!("demo.json")).unwrap();
        let data = if matches!(mode, "math" | "scroll") {
            &examples["math"]
        } else {
            &examples["normal"]
        };
        let count = match mode {
            "large" => 2000,
            "scroll" => 160,
            _ => 1,
        };
        h.add(
            (0..count).flat_map(|_| data.iter().cloned()).collect(),
            false,
        );
        h
    }
    pub fn activity(&self) -> bool {
        self.src.as_ref().is_some_and(|s| s.activity)
    }
    pub fn slow(&self) -> bool {
        self.src.as_ref().is_some_and(|s| s.remote || s.replace)
    }
    fn clear(&mut self) {
        self.pages.clear();
        self.recent.clear();
        self.first = 0;
        self.end = 0;
        self.eof = false;
        self.error.clear()
    }
    fn keep(&mut self, k: isize) {
        self.recent.retain(|&i| i != k);
        self.recent.push_back(k);
        while self.recent.len() > 3 {
            if let Some(p) = self.recent.pop_front().and_then(|i| self.pages.get_mut(&i)) {
                if p.reference.is_some() {
                    p.batch = None
                }
            }
        }
    }
    fn add(&mut self, rows: Vec<Message>, older: bool) {
        if rows.is_empty() {
            return;
        }
        let k = if older {
            self.first -= rows.len() as isize;
            self.first
        } else {
            let i = self.end;
            self.end += rows.len() as isize;
            i
        };
        let reference = self.src.as_ref().and_then(|s| s.page_ref);
        self.pages.insert(
            k,
            Page {
                reference,
                len: rows.len(),
                batch: Some(rows.into_iter().map(Rc::new).collect()),
            },
        );
        self.keep(k);
    }
    pub fn message(&mut self, i: isize) -> Result<Rc<Message>, String> {
        let (&k, page) = self
            .pages
            .range_mut(..=i)
            .next_back()
            .ok_or("메시지 위치를 찾을 수 없습니다")?;
        if page.batch.is_none() {
            let batch = self
                .src
                .as_mut()
                .ok_or("기록 없음")?
                .fetch_page(page.reference.ok_or("페이지 없음")?)?;
            if batch.len() != page.len {
                return Err("기록이 변경되었습니다. 다시 열어 주세요.".into());
            }
            page.batch = Some(batch.into_iter().map(Rc::new).collect());
        }
        let item = page
            .batch
            .as_ref()
            .and_then(|b| b.get((i - k) as usize))
            .ok_or("메시지 없음")?
            .clone();
        self.keep(k);
        Ok(item)
    }
    pub fn poll(&mut self) -> (bool, bool) {
        if !self.error.is_empty() {
            return (false, false);
        }
        let Some(src) = self.src.as_mut() else {
            return (false, false);
        };
        let replace = src.replace;
        match src.poll() {
            Ok(v) if !v.is_empty() => {
                if replace {
                    self.clear()
                }
                self.add(v, false);
                (true, replace)
            }
            Ok(_) => (false, false),
            Err(e) => {
                self.error = e;
                (true, false)
            }
        }
    }
    pub fn older(&mut self) -> bool {
        if self.eof {
            return false;
        }
        if let Some(s) = self.src.as_mut() {
            match s.older() {
                Ok(v) if !v.is_empty() => {
                    self.add(v, true);
                    return true;
                }
                Err(e) => self.error = e,
                _ => {}
            }
        }
        self.eof = true;
        false
    }
    pub fn seek(&mut self) -> bool {
        let now = Instant::now();
        while self.older() {
            if now.elapsed() > Duration::from_millis(20) {
                return false;
            }
        }
        true
    }
    pub fn reload(&mut self, toggle: bool) -> Result<(), String> {
        let s = self.src.as_mut().ok_or("예시 화면")?;
        if toggle {
            s.set_activity(!s.activity)?
        } else {
            s.reload_tail()?
        }
        self.clear();
        self.poll();
        Ok(())
    }
    pub fn file(&mut self, reference: &str) -> Result<Preview, String> {
        let src = self.src.as_mut().ok_or("사용 가능한 세션이 없습니다")?;
        if src.remote && !reference.starts_with("data:image/") {
            let (n, data) = src.read_attachment(reference)?;
            Preview::from_bytes(&n, data)
        } else {
            Preview::open(
                reference,
                if src.remote { None } else { src.cwd.as_deref() },
            )
        }
    }
}
