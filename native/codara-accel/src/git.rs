//! High-speed Git porcelain v2 (-z) parser, case-insensitive path sorter,
//! and bounded parallel untracked-file line counter.

use std::cmp::Ordering;
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::Read;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering as AtomicOrdering};

#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum GitStatusCode {
    Added = 0,
    Deleted = 1,
    Renamed = 2,
    Typechange = 3,
    Conflicted = 4,
    Modified = 5,
    Untracked = 6,
}

impl GitStatusCode {
    #[inline]
    pub fn from_porcelain_byte(code: u8) -> Self {
        match code {
            b'A' => Self::Added,
            b'D' => Self::Deleted,
            b'R' | b'C' => Self::Renamed,
            b'T' => Self::Typechange,
            b'U' => Self::Conflicted,
            _ => Self::Modified,
        }
    }
}

pub struct RawGitEntry<'a> {
    pub path: &'a [u8],
    pub old_path: Option<&'a [u8]>,
    pub sort_key: u64,
    pub status: GitStatusCode,
    pub staged: bool,
    pub untracked: bool,
    pub include_undefined_old_path: bool,
}

#[inline]
fn ascii_prefix_key(bytes: &[u8]) -> u64 {
    let mut key: u64 = 0;
    let n = bytes.len().min(8);
    let mut i = 0;
    while i < n {
        let b = bytes[i];
        let v = if b < 0x80 { b.to_ascii_lowercase() } else { 0xFF };
        key |= (v as u64) << (56 - i * 8);
        i += 1;
    }
    key
}

#[inline]
fn cmp_entry_ascii_ci(a: &RawGitEntry<'_>, b: &RawGitEntry<'_>) -> Ordering {
    let ka = a.sort_key;
    let kb = b.sort_key;
    if ka != kb {
        return ka.cmp(&kb);
    }
    let pa = a.path;
    let pb = b.path;
    let mut i = 8usize;
    let min_len = pa.len().min(pb.len());
    while i < min_len {
        let la = pa[i].to_ascii_lowercase();
        let lb = pb[i].to_ascii_lowercase();
        if la != lb {
            return la.cmp(&lb);
        }
        i += 1;
    }
    match pa.len().cmp(&pb.len()) {
        Ordering::Equal => pa.cmp(pb),
        ord => ord,
    }
}

#[inline]
fn cmp_entry_ci(a: &RawGitEntry<'_>, b: &RawGitEntry<'_>) -> Ordering {
    let ka = a.sort_key;
    let kb = b.sort_key;
    if ((ka | kb) & 0x8080_8080_8080_8080) == 0 {
        if ka != kb {
            return ka.cmp(&kb);
        }
        // First 8 bytes are ASCII and case-insensitively equal; compare tail directly.
        if a.path.len() >= 8 && b.path.len() >= 8 {
            return cmp_path_ci_tail(&a.path[8..], &b.path[8..], a.path, b.path);
        }
    }
    cmp_path_ci(a.path, b.path)
}

#[inline]
fn cmp_path_ci_tail(a_tail: &[u8], b_tail: &[u8], a_full: &[u8], b_full: &[u8]) -> Ordering {
    let min_len = a_tail.len().min(b_tail.len());
    let mut i = 0;
    while i < min_len {
        let ba = a_tail[i];
        let bb = b_tail[i];
        if (ba | bb) >= 0x80 {
            return cmp_utf8_tail_ci(&a_tail[i..], &b_tail[i..], a_full, b_full);
        }
        let la = ba.to_ascii_lowercase();
        let lb = bb.to_ascii_lowercase();
        if la != lb {
            return la.cmp(&lb);
        }
        i += 1;
    }
    match a_tail.len().cmp(&b_tail.len()) {
        Ordering::Equal => a_full.cmp(b_full),
        ord => ord,
    }
}

pub struct ParsedGitStatus<'a> {
    pub branch: Option<String>,
    pub detached: bool,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub staged: Vec<RawGitEntry<'a>>,
    pub unstaged: Vec<RawGitEntry<'a>>,
    pub has_conflicts: bool,
    pub all_ascii: bool,
}

