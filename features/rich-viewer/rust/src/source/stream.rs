//! File offsets refer only to complete records. Never cache the whole transcript.
use super::records::Protocol;
use super::*;
use std::io::{BufRead, BufReader, Seek, SeekFrom};
use std::os::unix::fs::FileExt;

pub(super) struct Log {
    fp: File,
    agent: Agent,
    protocol: Protocol,
    hi: Option<u64>,
    lo: u64,
    skip: bool,
}
type Batch = (Rows, Option<PageRef>);

impl Log {
    pub(super) fn open(path: &Path, agent: Agent, sid: Option<&str>) -> Result<Self> {
        let fp = File::open(path).map_err(|_| INVALID)?;
        if !fp.metadata().map_err(|_| INVALID)?.is_file() {
            return Err(INVALID.into());
        }
        let log = Self {
            fp,
            agent,
            protocol: Protocol::Unknown,
            hi: None,
            lo: 0,
            skip: false,
        };
        if let Some(id) = sid {
            log.verify(id)?
        }
        Ok(log)
    }

    fn verify(&self, sid: &str) -> Result<()> {
        let mut reader = BufReader::new(&self.fp);
        let mut buf = Vec::new();
        for _ in 0..32 {
            buf.clear();
            reader
                .by_ref()
                .take((LIMIT + 1) as u64)
                .read_until(b'\n', &mut buf)
                .map_err(|_| INVALID)?;
            if buf.len() > LIMIT || buf.is_empty() {
                break;
            }
            let record: Value = serde_json::from_slice(&buf).map_err(|_| INVALID)?;
            if self.agent == Agent::Codex {
                let meta = &record["payload"];
                if record["type"] == "session_meta"
                    && (meta["id"] == sid || meta["session_id"] == sid)
                {
                    return Ok(());
                }
                break;
            }
            if !record["sessionId"].is_null() {
                if record["sessionId"] == sid {
                    return Ok(());
                }
                break;
            }
        }
        Err(INVALID.into())
    }

    pub(super) fn reset(&mut self) {
        self.hi = None;
        self.lo = 0;
        self.skip = false;
    }

    pub(super) fn poll(&mut self, activity: bool) -> Result<Batch> {
        let end = self.fp.metadata().map_err(|_| INVALID)?.len();
        if self.hi == Some(end) {
            return Ok((vec![], None));
        }
        if end > 0 && self.agent == Agent::Codex && self.protocol == Protocol::Unknown {
            let n = end.min(256 << 10);
            let m = (end - n).min(128 << 10);
            let mut buf = vec![0; (n + m) as usize];
            self.fp
                .read_exact_at(&mut buf[..n as usize], 0)
                .map_err(|_| CHANGED)?;
            self.fp
                .read_exact_at(&mut buf[n as usize..], end - m)
                .map_err(|_| CHANGED)?;
            self.protocol = Protocol::detect(&buf);
        }
        let Some(start) = self.hi else {
            // A writer may be midway through appending a line.
            let mut tail = end;
            let mut buf = vec![0; PAGE.min(end as usize)];
            while tail > 0 {
                let start = tail.saturating_sub(PAGE as u64);
                let part = &mut buf[..(tail - start) as usize];
                self.fp.read_exact_at(part, start).map_err(|_| CHANGED)?;
                if let Some(pos) = part.iter().rposition(|&v| v == b'\n') {
                    tail = start + pos as u64 + 1;
                    break;
                }
                tail = start;
            }
            self.hi = Some(tail);
            self.lo = tail;
            return self.older(activity);
        };
        if end < start {
            return Err(CHANGED.into());
        }
        let mut page = PageRef {
            start,
            end,
            skip: self.skip,
            activity,
        };
        let (rows, hi, skip) = self.read(page, true)?;
        page.end = hi;
        self.hi = Some(hi);
        self.skip = skip;
        Ok((rows, Some(page)))
    }

    pub(super) fn older(&mut self, activity: bool) -> Result<Batch> {
        if self.lo == 0 {
            return Ok((vec![], None));
        }
        let mut buf = vec![0; PAGE];
        while self.lo > 0 {
            let end = self.lo;
            let mut start = end.saturating_sub(PAGE as u64);
            let mut empty = false;
            while start > 0 {
                self.fp
                    .read_exact_at(&mut buf, start - 1)
                    .map_err(|_| CHANGED)?;
                if let Some(n) = buf.iter().position(|&b| b == b'\n') {
                    empty = !activity
                        && start + PAGE as u64 == end
                        && !self.protocol.candidate(&buf[n + 1..]);
                    start += n as u64;
                    break;
                }
                start = start.saturating_sub(PAGE as u64);
            }
            self.lo = start;
            if empty {
                continue;
            }
            let page = PageRef {
                start,
                end,
                skip: false,
                activity,
            };
            let rows = self.fetch(page)?;
            if !rows.is_empty() {
                return Ok((rows, Some(page)));
            }
        }
        Ok((vec![], None))
    }

    pub(super) fn fetch(&self, page: PageRef) -> Result<Rows> {
        let (rows, end, _) = self.read(page, false)?;
        if end != page.end {
            return Err(CHANGED.into());
        }
        Ok(rows)
    }

    fn read(&self, page: PageRef, forward: bool) -> Result<(Rows, u64, bool)> {
        let mut reader = BufReader::with_capacity(32 << 10, &self.fp);
        reader
            .seek(SeekFrom::Start(page.start))
            .map_err(|_| INVALID)?;
        let mut pos = page.start;
        let mut skip = page.skip;
        let mut buf = Vec::new();
        let mut rows = Vec::new();
        while pos < page.end {
            buf.clear();
            let max = if skip { 64 << 10 } else { LIMIT + 1 };
            let limit = (page.end - pos).min(max as u64);
            let n = reader
                .by_ref()
                .take(limit)
                .read_until(b'\n', &mut buf)
                .map_err(|_| INVALID)?;
            if n == 0 {
                return Err(CHANGED.into());
            }
            let complete = buf.last() == Some(&b'\n');
            if n > LIMIT || skip {
                if !skip && page.activity {
                    rows.push(("tool".into(), "4 MiB를 넘는 단일 레코드 생략".into()))
                }
                skip = !complete;
            } else if !complete {
                break;
            } else if page.activity || self.protocol.candidate(&buf) {
                if let Ok(record) = serde_json::from_slice::<Value>(&buf) {
                    records::decode(&record, self.agent, self.protocol, page.activity, &mut rows)
                }
            }
            pos += n as u64;
            let budget = if rows.is_empty() { 8 << 20 } else { PAGE };
            if forward && pos - page.start >= budget as u64 {
                break;
            }
        }
        Ok((rows, pos, skip))
    }
}
