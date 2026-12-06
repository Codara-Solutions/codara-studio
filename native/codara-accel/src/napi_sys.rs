//! Minimal raw N-API v8 ABI-stable bindings with zero external proc-macro crates.
//!
//! - Linux: dynamic ELF symbols resolve against Node/Electron automatically.
//! - macOS: linked with `-undefined dynamic_lookup` via `build.rs`.
//! - Windows: resolved dynamically at module init via `GetModuleHandleW(NULL)` + `GetProcAddress`.

#![allow(non_camel_case_types, dead_code)]

use std::ffi::{c_char, c_void};

pub type napi_env = *mut c_void;
pub type napi_value = *mut c_void;
pub type napi_ref = *mut c_void;
pub type napi_callback_info = *mut c_void;
pub type napi_handle_scope = *mut c_void;
pub type napi_status = i32;
pub type napi_valuetype = i32;
pub type napi_typedarray_type = i32;
pub type napi_property_attributes = u32;

pub type napi_callback = Option<unsafe extern "C" fn(napi_env, napi_callback_info) -> napi_value>;
pub type napi_finalize = Option<unsafe extern "C" fn(napi_env, *mut c_void, *mut c_void)>;

pub const NAPI_OK: napi_status = 0;

pub const NAPI_UNDEFINED: napi_valuetype = 0;
pub const NAPI_NULL: napi_valuetype = 1;
pub const NAPI_BOOLEAN: napi_valuetype = 2;
pub const NAPI_NUMBER: napi_valuetype = 3;
pub const NAPI_STRING: napi_valuetype = 4;
pub const NAPI_SYMBOL: napi_valuetype = 5;
pub const NAPI_OBJECT: napi_valuetype = 6;
pub const NAPI_FUNCTION: napi_valuetype = 7;
pub const NAPI_EXTERNAL: napi_valuetype = 8;

pub const NAPI_DEFAULT: napi_property_attributes = 0;
pub const NAPI_WRITABLE: napi_property_attributes = 1 << 0;
pub const NAPI_ENUMERABLE: napi_property_attributes = 1 << 1;
pub const NAPI_CONFIGURABLE: napi_property_attributes = 1 << 2;
pub const NAPI_DEFAULT_METHOD: napi_property_attributes = NAPI_WRITABLE | NAPI_CONFIGURABLE;
pub const NAPI_DEFAULT_JSPROPERTY: napi_property_attributes =
    NAPI_WRITABLE | NAPI_ENUMERABLE | NAPI_CONFIGURABLE;

pub const NAPI_AUTO_LENGTH: usize = usize::MAX;

#[repr(C)]
pub struct napi_property_descriptor {
    pub utf8name: *const c_char,
    pub name: napi_value,
    pub method: napi_callback,
    pub getter: napi_callback,
    pub setter: napi_callback,
    pub value: napi_value,
    pub attributes: napi_property_attributes,
    pub data: *mut c_void,
}

macro_rules! define_napi_symbols {
    (
        $(
            fn $name:ident ( $($arg:ident : $arg_ty:ty),* $(,)? ) -> $ret:ty ;
        )*
    ) => {
        #[cfg(not(windows))]
        mod imp {
            use super::*;
            extern "C" {
                $(
                    pub fn $name( $($arg : $arg_ty),* ) -> $ret;
                )*
            }
            #[inline]
            pub unsafe fn init_platform_napi() -> bool {
                true
            }
        }

        #[cfg(windows)]
        mod imp {
            use super::*;
            use std::sync::atomic::{AtomicBool, Ordering};

            #[link(name = "kernel32")]
            extern "system" {
                fn GetModuleHandleW(lp_module_name: *const u16) -> *mut c_void;
                fn GetProcAddress(h_module: *mut c_void, lp_proc_name: *const c_char) -> *mut c_void;
            }

            struct NapiTable {
                $(
                    $name: Option<unsafe extern "C" fn( $($arg_ty),* ) -> $ret>,
                )*
            }

            static mut TABLE: NapiTable = NapiTable {
                $(
                    $name: None,
                )*
            };
            static INIT_OK: AtomicBool = AtomicBool::new(false);

            pub unsafe fn init_platform_napi() -> bool {
                if INIT_OK.load(Ordering::Acquire) {
                    return true;
                }
                let host = GetModuleHandleW(std::ptr::null());
                if host.is_null() {
                    return false;
                }
                $(
                    {
                        let sym_name = concat!(stringify!($name), "\0");
                        let proc_ptr = GetProcAddress(host, sym_name.as_ptr() as *const c_char);
                        if proc_ptr.is_null() {
                            return false;
                        }
                        TABLE.$name = Some(std::mem::transmute(proc_ptr));
                    }
                )*
                INIT_OK.store(true, Ordering::Release);
                true
            }

            $(
                #[inline]
                pub unsafe fn $name( $($arg : $arg_ty),* ) -> $ret {
                    (TABLE.$name.unwrap_unchecked())( $($arg),* )
                }
            )*
        }

        pub use imp::*;
    };
}

