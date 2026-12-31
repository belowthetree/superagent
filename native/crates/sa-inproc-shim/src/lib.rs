//! Ultra-thin N-API v8 in-process Win32 shim (`sa-inproc-shim.node`, < 400 lines).
//! Strictly limited to the 5 in-process Win32 API groups defined in docs/19 §3.2.
//! Compiled with `[profile.release]` (`panic = "unwind"`); every export uses `catch_unwind`.

#[cfg(windows)]
mod imp {
    use std::collections::HashSet;
    use std::ffi::{c_char, c_void, CString};
    use std::mem::{size_of, transmute};
    use std::panic::{catch_unwind, AssertUnwindSafe};
    use std::ptr::null_mut;
    use std::sync::OnceLock;
    use windows::core::{w, BOOL, PCSTR, PCWSTR};
    use windows::Win32::Foundation::{CloseHandle, HWND, RECT};
    use windows::Win32::Graphics::Dwm::{
        DwmQueryThumbnailSourceSize, DwmRegisterThumbnail, DwmSetWindowAttribute,
        DwmUnregisterThumbnail, DwmUpdateThumbnailProperties, DWMWCP_ROUND, DWMWA_BORDER_COLOR,
        DWMWA_TRANSITIONS_FORCEDISABLED, DWMWA_WINDOW_CORNER_PREFERENCE,
        DWM_THUMBNAIL_PROPERTIES, DWM_TNP_OPACITY, DWM_TNP_RECTDESTINATION,
        DWM_TNP_SOURCECLIENTAREAONLY, DWM_TNP_VISIBLE,
    };
    use windows::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};
    use windows::Win32::System::Threading::{CreateEventW, SetEvent};
    use windows::Win32::UI::WindowsAndMessaging::{
        FindWindowExW, FindWindowW, GetClassNameW, GetWindow, GetWindowLongPtrW, GetWindowRect,
        IsIconic, IsWindow, IsWindowVisible, GWL_EXSTYLE, GW_HWNDNEXT, GW_HWNDPREV, HWND_BOTTOM,
        HWND_TOP, SET_WINDOW_POS_FLAGS, SWP_NOACTIVATE, SWP_NOZORDER, WINDOWPOS, WS_EX_TOPMOST,
    };

    type NEnv = *mut c_void;
    type NVal = *mut c_void;
    type NInfo = *mut c_void;
    type NSt = i32;
    type NCb = unsafe extern "C" fn(NEnv, NInfo) -> NVal;
    const NAPI_OK: NSt = 0;

    #[allow(clippy::type_complexity)]
    struct Napi {
        create_fn: unsafe extern "C" fn(NEnv, *const c_char, usize, NCb, *mut c_void, *mut NVal) -> NSt,
        set_prop: unsafe extern "C" fn(NEnv, NVal, *const c_char, NVal) -> NSt,
        cb_info: unsafe extern "C" fn(NEnv, NInfo, *mut usize, *mut NVal, *mut NVal, *mut *mut c_void) -> NSt,
        buf_info: unsafe extern "C" fn(NEnv, NVal, *mut *mut c_void, *mut usize) -> NSt,
        get_u64: unsafe extern "C" fn(NEnv, NVal, *mut u64, *mut bool) -> NSt,
        new_u64: unsafe extern "C" fn(NEnv, u64, *mut NVal) -> NSt,
        get_i32: unsafe extern "C" fn(NEnv, NVal, *mut i32) -> NSt,
        get_u32: unsafe extern "C" fn(NEnv, NVal, *mut u32) -> NSt,
        get_bool: unsafe extern "C" fn(NEnv, NVal, *mut bool) -> NSt,
        get_u16: unsafe extern "C" fn(NEnv, NVal, *mut u16, usize, *mut usize) -> NSt,
        new_i32: unsafe extern "C" fn(NEnv, i32, *mut NVal) -> NSt,
        new_obj: unsafe extern "C" fn(NEnv, *mut NVal) -> NSt,
        new_bool: unsafe extern "C" fn(NEnv, bool, *mut NVal) -> NSt,
        new_null: unsafe extern "C" fn(NEnv, *mut NVal) -> NSt,
        throw_err: unsafe extern "C" fn(NEnv, *const c_char, *const c_char) -> NSt,
    }

    static NAPI: OnceLock<Option<Napi>> = OnceLock::new();
    unsafe fn napi() -> Option<&'static Napi> {
        NAPI.get_or_init(|| {
            let h_exe = GetModuleHandleW(None).ok();
            let h_dll = GetModuleHandleW(w!("node.dll")).ok();
            macro_rules! load { ($s:literal, $t:ty) => {{
                let name = PCSTR(concat!($s, "\0").as_ptr());
                let p = h_exe.and_then(|h| GetProcAddress(h, name))
                    .or_else(|| h_dll.and_then(|h| GetProcAddress(h, name)))? as *const c_void;
                transmute::<*const c_void, $t>(p)
            }}; }
            Some(Napi {
                create_fn: load!("napi_create_function", unsafe extern "C" fn(NEnv, *const c_char, usize, NCb, *mut c_void, *mut NVal) -> NSt),
                set_prop: load!("napi_set_named_property", unsafe extern "C" fn(NEnv, NVal, *const c_char, NVal) -> NSt),
                cb_info: load!("napi_get_cb_info", unsafe extern "C" fn(NEnv, NInfo, *mut usize, *mut NVal, *mut NVal, *mut *mut c_void) -> NSt),
                buf_info: load!("napi_get_buffer_info", unsafe extern "C" fn(NEnv, NVal, *mut *mut c_void, *mut usize) -> NSt),
                get_u64: load!("napi_get_value_bigint_uint64", unsafe extern "C" fn(NEnv, NVal, *mut u64, *mut bool) -> NSt),
                new_u64: load!("napi_create_bigint_uint64", unsafe extern "C" fn(NEnv, u64, *mut NVal) -> NSt),
                get_i32: load!("napi_get_value_int32", unsafe extern "C" fn(NEnv, NVal, *mut i32) -> NSt),
                get_u32: load!("napi_get_value_uint32", unsafe extern "C" fn(NEnv, NVal, *mut u32) -> NSt),
                get_bool: load!("napi_get_value_bool", unsafe extern "C" fn(NEnv, NVal, *mut bool) -> NSt),
                get_u16: load!("napi_get_value_string_utf16", unsafe extern "C" fn(NEnv, NVal, *mut u16, usize, *mut usize) -> NSt),
                new_i32: load!("napi_create_int32", unsafe extern "C" fn(NEnv, i32, *mut NVal) -> NSt),
                new_obj: load!("napi_create_object", unsafe extern "C" fn(NEnv, *mut NVal) -> NSt),
                new_bool: load!("napi_get_boolean", unsafe extern "C" fn(NEnv, bool, *mut NVal) -> NSt),
                new_null: load!("napi_get_null", unsafe extern "C" fn(NEnv, *mut NVal) -> NSt),
                throw_err: load!("napi_throw_error", unsafe extern "C" fn(NEnv, *const c_char, *const c_char) -> NSt),
            })
        }).as_ref()
    }

    unsafe fn jb(n: &Napi, e: NEnv, v: bool) -> NVal { let mut o = null_mut(); (n.new_bool)(e, v, &mut o); o }
    unsafe fn jn(n: &Napi, e: NEnv) -> NVal { let mut o = null_mut(); (n.new_null)(e, &mut o); o }
    unsafe fn ju64(n: &Napi, e: NEnv, v: u64) -> NVal { let mut o = null_mut(); (n.new_u64)(e, v, &mut o); o }
    unsafe fn ji32(n: &Napi, e: NEnv, v: i32) -> NVal { let mut o = null_mut(); (n.new_i32)(e, v, &mut o); o }
    unsafe fn au64(n: &Napi, e: NEnv, v: NVal) -> u64 { let (mut o, mut l) = (0u64, false); if (n.get_u64)(e, v, &mut o, &mut l) == NAPI_OK { o } else { 0 } }
    unsafe fn ai32(n: &Napi, e: NEnv, v: NVal) -> i32 { let mut o = 0i32; if (n.get_i32)(e, v, &mut o) == NAPI_OK { o } else { 0 } }
    unsafe fn au32(n: &Napi, e: NEnv, v: NVal) -> u32 { let mut o = 0u32; if (n.get_u32)(e, v, &mut o) == NAPI_OK { o } else { 0 } }
    unsafe fn abool(n: &Napi, e: NEnv, v: NVal) -> bool { let mut o = false; if (n.get_bool)(e, v, &mut o) == NAPI_OK { o } else { false } }
    unsafe fn abuf(n: &Napi, e: NEnv, v: NVal) -> Option<&'static [u8]> {
        let (mut p, mut l) = (null_mut(), 0usize);
        if (n.buf_info)(e, v, &mut p, &mut l) != NAPI_OK || p.is_null() { None } else { Some(std::slice::from_raw_parts(p as *const u8, l)) }
    }
    unsafe fn au16(n: &Napi, e: NEnv, v: NVal) -> Option<Vec<u16>> {
        let mut l = 0usize;
        if (n.get_u16)(e, v, null_mut(), 0, &mut l) != NAPI_OK { return None; }
        let mut b = vec![0u16; l + 1];
        if (n.get_u16)(e, v, b.as_mut_ptr(), l + 1, &mut l) != NAPI_OK { return None; }
        b.truncate(l); b.push(0); Some(b)
    }
    unsafe fn hwnd(r: u64) -> HWND { HWND(r as usize as *mut c_void) }
    unsafe fn args<const K: usize>(n: &Napi, e: NEnv, info: NInfo) -> ([NVal; K], usize) {
        let (mut a, mut c) = ([null_mut(); K], K);
        (n.cb_info)(e, info, &mut c, a.as_mut_ptr(), null_mut(), null_mut());
        (a, c)
    }
    unsafe fn guard(e: NEnv, f: impl FnOnce(&Napi) -> NVal) -> NVal {
        match catch_unwind(AssertUnwindSafe(|| {
            let Some(n) = napi() else { return null_mut() };
            f(n)
        })) {
            Ok(v) => v,
            Err(p) => {
                if let Some(n) = napi() {
                    let m = p.downcast_ref::<&str>().copied().or_else(|| p.downcast_ref::<String>().map(|s| s.as_str())).unwrap_or("shim panic");
                    let cm = CString::new(m).unwrap_or_else(|_| CString::new("panic").unwrap());
                    (n.throw_err)(e, c"ERR_INPROC_SHIM_PANIC".as_ptr(), cm.as_ptr());
                }
                null_mut()
            }
        }
    }

    const SKIP_CLS: &[&str] = &["WorkerW", "Progman", "Shell_TrayWnd", "Shell_SecondaryTrayWnd", "IME", "MSCTFIME UI", "tooltips_class32"];
    unsafe fn cls(h: HWND) -> String {
        let mut b = [0u16; 128];
        let l = GetClassNameW(h, &mut b);
        if l <= 0 { String::new() } else { String::from_utf16_lossy(&b[..l as usize]) }
    }
    unsafe fn has_dv(h: HWND) -> bool {
        FindWindowExW(Some(h), None, w!("SHELLDLL_DefView"), None).map(|v| !v.0.is_null()).unwrap_or(false)
    }
    unsafe fn find_floor(self_h: u64, own: &HashSet<u64>) -> HWND {
        let Ok(pm) = FindWindowW(w!("Progman"), None) else { return HWND(null_mut()) };
        if pm.0.is_null() { return HWND(null_mut()); }
        let (mut floor, found_dv) = (pm, has_dv(pm));
        let mut vis = HashSet::from([pm.0 as usize as u64]);
        let mut cur = GetWindow(pm, GW_HWNDPREV).unwrap_or(HWND(null_mut()));
        for _ in 0..32 {
            let r = cur.0 as usize as u64;
            if r == 0 || !vis.insert(r) { break; }
            if r != self_h && !own.contains(&r) {
                let c = cls(cur);
                if c == "WorkerW" || c == "Progman" {
                    let dv = has_dv(cur);
                    if dv || IsWindowVisible(cur).as_bool() { floor = cur; if dv { break; } }
                    cur = GetWindow(cur, GW_HWNDPREV).unwrap_or(HWND(null_mut()));
                    continue;
                }
                if found_dv || IsWindowVisible(cur).as_bool() { break; }
            }
            cur = GetWindow(cur, GW_HWNDPREV).unwrap_or(HWND(null_mut()));
        }
        floor
    }
    unsafe fn is_safe_bottom(my_h: u64, floor: HWND, own: &HashSet<u64>) -> bool {
        if my_h == 0 || floor.0.is_null() { return false; }
        let fr = floor.0 as usize as u64;
        let mut vis = HashSet::from([my_h]);
        let mut cur = GetWindow(hwnd(my_h), GW_HWNDNEXT).unwrap_or(HWND(null_mut()));
        for _ in 0..64 {
            let r = cur.0 as usize as u64;
            if r == 0 || !vis.insert(r) { break; }
            if r == fr { return true; }
            if !own.contains(&r) && IsWindowVisible(cur).as_bool() && !IsIconic(cur).as_bool() { return false; }
            cur = GetWindow(cur, GW_HWNDNEXT).unwrap_or(HWND(null_mut()));
        }
        false
    }
    unsafe fn resolve_after(my_h: u64, floor: HWND) -> HWND {
        if floor.0.is_null() { return HWND_BOTTOM; }
        let mut vis = HashSet::from([floor.0 as usize as u64]);
        let mut cur = GetWindow(floor, GW_HWNDPREV).unwrap_or(HWND(null_mut()));
        for _ in 0..128 {
            let r = cur.0 as usize as u64;
            if r == 0 || !vis.insert(r) { break; }
            if r != my_h {
                if (GetWindowLongPtrW(cur, GWL_EXSTYLE) as usize & WS_EX_TOPMOST.0 as usize) != 0 { return HWND_TOP; }
                if !SKIP_CLS.contains(&cls(cur).as_str()) { return cur; }
            }
            cur = GetWindow(cur, GW_HWNDPREV).unwrap_or(HWND(null_mut()));
        }
        HWND_TOP
    }

    unsafe extern "C" fn fn_clamp_wp(e: NEnv, info: NInfo) -> NVal {
        guard(e, |n| {
            let (a, c) = args::<5>(n, e, info);
            if c < 1 { return jb(n, e, false); }
            let Some(lp) = abuf(n, e, a[0]) else { return jb(n, e, false); };
            let addr = if lp.len() >= 8 { u64::from_le_bytes(lp[..8].try_into().unwrap()) }
                else if lp.len() >= 4 { u32::from_le_bytes(lp[..4].try_into().unwrap()) as u64 }
                else { return jb(n, e, false); };
            if addr < 0x10000 || !(addr as usize).is_multiple_of(std::mem::align_of::<WINDOWPOS>()) {
                return jb(n, e, false);
            }
            let prevent = c >= 2 && abool(n, e, a[1]);
            let exp_h = if c >= 3 { au64(n, e, a[2]) } else { 0 };
            let mut own = HashSet::new();
            if c >= 4 {
                if let Some(ob) = abuf(n, e, a[3]) {
                    for ch in ob.as_chunks::<8>().0 {
                        let h = u64::from_le_bytes(*ch);
                        if h != 0 { own.insert(h); }
                    }
                }
            }
            let fb_only = c >= 5 && abool(n, e, a[4]);
            let wp = &mut *(addr as usize as *mut WINDOWPOS);
            let th = if exp_h != 0 { exp_h } else { wp.hwnd.0 as usize as u64 };
            let (orig, mut next, mut mutd) = (wp.flags.0, wp.flags.0, false);
            if (orig & SWP_NOZORDER.0) == 0 {
                let floor = if fb_only { HWND(null_mut()) } else { find_floor(th, &own) };
                if !floor.0.is_null() && th != 0 && is_safe_bottom(th, floor, &own) {
                    next |= SWP_NOZORDER.0; mutd = true;
                } else {
                    let after = resolve_after(th, floor);
                    if wp.hwndInsertAfter != after { wp.hwndInsertAfter = after; mutd = true; }
                }
            }
            if prevent && (next & SWP_NOACTIVATE.0) == 0 { next |= SWP_NOACTIVATE.0; mutd = true; }
            if next != orig { wp.flags = SET_WINDOW_POS_FLAGS(next); }
            jb(n, e, mutd)
        })
    }
    unsafe extern "C" fn fn_buf_addr(e: NEnv, info: NInfo) -> NVal {
        guard(e, |n| {
            let (a, c) = args::<1>(n, e, info);
            ju64(n, e, if c >= 1 { abuf(n, e, a[0]).map(|s| s.as_ptr() as usize as u64).unwrap_or(0) } else { 0 })
        })
    }
    unsafe extern "C" fn fn_dwm_reg(e: NEnv, info: NInfo) -> NVal {
        guard(e, |n| {
            let (a, c) = args::<2>(n, e, info);
            if c < 2 { return ju64(n, e, 0); }
            let (d, s) = (hwnd(au64(n, e, a[0])), hwnd(au64(n, e, a[1])));
            if d.0.is_null() || s.0.is_null() || !IsWindow(Some(d)).as_bool() || !IsWindow(Some(s)).as_bool() {
                return ju64(n, e, 0);
            }
            ju64(n, e, DwmRegisterThumbnail(d, s).unwrap_or(0) as u64)
        })
    }
    unsafe extern "C" fn fn_dwm_upd(e: NEnv, info: NInfo) -> NVal {
        guard(e, |n| {
            let (a, c) = args::<8>(n, e, info);
            if c < 8 { return jb(n, e, false); }
            let tid = au64(n, e, a[0]) as isize;
            if tid == 0 { return jb(n, e, false); }
            let p = DWM_THUMBNAIL_PROPERTIES {
                dwFlags: DWM_TNP_RECTDESTINATION | DWM_TNP_OPACITY | DWM_TNP_VISIBLE | DWM_TNP_SOURCECLIENTAREAONLY,
                rcDestination: RECT { left: ai32(n, e, a[1]), top: ai32(n, e, a[2]), right: ai32(n, e, a[3]), bottom: ai32(n, e, a[4]) },
                rcSource: RECT::default(),
                opacity: au32(n, e, a[5]).min(255) as u8,
                fVisible: BOOL::from(abool(n, e, a[6])),
                fSourceClientAreaOnly: BOOL::from(abool(n, e, a[7])),
            };
            jb(n, e, DwmUpdateThumbnailProperties(tid, &p).is_ok())
        })
    }
    unsafe extern "C" fn fn_dwm_unreg(e: NEnv, info: NInfo) -> NVal {
        guard(e, |n| {
            let (a, c) = args::<1>(n, e, info);
            let tid = if c >= 1 { au64(n, e, a[0]) as isize } else { 0 };
            jb(n, e, tid != 0 && DwmUnregisterThumbnail(tid).is_ok())
        })
    }
    unsafe extern "C" fn fn_dwm_size(e: NEnv, info: NInfo) -> NVal {
        guard(e, |n| {
            let (a, c) = args::<1>(n, e, info);
            let tid = if c >= 1 { au64(n, e, a[0]) as isize } else { 0 };
            let Ok(sz) = (if tid != 0 { DwmQueryThumbnailSourceSize(tid) } else { return jn(n, e) }) else { return jn(n, e) };
            let mut o = null_mut();
            (n.new_obj)(e, &mut o);
            (n.set_prop)(e, o, c"w".as_ptr(), ji32(n, e, sz.cx));
            (n.set_prop)(e, o, c"h".as_ptr(), ji32(n, e, sz.cy));
            o
        })
    }
    unsafe extern "C" fn fn_rounded(e: NEnv, info: NInfo) -> NVal {
        guard(e, |n| {
            let (a, c) = args::<2>(n, e, info);
            if c < 2 { return jb(n, e, false); }
            let h = hwnd(au64(n, e, a[0]));
            if h.0.is_null() || !IsWindow(Some(h)).as_bool() { return jb(n, e, false); }
            let (pref, col) = (DWMWCP_ROUND.0 as u32, if abool(n, e, a[1]) { 0x00fa_a560u32 } else { 0xFFFF_FFFFu32 });
            let r1 = DwmSetWindowAttribute(h, DWMWA_WINDOW_CORNER_PREFERENCE, &pref as *const _ as *const c_void, size_of::<u32>() as u32).is_ok();
            let r2 = DwmSetWindowAttribute(h, DWMWA_BORDER_COLOR, &col as *const _ as *const c_void, size_of::<u32>() as u32).is_ok();
            jb(n, e, r1 || r2)
        })
    }
    unsafe extern "C" fn fn_no_trans(e: NEnv, info: NInfo) -> NVal {
        guard(e, |n| {
            let (a, c) = args::<1>(n, e, info);
            let h = if c >= 1 { hwnd(au64(n, e, a[0])) } else { return jb(n, e, false) };
            if h.0.is_null() || !IsWindow(Some(h)).as_bool() { return jb(n, e, false); }
            let one = 1u32;
            jb(n, e, DwmSetWindowAttribute(h, DWMWA_TRANSITIONS_FORCEDISABLED, &one as *const _ as *const c_void, size_of::<u32>() as u32).is_ok())
        })
    }
    unsafe extern "C" fn fn_signal(e: NEnv, info: NInfo) -> NVal {
        guard(e, |n| {
            let (a, c) = args::<1>(n, e, info);
            let Some(w) = (if c >= 1 { au16(n, e, a[0]) } else { None }) else { return jb(n, e, false) };
            if w.len() <= 1 { return jb(n, e, false); }
            let Ok(ev) = CreateEventW(None, true, false, PCWSTR(w.as_ptr())) else { return jb(n, e, false) };
            let ok = SetEvent(ev).is_ok();
            let _ = CloseHandle(ev);
            jb(n, e, ok)
        })
    }
    unsafe extern "C" fn fn_rect(e: NEnv, info: NInfo) -> NVal {
        guard(e, |n| {
            let (a, c) = args::<1>(n, e, info);
            let h = if c >= 1 { hwnd(au64(n, e, a[0])) } else { return jn(n, e) };
            if h.0.is_null() || !IsWindow(Some(h)).as_bool() { return jn(n, e); }
            let mut rc = RECT::default();
            if GetWindowRect(h, &mut rc).is_err() { return jn(n, e); }
            let mut o = null_mut();
            (n.new_obj)(e, &mut o);
            (n.set_prop)(e, o, c"x".as_ptr(), ji32(n, e, rc.left));
            (n.set_prop)(e, o, c"y".as_ptr(), ji32(n, e, rc.top));
            (n.set_prop)(e, o, c"w".as_ptr(), ji32(n, e, rc.right - rc.left));
            (n.set_prop)(e, o, c"h".as_ptr(), ji32(n, e, rc.bottom - rc.top));
            o
        })
    }

    #[no_mangle]
    pub unsafe extern "C" fn napi_register_module_v1(e: NEnv, exports: NVal) -> NVal {
        catch_unwind(AssertUnwindSafe(|| {
            let Some(n) = napi() else { return exports };
            let fns: &[(&std::ffi::CStr, NCb)] = &[
                (c"clampWindowPosToBottom", fn_clamp_wp), (c"getBufferAddress", fn_buf_addr),
                (c"registerDwmThumbnail", fn_dwm_reg), (c"updateDwmThumbnail", fn_dwm_upd),
                (c"unregisterDwmThumbnail", fn_dwm_unreg), (c"queryDwmThumbnailSourceSize", fn_dwm_size),
                (c"applyWin11RoundedCardChrome", fn_rounded), (c"disableDwmTransitions", fn_no_trans),
                (c"signalLauncherReady", fn_signal), (c"getPhysicalWindowRect", fn_rect),
            ];
            for (name, cb) in fns {
                let mut f = null_mut();
                if (n.create_fn)(e, name.as_ptr(), usize::MAX, *cb, null_mut(), &mut f) == NAPI_OK {
                    (n.set_prop)(e, exports, name.as_ptr(), f);
                }
            }
            exports
        })).unwrap_or(exports)
    }
}
