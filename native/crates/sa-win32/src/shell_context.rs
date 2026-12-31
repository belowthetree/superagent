#[cfg(windows)]
mod imp {
    use std::ffi::c_void;
    use std::io::Write;
    use windows::core::{w, Interface, PCSTR, PCWSTR};
    use windows::Win32::Foundation::{
        CloseHandle, GlobalFree, HANDLE, HWND, INVALID_HANDLE_VALUE, LPARAM, LRESULT, POINT, WPARAM,
    };
    use windows::Win32::System::Com::CoTaskMemFree;
    use windows::Win32::System::Console::{GetStdHandle, SetStdHandle, STD_OUTPUT_HANDLE};
    use windows::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, GetClipboardData, IsClipboardFormatAvailable,
        OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
    };
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::System::Memory::{
        GlobalAlloc, GlobalLock, GlobalUnlock, GHND, GLOBAL_ALLOC_FLAGS,
    };
    use windows::Win32::System::Ole::{OleInitialize, OleUninitialize};
    use windows::Win32::System::SystemInformation::GetTickCount;
    use windows::Win32::System::Threading::GetCurrentProcessId;
    use windows::Win32::UI::Shell::{
        DragQueryFileW, SHBindToParent, SHGetDesktopFolder, SHParseDisplayName, ShellExecuteExW,
        CMIC_MASK_PTINVOKE, CMF_EXPLORE, CMF_NORMAL, CMINVOKECOMMANDINFOEX, DROPFILES, HDROP,
        IContextMenu, IContextMenu2, IContextMenu3, IShellFolder, SEE_MASK_INVOKEIDLIST,
        SHELLEXECUTEINFOW,
    };
    const CMIC_MASK_UNICODE: u32 = 0x0000_4000;
    const CMIC_MASK_ASYNCOK: u32 = 0x0010_0000;
    const GMEM_SHARE: GLOBAL_ALLOC_FLAGS = GLOBAL_ALLOC_FLAGS(0x2000);
    use windows::Win32::UI::WindowsAndMessaging::{
        CreatePopupMenu, CreateWindowExW, DefWindowProcW, DestroyMenu, DestroyWindow,
        DispatchMessageW, EnumWindows, GetWindowThreadProcessId, IsWindowVisible,
        MsgWaitForMultipleObjects, PeekMessageW, PostMessageW, RegisterClassW,
        SetForegroundWindow, ShowWindow, TrackPopupMenuEx, TranslateMessage, MSG, PM_REMOVE,
        QS_ALLINPUT, SW_SHOW, SW_SHOWNORMAL, TPM_LEFTALIGN, TPM_RETURNCMD, TPM_RIGHTBUTTON,
        WM_DRAWITEM, WM_INITMENUPOPUP, WM_MEASUREITEM, WM_MENUCHAR, WM_NULL, WNDCLASSW,
        WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_POPUP,
    };

    const CF_HDROP_ID: u32 = 15;
    const DROPEFFECT_COPY: u32 = 1;
    const DROPEFFECT_MOVE: u32 = 2;

    fn write_stdout_and_flush(s: &str) {
        let mut out = std::io::stdout().lock();
        let _ = out.write_all(s.as_bytes());
        let _ = out.flush();
    }

    fn close_raw_stdout() {
        unsafe {
            if let Ok(h) = GetStdHandle(STD_OUTPUT_HANDLE) {
                if !h.is_invalid() && h != INVALID_HANDLE_VALUE && !h.0.is_null() {
                    let _ = windows::Win32::Storage::FileSystem::FlushFileBuffers(h);
                    let _ = CloseHandle(h);
                    let _ = SetStdHandle(STD_OUTPUT_HANDLE, INVALID_HANDLE_VALUE);
                }
            }
        }
    }

    fn open_clipboard_retry() -> bool {
        for _ in 0..12 {
            if unsafe { OpenClipboard(None).is_ok() } {
                return true;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        false
    }

    fn cmd_clip_set(args: &[String]) -> i32 {
        if args.len() < 2 {
            write_stdout_and_flush("{\"ok\":false,\"error\":\"usage\"}\n");
            return 1;
        }
        let effect = if args[0].eq_ignore_ascii_case("cut") {
            DROPEFFECT_MOVE
        } else if args[0].eq_ignore_ascii_case("copy") {
            DROPEFFECT_COPY
        } else {
            write_stdout_and_flush("{\"ok\":false,\"error\":\"invalid_effect\"}\n");
            return 1;
        };

        let mut wide_paths: Vec<Vec<u16>> = Vec::with_capacity(args.len() - 1);
        let mut total_chars = 1usize;
        for p in &args[1..] {
            let w: Vec<u16> = p.encode_utf16().chain(std::iter::once(0)).collect();
            total_chars += w.len();
            wide_paths.push(w);
        }
        let drop_bytes = std::mem::size_of::<DROPFILES>() + total_chars * 2;
        unsafe {
            let Ok(h_drop) = GlobalAlloc(GHND | GMEM_SHARE, drop_bytes) else {
                write_stdout_and_flush("{\"ok\":false,\"error\":\"alloc\"}\n");
                return 1;
            };
            let ptr = GlobalLock(h_drop) as *mut u8;
            if ptr.is_null() {
                let _ = GlobalFree(Some(h_drop));
                write_stdout_and_flush("{\"ok\":false,\"error\":\"lock\"}\n");
                return 1;
            }
            let df = ptr as *mut DROPFILES;
            (*df).pFiles = std::mem::size_of::<DROPFILES>() as u32;
            (*df).fWide = true.into();
            let mut dst = ptr.add(std::mem::size_of::<DROPFILES>()) as *mut u16;
            for w in &wide_paths {
                std::ptr::copy_nonoverlapping(w.as_ptr(), dst, w.len());
                dst = dst.add(w.len());
            }
            *dst = 0;
            let _ = GlobalUnlock(h_drop);

            let Ok(h_eff) = GlobalAlloc(GHND | GMEM_SHARE, 4) else {
                let _ = GlobalFree(Some(h_drop));
                write_stdout_and_flush("{\"ok\":false,\"error\":\"alloc_effect\"}\n");
                return 1;
            };
            let eff_ptr = GlobalLock(h_eff) as *mut u32;
            if eff_ptr.is_null() {
                let _ = GlobalFree(Some(h_drop));
                let _ = GlobalFree(Some(h_eff));
                write_stdout_and_flush("{\"ok\":false,\"error\":\"lock_effect\"}\n");
                return 1;
            }
            *eff_ptr = effect;
            let _ = GlobalUnlock(h_eff);

            let fmt_eff = RegisterClipboardFormatW(w!("Preferred DropEffect"));
            if !open_clipboard_retry() {
                let _ = GlobalFree(Some(h_drop));
                let _ = GlobalFree(Some(h_eff));
                write_stdout_and_flush("{\"ok\":false,\"error\":\"open_clipboard\"}\n");
                return 1;
            }
            let _ = EmptyClipboard();
            let drop_ok = SetClipboardData(CF_HDROP_ID, Some(HANDLE(h_drop.0))).is_ok();
            let mut eff_owned = false;
            if drop_ok && fmt_eff != 0 {
                eff_owned = SetClipboardData(fmt_eff, Some(HANDLE(h_eff.0))).is_ok();
            }
            let _ = CloseClipboard();

            if !drop_ok {
                let _ = GlobalFree(Some(h_drop));
            }
            if !eff_owned {
                let _ = GlobalFree(Some(h_eff));
            }
            if !drop_ok {
                write_stdout_and_flush("{\"ok\":false,\"error\":\"set_clipboard\"}\n");
                return 1;
            }
        }
        write_stdout_and_flush("{\"ok\":true}\n");
        0
    }

    fn cmd_clip_get() -> i32 {
        unsafe {
            if IsClipboardFormatAvailable(CF_HDROP_ID).is_err() || !open_clipboard_retry() {
                write_stdout_and_flush("{\"effect\":\"none\",\"paths\":[]}\n");
                return 0;
            }
            let mut effect = "copy";
            let fmt_eff = RegisterClipboardFormatW(w!("Preferred DropEffect"));
            if fmt_eff != 0 && IsClipboardFormatAvailable(fmt_eff).is_ok() {
                if let Ok(h_eff) = GetClipboardData(fmt_eff) {
                    let g = windows::Win32::Foundation::HGLOBAL(h_eff.0);
                    let p = GlobalLock(g) as *const u32;
                    if !p.is_null() {
                        let val = *p;
                        if (val & DROPEFFECT_MOVE) != 0 && (val & DROPEFFECT_COPY) == 0 {
                            effect = "cut";
                        }
                        let _ = GlobalUnlock(g);
                    }
                }
            }
            let mut paths = Vec::new();
            if let Ok(h_drop) = GetClipboardData(CF_HDROP_ID) {
                let drop = HDROP(h_drop.0);
                let count = DragQueryFileW(drop, u32::MAX, None);
                for i in 0..count {
                    let len = DragQueryFileW(drop, i, None);
                    if len == 0 {
                        continue;
                    }
                    let mut buf = vec![0u16; (len + 1) as usize];
                    let got = DragQueryFileW(drop, i, Some(&mut buf));
                    if got > 0 {
                        paths.push(String::from_utf16_lossy(&buf[..got as usize]));
                    }
                }
            }
            let _ = CloseClipboard();
            if paths.is_empty() {
                write_stdout_and_flush("{\"effect\":\"none\",\"paths\":[]}\n");
            } else {
                let json = serde_json::json!({ "effect": effect, "paths": paths });
                write_stdout_and_flush(&format!("{json}\n"));
            }
            0
        }
    }

    fn cmd_clip_clear() -> i32 {
        unsafe {
            if IsClipboardFormatAvailable(CF_HDROP_ID).is_ok() && open_clipboard_retry() {
                let _ = EmptyClipboard();
                let _ = CloseClipboard();
            }
        }
        write_stdout_and_flush("{\"ok\":true}\n");
        0
    }

    fn has_visible_owned_window(skip_hwnd: HWND) -> bool {
        struct State {
            pid: u32,
            skip: usize,
            found: bool,
        }
        unsafe extern "system" fn cb(hwnd: HWND, lparam: LPARAM) -> windows::core::BOOL {
            let st = &mut *(lparam.0 as *mut State);
            if hwnd.0 as usize == st.skip || !IsWindowVisible(hwnd).as_bool() {
                return true.into();
            }
            let mut wpid = 0u32;
            GetWindowThreadProcessId(hwnd, Some(&mut wpid));
            if wpid == st.pid {
                st.found = true;
                return false.into();
            }
            true.into()
        }
        let mut st = State {
            pid: unsafe { GetCurrentProcessId() },
            skip: skip_hwnd.0 as usize,
            found: false,
        };
        unsafe {
            let _ = EnumWindows(Some(cb), LPARAM(&mut st as *mut State as isize));
        }
        st.found
    }

    fn wait_for_modeless_dialogs(skip_hwnd: HWND, appear_timeout_ms: u32) {
        let start = unsafe { GetTickCount() };
        let mut saw_window = false;
        loop {
            let mut msg = MSG::default();
            while unsafe { PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() } {
                unsafe {
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            }
            let visible = has_visible_owned_window(skip_hwnd);
            if visible {
                saw_window = true;
            } else if saw_window || unsafe { GetTickCount().wrapping_sub(start) } >= appear_timeout_ms {
                break;
            }
            unsafe {
                let _ = MsgWaitForMultipleObjects(None, false, 40, QS_ALLINPUT);
            }
        }
    }

    fn cmd_properties(target_path: &str) -> i32 {
        unsafe {
            let ole_ok = OleInitialize(None).is_ok();
            let wide: Vec<u16> = target_path.encode_utf16().chain(std::iter::once(0)).collect();
            let mut sei = SHELLEXECUTEINFOW {
                cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
                fMask: SEE_MASK_INVOKEIDLIST,
                lpVerb: w!("properties"),
                lpFile: PCWSTR(wide.as_ptr()),
                nShow: SW_SHOW.0,
                ..Default::default()
            };
            let ok = ShellExecuteExW(&mut sei).is_ok();
            if !ok {
                if ole_ok {
                    OleUninitialize();
                }
                write_stdout_and_flush("{\"ok\":false,\"error\":\"shellexec\"}\n");
                return 1;
            }
            write_stdout_and_flush("{\"ok\":true}\n");
            close_raw_stdout();
            wait_for_modeless_dialogs(HWND::default(), 2000);
            if ole_ok {
                OleUninitialize();
            }
            0
        }
    }

    thread_local! {
        static CTX_CM2: std::cell::RefCell<Option<IContextMenu2>> = const { std::cell::RefCell::new(None) };
        static CTX_CM3: std::cell::RefCell<Option<IContextMenu3>> = const { std::cell::RefCell::new(None) };
    }

    unsafe extern "system" fn ctx_wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        let handled = CTX_CM3.with(|c3| {
            if let Some(cm3) = c3.borrow().as_ref() {
                if matches!(msg, WM_INITMENUPOPUP | WM_DRAWITEM | WM_MEASUREITEM | WM_MENUCHAR) {
                    let mut res = LRESULT(0);
                    if cm3.HandleMenuMsg2(msg, wparam, lparam, Some(&mut res)).is_ok() {
                        return Some(res);
                    }
                }
            }
            None
        });
        if let Some(r) = handled {
            return r;
        }
        let handled2 = CTX_CM2.with(|c2| {
            if let Some(cm2) = c2.borrow().as_ref() {
                if matches!(msg, WM_INITMENUPOPUP | WM_DRAWITEM | WM_MEASUREITEM)
                    && cm2.HandleMenuMsg(msg, wparam, lparam).is_ok()
                {
                    return Some(LRESULT(0));
                }
            }
            None
        });
        if let Some(r) = handled2 {
            return r;
        }
        DefWindowProcW(hwnd, msg, wparam, lparam)
    }

    fn cmd_context_menu(is_bg: bool, x: i32, y: i32, target_path: &str) -> i32 {
        unsafe {
            let ole_ok = OleInitialize(None).is_ok();
            let hinst = GetModuleHandleW(None).unwrap_or_default();
            let cls_name = w!("SaShellCtxWnd");
            let wc = WNDCLASSW {
                lpfnWndProc: Some(ctx_wnd_proc),
                hInstance: hinst.into(),
                lpszClassName: cls_name,
                ..Default::default()
            };
            let _ = RegisterClassW(&wc);
            let Ok(owner_hwnd) = CreateWindowExW(
                WS_EX_TOOLWINDOW | WS_EX_TOPMOST,
                cls_name,
                w!(""),
                WS_POPUP,
                x,
                y,
                0,
                0,
                None,
                None,
                Some(hinst.into()),
                None,
            ) else {
                if ole_ok {
                    OleUninitialize();
                }
                write_stdout_and_flush("{\"ok\":false,\"invoked\":false,\"error\":\"window\"}\n");
                return 1;
            };

            let wide: Vec<u16> = target_path.encode_utf16().chain(std::iter::once(0)).collect();
            let mut pidl = std::ptr::null_mut();
            let cm: Option<IContextMenu> = if is_bg {
                if SHParseDisplayName(PCWSTR(wide.as_ptr()), None, &mut pidl, 0, None).is_ok()
                    && !pidl.is_null()
                {
                    let res = SHGetDesktopFolder().ok().and_then(|desktop| {
                        let folder: Option<IShellFolder> = if (*pidl).mkid.cb == 0 {
                            Some(desktop)
                        } else {
                            desktop.BindToObject(pidl, None).ok()
                        };
                        folder.and_then(|f| f.CreateViewObject::<IContextMenu>(owner_hwnd).ok())
                    });
                    CoTaskMemFree(Some(pidl as *const c_void));
                    res
                } else {
                    None
                }
            } else if SHParseDisplayName(PCWSTR(wide.as_ptr()), None, &mut pidl, 0, None).is_ok()
                && !pidl.is_null()
            {
                let mut child = std::ptr::null_mut();
                let res = SHBindToParent::<IShellFolder>(pidl, Some(&mut child))
                    .ok()
                    .and_then(|folder| {
                        if child.is_null() {
                            return None;
                        }
                        let items = [child as *const _];
                        folder
                            .GetUIObjectOf::<IContextMenu>(owner_hwnd, &items, None)
                            .ok()
                    });
                CoTaskMemFree(Some(pidl as *const c_void));
                res
            } else {
                None
            };

            let Some(cm) = cm else {
                let _ = DestroyWindow(owner_hwnd);
                if ole_ok {
                    OleUninitialize();
                }
                write_stdout_and_flush("{\"ok\":false,\"invoked\":false,\"error\":\"icontextmenu\"}\n");
                return 1;
            };

            CTX_CM2.with(|c| *c.borrow_mut() = cm.cast::<IContextMenu2>().ok());
            CTX_CM3.with(|c| *c.borrow_mut() = cm.cast::<IContextMenu3>().ok());

            let mut invoked = false;
            if let Ok(hmenu) = CreatePopupMenu() {
                if cm.QueryContextMenu(hmenu, 0, 1, 0x7FFF, CMF_NORMAL | CMF_EXPLORE).is_ok() {
                    let _ = ShowWindow(owner_hwnd, SW_SHOW);
                    let _ = SetForegroundWindow(owner_hwnd);
                    let cmd = TrackPopupMenuEx(
                        hmenu,
                        (TPM_RETURNCMD | TPM_RIGHTBUTTON | TPM_LEFTALIGN).0,
                        x,
                        y,
                        owner_hwnd,
                        None,
                    );
                    let _ = PostMessageW(Some(owner_hwnd), WM_NULL, WPARAM(0), LPARAM(0));
                    if cmd.0 > 0 {
                        let verb_id = (cmd.0 - 1) as usize;
                        let ici = CMINVOKECOMMANDINFOEX {
                            cbSize: std::mem::size_of::<CMINVOKECOMMANDINFOEX>() as u32,
                            fMask: CMIC_MASK_UNICODE | CMIC_MASK_PTINVOKE | CMIC_MASK_ASYNCOK,
                            hwnd: owner_hwnd,
                            lpVerb: PCSTR(verb_id as *const u8),
                            lpVerbW: PCWSTR(verb_id as *const u16),
                            nShow: SW_SHOWNORMAL.0,
                            ptInvoke: POINT { x, y },
                            ..Default::default()
                        };
                        if cm.InvokeCommand(&ici as *const CMINVOKECOMMANDINFOEX as *const _).is_ok() {
                            invoked = true;
                        }
                    }
                }
                let _ = DestroyMenu(hmenu);
            }

            CTX_CM3.with(|c| *c.borrow_mut() = None);
            CTX_CM2.with(|c| *c.borrow_mut() = None);
            drop(cm);

            write_stdout_and_flush(if invoked {
                "{\"ok\":true,\"invoked\":true}\n"
            } else {
                "{\"ok\":true,\"invoked\":false}\n"
            });
            close_raw_stdout();

            if invoked {
                wait_for_modeless_dialogs(owner_hwnd, 800);
            }
            let _ = DestroyWindow(owner_hwnd);
            if ole_ok {
                OleUninitialize();
            }
            0
        }
    }

    pub fn run_shell_context_cli(args: &[String]) -> i32 {
        if args.is_empty() {
            write_stdout_and_flush("{\"ok\":false,\"error\":\"missing_command\"}\n");
            return 1;
        }
        let cmd = args[0].to_ascii_lowercase();
        match cmd.as_str() {
            "clip-set" => cmd_clip_set(&args[1..]),
            "clip-get" => cmd_clip_get(),
            "clip-clear" => cmd_clip_clear(),
            "properties" if args.len() >= 2 => cmd_properties(&args[1]),
            "menu" if args.len() >= 4 => {
                let x = args[1].parse::<i32>().unwrap_or(0);
                let y = args[2].parse::<i32>().unwrap_or(0);
                cmd_context_menu(false, x, y, &args[3])
            }
            "bgmenu" if args.len() >= 4 => {
                let x = args[1].parse::<i32>().unwrap_or(0);
                let y = args[2].parse::<i32>().unwrap_or(0);
                cmd_context_menu(true, x, y, &args[3])
            }
            _ => {
                write_stdout_and_flush("{\"ok\":false,\"error\":\"unknown_command\"}\n");
                1
            }
        }
    }
}

#[cfg(windows)]
pub use imp::run_shell_context_cli;

#[cfg(not(windows))]
pub fn run_shell_context_cli(_args: &[String]) -> i32 {
    println!("{{\"ok\":false,\"error\":\"unsupported_platform\"}}");
    1
}
