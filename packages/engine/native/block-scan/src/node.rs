use super::{deflate, scan, viewer};
use std::ffi::{c_char, c_void};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::ptr::null_mut;

type Handle = *mut c_void;
type Callback = unsafe extern "C" fn(Handle, Handle) -> Handle;

#[cfg_attr(
    all(windows, not(feature = "preview")),
    link(name = "node.exe", kind = "raw-dylib", modifiers = "+verbatim")
)]
#[cfg_attr(
    all(windows, feature = "preview"),
    link(
        name = "stevedeck-preview-engine.exe",
        kind = "raw-dylib",
        modifiers = "+verbatim"
    )
)]
unsafe extern "C" {
    fn napi_get_cb_info(
        env: Handle,
        info: Handle,
        argc: *mut usize,
        args: *mut Handle,
        receiver: *mut Handle,
        data: *mut Handle,
    ) -> i32;
    fn napi_is_arraybuffer(env: Handle, value: Handle, result: *mut bool) -> i32;
    fn napi_get_arraybuffer_info(
        env: Handle,
        value: Handle,
        data: *mut Handle,
        length: *mut usize,
    ) -> i32;
    fn napi_create_function(
        env: Handle,
        name: *const c_char,
        length: usize,
        callback: Callback,
        data: Handle,
        result: *mut Handle,
    ) -> i32;
    fn napi_set_named_property(
        env: Handle,
        object: Handle,
        name: *const c_char,
        value: Handle,
    ) -> i32;
}

unsafe fn with_buffer(env: Handle, info: Handle, apply: impl FnOnce(&mut [u8]) -> bool) -> Handle {
    let mut argc = 1;
    let mut arg = null_mut();
    let mut data: Handle = null_mut();
    let mut length = 0;
    let mut regular = false;
    if napi_get_cb_info(env, info, &mut argc, &mut arg, null_mut(), null_mut()) != 0
        || argc != 1
        || napi_is_arraybuffer(env, arg, &mut regular) != 0
        || !regular
        || napi_get_arraybuffer_info(env, arg, &mut data, &mut length) != 0
        || length > isize::MAX as usize
        || data.is_null()
    {
        return null_mut();
    }
    let bytes = std::slice::from_raw_parts_mut(data.cast::<u8>(), length);
    if catch_unwind(AssertUnwindSafe(|| apply(bytes))).unwrap_or(false) {
        arg
    } else {
        null_mut()
    }
}

unsafe fn dispatch<const SIZE: usize>(
    env: Handle,
    info: Handle,
    apply: fn(&mut [u32; SIZE]) -> bool,
) -> Handle {
    with_buffer(env, info, |bytes| {
        let data = bytes.as_mut_ptr().cast::<[u32; SIZE]>();
        bytes.len() == std::mem::size_of::<[u32; SIZE]>() && data.is_aligned() && apply(&mut *data)
    })
}

unsafe extern "C" fn scan_section(env: Handle, info: Handle) -> Handle {
    dispatch(env, info, scan)
}

unsafe extern "C" fn pack_section(env: Handle, info: Handle) -> Handle {
    dispatch(env, info, viewer::pack)
}

unsafe extern "C" fn pack_wide_section(env: Handle, info: Handle) -> Handle {
    dispatch(env, info, viewer::pack_wide)
}

unsafe extern "C" fn deflate_raw(env: Handle, info: Handle) -> Handle {
    with_buffer(env, info, deflate::compress)
}

#[no_mangle]
unsafe extern "C" fn napi_register_module_v1(env: Handle, _exports: Handle) -> Handle {
    let mut function = null_mut();
    if napi_create_function(
        env,
        c"scan".as_ptr(),
        4,
        scan_section,
        null_mut(),
        &mut function,
    ) != 0
    {
        return null_mut();
    }
    for (name, callback) in [
        (c"packSection", pack_section as Callback),
        (c"packWideSection", pack_wide_section as Callback),
        (c"deflateRaw", deflate_raw as Callback),
    ] {
        let mut method = null_mut();
        if napi_create_function(
            env,
            name.as_ptr(),
            name.to_bytes().len(),
            callback,
            null_mut(),
            &mut method,
        ) != 0
            || napi_set_named_property(env, function, name.as_ptr(), method) != 0
        {
            return null_mut();
        }
    }
    function
}