/// Fast ASCII case-insensitive comparison with UTF-8 fallback only when a byte >= 0x80 is encountered.
/// Deterministic total order: falls back to exact byte order when case-insensitively equal.
#[inline]
pub fn cmp_path_ci(a: &[u8], b: &[u8]) -> Ordering {
    let min_len = a.len().min(b.len());
    let mut i = 0;
    while i < min_len {
        let ba = a[i];
        let bb = b[i];
        if (ba | bb) >= 0x80 {
            return cmp_utf8_tail_ci(&a[i..], &b[i..], a, b);
        }
        let la = ba.to_ascii_lowercase();
        let lb = bb.to_ascii_lowercase();
        if la != lb {
            return la.cmp(&lb);
        }
        i += 1;
    }
    match a.len().cmp(&b.len()) {
        Ordering::Equal => a.cmp(b),
        ord => ord,
    }
}

#[cold]
fn cmp_utf8_tail_ci(a_tail: &[u8], b_tail: &[u8], a_full: &[u8], b_full: &[u8]) -> Ordering {
    let sa = String::from_utf8_lossy(a_tail).to_lowercase();
    let sb = String::from_utf8_lossy(b_tail).to_lowercase();
    match sa.cmp(&sb) {
        Ordering::Equal => a_full.cmp(b_full),
        ord => ord,
    }
}

#[inline]
fn next_nul_record<'a>(input: &'a [u8], pos: &mut usize) -> Option<&'a [u8]> {
    if *pos >= input.len() {
        return None;
    }
    match memchr::memchr(0, &input[*pos..]) {
        Some(rel) => {
            let rec = &input[*pos..*pos + rel];
            *pos += rel + 1;
            Some(rec)
        }
        None => {
            let rec = &input[*pos..];
            *pos = input.len();
            Some(rec)
        }
    }
}

#[inline]
fn trim_ascii(bytes: &[u8]) -> &[u8] {
    let mut start = 0;
    let mut end = bytes.len();
    while start < end && bytes[start].is_ascii_whitespace() {
        start += 1;
    }
    while end > start && bytes[end - 1].is_ascii_whitespace() {
        end -= 1;
    }
    &bytes[start..end]
}

/// Skip `tokens` whitespace-delimited non-empty tokens separated by single ASCII spaces
/// starting at `offset` in `rec`, returning the remaining slice (which must be non-empty).
#[inline]
fn skip_porcelain_fields(rec: &[u8], mut offset: usize, tokens: usize) -> Option<&[u8]> {
    let len = rec.len();
    for _ in 0..tokens {
        let start = offset;
        while offset < len && !rec[offset].is_ascii_whitespace() {
            offset += 1;
        }
        if offset == start || offset >= len || rec[offset] != b' ' {
            return None;
        }
        offset += 1;
    }
    if offset < len {
        Some(&rec[offset..])
    } else {
        None
    }
}

fn parse_signed_abs(bytes: &[u8], pos: &mut usize) -> Option<u32> {
    let len = bytes.len();
    if *pos < len && bytes[*pos] == b'-' {
        *pos += 1;
    }
    let start = *pos;
    let mut val: u64 = 0;
    while *pos < len && bytes[*pos].is_ascii_digit() {
        val = val.saturating_mul(10).saturating_add((bytes[*pos] - b'0') as u64);
        *pos += 1;
    }
    if *pos == start {
        return None;
    }
    Some(val.min(u32::MAX as u64) as u32)
}

fn parse_branch_ab(rest: &[u8]) -> Option<(u32, u32)> {
    let plus_pos = memchr::memchr(b'+', rest)?;
    let mut pos = plus_pos + 1;
    let ahead = parse_signed_abs(rest, &mut pos)?;
    let ws_start = pos;
    while pos < rest.len() && rest[pos].is_ascii_whitespace() {
        pos += 1;
    }
    if pos == ws_start || pos >= rest.len() || rest[pos] != b'-' {
        return None;
    }
    pos += 1;
    let behind = parse_signed_abs(rest, &mut pos)?;
    Some((ahead, behind))
}

