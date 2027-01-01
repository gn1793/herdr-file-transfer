//! Read metadata only for the selected pane's PID(s) and foreground group.
//! No inherited environment or process memory is accessed.
use super::*;
use std::ffi::OsStr;
use std::mem::{size_of, size_of_val};
use std::os::unix::ffi::OsStrExt;

// These two structures and selector are from macOS <sys/proc_info.h>.
// libc exposes vnode_info_path and proc_fdinfo, but not their outer wrapper.
#[repr(C)]
struct VnodeFdWithPath {
    openflags: u32,
    status: u32,
    offset: libc::off_t,
    kind: i32,
    guardflags: u32,
    info: libc::vnode_info_path,
}
const PROC_PIDFDVNODEPATHINFO: i32 = 2;
const PROC_PGRP_ONLY: u32 = 2;

fn paths(pid: i32) -> Option<Vec<PathBuf>> {
    if pid <= 0 {
        return None;
    }
    let mut slots = vec![
        libc::proc_fdinfo {
            proc_fd: 0,
            proc_fdtype: 0
        };
        128
    ];
    loop {
        let bytes = size_of_val(slots.as_slice());
        // SAFETY: slots is a writable array and the byte size corresponds
        // exactly to that allocation. Its elements contain integers only.
        let used = unsafe {
            libc::proc_pidinfo(
                pid,
                libc::PROC_PIDLISTFDS,
                0,
                slots.as_mut_ptr().cast(),
                bytes as i32,
            )
        };
        if used <= 0 {
            return None;
        }
        if (used as usize) < bytes {
            slots.truncate(used as usize / size_of::<libc::proc_fdinfo>());
            break;
        }
        if slots.len() >= 8192 {
            return None;
        }
        slots.resize(
            slots.len() * 2,
            libc::proc_fdinfo {
                proc_fd: 0,
                proc_fdtype: 0,
            },
        );
    }
    let mut out = Vec::new();
    for fd in slots {
        if fd.proc_fdtype != libc::PROX_FDTYPE_VNODE as u32 {
            continue;
        }
        // SAFETY: VnodeFdWithPath is a C-compatible, integer-only struct.
        // Check the kernel's result size before consuming the path field.
        let mut info: VnodeFdWithPath = unsafe { std::mem::zeroed() };
        let bytes = size_of_val(&info) as i32;
        let used = unsafe {
            libc::proc_pidfdinfo(
                pid,
                fd.proc_fd,
                PROC_PIDFDVNODEPATHINFO,
                (&mut info as *mut VnodeFdWithPath).cast(),
                bytes,
            )
        };
        if used != bytes {
            continue;
        }
        let raw = info.info.vip_path;
        let bytes: Vec<u8> = raw
            .iter()
            .flatten()
            .copied()
            .take_while(|&c| c != 0)
            .map(|x| x as u8)
            .collect();
        if bytes.first() == Some(&b'/') {
            out.push(PathBuf::from(OsStr::from_bytes(&bytes)))
        }
    }
    (!out.is_empty()).then_some(out)
}

pub(super) fn descriptors(pids: &[u64]) -> Option<Vec<PathBuf>> {
    let mut paths_all = Vec::new();
    for &pid in pids {
        paths_all.extend(paths(pid.try_into().ok()?)?)
    }
    Some(paths_all)
}

pub(super) fn children(group: u64, parents: &[u64], tty: &str) -> Option<Vec<u64>> {
    let pgid: u32 = group.try_into().ok()?;
    if pgid == 0 || parents.is_empty() {
        return None;
    }
    let mut pids = [0i32; 128];
    let bytes = size_of_val(&pids) as i32;
    // SAFETY: the kernel receives the exact size of the PID output buffer.
    let used =
        unsafe { libc::proc_listpids(PROC_PGRP_ONLY, pgid, pids.as_mut_ptr().cast(), bytes) };
    if used <= 0 || used >= bytes {
        return None;
    }
    let mut children = Vec::new();
    for pid in pids.into_iter().filter(|&p| p > 0) {
        // SAFETY: proc_bsdinfo contains only integer fields and fixed arrays.
        let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
        let n = size_of_val(&info) as i32;
        let len = unsafe {
            libc::proc_pidinfo(
                pid,
                libc::PROC_PIDTBSDINFO,
                0,
                (&mut info as *mut libc::proc_bsdinfo).cast(),
                n,
            )
        };
        if len != n
            || info.pbi_pgid != pgid
            || info.pbi_pid != pid as u32
            || !parents.contains(&u64::from(info.pbi_ppid))
        {
            continue;
        }
        let name = info
            .pbi_comm
            .iter()
            .take_while(|&&b| b != 0)
            .map(|&b| b as u8);
        if !name.eq(b"codex".iter().copied()) {
            continue;
        }
        let owned = paths(pid)?.iter().any(|p| {
            re!(r"^/dev/ttys\d+$").is_match(&p.to_string_lossy())
                && (tty.is_empty() || p.file_name() == Path::new(tty).file_name())
        });
        if owned {
            children.push(pid as u64)
        }
    }
    (!children.is_empty()).then_some(children)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_own_fixture_descriptor() {
        let dir = crate::source::tests::Temp::new();
        let file = dir.0.join("fd-test.log");
        let _fp = File::create(&file).unwrap();
        let paths = descriptors(&[std::process::id() as u64]).unwrap();
        assert!(paths.contains(&file.canonicalize().unwrap()));
    }
}
