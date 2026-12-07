//! Minimal raw N-API v8 ABI-stable bindings with zero external proc-macro crates.
//!
//! - Linux: dynamic ELF symbols resolve against Node/Electron automatically.
//! - macOS: linked with `-undefined dynamic_lookup` via `build.rs`.
//! - Windows: resolved dynamically once via `GetModuleHandleW(NULL)` / `node.dll` + `GetProcAddress`.

#![allow(non_camel_case_types, dead_code)]

use std::ffi::{c_char, c_void};

pub type napi_env = *mut c_void;
pub type napi_value = *mut c_void;
pub type napi_ref = *mut c_void;
pub type napi_deferred = *mut c_void;
pub type napi_async_work = *mut c_void;
pub type napi_callback_info = *mut c_void;
pub type napi_handle_scope = *mut c_void;
pub type napi_status = i32;
pub type napi_valuetype = i32;
pub type napi_typedarray_type = i32;
pub type napi_property_attributes = u32;

pub type napi_callback = Option<unsafe extern "C" fn(napi_env, napi_callback_info) -> napi_value>;
pub type napi_finalize = Option<unsafe extern "C" fn(napi_env, *mut c_void, *mut c_void)>;
pub type napi_async_execute_callback = Option<unsafe extern "C" fn(napi_env, *mut c_void)>;
pub type napi_async_complete_callback =
    Option<unsafe extern "C" fn(napi_env, napi_status, *mut c_void)>;

#[repr(C)]
#[derive(Clone, Copy)]
pub struct napi_type_tag {
    pub lower: u64,
    pub upper: u64,
}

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
            use std::cell::UnsafeCell;
            use std::sync::Once;

            #[link(name = "kernel32")]
            extern "system" {
                fn GetModuleHandleW(lp_module_name: *const u16) -> *mut c_void;
                fn GetProcAddress(h_module: *mut c_void, lp_proc_name: *const c_char) -> *mut c_void;
            }

            const NODE_DLL_W: &[u16] = &[
                b'n' as u16,
                b'o' as u16,
                b'd' as u16,
                b'e' as u16,
                b'.' as u16,
                b'd' as u16,
                b'l' as u16,
                b'l' as u16,
                0,
            ];

            struct NapiTable {
                $(
                    $name: unsafe extern "C" fn( $($arg_ty),* ) -> $ret,
                )*
            }

            struct NapiTableCell(UnsafeCell<Option<NapiTable>>);
            // Access is synchronized by `INIT: Once`; writes only happen inside `call_once`.
            unsafe impl Sync for NapiTableCell {}

            static INIT: Once = Once::new();
            static TABLE: NapiTableCell = NapiTableCell(UnsafeCell::new(None));

            unsafe fn resolve_symbol(
                host: *mut c_void,
                node_dll: *mut c_void,
                sym_name: *const c_char,
            ) -> *mut c_void {
                if !host.is_null() {
                    let proc_ptr = GetProcAddress(host, sym_name);
                    if !proc_ptr.is_null() {
                        return proc_ptr;
                    }
                }
                if !node_dll.is_null() {
                    return GetProcAddress(node_dll, sym_name);
                }
                std::ptr::null_mut()
            }

            pub unsafe fn init_platform_napi() -> bool {
                INIT.call_once(|| {
                    let host = GetModuleHandleW(std::ptr::null());
                    let node_dll = GetModuleHandleW(NODE_DLL_W.as_ptr());
                    if host.is_null() && node_dll.is_null() {
                        return;
                    }
                    let resolved = (|| -> Option<NapiTable> {
                        Some(NapiTable {
                            $(
                                $name: {
                                    let sym_name = concat!(stringify!($name), "\0");
                                    let proc_ptr = resolve_symbol(
                                        host,
                                        node_dll,
                                        sym_name.as_ptr() as *const c_char,
                                    );
                                    if proc_ptr.is_null() {
                                        return None;
                                    }
                                    std::mem::transmute(proc_ptr)
                                },
                            )*
                        })
                    })();
                    *TABLE.0.get() = resolved;
                });
                (*TABLE.0.get()).is_some()
            }

            $(
                #[inline]
                pub unsafe fn $name( $($arg : $arg_ty),* ) -> $ret {
                    let table = (*TABLE.0.get()).as_ref().unwrap_unchecked();
                    (table.$name)( $($arg),* )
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
    fn napi_type_tag_object(
        env: napi_env,
        value: napi_value,
        type_tag: *const napi_type_tag,
    ) -> napi_status;
    fn napi_check_object_type_tag(
        env: napi_env,
        value: napi_value,
        type_tag: *const napi_type_tag,
        result: *mut bool,
    ) -> napi_status;
    fn napi_is_array(env: napi_env, value: napi_value, result: *mut bool) -> napi_status;
    fn napi_get_named_property(
        env: napi_env,
        object: napi_value,
        utf8name: *const c_char,
        result: *mut napi_value,
    ) -> napi_status;
    fn napi_has_named_property(
        env: napi_env,
        object: napi_value,
        utf8name: *const c_char,
        result: *mut bool,
    ) -> napi_status;
    fn napi_create_error(
        env: napi_env,
        code: napi_value,
        msg: napi_value,
        result: *mut napi_value,
    ) -> napi_status;
    fn napi_create_promise(
        env: napi_env,
        deferred: *mut napi_deferred,
        promise: *mut napi_value,
    ) -> napi_status;
    fn napi_resolve_deferred(
        env: napi_env,
        deferred: napi_deferred,
        resolution: napi_value,
    ) -> napi_status;
    fn napi_reject_deferred(
        env: napi_env,
        deferred: napi_deferred,
        rejection: napi_value,
    ) -> napi_status;
    fn napi_create_async_work(
        env: napi_env,
        async_resource: napi_value,
        async_resource_name: napi_value,
        execute: napi_async_execute_callback,
        complete: napi_async_complete_callback,
        data: *mut c_void,
        result: *mut napi_async_work,
    ) -> napi_status;
    fn napi_delete_async_work(env: napi_env, work: napi_async_work) -> napi_status;
    fn napi_queue_async_work(env: napi_env, work: napi_async_work) -> napi_status;
}
