//! Bounded parallel filesystem walker and file searcher (substring + fuzzy).
//!
//! Designed to execute on libuv's worker thread pool via `napi_create_async_work`,
//! using at most `min(4, cpus)` scoped worker threads so weak CPUs remain responsive.
//! Never follows symlinks and guards against directory cycles via `(dev, ino)` on Unix
//! and a hard recursion depth cap on all platforms.

use std::collections::{HashSet, VecDeque};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Condvar, Mutex};
use std::time::{Duration, Instant};

#[cfg(unix)]
use std::os::unix::fs::MetadataExt;

const MAX_THREADS: usize = 4;
const MAX_WALK_DEPTH: usize = 64;

pub struct WalkFilesResult {
    pub files: Vec<String>,
    pub truncated: bool,
}

pub struct SearchFilesOptions {
    pub root: String,
    pub tokens: Vec<String>,
    pub name_part: String,
    pub fuzzy: bool,
    pub include_hidden: bool,
    pub skipped_names: Vec<String>,
    pub skipped_prefixes: Vec<String>,
    pub exclude_rel: Option<String>,
    pub max_candidates: usize,
    pub max_entries: usize,
    pub max_depth: usize,
    pub timeout_ms: u64,
    pub same_filesystem: bool,
}

pub struct SearchFilesResult {
    pub matches: Vec<String>,
    pub truncated: bool,
}

#[inline]
fn bounded_threads() -> usize {
    std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(2)
        .clamp(1, MAX_THREADS)
}

#[inline]
fn join_rel(parent: &str, name: &str) -> String {
    if parent.is_empty() {
        name.to_string()
    } else {
        let mut s = String::with_capacity(parent.len() + 1 + name.len());
        s.push_str(parent);
        s.push('/');
        s.push_str(name);
        s
    }
}

#[inline]
fn matches_prefix(rel: &str, prefix: &str) -> bool {
    if rel.len() < prefix.len() || !rel.starts_with(prefix) {
        return false;
    }
    rel.len() == prefix.len() || rel.as_bytes()[prefix.len()] == b'/'
}