/// Zero-copy parser for `git status --porcelain=v2 --branch --untracked-files=all -z`.
/// Matches `parseStatus()` in `src/main/git-ops.ts`.
pub fn parse_porcelain_v2(input: &[u8]) -> ParsedGitStatus<'_> {
    let approx_entries = (input.len() / 64).min(262_144);
    let mut staged = Vec::with_capacity(approx_entries / 4);
    let mut unstaged = Vec::with_capacity(approx_entries);

    let mut oid: Option<&[u8]> = None;
    let mut head: Option<&[u8]> = None;
    let mut upstream: Option<&[u8]> = None;
    let mut ahead: u32 = 0;
    let mut behind: u32 = 0;
    let mut has_conflicts = false;

    let mut pos = 0usize;
    while let Some(rec) = next_nul_record(input, &mut pos) {
        if rec.is_empty() {
            continue;
        }
        match rec[0] {
            b'#' => {
                if let Some(rest) = rec.strip_prefix(b"# branch.oid ") {
                    oid = Some(trim_ascii(rest));
                } else if let Some(rest) = rec.strip_prefix(b"# branch.head ") {
                    head = Some(trim_ascii(rest));
                } else if let Some(rest) = rec.strip_prefix(b"# branch.upstream ") {
                    upstream = Some(trim_ascii(rest));
                } else if let Some(rest) = rec.strip_prefix(b"# branch.ab ") {
                    if let Some((a, b)) = parse_branch_ab(rest) {
                        ahead = a;
                        behind = b;
                    }
                }
            }
            b'1' => {
                // `1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>`
                if rec.len() >= 6
                    && rec[1] == b' '
                    && !rec[2].is_ascii_whitespace()
                    && !rec[3].is_ascii_whitespace()
                    && rec[4] == b' '
                {
                    if let Some(path) = skip_porcelain_fields(rec, 5, 6) {
                        let x = rec[2];
                        let y = rec[3];
                        let sort_key = ascii_prefix_key(path);
                        if x != b'.' {
                            staged.push(RawGitEntry {
                                path,
                                old_path: None,
                                sort_key,
                                status: GitStatusCode::from_porcelain_byte(x),
                                staged: true,
                                untracked: false,
                                include_undefined_old_path: false,
                            });
                        }
                        if y != b'.' {
                            unstaged.push(RawGitEntry {
                                path,
                                old_path: None,
                                sort_key,
                                status: GitStatusCode::from_porcelain_byte(y),
                                staged: false,
                                untracked: false,
                                include_undefined_old_path: false,
                            });
                        }
                    }
                }
            }
            b'2' => {
                // `2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\0<origPath>\0`
                // Always consume the trailing origPath record even if the header fails to parse.
                let orig = next_nul_record(input, &mut pos).filter(|p| !p.is_empty());
                if rec.len() >= 6
                    && rec[1] == b' '
                    && !rec[2].is_ascii_whitespace()
                    && !rec[3].is_ascii_whitespace()
                    && rec[4] == b' '
                {
                    if let Some(path) = skip_porcelain_fields(rec, 5, 7) {
                        let x = rec[2];
                        let y = rec[3];
                        let sort_key = ascii_prefix_key(path);
                        if x != b'.' {
                            staged.push(RawGitEntry {
                                path,
                                old_path: orig,
                                sort_key,
                                status: GitStatusCode::from_porcelain_byte(x),
                                staged: true,
                                untracked: false,
                                include_undefined_old_path: false,
                            });
                        }
                        if y != b'.' {
                            unstaged.push(RawGitEntry {
                                path,
                                old_path: orig,
                                sort_key,
                                status: GitStatusCode::from_porcelain_byte(y),
                                staged: false,
                                untracked: false,
                                include_undefined_old_path: false,
                            });
                        }
                    }
                }
            }
            b'u' => {
                // `u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>`
                if rec.len() >= 6
                    && rec[1] == b' '
                    && !rec[2].is_ascii_whitespace()
                    && !rec[3].is_ascii_whitespace()
                    && rec[4] == b' '
                {
                    if let Some(path) = skip_porcelain_fields(rec, 5, 8) {
                        unstaged.push(RawGitEntry {
                            path,
                            old_path: None,
                            sort_key: ascii_prefix_key(path),
                            status: GitStatusCode::Conflicted,
                            staged: false,
                            untracked: false,
                            include_undefined_old_path: false,
                        });
                        has_conflicts = true;
                    }
                }
            }
            b'?' => {
                if rec.len() > 2 {
                    let path = &rec[2..];
                    unstaged.push(RawGitEntry {
                        path,
                        old_path: None,
                        sort_key: ascii_prefix_key(path),
                        status: GitStatusCode::Untracked,
                        staged: false,
                        untracked: true,
                        include_undefined_old_path: false,
                    });
                }
            }
            _ => {
                // '!' (ignored) or unrecognized header.
            }
        }
    }

    let mut branch: Option<String> = None;
    let mut detached = false;
    let valid_head = head.filter(|h| !h.is_empty() && *h != b"(detached)");
    if let Some(h) = valid_head {
        branch = Some(String::from_utf8_lossy(h).into_owned());
    } else if let Some(o) = oid.filter(|o| !o.is_empty() && *o != b"(initial)") {
        let s = String::from_utf8_lossy(o);
        branch = Some(s.chars().take(7).collect());
        detached = true;
    }

    let upstream_str = upstream
        .filter(|u| !u.is_empty())
        .map(|u| String::from_utf8_lossy(u).into_owned());

    let all_ascii = input.is_ascii();
    if all_ascii {
        staged.sort_unstable_by(cmp_entry_ascii_ci);
        unstaged.sort_unstable_by(cmp_entry_ascii_ci);
    } else {
        staged.sort_unstable_by(cmp_entry_ci);
        unstaged.sort_unstable_by(cmp_entry_ci);
    }

    ParsedGitStatus {
        branch,
        detached,
        upstream: upstream_str,
        ahead,
        behind,
        staged,
        unstaged,
        has_conflicts,
        all_ascii,
    }
}

