//! Codara Studio native N-API v8 accelerator (`codara-accel`).
//!
//! Exports ABI-stable native fast paths for Git porcelain v2 parsing,
//! parallel untracked line counting, OS process / TTY scanning, positioned
//! JSONL transcript tail repair, SIMD ANSI stripping, and an opaque Rust
//! VT100/ANSI screen reducer + flat contiguous raw tail ring buffer.

mod ansi;
mod fs_walk;
mod git;
mod jsonl;
mod napi_sys;
mod proc_scan;
mod vt;

use std::ffi::{c_char, c_void};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::ptr;

use git::GitStatusCode;
use napi_sys::*;
use vt::{VtHandleBox, VtState};

const ADDON_VERSION: u32 = 1;
const BULK_GIT_THRESHOLD: usize = 256;

const VT_BOX_TYPE_TAG: napi_type_tag = napi_type_tag {
    lower: 0x636f_6461_7261_7674,
    upper: 0x3130_3076_7462_6f78,
};

const GIT_MATERIALIZER_JS: &str = r#"(function(raw, meta, count) {
  var ST = ["added", "deleted", "renamed", "typechange", "conflicted", "modified", "untracked"];
  var out = new Array(count);
  var pos = 0;
  for (var i = 0; i < count; i++) {
    var m = meta[i];
    var next = raw.indexOf("\0", pos);
    var p = raw.slice(pos, next);
    pos = next + 1;
    var status = ST[m & 7];
    var staged = (m & 8) !== 0;
    var untracked = (m & 16) !== 0;
    if ((m & 32) !== 0) {
      var next2 = raw.indexOf("\0", pos);
      var oldPath = raw.slice(pos, next2);
      pos = next2 + 1;
      out[i] = { path: p, status: status, staged: staged, untracked: untracked, oldPath: oldPath };
    } else if ((m & 64) !== 0) {
      out[i] = { path: p, oldPath: undefined, status: status, staged: staged, untracked: untracked };
    } else {
      out[i] = { path: p, status: status, staged: staged, untracked: untracked };
    }
  }
  return out;
})"#;

const PROC_MATERIALIZER_JS: &str = r#"(function(raw, buf, count, hasArgs) {
  var dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  var out = new Array(count);
  var pos = 0;
  for (var i = 0, o = 0; i < count; i++, o += 24) {
    var next = raw.indexOf("\0", pos);
    var cmd = raw.slice(pos, next);
    pos = next + 1;
    var args = "";
    if (hasArgs) {
      var next2 = raw.indexOf("\0", pos);
      args = raw.slice(pos, next2);
      pos = next2 + 1;
    }
    var lo = dv.getUint32(o + 16, true);
    var hi = dv.getUint32(o + 20, true);
    var zombie = (hi & 0x80000000) !== 0;
    var startTicks = ((hi & 0x7fffffff) >>> 0) * 4294967296 + lo;
    out[i] = {
      pid: dv.getUint32(o, true),
      ppid: dv.getUint32(o + 4, true),
      sessionId: dv.getUint32(o + 8, true),
      processGroupId: dv.getUint32(o + 12, true),
      zombie: zombie,
      command: cmd,
      args: args,
      startTicks: startTicks
    };
  }
  return out;
})"#;

struct AddonInstanceData {
    git_materializer_ref: napi_ref,
    proc_materializer_ref: napi_ref,
}

unsafe extern "C" fn addon_instance_finalize(
    env: napi_env,
    finalize_data: *mut c_void,
    _finalize_hint: *mut c_void,
) {
    if !finalize_data.is_null() {
        let data = Box::from_raw(finalize_data as *mut AddonInstanceData);
        if !data.git_materializer_ref.is_null() {
            napi_delete_reference(env, data.git_materializer_ref);
        }
        if !data.proc_materializer_ref.is_null() {
            napi_delete_reference(env, data.proc_materializer_ref);
        }
    }
}

unsafe fn get_git_materializer(env: napi_env) -> Option<napi_value> {
    let mut ptr_raw: *mut c_void = ptr::null_mut();
    if napi_get_instance_data(env, &mut ptr_raw) != NAPI_OK || ptr_raw.is_null() {
        return None;
    }
    let data = &*(ptr_raw as *const AddonInstanceData);
    if data.git_materializer_ref.is_null() {
        return None;
    }
    let mut func: napi_value = ptr::null_mut();
    if napi_get_reference_value(env, data.git_materializer_ref, &mut func) != NAPI_OK || func.is_null() {
        return None;
    }
    Some(func)
}

unsafe fn get_proc_materializer(env: napi_env) -> Option<napi_value> {
    let mut ptr_raw: *mut c_void = ptr::null_mut();
    if napi_get_instance_data(env, &mut ptr_raw) != NAPI_OK || ptr_raw.is_null() {
        return None;
    }
    let data = &*(ptr_raw as *const AddonInstanceData);
    if data.proc_materializer_ref.is_null() {
        return None;
    }
    let mut func: napi_value = ptr::null_mut();
    if napi_get_reference_value(env, data.proc_materializer_ref, &mut func) != NAPI_OK || func.is_null() {
        return None;
    }
    Some(func)
}

// ── N-API conversion helpers ─────────────────────────────────────────────────

#[inline]
unsafe fn js_undefined(env: napi_env) -> napi_value {
    let mut val: napi_value = ptr::null_mut();
    napi_get_undefined(env, &mut val);
    val
}

#[inline]
unsafe fn js_null(env: napi_env) -> napi_value {
    let mut val: napi_value = ptr::null_mut();
    napi_get_null(env, &mut val);
    val
}

#[inline]
unsafe fn js_bool(env: napi_env, v: bool) -> napi_value {
    let mut val: napi_value = ptr::null_mut();
    napi_get_boolean(env, v, &mut val);
    val
}

#[inline]
unsafe fn js_u32(env: napi_env, v: u32) -> napi_value {
    let mut val: napi_value = ptr::null_mut();
    napi_create_uint32(env, v, &mut val);
    val
}

#[inline]
unsafe fn js_u64_number(env: napi_env, v: u64) -> napi_value {
    let mut val: napi_value = ptr::null_mut();
    if v <= u32::MAX as u64 {
        napi_create_uint32(env, v as u32, &mut val);
    } else if v <= i64::MAX as u64 {
        napi_create_int64(env, v as i64, &mut val);
    } else {
        napi_create_double(env, v as f64, &mut val);
    }
    val
}

#[inline]
unsafe fn js_str_bytes(env: napi_env, bytes: &[u8]) -> napi_value {
    let mut val: napi_value = ptr::null_mut();
    if bytes.is_ascii() {
        napi_create_string_latin1(env, bytes.as_ptr() as *const c_char, bytes.len(), &mut val);
    } else {
        napi_create_string_utf8(env, bytes.as_ptr() as *const c_char, bytes.len(), &mut val);
    }
    val
}

#[inline]
unsafe fn js_str(env: napi_env, s: &str) -> napi_value {
    js_str_bytes(env, s.as_bytes())
}

unsafe fn throw_type_error(env: napi_env, msg: &[u8]) -> napi_value {
    napi_throw_type_error(env, ptr::null(), msg.as_ptr() as *const c_char);
    ptr::null_mut()
}

unsafe fn throw_error(env: napi_env, msg: &[u8]) -> napi_value {
    napi_throw_error(env, ptr::null(), msg.as_ptr() as *const c_char);
    ptr::null_mut()
}

unsafe fn read_js_string(env: napi_env, val: napi_value) -> Option<String> {
    let mut ty: napi_valuetype = NAPI_UNDEFINED;
    if napi_typeof(env, val, &mut ty) != NAPI_OK || ty != NAPI_STRING {
        return None;
    }
    let mut len: usize = 0;
    if napi_get_value_string_utf8(env, val, ptr::null_mut(), 0, &mut len) != NAPI_OK {
        return None;
    }
    let mut buf = vec![0u8; len + 1];
    let mut written: usize = 0;
    if napi_get_value_string_utf8(
        env,
        val,
        buf.as_mut_ptr() as *mut c_char,
        buf.len(),
        &mut written,
    ) != NAPI_OK
    {
        return None;
    }
    buf.truncate(written);
    Some(String::from_utf8(buf).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned()))
}

unsafe fn read_js_usize(env: napi_env, val: napi_value, default_val: usize) -> usize {
    let mut d: f64 = 0.0;
    if napi_get_value_double(env, val, &mut d) != NAPI_OK || !d.is_finite() || d <= 0.0 {
        return default_val;
    }
    if d >= usize::MAX as f64 {
        usize::MAX
    } else {
        d as usize
    }
}

unsafe fn read_js_usize_nonneg(env: napi_env, val: napi_value, default_val: usize) -> usize {
    let mut d: f64 = 0.0;
    if napi_get_value_double(env, val, &mut d) != NAPI_OK || !d.is_finite() || d < 0.0 {
        return default_val;
    }
    if d >= usize::MAX as f64 {
        usize::MAX
    } else {
        d as usize
    }
}

unsafe fn read_js_u64(env: napi_env, val: napi_value, default_val: u64) -> u64 {
    let mut d: f64 = 0.0;
    if napi_get_value_double(env, val, &mut d) != NAPI_OK || !d.is_finite() || d <= 0.0 {
        return default_val;
    }
    if d >= u64::MAX as f64 {
        u64::MAX
    } else {
        d as u64
    }
}

unsafe fn read_js_u64_nonneg(env: napi_env, val: napi_value, default_val: u64) -> u64 {
    let mut d: f64 = 0.0;
    if napi_get_value_double(env, val, &mut d) != NAPI_OK || !d.is_finite() || d < 0.0 {
        return default_val;
    }
    if d >= u64::MAX as f64 {
        u64::MAX
    } else {
        d as u64
    }
}

unsafe fn read_js_bool(env: napi_env, val: napi_value, default_val: bool) -> bool {
    let mut b = default_val;
    if napi_get_value_bool(env, val, &mut b) == NAPI_OK {
        b
    } else {
        default_val
    }
}

unsafe fn read_named_prop(env: napi_env, obj: napi_value, name: &[u8]) -> Option<napi_value> {
    let mut val: napi_value = ptr::null_mut();
    if napi_get_named_property(env, obj, name.as_ptr() as *const c_char, &mut val) != NAPI_OK
        || val.is_null()
    {
        return None;
    }
    let mut ty: napi_valuetype = NAPI_UNDEFINED;
    if napi_typeof(env, val, &mut ty) != NAPI_OK || ty == NAPI_UNDEFINED || ty == NAPI_NULL {
        return None;
    }
    Some(val)
}

unsafe fn read_js_string_array(
    env: napi_env,
    val: napi_value,
    max_len: Option<usize>,
) -> Option<Vec<String>> {
    let mut is_arr = false;
    if napi_is_array(env, val, &mut is_arr) != NAPI_OK || !is_arr {
        return None;
    }
    let mut arr_len: u32 = 0;
    if napi_get_array_length(env, val, &mut arr_len) != NAPI_OK {
        return None;
    }
    let limit = match max_len {
        Some(m) => (arr_len as usize).min(m),
        None => arr_len as usize,
    };
    let mut out = Vec::with_capacity(limit);
    let mut scope: napi_handle_scope = ptr::null_mut();
    let mut batch = 0usize;
    for i in 0..limit {
        if batch == 0 {
            napi_open_handle_scope(env, &mut scope);
        }
        let mut elem: napi_value = ptr::null_mut();
        if napi_get_element(env, val, i as u32, &mut elem) == NAPI_OK {
            out.push(read_js_string(env, elem).unwrap_or_default());
        } else {
            out.push(String::new());
        }
        batch += 1;
        if batch == 512 {
            napi_close_handle_scope(env, scope);
            batch = 0;
        }
    }
    if batch > 0 {
        napi_close_handle_scope(env, scope);
    }
    Some(out)
}