/// Walk `root` recursively on a bounded worker pool, returning POSIX-style
/// relative file paths up to `max_files`. Never follows symlinks.
pub fn walk_workspace_files(
    root: &str,
    ignored_dirs: &[String],
    max_files: usize,
) -> WalkFilesResult {
    if root.is_empty() || max_files == 0 {
        return WalkFilesResult {
            files: Vec::new(),
            truncated: false,
        };
    }

    let root_path = PathBuf::from(root);
    let root_meta = match fs::metadata(&root_path) {
        Ok(m) if m.is_dir() => m,
        _ => {
            return WalkFilesResult {
                files: Vec::new(),
                truncated: false,
            };
        }
    };

    let ignored: HashSet<&str> = ignored_dirs.iter().map(|s| s.as_str()).collect();
    #[cfg(unix)]
    let visited_dirs: Mutex<HashSet<(u64, u64)>> = {
        let mut set = HashSet::with_capacity(256);
        set.insert((root_meta.dev(), root_meta.ino()));
        Mutex::new(set)
    };
    #[cfg(not(unix))]
    let _ = root_meta;

    struct QueueState {
        dirs: VecDeque<(PathBuf, String, usize)>,
        active: usize,
        stop: bool,
    }

    let mut initial = VecDeque::with_capacity(64);
    initial.push_back((root_path, String::new(), 0usize));

    let queue = Mutex::new(QueueState {
        dirs: initial,
        active: 0,
        stop: false,
    });
    let cv = Condvar::new();
    let found_count = AtomicUsize::new(0);
    let truncated = AtomicBool::new(false);
    let stop_flag = AtomicBool::new(false);

    let threads = bounded_threads();

    let parts: Vec<Vec<String>> = std::thread::scope(|s| {
        let mut handles = Vec::with_capacity(threads);
        for _ in 0..threads {
            handles.push(s.spawn(|| {
                let mut local_files: Vec<String> = Vec::with_capacity(256);
                let mut local_dirs: Vec<(PathBuf, String, usize)> = Vec::with_capacity(32);

                loop {
                    let item = {
                        let mut guard = queue.lock().unwrap_or_else(|e| e.into_inner());
                        loop {
                            if guard.stop || stop_flag.load(Ordering::Relaxed) {
                                guard.stop = true;
                                return local_files;
                            }
                            if let Some(next) = guard.dirs.pop_front() {
                                guard.active += 1;
                                break next;
                            }
                            if guard.active == 0 {
                                guard.stop = true;
                                cv.notify_all();
                                return local_files;
                            }
                            guard = cv.wait(guard).unwrap_or_else(|e| e.into_inner());
                        }
                    };

                    let (abs_dir, rel_dir, depth) = item;
                    local_dirs.clear();

                    if let Ok(read_dir) = fs::read_dir(&abs_dir) {
                        for entry_res in read_dir {
                            if stop_flag.load(Ordering::Relaxed) {
                                break;
                            }
                            let Ok(entry) = entry_res else {
                                continue;
                            };
                            let Ok(ft) = entry.file_type() else {
                                continue;
                            };
                            if ft.is_symlink() {
                                continue;
                            }
                            let name_os = entry.file_name();
                            let name = name_os.to_string_lossy();
                            if ft.is_dir() {
                                if ignored.contains(name.as_ref()) {
                                    continue;
                                }
                                if depth + 1 >= MAX_WALK_DEPTH {
                                    truncated.store(true, Ordering::Relaxed);
                                    continue;
                                }
                                let child_abs = entry.path();
                                #[cfg(unix)]
                                {
                                    let Ok(st) = fs::symlink_metadata(&child_abs) else {
                                        continue;
                                    };
                                    if !st.is_dir() {
                                        continue;
                                    }
                                    let key = (st.dev(), st.ino());
                                    let mut seen =
                                        visited_dirs.lock().unwrap_or_else(|e| e.into_inner());
                                    if !seen.insert(key) {
                                        continue;
                                    }
                                }
                                let child_rel = join_rel(&rel_dir, name.as_ref());
                                local_dirs.push((child_abs, child_rel, depth + 1));
                            } else if ft.is_file() {
                                let prev = found_count.fetch_add(1, Ordering::Relaxed);
                                if prev >= max_files {
                                    truncated.store(true, Ordering::Relaxed);
                                    stop_flag.store(true, Ordering::Relaxed);
                                    break;
                                }
                                local_files.push(join_rel(&rel_dir, name.as_ref()));
                            }
                        }
                    }

                    {
                        let mut guard = queue.lock().unwrap_or_else(|e| e.into_inner());
                        guard.active -= 1;
                        if stop_flag.load(Ordering::Relaxed) {
                            guard.stop = true;
                            cv.notify_all();
                        } else {
                            let pushed = !local_dirs.is_empty();
                            for d in local_dirs.drain(..) {
                                guard.dirs.push_back(d);
                            }
                            if pushed || (guard.dirs.is_empty() && guard.active == 0) {
                                cv.notify_all();
                            }
                        }
                    }
                }
            }));
        }
        handles
            .into_iter()
            .map(|h| h.join().unwrap_or_default())
            .collect()
    });

    let total: usize = parts.iter().map(|p| p.len()).sum();
    let mut files = Vec::with_capacity(total.min(max_files));
    for part in parts {
        for f in part {
            if files.len() >= max_files {
                truncated.store(true, Ordering::Relaxed);
                break;
            }
            files.push(f);
        }
        if files.len() >= max_files {
            break;
        }
    }

    // Sort off the JS main thread using ASCII case-insensitive byte comparison
    // so fs-tree.ts does not need a main-thread O(N log N) JS sort over paths.
    files.sort_unstable_by(|a, b| {
        let ab = a.as_bytes();
        let bb = b.as_bytes();
        let min_len = ab.len().min(bb.len());
        for i in 0..min_len {
            let ca = ab[i].to_ascii_lowercase();
            let cb = bb[i].to_ascii_lowercase();
            if ca != cb {
                return ca.cmp(&cb);
            }
        }
        ab.len().cmp(&bb.len())
    });

    WalkFilesResult {
        truncated: truncated.load(Ordering::Relaxed) || files.len() >= max_files,
        files,
    }
}