define_napi_symbols! {
    fn napi_define_properties(
        env: napi_env,
        object: napi_value,
        property_count: usize,
        properties: *const napi_property_descriptor,
    ) -> napi_status;
    fn napi_get_cb_info(
        env: napi_env,
        cbinfo: napi_callback_info,
        argc: *mut usize,
        argv: *mut napi_value,
        this_arg: *mut napi_value,
        data: *mut *mut c_void,
    ) -> napi_status;
    fn napi_typeof(
        env: napi_env,
        value: napi_value,
        result: *mut napi_valuetype,
    ) -> napi_status;
    fn napi_get_undefined(env: napi_env, result: *mut napi_value) -> napi_status;
    fn napi_get_null(env: napi_env, result: *mut napi_value) -> napi_status;
    fn napi_get_boolean(env: napi_env, value: bool, result: *mut napi_value) -> napi_status;
    fn napi_get_value_bool(env: napi_env, value: napi_value, result: *mut bool) -> napi_status;
    fn napi_create_int32(env: napi_env, value: i32, result: *mut napi_value) -> napi_status;
    fn napi_create_uint32(env: napi_env, value: u32, result: *mut napi_value) -> napi_status;
    fn napi_create_int64(env: napi_env, value: i64, result: *mut napi_value) -> napi_status;
    fn napi_create_double(env: napi_env, value: f64, result: *mut napi_value) -> napi_status;
    fn napi_get_value_int32(env: napi_env, value: napi_value, result: *mut i32) -> napi_status;
    fn napi_get_value_uint32(env: napi_env, value: napi_value, result: *mut u32) -> napi_status;
    fn napi_get_value_int64(env: napi_env, value: napi_value, result: *mut i64) -> napi_status;
    fn napi_get_value_double(env: napi_env, value: napi_value, result: *mut f64) -> napi_status;
    fn napi_create_string_utf8(
        env: napi_env,
        str_ptr: *const c_char,
        length: usize,
        result: *mut napi_value,
    ) -> napi_status;
    fn napi_create_string_latin1(
        env: napi_env,
        str_ptr: *const c_char,
        length: usize,
        result: *mut napi_value,
    ) -> napi_status;
    fn napi_get_value_string_utf8(
        env: napi_env,
        value: napi_value,
        buf: *mut c_char,
        bufsize: usize,
        result: *mut usize,
    ) -> napi_status;
    fn napi_create_object(env: napi_env, result: *mut napi_value) -> napi_status;
    fn napi_set_named_property(
        env: napi_env,
        object: napi_value,
        utf8name: *const c_char,
        value: napi_value,
    ) -> napi_status;
    fn napi_set_property(
        env: napi_env,
        object: napi_value,
        key: napi_value,
        value: napi_value,
    ) -> napi_status;
    fn napi_create_array(env: napi_env, result: *mut napi_value) -> napi_status;
    fn napi_create_array_with_length(
        env: napi_env,
        length: usize,
        result: *mut napi_value,
    ) -> napi_status;
    fn napi_set_element(
        env: napi_env,
        object: napi_value,
        index: u32,
        value: napi_value,
    ) -> napi_status;
    fn napi_get_array_length(
        env: napi_env,
        value: napi_value,
        result: *mut u32,
    ) -> napi_status;
    fn napi_get_element(
        env: napi_env,
        object: napi_value,
        index: u32,
        result: *mut napi_value,
    ) -> napi_status;
    fn napi_is_buffer(env: napi_env, value: napi_value, result: *mut bool) -> napi_status;
    fn napi_get_buffer_info(
        env: napi_env,
        value: napi_value,
        data: *mut *mut c_void,
        length: *mut usize,
    ) -> napi_status;
    fn napi_create_buffer_copy(
        env: napi_env,
        length: usize,
        data: *const c_void,
        result_data: *mut *mut c_void,
        result: *mut napi_value,
    ) -> napi_status;
    fn napi_create_buffer(
        env: napi_env,
        length: usize,
        data: *mut *mut c_void,
        result: *mut napi_value,
    ) -> napi_status;
    fn napi_is_typedarray(env: napi_env, value: napi_value, result: *mut bool) -> napi_status;
    fn napi_get_typedarray_info(
        env: napi_env,
        typedarray: napi_value,
        array_type: *mut napi_typedarray_type,
        length: *mut usize,
        data: *mut *mut c_void,
        arraybuffer: *mut napi_value,
        byte_offset: *mut usize,
    ) -> napi_status;
    fn napi_create_external(
        env: napi_env,
        data: *mut c_void,
        finalize_cb: napi_finalize,
        finalize_hint: *mut c_void,
        result: *mut napi_value,
    ) -> napi_status;
    fn napi_get_value_external(
        env: napi_env,
        value: napi_value,
        result: *mut *mut c_void,
    ) -> napi_status;
    fn napi_throw_error(
        env: napi_env,
        code: *const c_char,
        msg: *const c_char,
    ) -> napi_status;
    fn napi_throw_type_error(
        env: napi_env,
        code: *const c_char,
        msg: *const c_char,
    ) -> napi_status;
    fn napi_is_exception_pending(env: napi_env, result: *mut bool) -> napi_status;
    fn napi_open_handle_scope(
        env: napi_env,
        result: *mut napi_handle_scope,
    ) -> napi_status;
    fn napi_close_handle_scope(env: napi_env, scope: napi_handle_scope) -> napi_status;
    fn napi_run_script(
        env: napi_env,
        script: napi_value,
        result: *mut napi_value,
    ) -> napi_status;
    fn napi_call_function(
        env: napi_env,
        recv: napi_value,
        func: napi_value,
        argc: usize,
        argv: *const napi_value,
        result: *mut napi_value,
    ) -> napi_status;
    fn napi_create_reference(
        env: napi_env,
        value: napi_value,
        initial_refcount: u32,
        result: *mut napi_ref,
    ) -> napi_status;
    fn napi_delete_reference(env: napi_env, ref_: napi_ref) -> napi_status;
    fn napi_get_reference_value(
        env: napi_env,
        ref_: napi_ref,
        result: *mut napi_value,
    ) -> napi_status;
    fn napi_set_instance_data(
        env: napi_env,
        data: *mut c_void,
        finalize_cb: napi_finalize,
        finalize_hint: *mut c_void,
    ) -> napi_status;
    fn napi_get_instance_data(env: napi_env, data: *mut *mut c_void) -> napi_status;
}
