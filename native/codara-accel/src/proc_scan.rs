//! Direct OS process table and TTY process readers (zero subprocess spawns).
//!
//! - Linux: direct `/proc` scan using `openat` + reusable stack buffer.
//! - macOS: `proc_listallpids` + `proc_pidinfo(PROC_PIDTBSDINFO)` + `KERN_PROCARGS2`.
//! - Windows: `CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)`.

pub struct ProcessInfo {
    pub pid: u32,
    pub ppid: u32,
    pub session_id: u32,
    pub process_group_id: u32,
    pub zombie: bool,
    pub command: String,
    pub args: String,
    pub start_ticks: u64,
}

pub struct TtyProcessInfo {
    pub pid: u32,
    pub ppid: u32,
    pub pgid: u32,
    pub stat: String,
    pub start_ticks: u64,
}

#[cfg(target_os = "linux")]
mod platform {
    use super::{ProcessInfo, TtyProcessInfo};
    use std::ffi::{c_char, c_int};
    use std::os::unix::fs::MetadataExt;

    const MAX_CMDLINE_BYTES: usize = 256 * 1024;

    struct ParsedStat<'a> {
        comm: &'a [u8],
        ppid: u32,
        session_id: u32,
        process_group_id: u32,
        zombie: bool,
        has_mm: bool,
        start_ticks: u64,
    }

    enum ProcRead<T> {
        Ok(T),
        Exited,
        Denied,
        Failed,
    }

    #[inline]
    fn is_exited_errno(err: i32) -> bool {
        err == libc::ENOENT || err == libc::ESRCH
    }

    #[inline]
    fn is_denied_errno(err: i32) -> bool {
        err == libc::EACCES || err == libc::EPERM
    }

    #[inline]
    fn parse_u32_ascii(bytes: &[u8]) -> Option<u32> {
        if bytes.is_empty() {
            return None;
        }
        let mut val: u32 = 0;
        for &b in bytes {
            if !b.is_ascii_digit() {
                return None;
            }
            val = val.checked_mul(10)?.checked_add((b - b'0') as u32)?;
        }
        Some(val)
    }

    #[inline]
    fn parse_u64_ascii(bytes: &[u8]) -> Option<u64> {
        if bytes.is_empty() {
            return None;
        }
        let mut val: u64 = 0;
        for &b in bytes {
            if !b.is_ascii_digit() {
                return None;
            }
            val = val.checked_mul(10)?.checked_add((b - b'0') as u64)?;
        }
        Some(val)
    }

    #[inline]
    fn parse_i64_ascii(bytes: &[u8]) -> Option<i64> {
        if bytes.is_empty() {
            return None;
        }
        let (neg, digits) = if bytes[0] == b'-' {
            (true, &bytes[1..])
        } else {
            (false, bytes)
        };
        if digits.is_empty() {
            return None;
        }
        let mut val: i64 = 0;
        for &b in digits {
            if !b.is_ascii_digit() {
                return None;
            }
            val = val.checked_mul(10)?.checked_add((b - b'0') as i64)?;
        }
        Some(if neg { -val } else { val })
    }

    fn parse_proc_stat(buf: &[u8]) -> Option<ParsedStat<'_>> {
        let open = memchr::memchr(b'(', buf)?;
        let close = memchr::memrchr(b')', buf)?;
        if close <= open || close + 2 >= buf.len() {
            return None;
        }
        let comm = &buf[open + 1..close];
        let rest = &buf[close + 2..];

        let mut field_idx = 0usize;
        let mut start = 0usize;
        let mut state: u8 = 0;
        let mut ppid: u32 = 0;
        let mut process_group_id: u32 = 0;
        let mut session_id: u32 = 0;
        let mut single_thread = false;
        let mut start_ticks: u64 = 0;
        let mut have_start = false;

        let len = rest.len();
        while start < len {
            let end = match memchr::memchr(b' ', &rest[start..]) {
                Some(rel) => start + rel,
                None => {
                    let mut e = len;
                    while e > start && (rest[e - 1] == b'\n' || rest[e - 1] == b'\r') {
                        e -= 1;
                    }
                    e
                }
            };
            let token = &rest[start..end];
            match field_idx {
                0 => state = *token.first().unwrap_or(&0),
                1 => ppid = parse_u32_ascii(token).unwrap_or(0),
                2 => process_group_id = parse_u32_ascii(token).unwrap_or(0),
                3 => session_id = parse_u32_ascii(token).unwrap_or(0),
                // A zombie runs nothing only when it is alone in its thread group.
                17 => single_thread = token == b"1",
                19 => {
                    start_ticks = parse_u64_ascii(token)?;
                    have_start = true;
                }
                20 => {
                    // Field 20 is vsize: 0 iff task->mm is NULL (kernel threads and
                    // zombies), whose /proc/<pid>/cmdline is always empty.
                    let has_mm = token != b"0";
                    return Some(ParsedStat {
                        comm,
                        ppid,
                        session_id,
                        process_group_id,
                        zombie: state == b'Z' && single_thread,
                        has_mm,
                        start_ticks,
                    });
                }
                _ => {}
            }
            field_idx += 1;
            if end >= len {
                break;
            }
            start = end + 1;
        }
        if have_start {
            return Some(ParsedStat {
                comm,
                ppid,
                session_id,
                process_group_id,
                zombie: state == b'Z' && single_thread,
                has_mm: true,
                start_ticks,
            });
        }
        None
    }

    fn parse_proc_stat_tty(buf: &[u8], target_rdev: u32) -> Option<(u8, u32, u32, u32, i64, u64)> {
        let close = memchr::memrchr(b')', buf)?;
        if close + 2 >= buf.len() {
            return None;
        }
        let rest = &buf[close + 2..];
        let mut field_idx = 0usize;
        let mut start = 0usize;
        let mut state: u8 = b'?';
        let mut ppid: u32 = 0;
        let mut pgid: u32 = 0;
        let mut session: u32 = 0;
        let mut tpgid: i64 = 0;

        let len = rest.len();
        while start < len {
            let end = match memchr::memchr(b' ', &rest[start..]) {
                Some(rel) => start + rel,
                None => {
                    let mut e = len;
                    while e > start && (rest[e - 1] == b'\n' || rest[e - 1] == b'\r') {
                        e -= 1;
                    }
                    e
                }
            };
            let token = &rest[start..end];
            match field_idx {
                0 => state = *token.first().unwrap_or(&b'?'),
                1 => ppid = parse_u32_ascii(token).unwrap_or(0),
                2 => pgid = parse_u32_ascii(token).unwrap_or(0),
                3 => session = parse_u32_ascii(token).unwrap_or(0),
                4 => {
                    let tty_nr = parse_i64_ascii(token).unwrap_or(0);
                    if tty_nr == 0 || (tty_nr as u32) != target_rdev {
                        return None;
                    }
                }
                5 => tpgid = parse_i64_ascii(token).unwrap_or(0),
                19 => {
                    let start_ticks = parse_u64_ascii(token)?;
                    return Some((state, ppid, pgid, session, tpgid, start_ticks));
                }
                _ => {}
            }
            field_idx += 1;
            if end >= len {
                break;
            }
            start = end + 1;
        }
        None
    }

    #[inline]
    fn format_proc_rel_path(buf: &mut [u8; 32], pid_bytes: &[u8], suffix: &[u8]) -> Option<*const c_char> {
        let total = pid_bytes.len() + 1 + suffix.len() + 1;
        if total > buf.len() {
            return None;
        }
        buf[..pid_bytes.len()].copy_from_slice(pid_bytes);
        buf[pid_bytes.len()] = b'/';
        let off = pid_bytes.len() + 1;
        buf[off..off + suffix.len()].copy_from_slice(suffix);
        buf[off + suffix.len()] = 0;
        Some(buf.as_ptr() as *const c_char)
    }

    #[inline]
    unsafe fn read_fd_small_status(
        dirfd: c_int,
        rel_path: *const c_char,
        stack_buf: &mut [u8; 4096],
    ) -> ProcRead<usize> {
        let fd = libc::openat(dirfd, rel_path, libc::O_RDONLY | libc::O_CLOEXEC);
        if fd < 0 {
            let err = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
            return if is_exited_errno(err) { ProcRead::Exited } else { ProcRead::Failed };
        }
        let mut total = 0usize;
        while total < stack_buf.len() {
            let n = libc::read(
                fd,
                stack_buf[total..].as_mut_ptr() as *mut libc::c_void,
                stack_buf.len() - total,
            );
            if n < 0 {
                let err = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
                if err == libc::EINTR {
                    continue;
                }
                libc::close(fd);
                return if is_exited_errno(err) { ProcRead::Exited } else { ProcRead::Failed };
            }
            if n == 0 {
                break;
            }
            total += n as usize;
            // /proc/<pid>/stat is a single seq_file line ending with LF; avoid a
            // redundant second read() syscall just to observe EOF.
            if total < stack_buf.len() && stack_buf[total - 1] == b'\n' {
                break;
            }
        }
        libc::close(fd);
        ProcRead::Ok(total)
    }

    #[inline]
    unsafe fn read_fd_small(dirfd: c_int, rel_path: *const c_char, stack_buf: &mut [u8; 4096]) -> Option<usize> {
        match read_fd_small_status(dirfd, rel_path, stack_buf) {
            ProcRead::Ok(n) => Some(n),
            ProcRead::Exited | ProcRead::Denied | ProcRead::Failed => None,
        }
    }

    unsafe fn read_cmdline(
        dirfd: c_int,
        rel_path: *const c_char,
        stack_buf: &mut [u8; 4096],
        spill_buf: &mut Vec<u8>,
    ) -> ProcRead<String> {
        let fd = libc::openat(dirfd, rel_path, libc::O_RDONLY | libc::O_CLOEXEC);
        if fd < 0 {
            let err = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
            if is_exited_errno(err) {
                return ProcRead::Exited;
            }
            if is_denied_errno(err) {
                return ProcRead::Denied;
            }
            return ProcRead::Failed;
        }
        let mut total = 0usize;
        let mut spilled = false;
        spill_buf.clear();

        loop {
            if !spilled {
                let n = libc::read(
                    fd,
                    stack_buf[total..].as_mut_ptr() as *mut libc::c_void,
                    stack_buf.len() - total,
                );
                if n < 0 {
                    let err = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
                    if err == libc::EINTR {
                        continue;
                    }
                    libc::close(fd);
                    if is_exited_errno(err) {
                        return ProcRead::Exited;
                    }
                    if is_denied_errno(err) {
                        return ProcRead::Denied;
                    }
                    return ProcRead::Failed;
                }
                if n == 0 {
                    break;
                }
                total += n as usize;
                if total == stack_buf.len() {
                    spilled = true;
                    spill_buf.extend_from_slice(&stack_buf[..total]);
                } else {
                    // Linux proc_pid_cmdline_read copies up to count bytes in one call;
                    // a short read under 4 KiB has already reached arg_end.
                    break;
                }
            } else {
                if spill_buf.len() >= MAX_CMDLINE_BYTES {
                    break;
                }
                let prev_len = spill_buf.len();
                let chunk = 4096.min(MAX_CMDLINE_BYTES - prev_len);
                spill_buf.resize(prev_len + chunk, 0);
                let n = libc::read(
                    fd,
                    spill_buf[prev_len..].as_mut_ptr() as *mut libc::c_void,
                    chunk,
                );
                if n < 0 {
                    let err = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
                    if err == libc::EINTR {
                        spill_buf.truncate(prev_len);
                        continue;
                    }
                    libc::close(fd);
                    if is_exited_errno(err) {
                        return ProcRead::Exited;
                    }
                    if is_denied_errno(err) {
                        return ProcRead::Denied;
                    }
                    return ProcRead::Failed;
                }
                if n == 0 {
                    spill_buf.truncate(prev_len);
                    break;
                }
                spill_buf.truncate(prev_len + n as usize);
                if (n as usize) < chunk {
                    break;
                }
            }
        }
        libc::close(fd);

        let raw: &mut [u8] = if spilled {
            spill_buf.as_mut_slice()
        } else {
            &mut stack_buf[..total]
        };
        let mut end = raw.len();
        while end > 0 && raw[end - 1] == 0 {
            end -= 1;
        }
        if end == 0 {
            return ProcRead::Ok(String::new());
        }
        let slice = &mut raw[..end];
        for b in slice.iter_mut() {
            if *b == 0 {
                *b = b' ';
            }
        }
        ProcRead::Ok(String::from_utf8_lossy(slice).into_owned())
    }

    fn scan_pid_slice(
        dirfd: c_int,
        pids: &[(u32, [u8; 12], u8)],
        include_cmdline: bool,
        failed: &std::sync::atomic::AtomicBool,
    ) -> Vec<ProcessInfo> {
        let mut out = Vec::with_capacity(pids.len());
        let mut path_buf = [0u8; 32];
        let mut stat_buf = [0u8; 4096];
        let mut cmd_buf = [0u8; 4096];
        let mut cmd_spill = Vec::new();

        for &(pid, ref pid_arr, pid_len) in pids {
            if failed.load(std::sync::atomic::Ordering::Relaxed) {
                break;
            }
            let pid_bytes = &pid_arr[..pid_len as usize];
            let stat_path = match format_proc_rel_path(&mut path_buf, pid_bytes, b"stat") {
                Some(p) => p,
                None => continue,
            };
            let stat_len = match unsafe { read_fd_small_status(dirfd, stat_path, &mut stat_buf) } {
                ProcRead::Ok(n) if n > 0 => n,
                ProcRead::Ok(_) | ProcRead::Exited => continue,
                ProcRead::Denied | ProcRead::Failed => {
                    failed.store(true, std::sync::atomic::Ordering::Relaxed);
                    break;
                }
            };
            let parsed = match parse_proc_stat(&stat_buf[..stat_len]) {
                Some(p) => p,
                None => {
                    failed.store(true, std::sync::atomic::Ordering::Relaxed);
                    break;
                }
            };

            let command = String::from_utf8_lossy(parsed.comm).into_owned();
            let args = if include_cmdline && parsed.has_mm {
                match format_proc_rel_path(&mut path_buf, pid_bytes, b"cmdline") {
                    Some(cmd_path) => match unsafe {
                        read_cmdline(dirfd, cmd_path, &mut cmd_buf, &mut cmd_spill)
                    } {
                        ProcRead::Ok(s) => s,
                        ProcRead::Exited => continue,
                        // Mirror `ps` when /proc/<pid>/cmdline is unreadable (e.g. another
                        // user's suid/protected process or restricted container) rather than
                        // aborting the entire native table scan.
                        ProcRead::Denied => format!("[{}]", command),
                        ProcRead::Failed => {
                            failed.store(true, std::sync::atomic::Ordering::Relaxed);
                            break;
                        }
                    },
                    None => String::new(),
                }
            } else {
                String::new()
            };

            out.push(ProcessInfo {
                pid,
                ppid: parsed.ppid,
                session_id: parsed.session_id,
                process_group_id: parsed.process_group_id,
                zombie: parsed.zombie,
                command,
                args,
                start_ticks: parsed.start_ticks,
            });
        }
        out
    }

    pub fn list_processes(include_cmdline: bool) -> Option<Vec<ProcessInfo>> {
        let dir = unsafe { libc::opendir(b"/proc\0".as_ptr() as *const c_char) };
        if dir.is_null() {
            return None;
        }
        let dirfd = unsafe { libc::dirfd(dir) };
        if dirfd < 0 {
            unsafe { libc::closedir(dir) };
            return None;
        }

        let mut pids: Vec<(u32, [u8; 12], u8)> = Vec::with_capacity(512);
        loop {
            let entry = unsafe { libc::readdir(dir) };
            if entry.is_null() {
                break;
            }
            let name_ptr = unsafe { (*entry).d_name.as_ptr() };
            let name_cstr = unsafe { std::ffi::CStr::from_ptr(name_ptr) };
            let pid_bytes = name_cstr.to_bytes();
            if pid_bytes.len() > 12 {
                continue;
            }
            let pid = match parse_u32_ascii(pid_bytes) {
                Some(p) if p > 0 => p,
                _ => continue,
            };
            let mut arr = [0u8; 12];
            arr[..pid_bytes.len()].copy_from_slice(pid_bytes);
            pids.push((pid, arr, pid_bytes.len() as u8));
        }

        let failed = std::sync::atomic::AtomicBool::new(false);
        let threads = if pids.len() < 128 {
            1
        } else {
            std::thread::available_parallelism()
                .map(|n| n.get())
                .unwrap_or(4)
                .min(4)
        };

        let out = if threads <= 1 {
            scan_pid_slice(dirfd, &pids, include_cmdline, &failed)
        } else {
            let chunk_size = (pids.len() + threads - 1) / threads;
            let parts: Vec<Vec<ProcessInfo>> = std::thread::scope(|s| {
                let mut handles = Vec::with_capacity(threads);
                for chunk in pids.chunks(chunk_size) {
                    let failed_ref = &failed;
                    handles.push(s.spawn(move || scan_pid_slice(dirfd, chunk, include_cmdline, failed_ref)));
                }
                handles
                    .into_iter()
                    .map(|h| h.join().unwrap_or_default())
                    .collect()
            });
            let total: usize = parts.iter().map(|p| p.len()).sum();
            let mut merged = Vec::with_capacity(total);
            for mut part in parts {
                merged.append(&mut part);
            }
            merged
        };

        unsafe { libc::closedir(dir) };
        if failed.load(std::sync::atomic::Ordering::Relaxed) {
            return None;
        }
        Some(out)
    }

    pub fn list_tty_processes(tty: &str) -> Option<Vec<TtyProcessInfo>> {
        if tty.is_empty() || tty.as_bytes().contains(&0) || tty.contains("..") {
            return None;
        }
        let dev_path = if tty.starts_with("/dev/") {
            tty.to_string()
        } else {
            format!("/dev/{}", tty)
        };

        let meta = match std::fs::metadata(&dev_path) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Some(Vec::new()),
            Err(_) => return None,
        };
        let target_rdev = meta.rdev() as u32;
        if target_rdev == 0 {
            return Some(Vec::new());
        }

        let dir = unsafe { libc::opendir(b"/proc\0".as_ptr() as *const c_char) };
        if dir.is_null() {
            return None;
        }
        let dirfd = unsafe { libc::dirfd(dir) };
        if dirfd < 0 {
            unsafe { libc::closedir(dir) };
            return None;
        }

        let mut out = Vec::with_capacity(16);
        let mut path_buf = [0u8; 32];
        let mut stat_buf = [0u8; 4096];

        loop {
            let entry = unsafe { libc::readdir(dir) };
            if entry.is_null() {
                break;
            }
            let name_ptr = unsafe { (*entry).d_name.as_ptr() };
            let name_cstr = unsafe { std::ffi::CStr::from_ptr(name_ptr) };
            let pid_bytes = name_cstr.to_bytes();
            let pid = match parse_u32_ascii(pid_bytes) {
                Some(p) if p > 0 => p,
                _ => continue,
            };

            let stat_path = match format_proc_rel_path(&mut path_buf, pid_bytes, b"stat") {
                Some(p) => p,
                None => continue,
            };
            let stat_len = match unsafe { read_fd_small(dirfd, stat_path, &mut stat_buf) } {
                Some(n) if n > 0 => n,
                _ => continue,
            };
            let (state, ppid, pgid, session, tpgid, start_ticks) =
                match parse_proc_stat_tty(&stat_buf[..stat_len], target_rdev) {
                    Some(p) => p,
                    None => continue,
                };

            let mut stat_str = String::with_capacity(4);
            stat_str.push(state as char);
            if session == pid {
                stat_str.push('s');
            }
            if pgid > 0 && pgid as i64 == tpgid {
                stat_str.push('+');
            }

            out.push(TtyProcessInfo {
                pid,
                ppid,
                pgid,
                stat: stat_str,
                start_ticks,
            });
        }

        unsafe { libc::closedir(dir) };
        Some(out)
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use super::{ProcessInfo, TtyProcessInfo};
    use std::os::unix::fs::MetadataExt;

    fn c_char_slice_to_string(arr: &[libc::c_char]) -> String {
        let bytes = unsafe {
            std::slice::from_raw_parts(arr.as_ptr() as *const u8, arr.len())
        };
        let end = memchr::memchr(0, bytes).unwrap_or(bytes.len());
        String::from_utf8_lossy(&bytes[..end]).into_owned()
    }

    fn list_all_pids() -> Option<Vec<libc::c_int>> {
        let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
        if count <= 0 {
            return None;
        }
        let cap = (count as usize).saturating_add(64);
        let mut pids = vec![0 as libc::c_int; cap];
        let byte_cap = (cap * std::mem::size_of::<libc::c_int>())
            .min(libc::c_int::MAX as usize) as libc::c_int;
        let actual = unsafe {
            libc::proc_listallpids(pids.as_mut_ptr() as *mut libc::c_void, byte_cap)
        };
        if actual <= 0 {
            return None;
        }
        pids.truncate((actual as usize).min(cap));
        Some(pids)
    }

    fn read_bsd_info(pid: libc::c_int) -> Option<libc::proc_bsdinfo> {
        let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
        let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
        let rc = unsafe {
            libc::proc_pidinfo(
                pid,
                libc::PROC_PIDTBSDINFO,
                0,
                &mut info as *mut libc::proc_bsdinfo as *mut libc::c_void,
                size,
            )
        };
        if rc == size {
            Some(info)
        } else {
            None
        }
    }

    fn read_procargs2(pid: libc::c_int, buf: &mut Vec<u8>) -> String {
        let mut mib = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid];
        let mut size: libc::size_t = 0;
        let rc = unsafe {
            libc::sysctl(
                mib.as_mut_ptr(),
                mib.len() as libc::c_uint,
                std::ptr::null_mut(),
                &mut size,
                std::ptr::null_mut(),
                0,
            )
        };
        if rc != 0 || size < 4 {
            return String::new();
        }
        let capped = size.min(256 * 1024);
        buf.resize(capped, 0);
        let mut actual = capped;
        let rc = unsafe {
            libc::sysctl(
                mib.as_mut_ptr(),
                mib.len() as libc::c_uint,
                buf.as_mut_ptr() as *mut libc::c_void,
                &mut actual,
                std::ptr::null_mut(),
                0,
            )
        };
        if rc != 0 || actual < 4 {
            return String::new();
        }
        let data = &buf[..actual];
        let argc = i32::from_ne_bytes([data[0], data[1], data[2], data[3]]);
        if argc <= 0 {
            return String::new();
        }
        let mut pos = 4;
        // Skip exec_path up to NUL, then skip padding NULs.
        while pos < data.len() && data[pos] != 0 {
            pos += 1;
        }
        while pos < data.len() && data[pos] == 0 {
            pos += 1;
        }
        let mut args = String::new();
        let mut count = 0i32;
        while pos < data.len() && count < argc {
            let start = pos;
            while pos < data.len() && data[pos] != 0 {
                pos += 1;
            }
            if count > 0 {
                args.push(' ');
            }
            args.push_str(&String::from_utf8_lossy(&data[start..pos]));
            count += 1;
            pos += 1;
        }
        args
    }

    pub fn list_processes(include_cmdline: bool) -> Option<Vec<ProcessInfo>> {
        let pids = list_all_pids()?;
        let mut out = Vec::with_capacity(pids.len());
        let mut arg_buf = Vec::new();
        for pid in pids {
            if pid <= 0 {
                continue;
            }
            let bsd = match read_bsd_info(pid) {
                Some(b) => b,
                None => continue,
            };
            let proc_pid = bsd.pbi_pid;
            if proc_pid == 0 {
                continue;
            }
            let comm = c_char_slice_to_string(&bsd.pbi_comm);
            let command = if comm.is_empty() {
                c_char_slice_to_string(&bsd.pbi_name)
            } else {
                comm
            };
            let sid_raw = unsafe { libc::getsid(pid as libc::pid_t) };
            let session_id = if sid_raw > 0 { sid_raw as u32 } else { 0 };
            let args = if include_cmdline {
                read_procargs2(pid, &mut arg_buf)
            } else {
                String::new()
            };
            out.push(ProcessInfo {
                pid: proc_pid,
                ppid: bsd.pbi_ppid,
                session_id,
                process_group_id: bsd.pbi_pgid,
                zombie: bsd.pbi_status == libc::SZOMB,
                command,
                args,
                // Unix epoch seconds, matching owned-process-tree.ts lstartStamp().
                start_ticks: bsd.pbi_start_tvsec,
            });
        }
        Some(out)
    }

    pub fn list_tty_processes(tty: &str) -> Option<Vec<TtyProcessInfo>> {
        if tty.is_empty() || tty.as_bytes().contains(&0) || tty.contains("..") {
            return None;
        }
        let dev_path = if tty.starts_with("/dev/") {
            tty.to_string()
        } else {
            format!("/dev/{}", tty)
        };
        let meta = match std::fs::metadata(&dev_path) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Some(Vec::new()),
            Err(_) => return None,
        };
        let target_rdev = meta.rdev() as u32;
        if target_rdev == 0 {
            return Some(Vec::new());
        }

        let pids = list_all_pids()?;
        let mut out = Vec::with_capacity(16);
        for pid in pids {
            if pid <= 0 {
                continue;
            }
            let bsd = match read_bsd_info(pid) {
                Some(b) => b,
                None => continue,
            };
            if bsd.pbi_pid == 0
                || bsd.e_tdev == 0
                || bsd.e_tdev == u32::MAX
                || bsd.e_tdev != target_rdev
            {
                continue;
            }
            let state_ch = match bsd.pbi_status {
                libc::SRUN => 'R',
                libc::SSLEEP => 'S',
                libc::SSTOP => 'T',
                libc::SZOMB => 'Z',
                libc::SIDL => 'I',
                _ => '?',
            };
            let mut stat_str = String::with_capacity(4);
            stat_str.push(state_ch);
            let sid_raw = unsafe { libc::getsid(pid as libc::pid_t) };
            if sid_raw > 0 && sid_raw as u32 == bsd.pbi_pid {
                stat_str.push('s');
            }
            if bsd.pbi_pgid > 0 && bsd.pbi_pgid == bsd.e_tpgid {
                stat_str.push('+');
            }
            out.push(TtyProcessInfo {
                pid: bsd.pbi_pid,
                ppid: bsd.pbi_ppid,
                pgid: bsd.pbi_pgid,
                stat: stat_str,
                start_ticks: bsd.pbi_start_tvsec,
            });
        }
        Some(out)
    }
}

