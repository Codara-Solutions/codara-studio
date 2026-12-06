//! Positioned tail repair for arbitrarily large JSONL transcripts.
//!
//! Reads only the last `max_tail_bytes` of the file, scans backwards using a
//! zero-allocation RFC 8259 iterative JSON validator, and truncates corrupt
//! trailing bytes in-place via `File::set_len`.

use std::fs::OpenOptions;
use std::io::{Read, Seek, SeekFrom};

pub struct TranscriptRepairResult {
    pub repaired: bool,
    pub truncated_bytes: u64,
    pub backup_tail: Option<Vec<u8>>,
}

#[derive(Clone, Copy)]
enum ContainerState {
    ObjectAfterValue,
    ArrayAfterValue,
}

#[inline]
fn skip_ws(bytes: &[u8], i: &mut usize) {
    while *i < bytes.len() {
        match bytes[*i] {
            b' ' | b'\t' | b'\n' | b'\r' => *i += 1,
            _ => break,
        }
    }
}

#[inline]
fn parse_json_string(bytes: &[u8], i: &mut usize) -> bool {
    if *i >= bytes.len() || bytes[*i] != b'"' {
        return false;
    }
    *i += 1;
    let len = bytes.len();
    while *i < len {
        let b = bytes[*i];
        if b == b'"' {
            *i += 1;
            return true;
        }
        if b == b'\\' {
            *i += 1;
            if *i >= len {
                return false;
            }
            match bytes[*i] {
                b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => {
                    *i += 1;
                }
                b'u' => {
                    *i += 1;
                    if *i + 4 > len {
                        return false;
                    }
                    for k in 0..4 {
                        if !bytes[*i + k].is_ascii_hexdigit() {
                            return false;
                        }
                    }
                    *i += 4;
                }
                _ => return false,
            }
        } else if b < 0x20 {
            return false;
        } else {
            *i += 1;
        }
    }
    false
}

#[inline]
fn parse_json_number(bytes: &[u8], i: &mut usize) -> bool {
    let len = bytes.len();
    if *i < len && bytes[*i] == b'-' {
        *i += 1;
    }
    if *i >= len {
        return false;
    }
    match bytes[*i] {
        b'0' => {
            *i += 1;
        }
        b'1'..=b'9' => {
            *i += 1;
            while *i < len && bytes[*i].is_ascii_digit() {
                *i += 1;
            }
        }
        _ => return false,
    }
    if *i < len && bytes[*i] == b'.' {
        *i += 1;
        let frac_start = *i;
        while *i < len && bytes[*i].is_ascii_digit() {
            *i += 1;
        }
        if *i == frac_start {
            return false;
        }
    }
    if *i < len && (bytes[*i] == b'e' || bytes[*i] == b'E') {
        *i += 1;
        if *i < len && (bytes[*i] == b'+' || bytes[*i] == b'-') {
            *i += 1;
        }
        let exp_start = *i;
        while *i < len && bytes[*i].is_ascii_digit() {
            *i += 1;
        }
        if *i == exp_start {
            return false;
        }
    }
    true
}

/// Strict RFC 8259 iterative JSON syntax validator (matches JS `JSON.parse` semantics
/// without recursion limits or intermediate DOM allocations).
pub fn is_valid_json(bytes: &[u8]) -> bool {
    if std::str::from_utf8(bytes).is_err() {
        return false;
    }
    let len = bytes.len();
    let mut i = 0usize;
    let mut stack: Vec<ContainerState> = Vec::with_capacity(32);

    skip_ws(bytes, &mut i);
    if i >= len {
        return false;
    }

    'expect_value: loop {
        skip_ws(bytes, &mut i);
        if i >= len {
            return false;
        }
        match bytes[i] {
            b'{' => {
                i += 1;
                skip_ws(bytes, &mut i);
                if i < len && bytes[i] == b'}' {
                    i += 1;
                } else {
                    if !parse_json_string(bytes, &mut i) {
                        return false;
                    }
                    skip_ws(bytes, &mut i);
                    if i >= len || bytes[i] != b':' {
                        return false;
                    }
                    i += 1;
                    stack.push(ContainerState::ObjectAfterValue);
                    continue 'expect_value;
                }
            }
            b'[' => {
                i += 1;
                skip_ws(bytes, &mut i);
                if i < len && bytes[i] == b']' {
                    i += 1;
                } else {
                    stack.push(ContainerState::ArrayAfterValue);
                    continue 'expect_value;
                }
            }
            b'"' => {
                if !parse_json_string(bytes, &mut i) {
                    return false;
                }
            }
            b'-' | b'0'..=b'9' => {
                if !parse_json_number(bytes, &mut i) {
                    return false;
                }
            }
            b't' => {
                if bytes[i..].starts_with(b"true") {
                    i += 4;
                } else {
                    return false;
                }
            }
            b'f' => {
                if bytes[i..].starts_with(b"false") {
                    i += 5;
                } else {
                    return false;
                }
            }
            b'n' => {
                if bytes[i..].starts_with(b"null") {
                    i += 4;
                } else {
                    return false;
                }
            }
            _ => return false,
        }

        // Value completed; unwind parent containers.
        while let Some(top) = stack.last().copied() {
            skip_ws(bytes, &mut i);
            if i >= len {
                return false;
            }
            match top {
                ContainerState::ObjectAfterValue => match bytes[i] {
                    b',' => {
                        i += 1;
                        skip_ws(bytes, &mut i);
                        if !parse_json_string(bytes, &mut i) {
                            return false;
                        }
                        skip_ws(bytes, &mut i);
                        if i >= len || bytes[i] != b':' {
                            return false;
                        }
                        i += 1;
                        continue 'expect_value;
                    }
                    b'}' => {
                        i += 1;
                        stack.pop();
                    }
                    _ => return false,
                },
                ContainerState::ArrayAfterValue => match bytes[i] {
                    b',' => {
                        i += 1;
                        continue 'expect_value;
                    }
                    b']' => {
                        i += 1;
                        stack.pop();
                    }
                    _ => return false,
                },
            }
        }
        break;
    }

    skip_ws(bytes, &mut i);
    i == len
}

