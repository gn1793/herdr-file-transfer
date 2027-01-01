// Bounded pipes for the MathJax protocol and single-use rasterizers.
// Neither an invalid request nor a stalled child should wedge the terminal.
use std::fs::File;
use std::io::{self, BufRead, BufReader, ErrorKind, Write};
use std::os::fd::{AsRawFd, RawFd};
use std::process::{Child, ChildStdout, Command, Stdio};
use std::time::{Duration, Instant};

pub(super) enum Input<'a> {
    Bytes(&'a [u8]),
    File(&'a File),
}

pub(super) struct Pipe {
    child: Child,
    output: BufReader<ChildStdout>,
    deadline: Instant,
}

fn nonblocking(fd: RawFd) -> io::Result<()> {
    // SAFETY: Both operations refer to a live pipe owned by the caller.
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFL);
        if flags < 0 || libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) < 0 {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

fn wait(fd: RawFd, event: i16, deadline: Instant) -> io::Result<()> {
    let mut poll = libc::pollfd {
        fd,
        events: event,
        revents: 0,
    };
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(ErrorKind::TimedOut.into());
        }
        // SAFETY: poll points to exactly one live descriptor record.
        let result = unsafe { libc::poll(&mut poll, 1, remaining.as_millis() as i32 + 1) };
        if result > 0 {
            return Ok(());
        }
        if result == 0 {
            return Err(ErrorKind::TimedOut.into());
        }
        let error = io::Error::last_os_error();
        if error.kind() != ErrorKind::Interrupted {
            return Err(error);
        }
    }
}

impl Pipe {
    pub(super) fn spawn(cmd: &mut Command, file: Option<&File>) -> io::Result<Self> {
        let input = match file {
            Some(f) => Stdio::from(f.try_clone()?),
            None => Stdio::piped(),
        };
        let mut child = cmd
            .stdin(input)
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let output = BufReader::with_capacity(32768, child.stdout.take().expect("piped stdout"));
        let pipe = Self {
            child,
            output,
            deadline: Instant::now() + Duration::from_secs(5),
        };
        if let Some(ref stdin) = pipe.child.stdin {
            nonblocking(stdin.as_raw_fd())?;
        }
        nonblocking(pipe.output.get_ref().as_raw_fd())?;
        Ok(pipe)
    }

    pub(super) fn send(&mut self, mut bytes: &[u8]) -> io::Result<()> {
        self.deadline = Instant::now() + Duration::from_secs(5);
        let writer = self.child.stdin.as_mut().ok_or(ErrorKind::BrokenPipe)?;
        while !bytes.is_empty() {
            match writer.write(bytes) {
                Ok(0) => return Err(ErrorKind::WriteZero.into()),
                Ok(n) => bytes = &bytes[n..],
                Err(e) if e.kind() == ErrorKind::WouldBlock => {
                    wait(writer.as_raw_fd(), libc::POLLOUT, self.deadline)?
                }
                Err(e) if e.kind() == ErrorKind::Interrupted => (),
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }

    // A newline-terminated message, an exact byte count, or the rest of stdout.
    fn receive(&mut self, limit: usize, line: bool, exact: bool) -> io::Result<Vec<u8>> {
        let mut out = Vec::with_capacity(if exact { limit } else { limit.min(16384) });
        let fd = self.output.get_ref().as_raw_fd();
        loop {
            let data = match self.output.fill_buf() {
                Ok(buf) => buf,
                Err(e) if e.kind() == ErrorKind::WouldBlock => {
                    wait(fd, libc::POLLIN, self.deadline)?;
                    continue;
                }
                Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                Err(e) => return Err(e),
            };
            if data.is_empty() {
                if exact || line {
                    return Err(ErrorKind::UnexpectedEof.into());
                }
                return Ok(out);
            }
            let end = if line {
                data.iter().position(|&b| b == b'\n')
            } else {
                None
            };
            let mut n = end.unwrap_or(data.len());
            if exact {
                n = n.min(limit - out.len());
            }
            if n + out.len() > limit {
                return Err(ErrorKind::InvalidData.into());
            }
            out.extend_from_slice(&data[..n]);
            self.output.consume(n + usize::from(end.is_some()));
            if end.is_some() || (exact && out.len() == limit) {
                return Ok(out);
            }
        }
    }

    pub(super) fn line(&mut self, limit: usize) -> io::Result<String> {
        String::from_utf8(self.receive(limit, true, false)?)
            .map_err(|_| ErrorKind::InvalidData.into())
    }

    pub(super) fn bytes(&mut self, n: usize) -> io::Result<Vec<u8>> {
        if n == 0 {
            return Ok(Vec::new());
        }
        self.receive(n, false, true)
    }
}

impl Drop for Pipe {
    fn drop(&mut self) {
        self.child.stdin.take();
        if !matches!(self.child.try_wait(), Ok(Some(_))) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

pub(super) fn run(cmd: &mut Command, input: Input<'_>, cap: usize) -> Result<Vec<u8>, String> {
    let result = (|| -> io::Result<Vec<u8>> {
        let mut pipe = match input {
            Input::File(file) => Pipe::spawn(cmd, Some(file))?,
            Input::Bytes(data) => {
                let mut pipe = Pipe::spawn(cmd, None)?;
                pipe.send(data)?;
                pipe.child.stdin.take();
                pipe
            }
        };
        let out = pipe.receive(cap, false, false)?;
        loop {
            if let Some(status) = pipe.child.try_wait()? {
                if status.success() {
                    return Ok(out);
                }
                return Err(ErrorKind::InvalidData.into());
            }
            if Instant::now() > pipe.deadline {
                return Err(ErrorKind::TimedOut.into());
            }
            std::thread::sleep(Duration::from_millis(1));
        }
    })();
    result.map_err(|e| match e.kind() {
        ErrorKind::TimedOut => "이미지 변환 시간 초과".to_owned(),
        ErrorKind::NotFound => format!(
            "렌더러 필요 · {}",
            cmd.get_program()
                .to_string_lossy()
                .rsplit('/')
                .next()
                .unwrap_or("")
        ),
        _ => "미리보기 변환 실패 · 형식과 렌더러를 확인하세요".to_owned(),
    })
}