#[inline]
fn contains_bytes(haystack: &[u8], needle: &[u8]) -> bool {
    if needle.is_empty() {
        return true;
    }
    if needle.len() > haystack.len() {
        return false;
    }
    let first = needle[0];
    let mut pos = 0usize;
    let last_start = haystack.len() - needle.len();
    while pos <= last_start {
        match memchr::memchr(first, &haystack[pos..=last_start]) {
            Some(rel) => {
                let idx = pos + rel;
                if &haystack[idx..idx + needle.len()] == needle {
                    return true;
                }
                pos = idx + 1;
            }
            None => return false,
        }
    }
    false
}

#[inline]
fn is_subsequence_bytes(needle: &[u8], haystack: &[u8]) -> bool {
    if needle.is_empty() {
        return true;
    }
    let mut pos = 0usize;
    for &b in needle {
        match memchr::memchr(b, &haystack[pos..]) {
            Some(rel) => pos += rel + 1,
            None => return false,
        }
    }
    true
}

#[inline]
fn is_subsequence_str(needle: &str, haystack: &str) -> bool {
    if needle.is_empty() {
        return true;
    }
    if needle.is_ascii() && haystack.is_ascii() {
        return is_subsequence_bytes(needle.as_bytes(), haystack.as_bytes());
    }
    let mut hay_chars = haystack.chars();
    for nc in needle.chars() {
        let mut found = false;
        for hc in hay_chars.by_ref() {
            if hc == nc {
                found = true;
                break;
            }
        }
        if !found {
            return false;
        }
    }
    true
}

fn matches_query(
    rel: &str,
    name: &str,
    opts: &SearchFilesOptions,
    all_patterns_ascii: bool,
    scratch_name: &mut Vec<u8>,
    scratch_rel: &mut Vec<u8>,
) -> bool {
    if all_patterns_ascii && rel.is_ascii() {
        scratch_name.clear();
        scratch_name.extend(name.as_bytes().iter().map(|b| b.to_ascii_lowercase()));
        if !opts.name_part.is_empty() {
            let np = opts.name_part.as_bytes();
            let ok = if opts.fuzzy {
                is_subsequence_bytes(np, scratch_name)
            } else {
                contains_bytes(scratch_name, np)
            };
            if !ok {
                return false;
            }
        }
        if opts.tokens.is_empty() {
            return true;
        }
        scratch_rel.clear();
        scratch_rel.extend(rel.as_bytes().iter().map(|b| b.to_ascii_lowercase()));
        for tok in &opts.tokens {
            let tb = tok.as_bytes();
            let ok = if opts.fuzzy {
                is_subsequence_bytes(tb, scratch_rel)
            } else {
                contains_bytes(scratch_rel, tb)
            };
            if !ok {
                return false;
            }
        }
        return true;
    }

    let name_lower = name.to_lowercase();
    if !opts.name_part.is_empty() {
        let ok = if opts.fuzzy {
            is_subsequence_str(&opts.name_part, &name_lower)
        } else {
            name_lower.contains(&opts.name_part)
        };
        if !ok {
            return false;
        }
    }
    if opts.tokens.is_empty() {
        return true;
    }
    let rel_lower = rel.to_lowercase();
    for tok in &opts.tokens {
        let ok = if opts.fuzzy {
            is_subsequence_str(tok, &rel_lower)
        } else {
            rel_lower.contains(tok.as_str())
        };
        if !ok {
            return false;
        }
    }
    true
}