#[inline]
fn trim_line_ws(line: &[u8]) -> &[u8] {
    let mut s = 0;
    let mut e = line.len();
    while s < e && line[s].is_ascii_whitespace() {
        s += 1;
    }
    while e > s && line[e - 1].is_ascii_whitespace() {
        e -= 1;
    }
    &line[s..e]
}

pub fn repair_jsonl_tail(file_path: &str, max_tail_bytes: usize) -> TranscriptRepairResult {
    let noop = TranscriptRepairResult {
        repaired: false,
        truncated_bytes: 0,
        backup_tail: None,
    };

    let mut file = match OpenOptions::new().read(true).write(true).open(file_path) {
        Ok(f) => f,
        Err(_) => return noop,
    };

    let meta = match file.metadata() {
        Ok(m) if m.is_file() => m,
        _ => return noop,
    };
    let file_len = meta.len();
    if file_len == 0 {
        return noop;
    }

    let window = if max_tail_bytes == 0 {
        262_144u64
    } else {
        max_tail_bytes as u64
    };
    let start_offset = file_len.saturating_sub(window);
    let read_len = (file_len - start_offset) as usize;

    if file.seek(SeekFrom::Start(start_offset)).is_err() {
        return noop;
    }
    let mut tail = vec![0u8; read_len];
    let mut filled = 0usize;
    while filled < read_len {
        match file.read(&mut tail[filled..]) {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(_) => return noop,
        }
    }
    tail.truncate(filled);
    if tail.is_empty() {
        return noop;
    }

    // Scan backwards over newline-delimited lines inside `tail`.
    // When `start_offset > 0`, bytes before the first '\n' may start mid-line,
    // so only lines beginning after a '\n' are eligible candidates.
    let mut cursor = tail.len();
    let mut saw_corrupt = false;
    let mut good_end_rel: Option<usize> = None;

    while cursor > 0 {
        let line_end = cursor;
        // Find the newline strictly before `cursor` (skipping a trailing '\n' at `cursor - 1`).
        let search_limit = if tail[cursor - 1] == b'\n' {
            cursor - 1
        } else {
            cursor
        };
        let prev_nl = memchr::memrchr(b'\n', &tail[..search_limit]);
        let (line_start, is_complete_start) = match prev_nl {
            Some(nl) => (nl + 1, true),
            None => (0, start_offset == 0),
        };

        let content_end = if line_end > line_start && tail[line_end - 1] == b'\n' {
            line_end - 1
        } else {
            line_end
        };

        if is_complete_start {
            let trimmed = trim_line_ws(&tail[line_start..content_end]);
            if !trimmed.is_empty() {
                if is_valid_json(trimmed) {
                    if !saw_corrupt {
                        // Last non-empty line is already valid JSON; file is healthy.
                        return noop;
                    }
                    // Keep up to and including this valid line's newline.
                    good_end_rel = Some(line_end);
                    break;
                } else {
                    saw_corrupt = true;
                }
            }
        }

        match prev_nl {
            Some(nl) => cursor = nl + 1,
            None => break,
        }
    }

    let good_rel = match good_end_rel {
        Some(rel) if rel < tail.len() => rel,
        _ => return noop,
    };

    let good_abs = start_offset + good_rel as u64;
    let truncated_bytes = file_len.saturating_sub(good_abs);
    if truncated_bytes == 0 {
        return noop;
    }

    let backup_tail = tail[good_rel..].to_vec();
    if file.set_len(good_abs).is_err() {
        return noop;
    }

    TranscriptRepairResult {
        repaired: true,
        truncated_bytes,
        backup_tail: Some(backup_tail),
    }
}

pub enum RepairCut {
    Keep,
    More,
    Offset(u64),
    Fallback,
}

/// Mirror of `transcriptRepairCut` in `src/main/orchestration/claude-paths.ts`.
/// Uses `memrchr` and the zero-allocation RFC 8259 validator so scanning a
/// large corrupt tail stays off V8's heap, returning `Fallback` if invalid
/// UTF-8 is encountered so JS `toString("utf8")` replacement semantics match.
pub fn transcript_repair_cut(window: &[u8], file_size: u64) -> RepairCut {
    let base = file_size.saturating_sub(window.len() as u64);
    let mut line_end = if !window.is_empty() && window[window.len() - 1] == b'\n' {
        window.len() - 1
    } else {
        window.len()
    };
    let mut index: usize = 0;
    loop {
        let newline = if line_end > 0 {
            memchr::memrchr(b'\n', &window[..line_end])
        } else {
            None
        };
        if newline.is_none() && base > 0 {
            return RepairCut::More;
        }
        let line_start = match newline {
            Some(nl) => nl + 1,
            None => 0,
        };
        let slice = &window[line_start..line_end];
        let text = match std::str::from_utf8(slice) {
            Ok(s) => s,
            Err(_) => return RepairCut::Fallback,
        };
        let trimmed = text.trim_matches(|c: char| c.is_whitespace() || c == '\u{FEFF}');
        if !trimmed.is_empty() && is_valid_json(trimmed.as_bytes()) {
            if index == 0 {
                return RepairCut::Keep;
            }
            return RepairCut::Offset(base + line_end as u64 + 1);
        }
        match newline {
            Some(nl) => {
                line_end = nl;
                index += 1;
            }
            None => return RepairCut::Keep,
        }
    }
}