const MAX_FOLDERS_COUNTED: usize = 8;
const MAX_FOLDERS_NAMED: usize = 8;

pub struct UntrackedFolderCount {
    pub path: String,
    pub count: usize,
}

pub struct UntrackedNotListed {
    pub count: usize,
    pub folders: Vec<UntrackedFolderCount>,
}

pub struct ParsedGitStatusLimited<'a> {
    pub branch: Option<String>,
    pub detached: bool,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub staged: Vec<RawGitEntry<'a>>,
    pub unstaged: Vec<RawGitEntry<'a>>,
    pub has_conflicts: bool,
    pub all_ascii: bool,
    pub untracked_not_listed: Option<UntrackedNotListed>,
}

struct DirNode<'a> {
    path: &'a [u8],
    parent: Option<usize>,
    children: Vec<usize>,
    files: usize,
    live: usize,
    hidden: bool,
    in_hidden: Option<bool>,
}

#[inline]
fn folder_of_bytes(path: &[u8]) -> &[u8] {
    if path.len() <= 1 {
        return if path == b"/" { b"/" } else { b"" };
    }
    match memchr::memrchr(b'/', &path[..path.len() - 1]) {
        Some(slash) => &path[..slash + 1],
        None => b"",
    }
}

fn ensure_dir_node<'a>(
    path: &'a [u8],
    nodes: &mut Vec<DirNode<'a>>,
    index: &mut HashMap<&'a [u8], usize>,
) -> usize {
    if let Some(&id) = index.get(path) {
        return id;
    }
    let parent_id = ensure_dir_node(folder_of_bytes(path), nodes, index);
    let id = nodes.len();
    nodes.push(DirNode {
        path,
        parent: Some(parent_id),
        children: Vec::new(),
        files: 0,
        live: 0,
        hidden: false,
        in_hidden: None,
    });
    nodes[parent_id].children.push(id);
    index.insert(path, id);
    id
}