#[cfg(windows)]
mod platform {
    use super::{ProcessInfo, TtyProcessInfo};
    use std::ffi::c_void;

    const TH32CS_SNAPPROCESS: u32 = 0x0000_0002;
    const INVALID_HANDLE_VALUE: *mut c_void = -1isize as *mut c_void;
    const MAX_PATH: usize = 260;

    #[repr(C)]
    struct PROCESSENTRY32W {
        dw_size: u32,
        cnt_usage: u32,
        th32_process_id: u32,
        th32_default_heap_id: usize,
        th32_module_id: u32,
        cnt_threads: u32,
        th32_parent_process_id: u32,
        pc_pri_class_base: i32,
        dw_flags: u32,
        sz_exe_file: [u16; MAX_PATH],
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateToolhelp32Snapshot(dw_flags: u32, th32_process_id: u32) -> *mut c_void;
        fn Process32FirstW(h_snapshot: *mut c_void, lppe: *mut PROCESSENTRY32W) -> i32;
        fn Process32NextW(h_snapshot: *mut c_void, lppe: *mut PROCESSENTRY32W) -> i32;
        fn CloseHandle(h_object: *mut c_void) -> i32;
    }

    pub fn list_processes(include_cmdline: bool) -> Option<Vec<ProcessInfo>> {
        let snap = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
        if snap.is_null() || snap == INVALID_HANDLE_VALUE {
            return None;
        }
        let mut entry: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
        entry.dw_size = std::mem::size_of::<PROCESSENTRY32W>() as u32;

        let mut out = Vec::with_capacity(256);
        let mut ok = unsafe { Process32FirstW(snap, &mut entry) };
        while ok != 0 {
            let nul_pos = entry
                .sz_exe_file
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(MAX_PATH);
            let command = String::from_utf16_lossy(&entry.sz_exe_file[..nul_pos]);
            let args = if include_cmdline {
                command.clone()
            } else {
                String::new()
            };
            out.push(ProcessInfo {
                pid: entry.th32_process_id,
                ppid: entry.th32_parent_process_id,
                session_id: 0,
                process_group_id: 0,
                zombie: false,
                command,
                args,
                start_ticks: 0,
            });
            ok = unsafe { Process32NextW(snap, &mut entry) };
        }
        unsafe { CloseHandle(snap) };
        Some(out)
    }

    pub fn list_tty_processes(_tty: &str) -> Option<Vec<TtyProcessInfo>> {
        None
    }
}

#[cfg(all(unix, not(target_os = "linux"), not(target_os = "macos")))]
mod platform {
    use super::{ProcessInfo, TtyProcessInfo};

    pub fn list_processes(_include_cmdline: bool) -> Option<Vec<ProcessInfo>> {
        None
    }

    pub fn list_tty_processes(_tty: &str) -> Option<Vec<TtyProcessInfo>> {
        None
    }
}

pub use platform::{list_processes, list_tty_processes};