unsafe fn create_js_error(env: napi_env, msg: &str) -> napi_value {
    let mut err: napi_value = ptr::null_mut();
    let msg_val = js_str(env, msg);
    if napi_create_error(env, ptr::null_mut(), msg_val, &mut err) == NAPI_OK && !err.is_null() {
        err
    } else {
        msg_val
    }
}

unsafe fn build_js_string_array(env: napi_env, items: &[String]) -> napi_value {
    let mut out_arr: napi_value = ptr::null_mut();
    napi_create_array_with_length(env, items.len(), &mut out_arr);
    let mut scope: napi_handle_scope = ptr::null_mut();
    let mut batch = 0usize;
    for (i, item) in items.iter().enumerate() {
        if batch == 0 {
            napi_open_handle_scope(env, &mut scope);
        }
        napi_set_element(env, out_arr, i as u32, js_str(env, item));
        batch += 1;
        if batch == 512 {
            napi_close_handle_scope(env, scope);
            batch = 0;
        }
    }
    if batch > 0 {
        napi_close_handle_scope(env, scope);
    }
    out_arr
}

/// Zero-copy view into a JS `Buffer` or byte-element TypedArray (`Int8Array`, `Uint8Array`, `Uint8ClampedArray`).
/// Check `napi_is_typedarray` before `napi_is_buffer` because Node's `napi_is_buffer` returns true
/// for every `ArrayBufferView` (including `Uint16Array`, `Int32Array`, and `Float64Array`).
unsafe fn borrow_bytes<'a>(env: napi_env, val: napi_value) -> Option<&'a [u8]> {
    let mut is_ta = false;
    if napi_is_typedarray(env, val, &mut is_ta) == NAPI_OK && is_ta {
        let mut ta_type: napi_typedarray_type = 0;
        let mut len: usize = 0;
        let mut data: *mut c_void = ptr::null_mut();
        let mut ab: napi_value = ptr::null_mut();
        let mut byte_off: usize = 0;
        if napi_get_typedarray_info(
            env,
            val,
            &mut ta_type,
            &mut len,
            &mut data,
            &mut ab,
            &mut byte_off,
        ) != NAPI_OK
        {
            return None;
        }
        // 0 = Int8Array, 1 = Uint8Array (includes Node Buffer), 2 = Uint8ClampedArray
        if !(0..=2).contains(&ta_type) {
            return None;
        }
        if len == 0 || data.is_null() {
            return Some(&[]);
        }
        return Some(std::slice::from_raw_parts(data as *const u8, len));
    }
    None
}

unsafe fn create_buffer_from_slice(env: napi_env, bytes: &[u8]) -> napi_value {
    let mut out: napi_value = ptr::null_mut();
    let mut raw_ptr: *mut c_void = ptr::null_mut();
    if bytes.is_empty() {
        napi_create_buffer(env, 0, &mut raw_ptr, &mut out);
    } else {
        napi_create_buffer_copy(
            env,
            bytes.len(),
            bytes.as_ptr() as *const c_void,
            &mut raw_ptr,
            &mut out,
        );
    }
    out
}

unsafe fn unwrap_vt_box<'a>(env: napi_env, val: napi_value) -> Option<&'a mut VtHandleBox> {
    let mut ty: napi_valuetype = NAPI_UNDEFINED;
    if napi_typeof(env, val, &mut ty) != NAPI_OK || ty != NAPI_EXTERNAL {
        return None;
    }
    let mut tag_matches = false;
    if napi_check_object_type_tag(env, val, &VT_BOX_TYPE_TAG, &mut tag_matches) != NAPI_OK
        || !tag_matches
    {
        return None;
    }
    let mut ptr_raw: *mut c_void = ptr::null_mut();
    if napi_get_value_external(env, val, &mut ptr_raw) != NAPI_OK || ptr_raw.is_null() {
        return None;
    }
    Some(&mut *(ptr_raw as *mut VtHandleBox))
}

unsafe fn guard_callback<F>(env: napi_env, f: F) -> napi_value
where
    F: FnOnce() -> napi_value,
{
    match catch_unwind(AssertUnwindSafe(f)) {
        Ok(val) => val,
        Err(_) => {
            let mut pending = false;
            napi_is_exception_pending(env, &mut pending);
            if !pending {
                throw_error(env, b"codara-accel native panic\0");
            }
            ptr::null_mut()
        }
    }
}

// ── Git exports ──────────────────────────────────────────────────────────────