fn largest_child(nodes: &[DirNode<'_>], node_id: usize) -> Option<usize> {
    let mut best: Option<(usize, usize)> = None;
    for &child_id in &nodes[node_id].children {
        let child = &nodes[child_id];
        if child.hidden || child.live == 0 {
            continue;
        }
        match best {
            Some((_, best_live)) if child.live <= best_live => {}
            _ => best = Some((child_id, child.live)),
        }
    }
    best.map(|(id, _)| id)
}

fn is_node_hidden(nodes: &mut [DirNode<'_>], node_id: usize) -> bool {
    if let Some(cached) = nodes[node_id].in_hidden {
        return cached;
    }
    let hidden = if nodes[node_id].hidden {
        true
    } else if let Some(parent_id) = nodes[node_id].parent {
        is_node_hidden(nodes, parent_id)
    } else {
        false
    };
    nodes[node_id].in_hidden = Some(hidden);
    hidden
}

fn cmp_js_string(a: &str, b: &str) -> Ordering {
    if a.is_ascii() && b.is_ascii() {
        return a.as_bytes().cmp(b.as_bytes());
    }
    a.encode_utf16().cmp(b.encode_utf16())
}

/// Mirror of `limitUntracked` in `src/main/git-untracked-limit.ts` operating on
/// zero-copy byte slices so huge untracked lists never cross N-API unpruned.
fn limit_untracked_bytes<'a>(
    paths: &[&'a [u8]],
    max_listed: usize,
) -> (Vec<&'a [u8]>, Option<UntrackedNotListed>) {
    if paths.len() <= max_listed {
        return (paths.to_vec(), None);
    }

    let mut nodes: Vec<DirNode<'a>> = Vec::with_capacity(256);
    nodes.push(DirNode {
        path: b"",
        parent: None,
        children: Vec::new(),
        files: 0,
        live: 0,
        hidden: false,
        in_hidden: None,
    });
    let mut index: HashMap<&'a [u8], usize> = HashMap::with_capacity(256);
    index.insert(b"", 0);

    let mut folder_of_path: Vec<usize> = Vec::with_capacity(paths.len());
    let mut last_id: usize = 0;
    for &path in paths {
        let folder = folder_of_bytes(path);
        let last_path = nodes[last_id].path;
        if folder.len() != last_path.len() || folder != last_path {
            last_id = ensure_dir_node(folder, &mut nodes, &mut index);
        }
        nodes[last_id].files += 1;
        folder_of_path.push(last_id);
    }

    for i in 0..nodes.len() {
        let files = nodes[i].files;
        if files == 0 {
            continue;
        }
        let mut up = Some(i);
        while let Some(id) = up {
            nodes[id].live += files;
            up = nodes[id].parent;
        }
    }

    let mut counted: Vec<(&'a [u8], usize)> = Vec::new();
    while nodes[0].live > max_listed && counted.len() < MAX_FOLDERS_COUNTED {
        let need = nodes[0].live - max_listed;
        let mut pick: Option<usize> = None;
        let mut cur = 0usize;
        loop {
            let Some(largest) = largest_child(&nodes, cur) else {
                break;
            };
            if nodes[largest].live >= need {
                pick = Some(largest);
                cur = largest;
                continue;
            }
            if pick.is_none() && nodes[largest].live > max_listed {
                pick = Some(largest);
            }
            break;
        }
        let Some(pick_id) = pick else {
            break;
        };
        let count = nodes[pick_id].live;
        nodes[pick_id].hidden = true;
        let mut up = Some(pick_id);
        while let Some(id) = up {
            nodes[id].live -= count;
            up = nodes[id].parent;
        }
        counted.push((nodes[pick_id].path, count));
    }

    let mut listed: Vec<&'a [u8]> = Vec::with_capacity(max_listed);
    let mut rest: HashMap<&'a [u8], usize> = HashMap::new();
    for (i, &path) in paths.iter().enumerate() {
        let node_id = folder_of_path[i];
        if is_node_hidden(&mut nodes, node_id) {
            continue;
        }
        if listed.len() < max_listed {
            listed.push(path);
        } else {
            *rest.entry(nodes[node_id].path).or_insert(0) += 1;
        }
    }
    for (path, count) in rest {
        counted.push((path, count));
    }

    let mut folders: Vec<UntrackedFolderCount> = counted
        .into_iter()
        .map(|(path, count)| UntrackedFolderCount {
            path: String::from_utf8_lossy(path).into_owned(),
            count,
        })
        .collect();
    folders.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| cmp_js_string(&a.path, &b.path)));
    folders.truncate(MAX_FOLDERS_NAMED);

    let not_listed = UntrackedNotListed {
        count: paths.len() - listed.len(),
        folders,
    };
    (listed, Some(not_listed))
}

/// Zero-copy porcelain v2 (-z) parser with `#414`-exact untracked folder
/// limiting. Leaves final locale-aware sorting to the JS caller on the bounded
/// output so UCA collation order and stability remain bit-for-bit identical.
pub fn parse_porcelain_v2_limited<'a>(
    input: &'a [u8],
    max_listed_untracked: usize,
) -> ParsedGitStatusLimited<'a> {
    let approx_entries = (input.len() / 64).min(262_144);
    let mut staged = Vec::with_capacity((approx_entries / 4).min(4096));
    let mut unstaged = Vec::with_capacity(approx_entries.min(4096));
    let mut untracked: Vec<&'a [u8]> = Vec::with_capacity(approx_entries);

    let mut oid: Option<&[u8]> = None;
    let mut head: Option<&[u8]> = None;
    let mut upstream: Option<&[u8]> = None;
    let mut ahead: u32 = 0;
    let mut behind: u32 = 0;
    let mut has_conflicts = false;

    let mut pos = 0usize;
    while let Some(rec) = next_nul_record(input, &mut pos) {
        if rec.is_empty() {
            continue;
        }
        match rec[0] {
            b'#' => {
                if let Some(rest) = rec.strip_prefix(b"# branch.oid ") {
                    oid = Some(trim_ascii(rest));
                } else if let Some(rest) = rec.strip_prefix(b"# branch.head ") {
                    head = Some(trim_ascii(rest));
                } else if let Some(rest) = rec.strip_prefix(b"# branch.upstream ") {
                    upstream = Some(trim_ascii(rest));
                } else if let Some(rest) = rec.strip_prefix(b"# branch.ab ") {
                    if let Some((a, b)) = parse_branch_ab(rest) {
                        ahead = a;
                        behind = b;
                    }
                }
            }
            b'1' => {
                if rec.len() >= 6
                    && rec[1] == b' '
                    && !rec[2].is_ascii_whitespace()
                    && !rec[3].is_ascii_whitespace()
                    && rec[4] == b' '
                {
                    if let Some(path) = skip_porcelain_fields(rec, 5, 6) {
                        let x = rec[2];
                        let y = rec[3];
                        if x != b'.' {
                            staged.push(RawGitEntry {
                                path,
                                old_path: None,
                                sort_key: 0,
                                status: GitStatusCode::from_porcelain_byte(x),
                                staged: true,
                                untracked: false,
                                include_undefined_old_path: true,
                            });
                        }
                        if y != b'.' {
                            unstaged.push(RawGitEntry {
                                path,
                                old_path: None,
                                sort_key: 0,
                                status: GitStatusCode::from_porcelain_byte(y),
                                staged: false,
                                untracked: false,
                                include_undefined_old_path: true,
                            });
                        }
                    }
                }
            }
            b'2' => {
                let orig = next_nul_record(input, &mut pos).filter(|p| !p.is_empty());
                if rec.len() >= 6
                    && rec[1] == b' '
                    && !rec[2].is_ascii_whitespace()
                    && !rec[3].is_ascii_whitespace()
                    && rec[4] == b' '
                {
                    if let Some(path) = skip_porcelain_fields(rec, 5, 7) {
                        let x = rec[2];
                        let y = rec[3];
                        if x != b'.' {
                            staged.push(RawGitEntry {
                                path,
                                old_path: orig,
                                sort_key: 0,
                                status: GitStatusCode::from_porcelain_byte(x),
                                staged: true,
                                untracked: false,
                                include_undefined_old_path: true,
                            });
                        }
                        if y != b'.' {
                            unstaged.push(RawGitEntry {
                                path,
                                old_path: orig,
                                sort_key: 0,
                                status: GitStatusCode::from_porcelain_byte(y),
                                staged: false,
                                untracked: false,
                                include_undefined_old_path: true,
                            });
                        }
                    }
                }
            }
            b'u' => {
                if rec.len() >= 6
                    && rec[1] == b' '
                    && !rec[2].is_ascii_whitespace()
                    && !rec[3].is_ascii_whitespace()
                    && rec[4] == b' '
                {
                    if let Some(path) = skip_porcelain_fields(rec, 5, 8) {
                        unstaged.push(RawGitEntry {
                            path,
                            old_path: None,
                            sort_key: 0,
                            status: GitStatusCode::Conflicted,
                            staged: false,
                            untracked: false,
                            include_undefined_old_path: false,
                        });
                        has_conflicts = true;
                    }
                }
            }
            b'?' => {
                if rec.len() > 2 {
                    untracked.push(&rec[2..]);
                }
            }
            _ => {}
        }
    }

    let mut branch: Option<String> = None;
    let mut detached = false;
    let valid_head = head.filter(|h| !h.is_empty() && *h != b"(detached)");
    if let Some(h) = valid_head {
        branch = Some(String::from_utf8_lossy(h).into_owned());
    } else if let Some(o) = oid.filter(|o| !o.is_empty() && *o != b"(initial)") {
        let s = String::from_utf8_lossy(o);
        branch = Some(s.chars().take(7).collect());
        detached = true;
    }

    let upstream_str = upstream
        .filter(|u| !u.is_empty())
        .map(|u| String::from_utf8_lossy(u).into_owned());

    let (listed, untracked_not_listed) = limit_untracked_bytes(&untracked, max_listed_untracked);
    unstaged.reserve(listed.len());
    for path in listed {
        unstaged.push(RawGitEntry {
            path,
            old_path: None,
            sort_key: 0,
            status: GitStatusCode::Untracked,
            staged: false,
            untracked: true,
            include_undefined_old_path: false,
        });
    }

    let all_ascii = staged
        .iter()
        .chain(unstaged.iter())
        .all(|e| e.path.is_ascii() && e.old_path.map_or(true, |o| o.is_ascii()));

    ParsedGitStatusLimited {
        branch,
        detached,
        upstream: upstream_str,
        ahead,
        behind,
        staged,
        unstaged,
        has_conflicts,
        all_ascii,
        untracked_not_listed,
    }
}