/// Level-by-level breadth-first file search with bounded parallelism.
/// Mirrors `searchByWalking` in `src/main/quick-open-anywhere.ts` when `fuzzy = false`,
/// and also supports fuzzy subsequence matching when `fuzzy = true`.
pub fn search_files_fuzzy(opts: &SearchFilesOptions) -> SearchFilesResult {
    if opts.root.is_empty() || opts.max_candidates == 0 || opts.max_depth == 0 {
        return SearchFilesResult {
            matches: Vec::new(),
            truncated: false,
        };
    }
    if let Some(excl) = &opts.exclude_rel {
        if excl.is_empty() {
            return SearchFilesResult {
                matches: Vec::new(),
                truncated: false,
            };
        }
    }

    let root_path = PathBuf::from(&opts.root);
    let root_meta = match fs::metadata(&root_path) {
        Ok(m) if m.is_dir() => m,
        _ => {
            return SearchFilesResult {
                matches: Vec::new(),
                truncated: false,
            };
        }
    };

    #[cfg(unix)]
    let home_dev = root_meta.dev();
    #[cfg(unix)]
    let visited_dirs: Mutex<HashSet<(u64, u64)>> = {
        let mut set = HashSet::with_capacity(256);
        set.insert((home_dev, root_meta.ino()));
        Mutex::new(set)
    };
    #[cfg(not(unix))]
    let _ = root_meta;

    let skipped_names: HashSet<&str> = opts.skipped_names.iter().map(|s| s.as_str()).collect();
    let skipped_prefixes: Vec<String> = opts
        .skipped_prefixes
        .iter()
        .map(|p| {
            let norm = p.replace('\\', "/");
            norm.trim_start_matches("./").trim_end_matches('/').to_string()
        })
        .filter(|p| !p.is_empty())
        .collect();
    let exclude_rel_norm: Option<String> = opts.exclude_rel.as_deref().map(|e| {
        let norm = e.replace('\\', "/");
        norm.trim_start_matches("./").trim_end_matches('/').to_string()
    });

    let all_patterns_ascii = opts.name_part.is_ascii() && opts.tokens.iter().all(|t| t.is_ascii());
    let deadline = if opts.timeout_ms > 0 {
        Some(Instant::now() + Duration::from_millis(opts.timeout_ms))
    } else {
        None
    };

    let visited_entries = AtomicUsize::new(0);
    let match_count = AtomicUsize::new(0);
    let truncated = AtomicBool::new(false);
    let stop_flag = AtomicBool::new(false);

    let max_threads = bounded_threads();
    let mut matches: Vec<String> = Vec::with_capacity(opts.max_candidates.min(256));
    let mut level: Vec<(PathBuf, String)> = vec![(root_path, String::new())];

    let scan_dir = |abs_dir: &PathBuf,
                    rel_dir: &str,
                    local_matches: &mut Vec<String>,
                    local_next: &mut Vec<(PathBuf, String)>,
                    scratch_name: &mut Vec<u8>,
                    scratch_rel: &mut Vec<u8>| {
        if stop_flag.load(Ordering::Relaxed) {
            return;
        }
        if let Some(dl) = deadline {
            if Instant::now() >= dl {
                truncated.store(true, Ordering::Relaxed);
                stop_flag.store(true, Ordering::Relaxed);
                return;
            }
        }

        if !rel_dir.is_empty() {
            let Ok(st) = fs::symlink_metadata(abs_dir) else {
                return;
            };
            if !st.is_dir() {
                return;
            }
            #[cfg(unix)]
            {
                if opts.same_filesystem && st.dev() != home_dev {
                    return;
                }
                let mut seen = visited_dirs.lock().unwrap_or_else(|e| e.into_inner());
                if !seen.insert((st.dev(), st.ino())) {
                    return;
                }
            }
        }

        let Ok(read_dir) = fs::read_dir(abs_dir) else {
            return;
        };

        let mut local_entries = 0usize;
        for entry_res in read_dir {
            if stop_flag.load(Ordering::Relaxed) {
                break;
            }
            let Ok(entry) = entry_res else {
                continue;
            };
            local_entries += 1;
            if (local_entries & 63) == 0 {
                if let Some(dl) = deadline {
                    if Instant::now() >= dl {
                        truncated.store(true, Ordering::Relaxed);
                        stop_flag.store(true, Ordering::Relaxed);
                        break;
                    }
                }
            }
            let total_visited = visited_entries.fetch_add(1, Ordering::Relaxed) + 1;
            if total_visited > opts.max_entries {
                truncated.store(true, Ordering::Relaxed);
                stop_flag.store(true, Ordering::Relaxed);
                break;
            }

            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }

            let name_os = entry.file_name();
            let name = name_os.to_string_lossy();
            let name_ref = name.as_ref();
            if skipped_names.contains(name_ref) {
                continue;
            }
            if !opts.include_hidden && name_ref.starts_with('.') {
                continue;
            }

            let rel = join_rel(rel_dir, name_ref);
            if let Some(ref excl) = exclude_rel_norm {
                if matches_prefix(&rel, excl) {
                    continue;
                }
            }
            if skipped_prefixes.iter().any(|p| matches_prefix(&rel, p)) {
                continue;
            }

            if ft.is_dir() {
                local_next.push((entry.path(), rel));
            } else if ft.is_file() {
                if matches_query(&rel, name_ref, opts, all_patterns_ascii, scratch_name, scratch_rel)
                {
                    let prev = match_count.fetch_add(1, Ordering::Relaxed);
                    if prev >= opts.max_candidates {
                        truncated.store(true, Ordering::Relaxed);
                        stop_flag.store(true, Ordering::Relaxed);
                        break;
                    }
                    local_matches.push(rel);
                    if prev + 1 >= opts.max_candidates {
                        truncated.store(true, Ordering::Relaxed);
                        stop_flag.store(true, Ordering::Relaxed);
                        break;
                    }
                }
            }
        }
    };

    for _depth in 0..opts.max_depth {
        if level.is_empty() || stop_flag.load(Ordering::Relaxed) {
            break;
        }
        let workers = if level.len() < 4 {
            1
        } else {
            max_threads.min(level.len())
        };

        if workers <= 1 {
            let mut next_level = Vec::new();
            let mut scratch_name = Vec::with_capacity(64);
            let mut scratch_rel = Vec::with_capacity(256);
            for (abs_dir, rel_dir) in &level {
                if stop_flag.load(Ordering::Relaxed) {
                    break;
                }
                scan_dir(
                    abs_dir,
                    rel_dir,
                    &mut matches,
                    &mut next_level,
                    &mut scratch_name,
                    &mut scratch_rel,
                );
            }
            level = next_level;
        } else {
            let next_idx = AtomicUsize::new(0);
            let level_ref = &level;
            let results: Vec<(Vec<String>, Vec<(PathBuf, String)>)> = std::thread::scope(|s| {
                let mut handles = Vec::with_capacity(workers);
                for _ in 0..workers {
                    handles.push(s.spawn(|| {
                        let mut local_matches = Vec::new();
                        let mut local_next = Vec::new();
                        let mut scratch_name = Vec::with_capacity(64);
                        let mut scratch_rel = Vec::with_capacity(256);
                        loop {
                            if stop_flag.load(Ordering::Relaxed) {
                                break;
                            }
                            let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                            if idx >= level_ref.len() {
                                break;
                            }
                            let (abs_dir, rel_dir) = &level_ref[idx];
                            scan_dir(
                                abs_dir,
                                rel_dir,
                                &mut local_matches,
                                &mut local_next,
                                &mut scratch_name,
                                &mut scratch_rel,
                            );
                        }
                        (local_matches, local_next)
                    }));
                }
                handles
                    .into_iter()
                    .map(|h| h.join().unwrap_or_default())
                    .collect()
            });

            let mut next_level = Vec::new();
            for (mut m, mut n) in results {
                matches.append(&mut m);
                next_level.append(&mut n);
            }
            level = next_level;
        }
    }

    if matches.len() > opts.max_candidates {
        matches.truncate(opts.max_candidates);
        truncated.store(true, Ordering::Relaxed);
    }

    SearchFilesResult {
        matches,
        truncated: truncated.load(Ordering::Relaxed) || !level.is_empty(),
    }
}