unsafe fn build_git_entry_array_bulk(
    env: napi_env,
    entries: &[git::RawGitEntry<'_>],
    all_ascii: bool,
    materializer: napi_value,
) -> Option<napi_value> {
    let mut raw_buf = Vec::with_capacity(entries.len().saturating_mul(40));
    let mut meta_val: napi_value = ptr::null_mut();
    let mut meta_ptr: *mut c_void = ptr::null_mut();
    if napi_create_buffer(env, entries.len(), &mut meta_ptr, &mut meta_val) != NAPI_OK || meta_ptr.is_null() {
        return None;
    }
    let meta = std::slice::from_raw_parts_mut(meta_ptr as *mut u8, entries.len());

    for (i, e) in entries.iter().enumerate() {
        let mut flags = (e.status as u8) & 7;
        if e.staged {
            flags |= 8;
        }
        if e.untracked {
            flags |= 16;
        }
        raw_buf.extend_from_slice(e.path);
        raw_buf.push(0);
        if let Some(old_p) = e.old_path {
            flags |= 32;
            raw_buf.extend_from_slice(old_p);
            raw_buf.push(0);
        } else if e.include_undefined_old_path {
            flags |= 64;
        }
        meta[i] = flags;
    }

    let mut raw_str: napi_value = ptr::null_mut();
    let status = if all_ascii {
        napi_create_string_latin1(env, raw_buf.as_ptr() as *const c_char, raw_buf.len(), &mut raw_str)
    } else {
        napi_create_string_utf8(env, raw_buf.as_ptr() as *const c_char, raw_buf.len(), &mut raw_str)
    };
    if status != NAPI_OK {
        return None;
    }

    let count_val = js_u32(env, entries.len() as u32);
    let recv = js_undefined(env);
    let args = [raw_str, meta_val, count_val];
    let mut out_arr: napi_value = ptr::null_mut();
    if napi_call_function(env, recv, materializer, 3, args.as_ptr(), &mut out_arr) != NAPI_OK {
        return None;
    }
    Some(out_arr)
}

unsafe fn build_git_entry_array(
    env: napi_env,
    entries: &[git::RawGitEntry<'_>],
    all_ascii: bool,
    k_path: napi_value,
    k_old_path: napi_value,
    k_status: napi_value,
    k_staged: napi_value,
    k_untracked: napi_value,
    status_vals: &[napi_value; 7],
    v_true: napi_value,
    v_false: napi_value,
) -> napi_value {
    if entries.len() >= BULK_GIT_THRESHOLD {
        if let Some(mat) = get_git_materializer(env) {
            if let Some(arr) = build_git_entry_array_bulk(env, entries, all_ascii, mat) {
                return arr;
            }
        }
    }

    let mut arr: napi_value = ptr::null_mut();
    napi_create_array_with_length(env, entries.len(), &mut arr);

    let mut scope: napi_handle_scope = ptr::null_mut();
    let mut batch = 0usize;

    for (i, entry) in entries.iter().enumerate() {
        if batch == 0 {
            napi_open_handle_scope(env, &mut scope);
        }
        let mut obj: napi_value = ptr::null_mut();
        napi_create_object(env, &mut obj);

        let path_val = js_str_bytes(env, entry.path);
        napi_set_property(env, obj, k_path, path_val);
        napi_set_property(env, obj, k_status, status_vals[entry.status as usize]);
        napi_set_property(env, obj, k_staged, if entry.staged { v_true } else { v_false });
        napi_set_property(env, obj, k_untracked, if entry.untracked { v_true } else { v_false });
        if let Some(old_p) = entry.old_path {
            let old_val = js_str_bytes(env, old_p);
            napi_set_property(env, obj, k_old_path, old_val);
        } else if entry.include_undefined_old_path {
            napi_set_property(env, obj, k_old_path, js_undefined(env));
        }

        napi_set_element(env, arr, i as u32, obj);
        batch += 1;
        if batch == 512 {
            napi_close_handle_scope(env, scope);
            batch = 0;
        }
    }
    if batch > 0 {
        napi_close_handle_scope(env, scope);
    }
    arr
}

unsafe extern "C" fn cb_parse_porcelain_v2_fast(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    guard_callback(env, || {
        let mut argc: usize = 1;
        let mut argv = [ptr::null_mut(); 1];
        napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
        if argc < 1 {
            return throw_type_error(env, b"parsePorcelainV2Fast requires a Buffer argument\0");
        }
        let bytes = match borrow_bytes(env, argv[0]) {
            Some(b) => b,
            None => return throw_type_error(env, b"parsePorcelainV2Fast expects a Buffer or Uint8Array\0"),
        };

        let parsed = git::parse_porcelain_v2(bytes);

        let k_path = js_str(env, "path");
        let k_old_path = js_str(env, "oldPath");
        let k_status = js_str(env, "status");
        let k_staged = js_str(env, "staged");
        let k_untracked = js_str(env, "untracked");
        let v_true = js_bool(env, true);
        let v_false = js_bool(env, false);

        let status_vals: [napi_value; 7] = [
            js_str(env, "added"),
            js_str(env, "deleted"),
            js_str(env, "renamed"),
            js_str(env, "typechange"),
            js_str(env, "conflicted"),
            js_str(env, "modified"),
            js_str(env, "untracked"),
        ];
        debug_assert_eq!(GitStatusCode::Added as usize, 0);
        debug_assert_eq!(GitStatusCode::Untracked as usize, 6);

        let staged_arr = build_git_entry_array(
            env,
            &parsed.staged,
            parsed.all_ascii,
            k_path,
            k_old_path,
            k_status,
            k_staged,
            k_untracked,
            &status_vals,
            v_true,
            v_false,
        );
        let unstaged_arr = build_git_entry_array(
            env,
            &parsed.unstaged,
            parsed.all_ascii,
            k_path,
            k_old_path,
            k_status,
            k_staged,
            k_untracked,
            &status_vals,
            v_true,
            v_false,
        );

        let mut res: napi_value = ptr::null_mut();
        napi_create_object(env, &mut res);
        if let Some(branch) = &parsed.branch {
            napi_set_named_property(env, res, b"branch\0".as_ptr() as *const c_char, js_str(env, branch));
        }
        napi_set_named_property(
            env,
            res,
            b"detached\0".as_ptr() as *const c_char,
            if parsed.detached { v_true } else { v_false },
        );
        if let Some(upstream) = &parsed.upstream {
            napi_set_named_property(
                env,
                res,
                b"upstream\0".as_ptr() as *const c_char,
                js_str(env, upstream),
            );
        }
        napi_set_named_property(env, res, b"ahead\0".as_ptr() as *const c_char, js_u32(env, parsed.ahead));
        napi_set_named_property(env, res, b"behind\0".as_ptr() as *const c_char, js_u32(env, parsed.behind));
        napi_set_named_property(env, res, b"staged\0".as_ptr() as *const c_char, staged_arr);
        napi_set_named_property(env, res, b"unstaged\0".as_ptr() as *const c_char, unstaged_arr);
        napi_set_named_property(
            env,
            res,
            b"hasConflicts\0".as_ptr() as *const c_char,
            if parsed.has_conflicts { v_true } else { v_false },
        );
        res
    })
}

unsafe extern "C" fn cb_parse_porcelain_v2_limited_fast(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    guard_callback(env, || {
        let mut argc: usize = 2;
        let mut argv = [ptr::null_mut(); 2];
        napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
        if argc < 1 {
            return throw_type_error(env, b"parsePorcelainV2LimitedFast requires a Buffer argument\0");
        }
        let bytes = match borrow_bytes(env, argv[0]) {
            Some(b) => b,
            None => return throw_type_error(env, b"parsePorcelainV2LimitedFast expects a Buffer or Uint8Array\0"),
        };
        let max_listed = if argc >= 2 {
            read_js_usize(env, argv[1], 1_000)
        } else {
            1_000
        };

        let parsed = git::parse_porcelain_v2_limited(bytes, max_listed);

        let k_path = js_str(env, "path");
        let k_old_path = js_str(env, "oldPath");
        let k_status = js_str(env, "status");
        let k_staged = js_str(env, "staged");
        let k_untracked = js_str(env, "untracked");
        let v_true = js_bool(env, true);
        let v_false = js_bool(env, false);

        let status_vals: [napi_value; 7] = [
            js_str(env, "added"),
            js_str(env, "deleted"),
            js_str(env, "renamed"),
            js_str(env, "typechange"),
            js_str(env, "conflicted"),
            js_str(env, "modified"),
            js_str(env, "untracked"),
        ];

        let staged_arr = build_git_entry_array(
            env,
            &parsed.staged,
            parsed.all_ascii,
            k_path,
            k_old_path,
            k_status,
            k_staged,
            k_untracked,
            &status_vals,
            v_true,
            v_false,
        );
        let unstaged_arr = build_git_entry_array(
            env,
            &parsed.unstaged,
            parsed.all_ascii,
            k_path,
            k_old_path,
            k_status,
            k_staged,
            k_untracked,
            &status_vals,
            v_true,
            v_false,
        );

        let mut res: napi_value = ptr::null_mut();
        napi_create_object(env, &mut res);
        if let Some(branch) = &parsed.branch {
            napi_set_named_property(env, res, b"branch\0".as_ptr() as *const c_char, js_str(env, branch));
        }
        napi_set_named_property(
            env,
            res,
            b"detached\0".as_ptr() as *const c_char,
            if parsed.detached { v_true } else { v_false },
        );
        if let Some(upstream) = &parsed.upstream {
            napi_set_named_property(
                env,
                res,
                b"upstream\0".as_ptr() as *const c_char,
                js_str(env, upstream),
            );
        }
        napi_set_named_property(env, res, b"ahead\0".as_ptr() as *const c_char, js_u32(env, parsed.ahead));
        napi_set_named_property(env, res, b"behind\0".as_ptr() as *const c_char, js_u32(env, parsed.behind));
        napi_set_named_property(env, res, b"staged\0".as_ptr() as *const c_char, staged_arr);
        napi_set_named_property(env, res, b"unstaged\0".as_ptr() as *const c_char, unstaged_arr);
        napi_set_named_property(
            env,
            res,
            b"hasConflicts\0".as_ptr() as *const c_char,
            if parsed.has_conflicts { v_true } else { v_false },
        );
        if let Some(not_listed) = &parsed.untracked_not_listed {
            let mut nl_obj: napi_value = ptr::null_mut();
            napi_create_object(env, &mut nl_obj);
            napi_set_named_property(
                env,
                nl_obj,
                b"count\0".as_ptr() as *const c_char,
                js_u64_number(env, not_listed.count as u64),
            );
            let mut folders_arr: napi_value = ptr::null_mut();
            napi_create_array_with_length(env, not_listed.folders.len(), &mut folders_arr);
            let k_count = js_str(env, "count");
            for (i, folder) in not_listed.folders.iter().enumerate() {
                let mut f_obj: napi_value = ptr::null_mut();
                napi_create_object(env, &mut f_obj);
                napi_set_property(env, f_obj, k_path, js_str(env, &folder.path));
                napi_set_property(env, f_obj, k_count, js_u64_number(env, folder.count as u64));
                napi_set_element(env, folders_arr, i as u32, f_obj);
            }
            napi_set_named_property(env, nl_obj, b"folders\0".as_ptr() as *const c_char, folders_arr);
            napi_set_named_property(
                env,
                res,
                b"untrackedNotListed\0".as_ptr() as *const c_char,
                nl_obj,
            );
        }
        res
    })
}

unsafe extern "C" fn cb_count_untracked_lines_fast(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    guard_callback(env, || {
        let mut argc: usize = 5;
        let mut argv = [ptr::null_mut(); 5];
        napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
        if argc < 5 {
            return throw_type_error(
                env,
                b"countUntrackedLinesFast(cwd, relPaths, maxFileBytes, maxFiles, maxTotalBytes) requires 5 arguments\0",
            );
        }
        let cwd = match read_js_string(env, argv[0]) {
            Some(s) => s,
            None => return throw_type_error(env, b"cwd must be a string\0"),
        };
        let mut arr_len: u32 = 0;
        if napi_get_array_length(env, argv[1], &mut arr_len) != NAPI_OK {
            return throw_type_error(env, b"relPaths must be an array of strings\0");
        }
        let max_file_bytes = read_js_u64(env, argv[2], 4 * 1024 * 1024);
        let max_files = read_js_usize(env, argv[3], arr_len as usize);
        let max_total_bytes = read_js_u64(env, argv[4], 64 * 1024 * 1024);

        let limit = (arr_len as usize).min(max_files);
        let mut rel_paths = Vec::with_capacity(limit);
        let mut scope: napi_handle_scope = ptr::null_mut();
        let mut batch = 0usize;
        for i in 0..limit {
            if batch == 0 {
                napi_open_handle_scope(env, &mut scope);
            }
            let mut elem: napi_value = ptr::null_mut();
            if napi_get_element(env, argv[1], i as u32, &mut elem) == NAPI_OK {
                rel_paths.push(read_js_string(env, elem).unwrap_or_default());
            } else {
                rel_paths.push(String::new());
            }
            batch += 1;
            if batch == 512 {
                napi_close_handle_scope(env, scope);
                batch = 0;
            }
        }
        if batch > 0 {
            napi_close_handle_scope(env, scope);
        }

        let stats = git::count_untracked_lines(
            &cwd,
            &rel_paths,
            max_file_bytes,
            max_files,
            max_total_bytes,
        );
        build_untracked_stats_array(env, &rel_paths, &stats)
    })
}

unsafe fn build_untracked_stats_array(
    env: napi_env,
    rel_paths: &[String],
    stats: &[git::UntrackedStatResult],
) -> napi_value {
    let mut out_arr: napi_value = ptr::null_mut();
    napi_create_array_with_length(env, stats.len(), &mut out_arr);

    let k_path = js_str(env, "path");
    let k_insertions = js_str(env, "insertions");
    let k_binary = js_str(env, "binary");
    let k_skipped = js_str(env, "skipped");
    let v_true = js_bool(env, true);
    let v_false = js_bool(env, false);

    let mut scope: napi_handle_scope = ptr::null_mut();
    let mut batch = 0usize;
    for (i, item) in stats.iter().enumerate() {
        if batch == 0 {
            napi_open_handle_scope(env, &mut scope);
        }
        let mut obj: napi_value = ptr::null_mut();
        napi_create_object(env, &mut obj);
        napi_set_property(env, obj, k_path, js_str(env, &rel_paths[item.index]));
        napi_set_property(env, obj, k_insertions, js_u64_number(env, item.insertions));
        napi_set_property(env, obj, k_binary, if item.binary { v_true } else { v_false });
        if item.skipped {
            napi_set_property(env, obj, k_skipped, v_true);
        }
        napi_set_element(env, out_arr, i as u32, obj);
        batch += 1;
        if batch == 512 {
            napi_close_handle_scope(env, scope);
            batch = 0;
        }
    }
    if batch > 0 {
        napi_close_handle_scope(env, scope);
    }
    out_arr
}

struct CountUntrackedAsyncJob {
    deferred: napi_deferred,
    work: napi_async_work,
    cwd: String,
    rel_paths: Vec<String>,
    max_file_bytes: u64,
    max_files: usize,
    max_total_bytes: u64,
    result: Vec<git::UntrackedStatResult>,
    panicked: bool,
}

unsafe extern "C" fn exec_count_untracked_async(_env: napi_env, data: *mut c_void) {
    let job = &mut *(data as *mut CountUntrackedAsyncJob);
    let res = catch_unwind(AssertUnwindSafe(|| {
        git::count_untracked_lines(
            &job.cwd,
            &job.rel_paths,
            job.max_file_bytes,
            job.max_files,
            job.max_total_bytes,
        )
    }));
    match res {
        Ok(stats) => job.result = stats,
        Err(_) => job.panicked = true,
    }
}

unsafe extern "C" fn complete_count_untracked_async(
    env: napi_env,
    status: napi_status,
    data: *mut c_void,
) {
    let job = Box::from_raw(data as *mut CountUntrackedAsyncJob);
    if !job.work.is_null() {
        napi_delete_async_work(env, job.work);
    }
    if status != NAPI_OK {
        let err = create_js_error(env, "countUntrackedLinesAsync cancelled or failed");
        napi_reject_deferred(env, job.deferred, err);
        return;
    }
    if job.panicked {
        let err = create_js_error(env, "countUntrackedLinesAsync native panic");
        napi_reject_deferred(env, job.deferred, err);
        return;
    }
    let val = catch_unwind(AssertUnwindSafe(|| {
        build_untracked_stats_array(env, &job.rel_paths, &job.result)
    }));
    match val {
        Ok(arr) => {
            napi_resolve_deferred(env, job.deferred, arr);
        }
        Err(_) => {
            let err = create_js_error(env, "countUntrackedLinesAsync failed to build result");
            napi_reject_deferred(env, job.deferred, err);
        }
    }
}

unsafe extern "C" fn cb_count_untracked_lines_async(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    guard_callback(env, || {
        let mut argc: usize = 5;
        let mut argv = [ptr::null_mut(); 5];
        napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
        if argc < 5 {
            return throw_type_error(
                env,
                b"countUntrackedLinesAsync(cwd, relPaths, maxFileBytes, maxFiles, maxTotalBytes) requires 5 arguments\0",
            );
        }
        let cwd = match read_js_string(env, argv[0]) {
            Some(s) => s,
            None => return throw_type_error(env, b"cwd must be a string\0"),
        };
        let mut arr_len: u32 = 0;
        if napi_get_array_length(env, argv[1], &mut arr_len) != NAPI_OK {
            return throw_type_error(env, b"relPaths must be an array of strings\0");
        }
        let max_file_bytes = read_js_u64(env, argv[2], 4 * 1024 * 1024);
        let max_files = read_js_usize_nonneg(env, argv[3], arr_len as usize);
        let max_total_bytes = read_js_u64(env, argv[4], 64 * 1024 * 1024);
        let rel_paths = match read_js_string_array(env, argv[1], Some(max_files)) {
            Some(v) => v,
            None => return throw_type_error(env, b"relPaths must be an array of strings\0"),
        };

        let mut deferred: napi_deferred = ptr::null_mut();
        let mut promise: napi_value = ptr::null_mut();
        if napi_create_promise(env, &mut deferred, &mut promise) != NAPI_OK {
            return throw_error(env, b"Failed to create promise for countUntrackedLinesAsync\0");
        }

        let job_ptr = Box::into_raw(Box::new(CountUntrackedAsyncJob {
            deferred,
            work: ptr::null_mut(),
            cwd,
            rel_paths,
            max_file_bytes,
            max_files,
            max_total_bytes,
            result: Vec::new(),
            panicked: false,
        }));

        let resource_name = js_str(env, "codara:countUntrackedLinesAsync");
        let mut work: napi_async_work = ptr::null_mut();
        if napi_create_async_work(
            env,
            ptr::null_mut(),
            resource_name,
            Some(exec_count_untracked_async),
            Some(complete_count_untracked_async),
            job_ptr as *mut c_void,
            &mut work,
        ) != NAPI_OK
        {
            drop(Box::from_raw(job_ptr));
            let err = create_js_error(env, "Failed to create async work for countUntrackedLinesAsync");
            napi_reject_deferred(env, deferred, err);
            return promise;
        }
        (*job_ptr).work = work;
        if napi_queue_async_work(env, work) != NAPI_OK {
            napi_delete_async_work(env, work);
            drop(Box::from_raw(job_ptr));
            let err = create_js_error(env, "Failed to queue async work for countUntrackedLinesAsync");
            napi_reject_deferred(env, deferred, err);
            return promise;
        }
        promise
    })
}

unsafe extern "C" fn cb_sort_paths_case_insensitive_fast(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    guard_callback(env, || {
        let mut argc: usize = 1;
        let mut argv = [ptr::null_mut(); 1];
        napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
        if argc < 1 {
            return throw_type_error(env, b"sortPathsCaseInsensitiveFast requires an array of strings\0");
        }
        let mut arr_len: u32 = 0;
        if napi_get_array_length(env, argv[0], &mut arr_len) != NAPI_OK {
            return throw_type_error(env, b"paths must be an array of strings\0");
        }
        let n = arr_len as usize;
        let mut paths = Vec::with_capacity(n);
        let mut scope: napi_handle_scope = ptr::null_mut();
        let mut batch = 0usize;
        for i in 0..n {
            if batch == 0 {
                napi_open_handle_scope(env, &mut scope);
            }
            let mut elem: napi_value = ptr::null_mut();
            if napi_get_element(env, argv[0], i as u32, &mut elem) == NAPI_OK {
                paths.push(read_js_string(env, elem).unwrap_or_default());
            } else {
                paths.push(String::new());
            }
            batch += 1;
            if batch == 512 {
                napi_close_handle_scope(env, scope);
                batch = 0;
            }
        }
        if batch > 0 {
            napi_close_handle_scope(env, scope);
        }

        git::sort_paths_case_insensitive(&mut paths);

        let mut out_arr: napi_value = ptr::null_mut();
        napi_create_array_with_length(env, paths.len(), &mut out_arr);
        batch = 0;
        for (i, p) in paths.iter().enumerate() {
            if batch == 0 {
                napi_open_handle_scope(env, &mut scope);
            }
            napi_set_element(env, out_arr, i as u32, js_str(env, p));
            batch += 1;
            if batch == 512 {
                napi_close_handle_scope(env, scope);
                batch = 0;
            }
        }
        if batch > 0 {
            napi_close_handle_scope(env, scope);
        }
        out_arr
    })
}

// ── OS process / TTY scanning exports ────────────────────────────────────────

unsafe fn build_proc_array_bulk(
    env: napi_env,
    list: &[proc_scan::ProcessInfo],
    include_cmdline: bool,
    materializer: napi_value,
) -> Option<napi_value> {
    let count = list.len();
    let byte_len = count.checked_mul(24)?;
    let mut buf_val: napi_value = ptr::null_mut();
    let mut buf_ptr: *mut c_void = ptr::null_mut();
    if napi_create_buffer(env, byte_len, &mut buf_ptr, &mut buf_val) != NAPI_OK
        || (byte_len > 0 && buf_ptr.is_null())
    {
        return None;
    }
    let num_bytes = if byte_len == 0 {
        &mut [][..]
    } else {
        std::slice::from_raw_parts_mut(buf_ptr as *mut u8, byte_len)
    };

    let mut raw_buf = Vec::with_capacity(count.saturating_mul(if include_cmdline { 64 } else { 20 }));
    let mut all_ascii = true;

    for (i, p) in list.iter().enumerate() {
        let off = i * 24;
        num_bytes[off..off + 4].copy_from_slice(&p.pid.to_le_bytes());
        num_bytes[off + 4..off + 8].copy_from_slice(&p.ppid.to_le_bytes());
        num_bytes[off + 8..off + 12].copy_from_slice(&p.session_id.to_le_bytes());
        num_bytes[off + 12..off + 16].copy_from_slice(&p.process_group_id.to_le_bytes());
        let lo = (p.start_ticks & 0xFFFF_FFFF) as u32;
        let mut hi = ((p.start_ticks >> 32) & 0x7FFF_FFFF) as u32;
        if p.zombie {
            hi |= 0x8000_0000;
        }
        num_bytes[off + 16..off + 20].copy_from_slice(&lo.to_le_bytes());
        num_bytes[off + 20..off + 24].copy_from_slice(&hi.to_le_bytes());

        let cmd_bytes = p.command.as_bytes();
        if all_ascii && !cmd_bytes.is_ascii() {
            all_ascii = false;
        }
        if memchr::memchr(0, cmd_bytes).is_some() {
            for &b in cmd_bytes {
                raw_buf.push(if b == 0 { b' ' } else { b });
            }
        } else {
            raw_buf.extend_from_slice(cmd_bytes);
        }
        raw_buf.push(0);

        if include_cmdline {
            let arg_bytes = p.args.as_bytes();
            if all_ascii && !arg_bytes.is_ascii() {
                all_ascii = false;
            }
            if memchr::memchr(0, arg_bytes).is_some() {
                for &b in arg_bytes {
                    raw_buf.push(if b == 0 { b' ' } else { b });
                }
            } else {
                raw_buf.extend_from_slice(arg_bytes);
            }
            raw_buf.push(0);
        }
    }

    let mut raw_str: napi_value = ptr::null_mut();
    let status = if all_ascii {
        napi_create_string_latin1(env, raw_buf.as_ptr() as *const c_char, raw_buf.len(), &mut raw_str)
    } else {
        napi_create_string_utf8(env, raw_buf.as_ptr() as *const c_char, raw_buf.len(), &mut raw_str)
    };
    if status != NAPI_OK {
        return None;
    }

    let recv = js_undefined(env);
    let args = [raw_str, buf_val, js_u32(env, count as u32), js_bool(env, include_cmdline)];
    let mut out_arr: napi_value = ptr::null_mut();
    if napi_call_function(env, recv, materializer, 4, args.as_ptr(), &mut out_arr) != NAPI_OK {
        return None;
    }
    Some(out_arr)
}

unsafe extern "C" fn cb_list_processes_fast(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    guard_callback(env, || {
        let mut argc: usize = 1;
        let mut argv = [ptr::null_mut(); 1];
        napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
        let include_cmdline = if argc >= 1 {
            read_js_bool(env, argv[0], false)
        } else {
            false
        };

        let list = match proc_scan::list_processes(include_cmdline) {
            Some(l) => l,
            None => return js_null(env),
        };

        if let Some(mat) = get_proc_materializer(env) {
            if let Some(arr) = build_proc_array_bulk(env, &list, include_cmdline, mat) {
                return arr;
            }
        }

        let mut arr: napi_value = ptr::null_mut();
        napi_create_array_with_length(env, list.len(), &mut arr);

        let k_pid = js_str(env, "pid");
        let k_ppid = js_str(env, "ppid");
        let k_session_id = js_str(env, "sessionId");
        let k_process_group_id = js_str(env, "processGroupId");
        let k_zombie = js_str(env, "zombie");
        let k_command = js_str(env, "command");
        let k_args = js_str(env, "args");
        let k_start_ticks = js_str(env, "startTicks");
        let v_empty = js_str(env, "");
        let v_true = js_bool(env, true);
        let v_false = js_bool(env, false);

        let mut scope: napi_handle_scope = ptr::null_mut();
        let mut batch = 0usize;
        for (i, proc_info) in list.iter().enumerate() {
            if batch == 0 {
                napi_open_handle_scope(env, &mut scope);
            }
            let mut obj: napi_value = ptr::null_mut();
            napi_create_object(env, &mut obj);
            napi_set_property(env, obj, k_pid, js_u32(env, proc_info.pid));
            napi_set_property(env, obj, k_ppid, js_u32(env, proc_info.ppid));
            napi_set_property(env, obj, k_session_id, js_u32(env, proc_info.session_id));
            napi_set_property(env, obj, k_process_group_id, js_u32(env, proc_info.process_group_id));
            napi_set_property(env, obj, k_zombie, if proc_info.zombie { v_true } else { v_false });
            napi_set_property(env, obj, k_command, js_str(env, &proc_info.command));
            napi_set_property(
                env,
                obj,
                k_args,
                if proc_info.args.is_empty() {
                    v_empty
                } else {
                    js_str(env, &proc_info.args)
                },
            );
            napi_set_property(env, obj, k_start_ticks, js_u64_number(env, proc_info.start_ticks));
            napi_set_element(env, arr, i as u32, obj);
            batch += 1;
            if batch == 512 {
                napi_close_handle_scope(env, scope);
                batch = 0;
            }
        }
        if batch > 0 {
            napi_close_handle_scope(env, scope);
        }
        arr
    })
}

unsafe extern "C" fn cb_list_tty_processes_fast(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    guard_callback(env, || {
        let mut argc: usize = 1;
        let mut argv = [ptr::null_mut(); 1];
        napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
        if argc < 1 {
            return throw_type_error(env, b"listTtyProcessesFast requires a tty string\0");
        }
        let tty = match read_js_string(env, argv[0]) {
            Some(s) => s,
            None => return throw_type_error(env, b"tty must be a string\0"),
        };

        let list = match proc_scan::list_tty_processes(&tty) {
            Some(l) => l,
            None => return js_null(env),
        };

        let mut arr: napi_value = ptr::null_mut();
        napi_create_array_with_length(env, list.len(), &mut arr);

        let k_pid = js_str(env, "pid");
        let k_ppid = js_str(env, "ppid");
        let k_pgid = js_str(env, "pgid");
        let k_stat = js_str(env, "stat");
        let k_start_ticks = js_str(env, "startTicks");

        for (i, item) in list.iter().enumerate() {
            let mut obj: napi_value = ptr::null_mut();
            napi_create_object(env, &mut obj);
            napi_set_property(env, obj, k_pid, js_u32(env, item.pid));
            napi_set_property(env, obj, k_ppid, js_u32(env, item.ppid));
            napi_set_property(env, obj, k_pgid, js_u32(env, item.pgid));
            napi_set_property(env, obj, k_stat, js_str(env, &item.stat));
            napi_set_property(env, obj, k_start_ticks, js_u64_number(env, item.start_ticks));
            napi_set_element(env, arr, i as u32, obj);
        }
        arr
    })
}

// ── Async parallel FS walker & fuzzy file search ─────────────────────────────

struct WalkWorkspaceAsyncJob {
    deferred: napi_deferred,
    work: napi_async_work,
    root: String,
    ignored_dirs: Vec<String>,
    max_files: usize,
    result: Option<fs_walk::WalkFilesResult>,
    panicked: bool,
}

unsafe extern "C" fn exec_walk_workspace_async(_env: napi_env, data: *mut c_void) {
    let job = &mut *(data as *mut WalkWorkspaceAsyncJob);
    match catch_unwind(AssertUnwindSafe(|| {
        fs_walk::walk_workspace_files(&job.root, &job.ignored_dirs, job.max_files)
    })) {
        Ok(res) => job.result = Some(res),
        Err(_) => job.panicked = true,
    }
}

unsafe extern "C" fn complete_walk_workspace_async(
    env: napi_env,
    status: napi_status,
    data: *mut c_void,
) {
    let job = Box::from_raw(data as *mut WalkWorkspaceAsyncJob);
    if !job.work.is_null() {
        napi_delete_async_work(env, job.work);
    }
    if status != NAPI_OK {
        let err = create_js_error(env, "walkWorkspaceFilesAsync cancelled or failed");
        napi_reject_deferred(env, job.deferred, err);
        return;
    }
    if job.panicked {
        let err = create_js_error(env, "walkWorkspaceFilesAsync native panic");
        napi_reject_deferred(env, job.deferred, err);
        return;
    }
    let res = job.result.unwrap_or(fs_walk::WalkFilesResult {
        files: Vec::new(),
        truncated: false,
    });
    let built = catch_unwind(AssertUnwindSafe(|| {
        let mut obj: napi_value = ptr::null_mut();
        napi_create_object(env, &mut obj);
        let files_arr = build_js_string_array(env, &res.files);
        napi_set_named_property(env, obj, b"files\0".as_ptr() as *const c_char, files_arr);
        napi_set_named_property(
            env,
            obj,
            b"truncated\0".as_ptr() as *const c_char,
            js_bool(env, res.truncated),
        );
        obj
    }));
    match built {
        Ok(obj) => {
            napi_resolve_deferred(env, job.deferred, obj);
        }
        Err(_) => {
            let err = create_js_error(env, "walkWorkspaceFilesAsync failed to build result");
            napi_reject_deferred(env, job.deferred, err);
        }
    }
}

unsafe extern "C" fn cb_walk_workspace_files_async(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    guard_callback(env, || {
        let mut argc: usize = 3;
        let mut argv = [ptr::null_mut(); 3];
        napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
        if argc < 1 {
            return throw_type_error(
                env,
                b"walkWorkspaceFilesAsync(root, ignoredDirs?, maxFiles?) requires root\0",
            );
        }
        let root = match read_js_string(env, argv[0]) {
            Some(s) => s,
            None => return throw_type_error(env, b"root must be a string\0"),
        };
        let ignored_dirs = if argc >= 2 {
            let mut ty: napi_valuetype = NAPI_UNDEFINED;
            if napi_typeof(env, argv[1], &mut ty) == NAPI_OK && ty != NAPI_UNDEFINED && ty != NAPI_NULL {
                match read_js_string_array(env, argv[1], None) {
                    Some(v) => v,
                    None => return throw_type_error(env, b"ignoredDirs must be an array of strings\0"),
                }
            } else {
                Vec::new()
            }
        } else {
            Vec::new()
        };
        let max_files = if argc >= 3 {
            read_js_usize_nonneg(env, argv[2], 10_000)
        } else {
            10_000
        };

        let mut deferred: napi_deferred = ptr::null_mut();
        let mut promise: napi_value = ptr::null_mut();
        if napi_create_promise(env, &mut deferred, &mut promise) != NAPI_OK {
            return throw_error(env, b"Failed to create promise for walkWorkspaceFilesAsync\0");
        }

        let job_ptr = Box::into_raw(Box::new(WalkWorkspaceAsyncJob {
            deferred,
            work: ptr::null_mut(),
            root,
            ignored_dirs,
            max_files,
            result: None,
            panicked: false,
        }));

        let resource_name = js_str(env, "codara:walkWorkspaceFilesAsync");
        let mut work: napi_async_work = ptr::null_mut();
        if napi_create_async_work(
            env,
            ptr::null_mut(),
            resource_name,
            Some(exec_walk_workspace_async),
            Some(complete_walk_workspace_async),
            job_ptr as *mut c_void,
            &mut work,
        ) != NAPI_OK
        {
            drop(Box::from_raw(job_ptr));
            let err = create_js_error(env, "Failed to create async work for walkWorkspaceFilesAsync");
            napi_reject_deferred(env, deferred, err);
            return promise;
        }
        (*job_ptr).work = work;
        if napi_queue_async_work(env, work) != NAPI_OK {
            napi_delete_async_work(env, work);
            drop(Box::from_raw(job_ptr));
            let err = create_js_error(env, "Failed to queue async work for walkWorkspaceFilesAsync");
            napi_reject_deferred(env, deferred, err);
            return promise;
        }
        promise
    })
}

struct SearchFilesAsyncJob {
    deferred: napi_deferred,
    work: napi_async_work,
    opts: fs_walk::SearchFilesOptions,
    result: Option<fs_walk::SearchFilesResult>,
    panicked: bool,
}

unsafe extern "C" fn exec_search_files_async(_env: napi_env, data: *mut c_void) {
    let job = &mut *(data as *mut SearchFilesAsyncJob);
    match catch_unwind(AssertUnwindSafe(|| fs_walk::search_files_fuzzy(&job.opts))) {
        Ok(res) => job.result = Some(res),
        Err(_) => job.panicked = true,
    }
}

unsafe extern "C" fn complete_search_files_async(
    env: napi_env,
    status: napi_status,
    data: *mut c_void,
) {
    let job = Box::from_raw(data as *mut SearchFilesAsyncJob);
    if !job.work.is_null() {
        napi_delete_async_work(env, job.work);
    }
    if status != NAPI_OK {
        let err = create_js_error(env, "searchFilesFuzzyAsync cancelled or failed");
        napi_reject_deferred(env, job.deferred, err);
        return;
    }
    if job.panicked {
        let err = create_js_error(env, "searchFilesFuzzyAsync native panic");
        napi_reject_deferred(env, job.deferred, err);
        return;
    }
    let res = job.result.unwrap_or(fs_walk::SearchFilesResult {
        matches: Vec::new(),
        truncated: false,
    });
    let built = catch_unwind(AssertUnwindSafe(|| {
        let mut obj: napi_value = ptr::null_mut();
        napi_create_object(env, &mut obj);
        let arr = build_js_string_array(env, &res.matches);
        napi_set_named_property(env, obj, b"matches\0".as_ptr() as *const c_char, arr);
        napi_set_named_property(
            env,
            obj,
            b"truncated\0".as_ptr() as *const c_char,
            js_bool(env, res.truncated),
        );
        obj
    }));
    match built {
        Ok(obj) => {
            napi_resolve_deferred(env, job.deferred, obj);
        }
        Err(_) => {
            let err = create_js_error(env, "searchFilesFuzzyAsync failed to build result");
            napi_reject_deferred(env, job.deferred, err);
        }
    }
}

unsafe extern "C" fn cb_search_files_fuzzy_async(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    guard_callback(env, || {
        let mut argc: usize = 1;
        let mut argv = [ptr::null_mut(); 1];
        napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
        if argc < 1 {
            return throw_type_error(env, b"searchFilesFuzzyAsync(options) requires an options object\0");
        }
        let mut ty: napi_valuetype = NAPI_UNDEFINED;
        if napi_typeof(env, argv[0], &mut ty) != NAPI_OK || ty != NAPI_OBJECT {
            return throw_type_error(env, b"options must be an object\0");
        }
        let opts_obj = argv[0];
        let root = match read_named_prop(env, opts_obj, b"root\0").and_then(|v| read_js_string(env, v)) {
            Some(s) => s,
            None => return throw_type_error(env, b"options.root must be a string\0"),
        };

        let mut tokens: Vec<String> = read_named_prop(env, opts_obj, b"tokens\0")
            .and_then(|v| read_js_string_array(env, v, None))
            .unwrap_or_default()
            .into_iter()
            .map(|t| t.to_lowercase())
            .filter(|t| !t.is_empty())
            .collect();
        let mut name_part = read_named_prop(env, opts_obj, b"namePart\0")
            .and_then(|v| read_js_string(env, v))
            .unwrap_or_default()
            .to_lowercase();
        if tokens.is_empty() && name_part.is_empty() {
            if let Some(q) = read_named_prop(env, opts_obj, b"query\0").and_then(|v| read_js_string(env, v)) {
                let norm = q.trim().replace('\\', "/").to_lowercase();
                tokens = norm.split_whitespace().map(|s| s.to_string()).collect();
                if let Some(last) = tokens.last() {
                    if let Some(seg) = last.split('/').filter(|s| !s.is_empty()).last() {
                        name_part = seg.to_string();
                    }
                }
            }
        }

        let fuzzy = read_named_prop(env, opts_obj, b"fuzzy\0")
            .map(|v| read_js_bool(env, v, false))
            .unwrap_or(false);
        let include_hidden = read_named_prop(env, opts_obj, b"includeHidden\0")
            .map(|v| read_js_bool(env, v, false))
            .unwrap_or(false);
        let skipped_names = read_named_prop(env, opts_obj, b"skippedNames\0")
            .and_then(|v| read_js_string_array(env, v, None))
            .unwrap_or_default();
        let skipped_prefixes = read_named_prop(env, opts_obj, b"skippedPrefixes\0")
            .and_then(|v| read_js_string_array(env, v, None))
            .unwrap_or_default();
        let exclude_rel = read_named_prop(env, opts_obj, b"excludeRel\0")
            .and_then(|v| read_js_string(env, v));
        let max_candidates = read_named_prop(env, opts_obj, b"maxCandidates\0")
            .map(|v| read_js_usize_nonneg(env, v, 2_000))
            .unwrap_or(2_000);
        let max_entries = read_named_prop(env, opts_obj, b"maxEntries\0")
            .map(|v| read_js_usize_nonneg(env, v, 200_000))
            .unwrap_or(200_000);
        let max_depth = read_named_prop(env, opts_obj, b"maxDepth\0")
            .map(|v| read_js_usize_nonneg(env, v, 24))
            .unwrap_or(24);
        let timeout_ms = read_named_prop(env, opts_obj, b"timeoutMs\0")
            .map(|v| read_js_u64_nonneg(env, v, 4_000))
            .unwrap_or(4_000);
        let same_filesystem = read_named_prop(env, opts_obj, b"sameFilesystem\0")
            .map(|v| read_js_bool(env, v, true))
            .unwrap_or(true);

        let mut deferred: napi_deferred = ptr::null_mut();
        let mut promise: napi_value = ptr::null_mut();
        if napi_create_promise(env, &mut deferred, &mut promise) != NAPI_OK {
            return throw_error(env, b"Failed to create promise for searchFilesFuzzyAsync\0");
        }

        let job_ptr = Box::into_raw(Box::new(SearchFilesAsyncJob {
            deferred,
            work: ptr::null_mut(),
            opts: fs_walk::SearchFilesOptions {
                root,
                tokens,
                name_part,
                fuzzy,
                include_hidden,
                skipped_names,
                skipped_prefixes,
                exclude_rel,
                max_candidates,
                max_entries,
                max_depth,
                timeout_ms,
                same_filesystem,
            },
            result: None,
            panicked: false,
        }));

        let resource_name = js_str(env, "codara:searchFilesFuzzyAsync");
        let mut work: napi_async_work = ptr::null_mut();
        if napi_create_async_work(
            env,
            ptr::null_mut(),
            resource_name,
            Some(exec_search_files_async),
            Some(complete_search_files_async),
            job_ptr as *mut c_void,
            &mut work,
        ) != NAPI_OK
        {
            drop(Box::from_raw(job_ptr));
            let err = create_js_error(env, "Failed to create async work for searchFilesFuzzyAsync");
            napi_reject_deferred(env, deferred, err);
            return promise;
        }
        (*job_ptr).work = work;
        if napi_queue_async_work(env, work) != NAPI_OK {
            napi_delete_async_work(env, work);
            drop(Box::from_raw(job_ptr));
            let err = create_js_error(env, "Failed to queue async work for searchFilesFuzzyAsync");
            napi_reject_deferred(env, deferred, err);
            return promise;
        }
        promise
    })
}

// ── JSONL transcript tail repair ─────────────────────────────────────────────

unsafe extern "C" fn cb_repair_jsonl_tail_fast(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    guard_callback(env, || {
        let mut argc: usize = 2;
        let mut argv = [ptr::null_mut(); 2];
        napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
        if argc < 1 {
            return throw_type_error(env, b"repairJsonlTailFast(filePath, maxTailBytes) requires filePath\0");
        }
        let file_path = match read_js_string(env, argv[0]) {
            Some(s) => s,
            None => return throw_type_error(env, b"filePath must be a string\0"),
        };
        let max_tail_bytes = if argc >= 2 {
            read_js_usize(env, argv[1], 262_144)
        } else {
            262_144
        };

        let res = jsonl::repair_jsonl_tail(&file_path, max_tail_bytes);

        let mut obj: napi_value = ptr::null_mut();
        napi_create_object(env, &mut obj);
        napi_set_named_property(
            env,
            obj,
            b"repaired\0".as_ptr() as *const c_char,
            js_bool(env, res.repaired),
        );
        napi_set_named_property(
            env,
            obj,
            b"truncatedBytes\0".as_ptr() as *const c_char,
            js_u64_number(env, res.truncated_bytes),
        );
        if let Some(backup) = &res.backup_tail {
            napi_set_named_property(
                env,
                obj,
                b"backupTail\0".as_ptr() as *const c_char,
                create_buffer_from_slice(env, backup),
            );
        }
        obj
    })
}

unsafe extern "C" fn cb_transcript_repair_cut_fast(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    guard_callback(env, || {
        let mut argc: usize = 2;
        let mut argv = [ptr::null_mut(); 2];
        napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
        if argc < 2 {
            return throw_type_error(
                env,
                b"transcriptRepairCutFast(window, fileSize) requires Buffer and number\0",
            );
        }
        let bytes = match borrow_bytes(env, argv[0]) {
            Some(b) => b,
            None => return throw_type_error(env, b"window must be a Buffer or Uint8Array\0"),
        };
        let file_size = read_js_u64(env, argv[1], bytes.len() as u64);
        match jsonl::transcript_repair_cut(bytes, file_size) {
            jsonl::RepairCut::Keep => js_str(env, "keep"),
            jsonl::RepairCut::More => js_str(env, "more"),
            jsonl::RepairCut::Offset(off) => js_u64_number(env, off),
            jsonl::RepairCut::Fallback => js_null(env),
        }
    })
}

// ── SIMD ANSI stripping ──────────────────────────────────────────────────────

unsafe extern "C" fn cb_strip_ansi_fast(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    guard_callback(env, || {
        let mut argc: usize = 1;
        let mut argv = [ptr::null_mut(); 1];
        napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
        if argc < 1 {
            return throw_type_error(env, b"stripAnsiFast requires a Buffer or string argument\0");
        }

        if let Some(bytes) = borrow_bytes(env, argv[0]) {
            let stripped = ansi::strip_ansi_bytes(bytes);
            return js_str_bytes(env, &stripped);
        }

        let mut ty: napi_valuetype = NAPI_UNDEFINED;
        if napi_typeof(env, argv[0], &mut ty) == NAPI_OK && ty == NAPI_STRING {
            let mut len: usize = 0;
            if napi_get_value_string_utf8(env, argv[0], ptr::null_mut(), 0, &mut len) != NAPI_OK {
                return throw_type_error(env, b"Failed to read input string\0");
            }
            if len == 0 {
                return argv[0];
            }
            let mut stack_buf = [0u8; 4096];
            let mut heap_buf: Vec<u8> = Vec::new();
            let slice: &[u8] = if len < stack_buf.len() {
                let mut written: usize = 0;
                napi_get_value_string_utf8(
                    env,
                    argv[0],
                    stack_buf.as_mut_ptr() as *mut c_char,
                    stack_buf.len(),
                    &mut written,
                );
                &stack_buf[..written]
            } else {
                heap_buf.resize(len + 1, 0);
                let mut written: usize = 0;
                napi_get_value_string_utf8(
                    env,
                    argv[0],
                    heap_buf.as_mut_ptr() as *mut c_char,
                    heap_buf.len(),
                    &mut written,
                );
                &heap_buf[..written]
            };

            match ansi::strip_ansi_bytes(slice) {
                std::borrow::Cow::Borrowed(_) => return argv[0],
                std::borrow::Cow::Owned(cleaned) => return js_str_bytes(env, &cleaned),
            }
        }

        throw_type_error(env, b"stripAnsiFast expects a Buffer, Uint8Array, or string\0")
    })
}

// ── Opaque Rust VT100/ANSI screen reducer + flat tail ring exports ───────────

unsafe extern "C" fn vt_finalize(
    _env: napi_env,
    finalize_data: *mut c_void,
    _finalize_hint: *mut c_void,
) {
    if !finalize_data.is_null() {
        let _ = catch_unwind(AssertUnwindSafe(|| {
            drop(Box::from_raw(finalize_data as *mut VtHandleBox));
        }));
    }
}

unsafe extern "C" fn cb_vt_create(env: napi_env, info: napi_callback_info) -> napi_value {
    guard_callback(env, || {
        let mut argc: usize = 4;
        let mut argv = [ptr::null_mut(); 4];
        napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
        let cols = if argc >= 1 { read_js_usize(env, argv[0], 80) } else { 80 };
        let rows = if argc >= 2 { read_js_usize(env, argv[1], 24) } else { 24 };
        let scrollback = if argc >= 3 { read_js_usize_nonneg(env, argv[2], 1000) } else { 1000 };
        let tail_cap = if argc >= 4 { read_js_usize_nonneg(env, argv[3], 4 * 1024 * 1024) } else { 4 * 1024 * 1024 };

        let state = VtState::new(cols, rows, scrollback, tail_cap);
        let boxed = Box::into_raw(Box::new(VtHandleBox::new(state)));

        let mut external: napi_value = ptr::null_mut();
        let status = napi_create_external(
            env,
            boxed as *mut c_void,
            Some(vt_finalize),
            ptr::null_mut(),
            &mut external,
        );
        if status != NAPI_OK {
            drop(Box::from_raw(boxed));
            return throw_error(env, b"Failed to create VT external handle\0");
        }
        if napi_type_tag_object(env, external, &VT_BOX_TYPE_TAG) != NAPI_OK {
            // V8 already owns `external` and will run `vt_finalize`, so only dispose inner state.
            (*boxed).dispose();
            return throw_error(env, b"Failed to tag VT external handle\0");
        }
        external
    })
}

unsafe extern "C" fn cb_vt_ingest(env: napi_env, info: napi_callback_info) -> napi_value {
    guard_callback(env, || {
        let mut argc: usize = 3;
        let mut argv = [ptr::null_mut(); 3];
        napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
        if argc < 2 {
            return throw_type_error(env, b"vtIngest(handle, chunk, detached) requires handle and chunk\0");
        }
        let handle_box = match unwrap_vt_box(env, argv[0]) {
            Some(b) => b,
            None => return throw_type_error(env, b"Invalid NativeVtHandle\0"),
        };
        let chunk = match borrow_bytes(env, argv[1]) {
            Some(b) => b,
            None => return throw_type_error(env, b"vtIngest chunk must be a Buffer or Uint8Array\0"),
        };
        let detached = if argc >= 3 {
            read_js_bool(env, argv[2], false)
        } else {
            false
        };

        let flags = match handle_box.inner.as_deref_mut() {
            Some(vt) => vt.ingest(chunk, detached),
            None => 0,
        };
        js_u32(env, flags)
    })
}

unsafe extern "C" fn cb_vt_resize(env: napi_env, info: napi_callback_info) -> napi_value {
    guard_callback(env, || {
        let mut argc: usize = 3;
        let mut argv = [ptr::null_mut(); 3];
        napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
        if argc < 3 {
            return throw_type_error(env, b"vtResize(handle, cols, rows) requires 3 arguments\0");
        }
        let handle_box = match unwrap_vt_box(env, argv[0]) {
            Some(b) => b,
            None => return throw_type_error(env, b"Invalid NativeVtHandle\0"),
        };
        let cols = read_js_usize(env, argv[1], 80);
        let rows = read_js_usize(env, argv[2], 24);
        if let Some(vt) = handle_box.inner.as_deref_mut() {
            vt.resize(cols, rows);
        }
        js_undefined(env)
    })
}

unsafe extern "C" fn cb_vt_set_detached(env: napi_env, info: napi_callback_info) -> napi_value {
    guard_callback(env, || {
        let mut argc: usize = 2;
        let mut argv = [ptr::null_mut(); 2];
        napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
        if argc < 2 {
            return throw_type_error(env, b"vtSetDetached(handle, detached) requires 2 arguments\0");
        }
        let handle_box = match unwrap_vt_box(env, argv[0]) {
            Some(b) => b,
            None => return throw_type_error(env, b"Invalid NativeVtHandle\0"),
        };
        let detached = read_js_bool(env, argv[1], false);
        if let Some(vt) = handle_box.inner.as_deref_mut() {
            vt.set_detached(detached);
        }
        js_undefined(env)
    })
}

unsafe extern "C" fn cb_vt_take_detached_replay(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    guard_callback(env, || {
        let mut argc: usize = 2;
        let mut argv = [ptr::null_mut(); 2];
        napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
        if argc < 1 {
            return throw_type_error(env, b"vtTakeDetachedReplay(handle, clearScrollback?) requires handle\0");
        }
        let handle_box = match unwrap_vt_box(env, argv[0]) {
            Some(b) => b,
            None => return throw_type_error(env, b"Invalid NativeVtHandle\0"),
        };
        let clear_scrollback = if argc >= 2 {
            read_js_bool(env, argv[1], true)
        } else {
            true
        };
        let replay = match handle_box.inner.as_deref_mut() {
            Some(vt) => vt.take_detached_replay(clear_scrollback),
            None => Vec::new(),
        };
        create_buffer_from_slice(env, &replay)
    })
}

unsafe extern "C" fn cb_vt_render_plain_screen(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    guard_callback(env, || {
        let mut argc: usize = 1;
        let mut argv = [ptr::null_mut(); 1];
        napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
        if argc < 1 {
            return throw_type_error(env, b"vtRenderPlainScreen(handle) requires handle\0");
        }
        let handle_box = match unwrap_vt_box(env, argv[0]) {
            Some(b) => b,
            None => return throw_type_error(env, b"Invalid NativeVtHandle\0"),
        };
        let plain = match handle_box.inner.as_deref() {
            Some(vt) => vt.render_plain_screen(),
            None => String::new(),
        };
        js_str(env, &plain)
    })
}

unsafe extern "C" fn cb_vt_read_viewport_lines(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    guard_callback(env, || {
        let mut argc: usize = 1;
        let mut argv = [ptr::null_mut(); 1];
        napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
        if argc < 1 {
            return throw_type_error(env, b"vtReadViewportLines(handle) requires handle\0");
        }
        let handle_box = match unwrap_vt_box(env, argv[0]) {
            Some(b) => b,
            None => return throw_type_error(env, b"Invalid NativeVtHandle\0"),
        };
        let lines = match handle_box.inner.as_deref() {
            Some(vt) => vt.read_viewport_lines(),
            None => Vec::new(),
        };
        let mut arr: napi_value = ptr::null_mut();
        napi_create_array_with_length(env, lines.len(), &mut arr);
        let k_text = js_str(env, "text");
        let k_wrapped = js_str(env, "wrapped");
        let v_empty = js_str(env, "");
        let v_true = js_bool(env, true);
        let v_false = js_bool(env, false);

        for (i, (text, wrapped)) in lines.iter().enumerate() {
            let mut obj: napi_value = ptr::null_mut();
            napi_create_object(env, &mut obj);
            napi_set_property(
                env,
                obj,
                k_text,
                if text.is_empty() { v_empty } else { js_str(env, text) },
            );
            napi_set_property(env, obj, k_wrapped, if *wrapped { v_true } else { v_false });
            napi_set_element(env, arr, i as u32, obj);
        }
        arr
    })
}

unsafe extern "C" fn cb_vt_read_viewport_cells(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    guard_callback(env, || {
        let mut argc: usize = 1;
        let mut argv = [ptr::null_mut(); 1];
        napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
        if argc < 1 {
            return throw_type_error(env, b"vtReadViewportCells(handle) requires handle\0");
        }
        let handle_box = match unwrap_vt_box(env, argv[0]) {
            Some(b) => b,
            None => return throw_type_error(env, b"Invalid NativeVtHandle\0"),
        };
        let rows = match handle_box.inner.as_deref() {
            Some(vt) => vt.read_viewport_cells(),
            None => Vec::new(),
        };
        let mut out_rows: napi_value = ptr::null_mut();
        napi_create_array_with_length(env, rows.len(), &mut out_rows);
        let k_ch = js_str(env, "ch");
        let k_dim = js_str(env, "dim");
        let k_inverse = js_str(env, "inverse");
        let v_space = js_str(env, " ");
        let v_true = js_bool(env, true);
        let v_false = js_bool(env, false);

        let mut utf8_tmp = [0u8; 4];
        for (r_idx, row) in rows.iter().enumerate() {
            let mut scope: napi_handle_scope = ptr::null_mut();
            napi_open_handle_scope(env, &mut scope);
            let mut row_arr: napi_value = ptr::null_mut();
            napi_create_array_with_length(env, row.len(), &mut row_arr);
            for (c_idx, &(ch_u32, bits)) in row.iter().enumerate() {
                let mut cell_obj: napi_value = ptr::null_mut();
                napi_create_object(env, &mut cell_obj);
                let ch_val = if ch_u32 == 0 || ch_u32 == b' ' as u32 {
                    v_space
                } else if let Some(ch) = char::from_u32(ch_u32) {
                    let s = ch.encode_utf8(&mut utf8_tmp);
                    js_str(env, s)
                } else {
                    v_space
                };
                napi_set_property(env, cell_obj, k_ch, ch_val);
                napi_set_property(env, cell_obj, k_dim, if (bits & 1) != 0 { v_true } else { v_false });
                napi_set_property(env, cell_obj, k_inverse, if (bits & 2) != 0 { v_true } else { v_false });
                napi_set_element(env, row_arr, c_idx as u32, cell_obj);
            }
            napi_set_element(env, out_rows, r_idx as u32, row_arr);
            napi_close_handle_scope(env, scope);
        }
        out_rows
    })
}

unsafe extern "C" fn cb_vt_read_tail(env: napi_env, info: napi_callback_info) -> napi_value {
    guard_callback(env, || {
        let mut argc: usize = 2;
        let mut argv = [ptr::null_mut(); 2];
        napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
        if argc < 1 {
            return throw_type_error(env, b"vtReadTail(handle, maxBytes) requires handle\0");
        }
        let handle_box = match unwrap_vt_box(env, argv[0]) {
            Some(b) => b,
            None => return throw_type_error(env, b"Invalid NativeVtHandle\0"),
        };
        let vt = match handle_box.inner.as_deref() {
            Some(v) => v,
            None => return create_buffer_from_slice(env, &[]),
        };
        let max_bytes = if argc >= 2 {
            read_js_usize(env, argv[1], vt.tail_bytes())
        } else {
            vt.tail_bytes()
        };
        let want = vt.tail_bytes().min(max_bytes);
        if want == 0 {
            return create_buffer_from_slice(env, &[]);
        }
        let mut out: napi_value = ptr::null_mut();
        let mut raw_ptr: *mut c_void = ptr::null_mut();
        if napi_create_buffer(env, want, &mut raw_ptr, &mut out) != NAPI_OK || raw_ptr.is_null() {
            return throw_error(env, b"Failed to allocate tail Buffer\0");
        }
        let dst = std::slice::from_raw_parts_mut(raw_ptr as *mut u8, want);
        vt.copy_tail_into(want, dst);
        out
    })
}

unsafe extern "C" fn cb_vt_clear_tail(env: napi_env, info: napi_callback_info) -> napi_value {
    guard_callback(env, || {
        let mut argc: usize = 1;
        let mut argv = [ptr::null_mut(); 1];
        napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
        if argc < 1 {
            return throw_type_error(env, b"vtClearTail(handle) requires handle\0");
        }
        let handle_box = match unwrap_vt_box(env, argv[0]) {
            Some(b) => b,
            None => return throw_type_error(env, b"Invalid NativeVtHandle\0"),
        };
        if let Some(vt) = handle_box.inner.as_deref_mut() {
            vt.clear_tail();
        }
        js_undefined(env)
    })
}

unsafe extern "C" fn cb_vt_detached_bytes(env: napi_env, info: napi_callback_info) -> napi_value {
    guard_callback(env, || {
        let mut argc: usize = 1;
        let mut argv = [ptr::null_mut(); 1];
        napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
        if argc < 1 {
            return throw_type_error(env, b"vtDetachedBytes(handle) requires handle\0");
        }
        let handle_box = match unwrap_vt_box(env, argv[0]) {
            Some(b) => b,
            None => return throw_type_error(env, b"Invalid NativeVtHandle\0"),
        };
        let bytes = match handle_box.inner.as_deref() {
            Some(vt) => vt.detached_bytes() as u64,
            None => 0,
        };
        js_u64_number(env, bytes)
    })
}

unsafe extern "C" fn cb_vt_tail_bytes(env: napi_env, info: napi_callback_info) -> napi_value {
    guard_callback(env, || {
        let mut argc: usize = 1;
        let mut argv = [ptr::null_mut(); 1];
        napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
        if argc < 1 {
            return throw_type_error(env, b"vtTailBytes(handle) requires handle\0");
        }
        let handle_box = match unwrap_vt_box(env, argv[0]) {
            Some(b) => b,
            None => return throw_type_error(env, b"Invalid NativeVtHandle\0"),
        };
        let bytes = match handle_box.inner.as_deref() {
            Some(vt) => vt.tail_bytes() as u64,
            None => 0,
        };
        js_u64_number(env, bytes)
    })
}

unsafe extern "C" fn cb_vt_memory_bytes(env: napi_env, info: napi_callback_info) -> napi_value {
    guard_callback(env, || {
        let mut argc: usize = 1;
        let mut argv = [ptr::null_mut(); 1];
        napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
        if argc < 1 {
            return throw_type_error(env, b"vtMemoryBytes(handle) requires handle\0");
        }
        let handle_box = match unwrap_vt_box(env, argv[0]) {
            Some(b) => b,
            None => return throw_type_error(env, b"Invalid NativeVtHandle\0"),
        };
        let bytes = match handle_box.inner.as_deref() {
            Some(vt) => vt.memory_bytes() as u64,
            None => 0,
        };
        js_u64_number(env, bytes)
    })
}

unsafe extern "C" fn cb_vt_dispose(env: napi_env, info: napi_callback_info) -> napi_value {
    guard_callback(env, || {
        let mut argc: usize = 1;
        let mut argv = [ptr::null_mut(); 1];
        napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
        if argc < 1 {
            return throw_type_error(env, b"vtDispose(handle) requires handle\0");
        }
        let handle_box = match unwrap_vt_box(env, argv[0]) {
            Some(b) => b,
            None => return throw_type_error(env, b"Invalid NativeVtHandle\0"),
        };
        handle_box.dispose();
        js_undefined(env)
    })
}

unsafe fn ingest_js_chunk_into_vt(env: napi_env, vt: &mut VtState, val: napi_value) -> bool {
    if let Some(bytes) = borrow_bytes(env, val) {
        if !bytes.is_empty() {
            vt.ingest(bytes, false);
        }
        return true;
    }
    if let Some(s) = read_js_string(env, val) {
        if !s.is_empty() {
            vt.ingest(s.as_bytes(), false);
        }
        return true;
    }
    false
}

unsafe extern "C" fn cb_vt_compact_scrollback(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    guard_callback(env, || {
        let mut argc: usize = 6;
        let mut argv = [ptr::null_mut(); 6];
        napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
        if argc < 6 {
            return throw_type_error(
                env,
                b"vtCompactScrollback(prefix, rawChunks, cols, rows, maxLines, maxChars) requires 6 arguments\0",
            );
        }
        let prefix = match read_js_string(env, argv[0]) {
            Some(s) => s,
            None => return throw_type_error(env, b"prefix must be a string\0"),
        };
        let mut is_arr = false;
        if napi_is_array(env, argv[1], &mut is_arr) != NAPI_OK || !is_arr {
            return throw_type_error(env, b"rawChunks must be an array\0");
        }
        let mut arr_len: u32 = 0;
        if napi_get_array_length(env, argv[1], &mut arr_len) != NAPI_OK {
            return throw_type_error(env, b"rawChunks must be an array\0");
        }
        let cols = read_js_usize(env, argv[2], 80).clamp(10, 1000);
        let rows = read_js_usize(env, argv[3], 24).clamp(2, 500);
        let max_lines = read_js_usize_nonneg(env, argv[4], 3_000);
        let max_chars = read_js_usize_nonneg(env, argv[5], 512 * 1024);

        let mut vt = VtState::new(cols, rows, max_lines, 0);
        if !prefix.is_empty() {
            vt.ingest(prefix.as_bytes(), false);
        }
        let mut scope: napi_handle_scope = ptr::null_mut();
        let mut batch = 0usize;
        for i in 0..arr_len {
            if batch == 0 {
                napi_open_handle_scope(env, &mut scope);
            }
            let mut elem: napi_value = ptr::null_mut();
            if napi_get_element(env, argv[1], i, &mut elem) == NAPI_OK {
                if !ingest_js_chunk_into_vt(env, &mut vt, elem) {
                    napi_close_handle_scope(env, scope);
                    return throw_type_error(
                        env,
                        b"rawChunks elements must be Buffer, Uint8Array, or string\0",
                    );
                }
            }
            batch += 1;
            if batch == 512 {
                napi_close_handle_scope(env, scope);
                batch = 0;
            }
        }
        if batch > 0 {
            napi_close_handle_scope(env, scope);
        }

        let resume = vt.serialize_for_resume(max_lines, max_chars);
        js_str(env, &resume)
    })
}

unsafe extern "C" fn cb_vt_render_for_display(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    guard_callback(env, || {
        let mut argc: usize = 5;
        let mut argv = [ptr::null_mut(); 5];
        napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
        if argc < 5 {
            return throw_type_error(
                env,
                b"vtRenderForDisplay(chunks, cols, rows, maxLines, maxChars) requires 5 arguments\0",
            );
        }
        let mut is_arr = false;
        if napi_is_array(env, argv[0], &mut is_arr) != NAPI_OK || !is_arr {
            return throw_type_error(env, b"chunks must be an array\0");
        }
        let mut arr_len: u32 = 0;
        if napi_get_array_length(env, argv[0], &mut arr_len) != NAPI_OK {
            return throw_type_error(env, b"chunks must be an array\0");
        }
        let cols = read_js_usize(env, argv[1], 80).clamp(10, 1000);
        let rows = read_js_usize(env, argv[2], 24).clamp(2, 500);
        let max_lines = read_js_usize_nonneg(env, argv[3], 3_000);
        let max_chars = read_js_usize_nonneg(env, argv[4], 512 * 1024);

        let mut vt = VtState::new(cols, rows, max_lines, 0);
        let mut scope: napi_handle_scope = ptr::null_mut();
        let mut batch = 0usize;
        for i in 0..arr_len {
            if batch == 0 {
                napi_open_handle_scope(env, &mut scope);
            }
            let mut elem: napi_value = ptr::null_mut();
            if napi_get_element(env, argv[0], i, &mut elem) == NAPI_OK {
                if !ingest_js_chunk_into_vt(env, &mut vt, elem) {
                    napi_close_handle_scope(env, scope);
                    return throw_type_error(
                        env,
                        b"chunks elements must be Buffer, Uint8Array, or string\0",
                    );
                }
            }
            batch += 1;
            if batch == 512 {
                napi_close_handle_scope(env, scope);
                batch = 0;
            }
        }
        if batch > 0 {
            napi_close_handle_scope(env, scope);
        }

        let display = vt.serialize_for_display(max_lines, max_chars);
        js_str(env, &display)
    })
}

unsafe extern "C" fn cb_vt_render_screen_lines(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    guard_callback(env, || {
        let mut argc: usize = 4;
        let mut argv = [ptr::null_mut(); 4];
        napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
        if argc < 4 {
            return throw_type_error(
                env,
                b"vtRenderScreenLines(bytes, cols, rows, maxLines) requires 4 arguments\0",
            );
        }
        let bytes = match borrow_bytes(env, argv[0]) {
            Some(b) => b,
            None => return throw_type_error(env, b"bytes must be a Buffer or Uint8Array\0"),
        };
        let cols = read_js_usize(env, argv[1], 80).clamp(20, 500);
        let rows = read_js_usize(env, argv[2], 24).clamp(5, 300);
        let max_lines = read_js_usize_nonneg(env, argv[3], 100);

        let mut vt = VtState::new(cols, rows, max_lines, 0);
        if !bytes.is_empty() {
            vt.ingest(bytes, false);
        }
        let (lines, alt_screen) = vt.read_active_screen_lines(max_lines);

        let mut obj: napi_value = ptr::null_mut();
        napi_create_object(env, &mut obj);
        let lines_arr = build_js_string_array(env, &lines);
        napi_set_named_property(env, obj, b"lines\0".as_ptr() as *const c_char, lines_arr);
        napi_set_named_property(
            env,
            obj,
            b"altScreen\0".as_ptr() as *const c_char,
            js_bool(env, alt_screen),
        );
        obj
    })
}

// ── Module registration ──────────────────────────────────────────────────────

#[inline]
const fn method_desc(name: &'static [u8], method: unsafe extern "C" fn(napi_env, napi_callback_info) -> napi_value) -> napi_property_descriptor {
    napi_property_descriptor {
        utf8name: name.as_ptr() as *const c_char,
        name: ptr::null_mut(),
        method: Some(method),
        getter: None,
        setter: None,
        value: ptr::null_mut(),
        attributes: NAPI_DEFAULT_METHOD | NAPI_ENUMERABLE,
        data: ptr::null_mut(),
    }
}

#[no_mangle]
pub unsafe extern "C" fn napi_register_module_v1(
    env: napi_env,
    exports: napi_value,
) -> napi_value {
    if !init_platform_napi() {
        return ptr::null_mut();
    }

    // Compile bulk V8-JITted array materializers once per environment.
    // Falls back gracefully to direct N-API object creation if script execution is disabled.
    let mut script_src: napi_value = ptr::null_mut();
    let mut mat_fn: napi_value = ptr::null_mut();
    let mut mat_ref: napi_ref = ptr::null_mut();
    if napi_create_string_latin1(
        env,
        GIT_MATERIALIZER_JS.as_ptr() as *const c_char,
        GIT_MATERIALIZER_JS.len(),
        &mut script_src,
    ) == NAPI_OK
        && napi_run_script(env, script_src, &mut mat_fn) == NAPI_OK
        && !mat_fn.is_null()
    {
        let _ = napi_create_reference(env, mat_fn, 1, &mut mat_ref);
    }
    let mut proc_src: napi_value = ptr::null_mut();
    let mut proc_fn: napi_value = ptr::null_mut();
    let mut proc_ref: napi_ref = ptr::null_mut();
    if napi_create_string_latin1(
        env,
        PROC_MATERIALIZER_JS.as_ptr() as *const c_char,
        PROC_MATERIALIZER_JS.len(),
        &mut proc_src,
    ) == NAPI_OK
        && napi_run_script(env, proc_src, &mut proc_fn) == NAPI_OK
        && !proc_fn.is_null()
    {
        let _ = napi_create_reference(env, proc_fn, 1, &mut proc_ref);
    }
    let inst = Box::into_raw(Box::new(AddonInstanceData {
        git_materializer_ref: mat_ref,
        proc_materializer_ref: proc_ref,
    }));
    if napi_set_instance_data(
        env,
        inst as *mut c_void,
        Some(addon_instance_finalize),
        ptr::null_mut(),
    ) != NAPI_OK
    {
        if !mat_ref.is_null() {
            napi_delete_reference(env, mat_ref);
        }
        if !proc_ref.is_null() {
            napi_delete_reference(env, proc_ref);
        }
        drop(Box::from_raw(inst));
    }

    let version_val = js_u32(env, ADDON_VERSION);
    let props = [
        napi_property_descriptor {
            utf8name: b"version\0".as_ptr() as *const c_char,
            name: ptr::null_mut(),
            method: None,
            getter: None,
            setter: None,
            value: version_val,
            attributes: NAPI_ENUMERABLE,
            data: ptr::null_mut(),
        },
        method_desc(b"parsePorcelainV2Fast\0", cb_parse_porcelain_v2_fast),
        method_desc(b"parsePorcelainV2LimitedFast\0", cb_parse_porcelain_v2_limited_fast),
        method_desc(b"countUntrackedLinesFast\0", cb_count_untracked_lines_fast),
        method_desc(b"countUntrackedLinesAsync\0", cb_count_untracked_lines_async),
        method_desc(b"sortPathsCaseInsensitiveFast\0", cb_sort_paths_case_insensitive_fast),
        method_desc(b"listProcessesFast\0", cb_list_processes_fast),
        method_desc(b"listTtyProcessesFast\0", cb_list_tty_processes_fast),
        method_desc(b"walkWorkspaceFilesAsync\0", cb_walk_workspace_files_async),
        method_desc(b"searchFilesFuzzyAsync\0", cb_search_files_fuzzy_async),
        method_desc(b"repairJsonlTailFast\0", cb_repair_jsonl_tail_fast),
        method_desc(b"transcriptRepairCutFast\0", cb_transcript_repair_cut_fast),
        method_desc(b"stripAnsiFast\0", cb_strip_ansi_fast),
        method_desc(b"vtCreate\0", cb_vt_create),
        method_desc(b"vtIngest\0", cb_vt_ingest),
        method_desc(b"vtResize\0", cb_vt_resize),
        method_desc(b"vtSetDetached\0", cb_vt_set_detached),
        method_desc(b"vtTakeDetachedReplay\0", cb_vt_take_detached_replay),
        method_desc(b"vtRenderPlainScreen\0", cb_vt_render_plain_screen),
        method_desc(b"vtReadViewportLines\0", cb_vt_read_viewport_lines),
        method_desc(b"vtReadViewportCells\0", cb_vt_read_viewport_cells),
        method_desc(b"vtCompactScrollback\0", cb_vt_compact_scrollback),
        method_desc(b"vtRenderForDisplay\0", cb_vt_render_for_display),
        method_desc(b"vtRenderScreenLines\0", cb_vt_render_screen_lines),
        method_desc(b"vtReadTail\0", cb_vt_read_tail),
        method_desc(b"vtClearTail\0", cb_vt_clear_tail),
        method_desc(b"vtDetachedBytes\0", cb_vt_detached_bytes),
        method_desc(b"vtTailBytes\0", cb_vt_tail_bytes),
        method_desc(b"vtMemoryBytes\0", cb_vt_memory_bytes),
        method_desc(b"vtDispose\0", cb_vt_dispose),
    ];

    if napi_define_properties(env, exports, props.len(), props.as_ptr()) != NAPI_OK {
        return ptr::null_mut();
    }
    exports
}