pub fn sort_paths_case_insensitive(paths: &mut [String]) {
    paths.sort_unstable_by(|a, b| cmp_path_ci(a.as_bytes(), b.as_bytes()));
}

#[derive(Clone, Copy)]
pub struct UntrackedStatResult {
    pub index: usize,
    pub insertions: u64,
    pub binary: bool,
    pub skipped: bool,
}

const WORKER_BUF_SHRINK_THRESHOLD: usize = 256 * 1024;
const WORKER_BUF_BASE_CAP: usize = 64 * 1024;

fn reserve_budget(used: &AtomicU64, amount: u64, max_total: u64) -> bool {
    let mut current = used.load(AtomicOrdering::Relaxed);
    loop {
        let next = match current.checked_add(amount) {
            Some(v) if v <= max_total => v,
            _ => return false,
        };
        match used.compare_exchange_weak(
            current,
            next,
            AtomicOrdering::Relaxed,
            AtomicOrdering::Relaxed,
        ) {
            Ok(_) => return true,
            Err(actual) => current = actual,
        }
    }
}

fn stat_one_untracked(
    path_buf: &mut PathBuf,
    cwd: &str,
    rel: &str,
    max_file_bytes: u64,
    max_total_bytes: u64,
    used_bytes: &AtomicU64,
    scratch: &mut Vec<u8>,
) -> (u64, bool, bool) {
    path_buf.clear();
    path_buf.push(cwd);
    path_buf.push(rel);

    let meta = match fs::metadata(&path_buf) {
        Ok(m) => m,
        Err(_) => return (0, true, false),
    };
    if !meta.is_file() {
        return (0, true, false);
    }
    let size = meta.len();
    if size > max_file_bytes {
        return (0, true, true);
    }
    if size == 0 {
        return (0, false, false);
    }
    if !reserve_budget(used_bytes, size, max_total_bytes) {
        return (0, false, true);
    }

    let file = match File::open(&path_buf) {
        Ok(f) => f,
        Err(_) => return (0, true, false),
    };

    scratch.clear();
    let cap_read = max_file_bytes.saturating_add(1);
    if file.take(cap_read).read_to_end(scratch).is_err() {
        return (0, true, false);
    }
    let res = if scratch.len() as u64 > max_file_bytes {
        (0, true, true)
    } else if scratch.is_empty() {
        (0, false, false)
    } else if memchr::memchr(0, scratch).is_some() {
        (0, true, false)
    } else {
        let mut lines = memchr::memchr_iter(b'\n', scratch).count() as u64;
        if *scratch.last().unwrap() != b'\n' {
            lines += 1;
        }
        (lines, false, false)
    };

    if scratch.capacity() > WORKER_BUF_SHRINK_THRESHOLD {
        scratch.clear();
        scratch.shrink_to(WORKER_BUF_BASE_CAP);
    }
    res
}

/// Bounded parallel untracked file line counter.
/// Uses at most 8 scoped worker threads and an atomic total-byte budget.
pub fn count_untracked_lines(
    cwd: &str,
    rel_paths: &[String],
    max_file_bytes: u64,
    max_files: usize,
    max_total_bytes: u64,
) -> Vec<UntrackedStatResult> {
    let limit = rel_paths.len().min(max_files);
    if limit == 0 {
        return Vec::new();
    }

    let used_bytes = AtomicU64::new(0);
    let max_threads = if limit < 32 {
        1
    } else {
        std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4)
            .min(8)
            .min((limit / 16).max(1))
    };

    if max_threads <= 1 {
        let mut path_buf = PathBuf::with_capacity(cwd.len() + 128);
        let mut scratch = Vec::with_capacity(WORKER_BUF_BASE_CAP);
        let mut out = Vec::with_capacity(limit);
        for (i, rel) in rel_paths.iter().take(limit).enumerate() {
            let (insertions, binary, skipped) = stat_one_untracked(
                &mut path_buf,
                cwd,
                rel,
                max_file_bytes,
                max_total_bytes,
                &used_bytes,
                &mut scratch,
            );
            out.push(UntrackedStatResult {
                index: i,
                insertions,
                binary,
                skipped,
            });
        }
        return out;
    }

    let next_idx = AtomicUsize::new(0);
    let batch_size = 16usize;
    let slice = &rel_paths[..limit];

    let chunks: Vec<Vec<UntrackedStatResult>> = std::thread::scope(|s| {
        let mut handles = Vec::with_capacity(max_threads);
        for _ in 0..max_threads {
            handles.push(s.spawn(|| {
                let mut path_buf = PathBuf::with_capacity(cwd.len() + 128);
                let mut scratch = Vec::with_capacity(WORKER_BUF_BASE_CAP);
                let mut local = Vec::with_capacity(limit / max_threads + batch_size);
                loop {
                    let start = next_idx.fetch_add(batch_size, AtomicOrdering::Relaxed);
                    if start >= limit {
                        break;
                    }
                    let end = (start + batch_size).min(limit);
                    for i in start..end {
                        let (insertions, binary, skipped) = stat_one_untracked(
                            &mut path_buf,
                            cwd,
                            &slice[i],
                            max_file_bytes,
                            max_total_bytes,
                            &used_bytes,
                            &mut scratch,
                        );
                        local.push(UntrackedStatResult {
                            index: i,
                            insertions,
                            binary,
                            skipped,
                        });
                    }
                }
                local
            }));
        }
        handles
            .into_iter()
            .map(|h| h.join().unwrap_or_default())
            .collect()
    });

    let mut ordered = vec![
        UntrackedStatResult {
            index: 0,
            insertions: 0,
            binary: false,
            skipped: false,
        };
        limit
    ];
    for chunk in chunks {
        for item in chunk {
            ordered[item.index] = item;
        }
    }
    ordered
}
