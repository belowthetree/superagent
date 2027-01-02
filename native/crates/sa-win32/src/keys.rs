#[cfg(not(windows))]
use sa_core::KeyHookConfig;
use serde_json::Value;
#[cfg(not(windows))]
use std::sync::Arc;

pub trait WinEventCallbacks: Send + Sync + 'static {
    fn on_hook_event(&self, event: Value);
    fn on_foreground_changed(&self, hwnd: String);
}

#[cfg(windows)]
mod imp {
    use super::WinEventCallbacks;
    use sa_core::{
        modifier_bit_for_vk, KeyHookConfig, KeyInput, KeyMachine, OsModSnapshot, MOD_BIT_LALT,
        MOD_BIT_LCTRL, MOD_BIT_LSHIFT, MOD_BIT_LWIN, MOD_BIT_RALT, MOD_BIT_RCTRL, MOD_BIT_RSHIFT,
        MOD_BIT_RWIN,
    };
    use serde_json::json;
    use std::cell::{Cell, RefCell};
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicBool, AtomicU16, AtomicU32, AtomicU64, AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};
    use std::thread::{self, JoinHandle};
    use windows::core::{w, BSTR};
    use windows::Win32::Foundation::{CloseHandle, HANDLE, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
    use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
    use windows::Win32::Security::{
        GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY,
    };
    use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED};
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::System::SystemInformation::{GetTickCount, GetTickCount64};
    use windows::Win32::System::Threading::{
        CreateEventW, GetCurrentThread, GetCurrentThreadId, OpenProcess, OpenProcessToken,
        SetEvent, SetThreadPriority, WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION,
        THREAD_PRIORITY_HIGHEST,
    };
    use windows::Win32::UI::Accessibility::{
        CUIAutomation, IUIAutomation, IUIAutomationElement, IUIAutomationInvokePattern,
        IUIAutomationTreeWalker, SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK,
        UIA_InvokePatternId,
    };
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        GetAsyncKeyState, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP,
        VIRTUAL_KEY, VK_CONTROL, VK_LBUTTON, VK_LMENU, VK_LWIN, VK_MENU, VK_NONAME, VK_RBUTTON,
        VK_RCONTROL, VK_RMENU, VK_RSHIFT, VK_RWIN, VK_SHIFT, VK_LCONTROL, VK_LSHIFT,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        AllowSetForegroundWindow, CallNextHookEx, DispatchMessageW, FindWindowExW, FindWindowW,
        GetAncestor, GetClassNameW, GetCursorPos, GetForegroundWindow, GetMessageW,
        GetWindowLongPtrW, GetWindowRect, GetWindowThreadProcessId, IsWindow, IsWindowVisible,
        PeekMessageW, PostMessageW, PostThreadMessageW, SendNotifyMessageW, SetForegroundWindow,
        SetWindowsHookExW, ShowWindowAsync, TranslateMessage, UnhookWindowsHookEx, ASFW_ANY,
        EVENT_OBJECT_DESTROY, EVENT_OBJECT_HIDE, EVENT_OBJECT_LOCATIONCHANGE, EVENT_OBJECT_SHOW,
        EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_MINIMIZEEND, EVENT_SYSTEM_MINIMIZESTART,
        EVENT_SYSTEM_MOVESIZEEND, EVENT_SYSTEM_MOVESIZESTART, GA_ROOT, GWL_EXSTYLE, GWL_STYLE,
        HHOOK, KBDLLHOOKSTRUCT, LLKHF_ALTDOWN, LLKHF_INJECTED, MSG, MSLLHOOKSTRUCT, OBJID_WINDOW,
        PM_NOREMOVE, SW_HIDE, WH_KEYBOARD_LL, WH_MOUSE_LL, WINEVENT_OUTOFCONTEXT,
        WINEVENT_SKIPOWNPROCESS, WM_KEYDOWN, WM_KEYUP, WM_LBUTTONDOWN, WM_MBUTTONDOWN, WM_QUIT,
        WM_RBUTTONDOWN, WM_SYSCOMMAND, WM_SYSKEYDOWN, WM_SYSKEYUP, WM_USER, WS_CHILD,
        WS_EX_APPWINDOW, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
    };

    const BM_CLICK: u32 = 0x00F5;
    const SC_TASKLIST_CMD: usize = 0xF130;
    const VK_VOLUME_MUTE_CODE: u32 = 0xAD;
    const VK_VOLUME_DOWN_CODE: u32 = 0xAE;
    const VK_VOLUME_UP_CODE: u32 = 0xAF;
    const CHILDID_SELF: i32 = 0;
    const MAX_OVERLAY_KEEP: usize = 8;

    fn pack_config(cfg: KeyHookConfig) -> u16 {
        (if cfg.alt_tab_enabled { 1 << 0 } else { 0 })
            | (if cfg.win_d_enabled { 1 << 1 } else { 0 })
            | (if cfg.win_e_enabled { 1 << 2 } else { 0 })
            | (if cfg.win_s_enabled { 1 << 3 } else { 0 })
            | (if cfg.win_w_enabled { 1 << 4 } else { 0 })
            | (if cfg.win_tap_enabled { 1 << 5 } else { 0 })
            | (if cfg.tiling_win_enabled { 1 << 6 } else { 0 })
            | (if cfg.win_arrow_enabled { 1 << 7 } else { 0 })
            | (if cfg.win_q_enabled { 1 << 8 } else { 0 })
            | (if cfg.start_menu_takeover { 1 << 9 } else { 0 })
            | (if cfg.win_arrow_horizontal_only { 1 << 10 } else { 0 })
    }

    fn unpack_config(bits: u16) -> KeyHookConfig {
        KeyHookConfig {
            alt_tab_enabled: (bits & (1 << 0)) != 0,
            win_d_enabled: (bits & (1 << 1)) != 0,
            win_e_enabled: (bits & (1 << 2)) != 0,
            win_s_enabled: (bits & (1 << 3)) != 0,
            win_w_enabled: (bits & (1 << 4)) != 0,
            win_tap_enabled: (bits & (1 << 5)) != 0,
            tiling_win_enabled: (bits & (1 << 6)) != 0,
            win_arrow_enabled: (bits & (1 << 7)) != 0,
            win_q_enabled: (bits & (1 << 8)) != 0,
            start_menu_takeover: (bits & (1 << 9)) != 0,
            win_arrow_horizontal_only: (bits & (1 << 10)) != 0,
        }
    }

    struct AtomicOverlaySnap {
        overlay: AtomicUsize,
        keep_count: AtomicUsize,
        keep: [AtomicUsize; MAX_OVERLAY_KEEP],
    }

    impl AtomicOverlaySnap {
        fn new() -> Self {
            Self {
                overlay: AtomicUsize::new(0),
                keep_count: AtomicUsize::new(0),
                keep: std::array::from_fn(|_| AtomicUsize::new(0)),
            }
        }
    }

    struct OverlaySnapCopy {
        overlay: usize,
        keep_count: usize,
        keep: [usize; MAX_OVERLAY_KEEP],
    }

    struct HookShared {
        callbacks: Arc<dyn WinEventCallbacks>,
        osd: Arc<crate::indicator::OsdIndicatorController>,
        start_menu_takeover: AtomicBool,
        last_start_menu_tick: AtomicU64,
        electron_pid: u32,
        config_bits: AtomicU16,
        config_gen: AtomicU64,
        reset_gen: AtomicU64,
        deaf_clear_gen: AtomicU64,
        overlay_armed: AtomicBool,
        overlay_seq: AtomicU32,
        overlay_snap: AtomicOverlaySnap,
        tray_overflow_busy: AtomicBool,
        last_overflow_hide_tick: AtomicU32,
        input_thread_id: AtomicU32,
        winevent_thread_id: AtomicU32,
        input_init_ok: AtomicBool,
        stopping: AtomicBool,
        event_tx: std::sync::mpsc::SyncSender<serde_json::Value>,
    }

    struct InputThreadState {
        shared: Arc<HookShared>,
        machine: KeyMachine,
        last_config_gen: u64,
        last_reset_gen: u64,
        last_deaf_clear_gen: u64,
    }

    thread_local! {
        static KB_HOOK: Cell<isize> = const { Cell::new(0) };
        static MOUSE_HOOK: Cell<isize> = const { Cell::new(0) };
        static INPUT_SHARED: RefCell<Option<Arc<HookShared>>> = const { RefCell::new(None) };
        static INPUT_STATE: RefCell<Option<InputThreadState>> = const { RefCell::new(None) };
        static WINEVENT_SHARED: RefCell<Option<Arc<HookShared>>> = const { RefCell::new(None) };
        static WINEVENT_DRAG_HOOK: Cell<isize> = const { Cell::new(0) };
        static WINEVENT_DRAGGING_HWND: Cell<usize> = const { Cell::new(0) };
        static WINEVENT_LAST_DRAG_EMIT: Cell<u64> = const { Cell::new(0) };
    }

    fn key_down(vk: i32) -> bool {
        unsafe { (GetAsyncKeyState(vk) as u16 & 0x8000) != 0 }
    }

    fn read_os_modifier_mask() -> u8 {
        let mut mask = 0u8;
        if key_down(VK_LCONTROL.0 as i32) { mask |= MOD_BIT_LCTRL; }
        if key_down(VK_RCONTROL.0 as i32) { mask |= MOD_BIT_RCTRL; }
        if key_down(VK_LSHIFT.0 as i32) { mask |= MOD_BIT_LSHIFT; }
        if key_down(VK_RSHIFT.0 as i32) { mask |= MOD_BIT_RSHIFT; }
        if key_down(VK_LMENU.0 as i32) { mask |= MOD_BIT_LALT; }
        if key_down(VK_RMENU.0 as i32) { mask |= MOD_BIT_RALT; }
        if key_down(VK_LWIN.0 as i32) { mask |= MOD_BIT_LWIN; }
        if key_down(VK_RWIN.0 as i32) { mask |= MOD_BIT_RWIN; }
        mask
    }

    fn send_suppress_modifier_tap() -> bool {
        let inputs = [
            INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: VIRTUAL_KEY(VK_NONAME.0),
                        wScan: 0,
                        dwFlags: Default::default(),
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            },
            INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: VIRTUAL_KEY(VK_NONAME.0),
                        wScan: 0,
                        dwFlags: KEYEVENTF_KEYUP,
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            },
        ];
        let sent = unsafe { SendInput(&inputs, std::mem::size_of::<INPUT>() as i32) };
        sent == inputs.len() as u32
    }

    fn is_foreground_elevated() -> bool {
        unsafe {
            let fg = GetForegroundWindow();
            if fg.0.is_null() {
                return false;
            }
            let mut pid = 0u32;
            GetWindowThreadProcessId(fg, Some(&mut pid));
            if pid == 0 {
                return false;
            }
            let Ok(proc_h) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
                // Access denied generally indicates elevated / protected foreground process (UIPI).
                return true;
            };
            let mut token = HANDLE::default();
            let tok_ok = OpenProcessToken(proc_h, TOKEN_QUERY, &mut token).is_ok();
            let _ = CloseHandle(proc_h);
            if !tok_ok {
                return true;
            }
            let mut elev = TOKEN_ELEVATION::default();
            let mut out_len = 0u32;
            let info_ok = GetTokenInformation(
                token,
                TokenElevation,
                Some(&mut elev as *mut TOKEN_ELEVATION as *mut c_void),
                std::mem::size_of::<TOKEN_ELEVATION>() as u32,
                &mut out_len,
            )
            .is_ok();
            let _ = CloseHandle(token);
            info_ok && elev.TokenIsElevated != 0
        }
    }

    fn try_emit(shared: &HookShared, ev: serde_json::Value) {
        let _ = shared.event_tx.try_send(ev);
    }

    fn handle_key_event_with<M, D, S, E>(
        input: KeyInput,
        read_os_mods: M,
        read_mouse_down: D,
        suppress_tap: S,
        is_elevated: E,
    ) -> bool
    where
        M: FnOnce() -> OsModSnapshot,
        D: FnOnce() -> bool,
        S: FnOnce() -> bool,
        E: FnOnce() -> bool,
    {
        if input.injected {
            return false;
        }

        let outcome = INPUT_STATE.with(|cell| {
            let Ok(mut borrow) = cell.try_borrow_mut() else {
                return None;
            };
            let st = borrow.as_mut()?;

            let gen = st.shared.config_gen.load(Ordering::Acquire);
            if gen != st.last_config_gen {
                st.last_config_gen = gen;
                let cfg = unpack_config(st.shared.config_bits.load(Ordering::Relaxed));
                st.machine.set_config(cfg);
            }
            let rgen = st.shared.reset_gen.load(Ordering::Acquire);
            if rgen != st.last_reset_gen {
                st.last_reset_gen = rgen;
                st.machine.reset_alt_tab_session();
            }
            let dgen = st.shared.deaf_clear_gen.load(Ordering::Acquire);
            if dgen != st.last_deaf_clear_gen {
                st.last_deaf_clear_gen = dgen;
                st.machine.clear_deaf_mode();
            }

            if input.is_down
                && matches!(
                    input.vk_code,
                    VK_VOLUME_MUTE_CODE | VK_VOLUME_DOWN_CODE | VK_VOLUME_UP_CODE
                )
            {
                st.shared.osd.note_media_key_or_change();
            }

            // Zero-syscall fast path for plain typing.
            let os_mods = if modifier_bit_for_vk(input.vk_code) == 0
                && st.machine.can_fast_pass(input.vk_code, input.alt_down_flag)
            {
                None
            } else {
                Some(read_os_mods())
            };

            let mouse_down = if input.is_up
                && (input.vk_code == VK_LWIN.0 as u32 || input.vk_code == VK_RWIN.0 as u32)
            {
                read_mouse_down()
            } else {
                false
            };

            let d = st.machine.process_key(
                KeyInput {
                    mouse_button_down: mouse_down,
                    ..input
                },
                os_mods,
            );
            let emit_ev = d.event.map(|ev| ev.to_json_value());
            Some((d, Arc::clone(&st.shared), emit_ev))
        });

        let Some((decision, shared, emit_ev)) = outcome else {
            return false;
        };

        // No RefCell borrow is held here; SendInput(VK_NONAME) re-entrancy cannot panic.
        if decision.suppress_modifier_tap && !suppress_tap() && !is_elevated() {
            INPUT_STATE.with(|cell| {
                if let Ok(mut borrow) = cell.try_borrow_mut() {
                    if let Some(st) = borrow.as_mut() {
                        st.machine.mark_send_input_blocked();
                    }
                }
            });
        }
        if let Some(ev) = emit_ev {
            try_emit(&shared, ev);
        }
        decision.swallow
    }

    fn read_mouse_hook_shared() -> Option<Arc<HookShared>> {
        INPUT_SHARED.with(|c| c.try_borrow().ok().and_then(|b| b.as_ref().cloned()))
    }

    unsafe extern "system" fn low_level_keyboard_proc(
        ncode: i32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        let next_hook = HHOOK(KB_HOOK.with(|c| c.get()) as *mut c_void);
        if ncode >= 0 {
            let kb = &*(lparam.0 as *const KBDLLHOOKSTRUCT);
            // Zero-borrow fast path for injected keys (including SendInput(VK_NONAME) re-entrancy).
            if (kb.flags.0 & LLKHF_INJECTED.0) != 0 {
                return CallNextHookEx(Some(next_hook), ncode, wparam, lparam);
            }
            let msg = wparam.0 as u32;
            let alt_flag = (kb.flags.0 & LLKHF_ALTDOWN.0) != 0;
            let swallow = handle_key_event_with(
                KeyInput {
                    vk_code: kb.vkCode,
                    is_down: msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN,
                    is_up: msg == WM_KEYUP || msg == WM_SYSKEYUP,
                    alt_down_flag: alt_flag,
                    injected: false,
                    mouse_button_down: false,
                },
                || OsModSnapshot {
                    ctrl_down: key_down(VK_CONTROL.0 as i32),
                    shift_down: key_down(VK_SHIFT.0 as i32),
                    alt_down: alt_flag || key_down(VK_MENU.0 as i32),
                    win_down: key_down(VK_LWIN.0 as i32) || key_down(VK_RWIN.0 as i32),
                },
                || key_down(VK_LBUTTON.0 as i32) || key_down(VK_RBUTTON.0 as i32),
                send_suppress_modifier_tap,
                is_foreground_elevated,
            );
            if swallow {
                return LRESULT(1);
            }
        }
        CallNextHookEx(Some(next_hook), ncode, wparam, lparam)
    }

    unsafe extern "system" fn low_level_mouse_proc(
        ncode: i32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        let next_hook = HHOOK(MOUSE_HOOK.with(|c| c.get()) as *mut c_void);
        let msg = wparam.0 as u32;
        if ncode >= 0 && (msg == WM_LBUTTONDOWN || msg == WM_RBUTTONDOWN || msg == WM_MBUTTONDOWN) {
            if let Some(shared) = read_mouse_hook_shared() {
                if shared.overlay_armed.load(Ordering::Acquire) {
                    // Race-free atomic SeqLock read (no UnsafeCell data race UB).
                    let mut snap = None;
                    for _ in 0..8 {
                        let s1 = shared.overlay_seq.load(Ordering::Acquire);
                        if (s1 & 1) != 0 {
                            std::hint::spin_loop();
                            continue;
                        }
                        let overlay = shared.overlay_snap.overlay.load(Ordering::Relaxed);
                        let keep_count = shared
                            .overlay_snap
                            .keep_count
                            .load(Ordering::Relaxed)
                            .min(MAX_OVERLAY_KEEP);
                        let mut keep = [0usize; MAX_OVERLAY_KEEP];
                        for (slot, dst) in shared
                            .overlay_snap
                            .keep
                            .iter()
                            .zip(keep.iter_mut())
                            .take(keep_count)
                        {
                            *dst = slot.load(Ordering::Relaxed);
                        }
                        std::sync::atomic::fence(Ordering::Acquire);
                        let s2 = shared.overlay_seq.load(Ordering::Acquire);
                        if s1 == s2 && (s1 & 1) == 0 {
                            snap = Some(OverlaySnapCopy {
                                overlay,
                                keep_count,
                                keep,
                            });
                            break;
                        }
                    }
                    if let Some(snap) = snap {
                        if snap.overlay != 0 {
                            let ms = &*(lparam.0 as *const MSLLHOOKSTRUCT);
                            let mut inside = false;
                            let mut rc = RECT::default();
                            if GetWindowRect(HWND(snap.overlay as *mut c_void), &mut rc).is_ok()
                                && pt_in_rect(rc, ms.pt)
                            {
                                inside = true;
                            }
                            for &h in snap.keep.iter().take(snap.keep_count) {
                                if inside {
                                    break;
                                }
                                if h != 0
                                    && GetWindowRect(HWND(h as *mut c_void), &mut rc).is_ok()
                                    && pt_in_rect(rc, ms.pt)
                                {
                                    inside = true;
                                }
                            }
                            if !inside {
                                try_emit(&shared, json!({ "type": "outside-click" }));
                            }
                        }
                    }
                }
            }
        }
        CallNextHookEx(Some(next_hook), ncode, wparam, lparam)
    }

    #[inline]
    fn pt_in_rect(rc: RECT, pt: POINT) -> bool {
        pt.x >= rc.left && pt.x < rc.right && pt.y >= rc.top && pt.y < rc.bottom
    }

    fn get_window_class(hwnd: HWND) -> String {
        let mut buf = [0u16; 64];
        let len = unsafe { GetClassNameW(hwnd, &mut buf) };
        if len <= 0 {
            return String::new();
        }
        String::from_utf16_lossy(&buf[..len as usize])
    }

    fn is_ignorable_popup_window(hwnd: HWND) -> bool {
        unsafe {
            let style = GetWindowLongPtrW(hwnd, GWL_STYLE) as u32;
            if (style & WS_CHILD.0) != 0 {
                return true;
            }
            let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
            if (ex & (WS_EX_TOOLWINDOW.0 | WS_EX_NOACTIVATE.0)) != 0
                && (ex & WS_EX_APPWINDOW.0) == 0
            {
                return true;
            }
            let cls = get_window_class(hwnd);
            matches!(
                cls.as_str(),
                "#32768"
                    | "tooltips_class32"
                    | "IME"
                    | "MSCTFIME UI"
                    | "SysShadow"
                    | "NarratorHelperWindow"
                    | "TopLevelWindowForOverflowXamlIsland"
                    | "NotifyIconOverflowWindow"
                    | "XamlExplorerHostIslandWindow"
            )
        }
    }

    unsafe extern "system" fn win_event_proc(
        _hook: HWINEVENTHOOK,
        event: u32,
        hwnd: HWND,
        id_object: i32,
        id_child: i32,
        _event_thread: u32,
        _event_time: u32,
    ) {
        if hwnd.0.is_null() {
            return;
        }
        let Some(shared) =
            WINEVENT_SHARED.with(|c| c.try_borrow().ok().and_then(|b| b.as_ref().cloned()))
        else {
            return;
        };
        let h_raw = hwnd.0 as usize as u64;
        if event == EVENT_SYSTEM_FOREGROUND {
            shared.deaf_clear_gen.fetch_add(1, Ordering::Release);
            try_intercept_start_menu(&shared, hwnd);
            try_emit(
                &shared,
                json!({ "type": "win-foreground", "hwnd": h_raw.to_string() }),
            );
            return;
        }
        if event == EVENT_SYSTEM_MOVESIZESTART {
            let prev_drag = WINEVENT_DRAG_HOOK.with(|c| c.replace(0));
            if prev_drag != 0 {
                let _ = UnhookWinEvent(HWINEVENTHOOK(prev_drag as *mut c_void));
            }
            WINEVENT_DRAGGING_HWND.with(|c| c.set(h_raw as usize));
            WINEVENT_LAST_DRAG_EMIT.with(|c| c.set(0));
            let mut drag_pid = 0u32;
            let drag_tid = GetWindowThreadProcessId(hwnd, Some(&mut drag_pid));
            if drag_pid != 0 && drag_tid != 0 {
                let hook = SetWinEventHook(
                    EVENT_OBJECT_LOCATIONCHANGE,
                    EVENT_OBJECT_LOCATIONCHANGE,
                    None,
                    Some(win_event_proc),
                    drag_pid,
                    drag_tid,
                    WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS,
                );
                WINEVENT_DRAG_HOOK.with(|c| c.set(hook.0 as isize));
            }
            try_emit(
                &shared,
                json!({ "type": "win-drag-start", "hwnd": h_raw.to_string() }),
            );
            return;
        }
        if event == EVENT_SYSTEM_MOVESIZEEND {
            let prev_drag = WINEVENT_DRAG_HOOK.with(|c| c.replace(0));
            if prev_drag != 0 {
                let _ = UnhookWinEvent(HWINEVENTHOOK(prev_drag as *mut c_void));
            }
            let mut pt = POINT::default();
            let _ = GetCursorPos(&mut pt);
            let shift = key_down(VK_SHIFT.0 as i32);
            WINEVENT_DRAGGING_HWND.with(|c| c.set(0));
            try_emit(
                &shared,
                json!({
                    "type": "win-drag-end",
                    "hwnd": h_raw.to_string(),
                    "x": pt.x,
                    "y": pt.y,
                    "shift": shift
                }),
            );
            return;
        }
        if event == EVENT_SYSTEM_MINIMIZESTART || event == EVENT_SYSTEM_MINIMIZEEND {
            let mut pid = 0u32;
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
            if shared.electron_pid != 0 && pid == shared.electron_pid {
                return;
            }
            let kind = if event == EVENT_SYSTEM_MINIMIZESTART {
                "win-minimize"
            } else {
                "win-restore"
            };
            try_emit(&shared, json!({ "type": kind, "hwnd": h_raw.to_string() }));
            return;
        }

        if id_object != OBJID_WINDOW.0 || id_child != CHILDID_SELF {
            return;
        }

        if event == EVENT_OBJECT_LOCATIONCHANGE {
            let dragging_hwnd = WINEVENT_DRAGGING_HWND.with(|c| c.get());
            if dragging_hwnd != 0 && h_raw as usize == dragging_hwnd {
                let now = GetTickCount64();
                let last_emit = WINEVENT_LAST_DRAG_EMIT.with(|c| c.get());
                if now.saturating_sub(last_emit) >= 35 {
                    WINEVENT_LAST_DRAG_EMIT.with(|c| c.set(now));
                    let mut pt = POINT::default();
                    let _ = GetCursorPos(&mut pt);
                    let shift = key_down(VK_SHIFT.0 as i32);
                    try_emit(
                        &shared,
                        json!({
                            "type": "win-drag-move",
                            "hwnd": h_raw.to_string(),
                            "x": pt.x,
                            "y": pt.y,
                            "shift": shift
                        }),
                    );
                }
            }
            return;
        }

        if event == EVENT_OBJECT_DESTROY {
            let dragging_hwnd = WINEVENT_DRAGGING_HWND.with(|c| c.get());
            if dragging_hwnd != 0 && h_raw as usize == dragging_hwnd {
                let prev_drag = WINEVENT_DRAG_HOOK.with(|c| c.replace(0));
                if prev_drag != 0 {
                    let _ = UnhookWinEvent(HWINEVENTHOOK(prev_drag as *mut c_void));
                }
                WINEVENT_DRAGGING_HWND.with(|c| c.set(0));
            }
            let mut pid = 0u32;
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
            if shared.electron_pid != 0 && pid == shared.electron_pid {
                return;
            }
            if IsWindow(Some(hwnd)).as_bool() && is_ignorable_popup_window(hwnd) {
                return;
            }
            try_emit(&shared, json!({ "type": "win-destroy", "hwnd": h_raw.to_string() }));
            return;
        }

        if GetAncestor(hwnd, GA_ROOT) != hwnd {
            return;
        }

        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if shared.electron_pid != 0 && pid == shared.electron_pid {
            return;
        }
        if event == EVENT_OBJECT_HIDE {
            let cls = get_window_class(hwnd);
            if cls == "TopLevelWindowForOverflowXamlIsland"
                || cls == "NotifyIconOverflowWindow"
            {
                shared
                    .last_overflow_hide_tick
                    .store(GetTickCount(), Ordering::Relaxed);
                return;
            }
        }
        if event == EVENT_OBJECT_SHOW && shared.osd.is_enabled() {
            shared.osd.on_window_event(hwnd);
        }
        if is_ignorable_popup_window(hwnd) {
            return;
        }
        let kind = if event == EVENT_OBJECT_SHOW {
            "win-show"
        } else {
            "win-hide"
        };
        try_emit(&shared, json!({ "type": kind, "hwnd": h_raw.to_string() }));
    }

    fn is_window_cloaked(hwnd: HWND) -> bool {
        let mut cloaked = 0u32;
        let ok = unsafe {
            DwmGetWindowAttribute(
                hwnd,
                DWMWA_CLOAKED,
                &mut cloaked as *mut u32 as *mut c_void,
                std::mem::size_of::<u32>() as u32,
            )
            .is_ok()
        };
        ok && cloaked != 0
    }

    fn is_start_menu_window(hwnd: HWND) -> bool {
        if !unsafe { IsWindowVisible(hwnd).as_bool() } || is_window_cloaked(hwnd) {
            return false;
        }
        let cls = get_window_class(hwnd);
        if cls != "Windows.UI.Core.CoreWindow" && cls != "ApplicationFrameWindow" {
            return false;
        }
        let mut pid = 0u32;
        unsafe {
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
        }
        if pid == 0 {
            return false;
        }
        let Ok(proc_h) = (unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }) else {
            return false;
        };
        let mut buf = [0u16; 512];
        let mut len = buf.len() as u32;
        let ok = unsafe {
            windows::Win32::System::Threading::QueryFullProcessImageNameW(
                proc_h,
                windows::Win32::System::Threading::PROCESS_NAME_WIN32,
                windows::core::PWSTR(buf.as_mut_ptr()),
                &mut len,
            )
        }
        .is_ok();
        unsafe {
            let _ = CloseHandle(proc_h);
        }
        if !ok || len == 0 {
            return false;
        }
        String::from_utf16_lossy(&buf[..len as usize])
            .to_ascii_lowercase()
            .ends_with("\\startmenuexperiencehost.exe")
    }

    fn try_intercept_start_menu(shared: &HookShared, hwnd: HWND) {
        if !shared.start_menu_takeover.load(Ordering::Acquire) {
            return;
        }
        if (shared.config_bits.load(Ordering::Relaxed) & (1 << 5)) == 0 {
            return;
        }
        if !is_start_menu_window(hwnd) {
            return;
        }
        let now = unsafe { GetTickCount64() };
        let prev = shared.last_start_menu_tick.load(Ordering::Relaxed);
        if now.saturating_sub(prev) < 450 {
            return;
        }
        shared.last_start_menu_tick.store(now, Ordering::Release);
        unsafe {
            if let Some(real_tray) = crate::taskbar::get_primary_explorer_taskbar() {
                let _ = SendNotifyMessageW(real_tray, WM_SYSCOMMAND, WPARAM(SC_TASKLIST_CMD), LPARAM(0));
            }
        }
        try_emit(shared, json!({ "type": "start-menu-intercepted" }));
    }

    fn is_tray_overflow_chevron(el: &IUIAutomationElement, walker: &IUIAutomationTreeWalker) -> bool {
        unsafe {
            let aid: BSTR = match el.CurrentAutomationId() {
                Ok(v) => v,
                Err(_) => return false,
            };
            if aid != "SystemTrayIcon" {
                return false;
            }
            let cls = el.CurrentClassName().map(|b| b.to_string()).unwrap_or_default();
            if cls == "SystemTray.NormalButton" {
                if let Ok(mut child) = walker.GetFirstChildElement(el) {
                    for _ in 0..16 {
                        if let Ok(c_name) = child.CurrentName() {
                            let s = c_name.to_string();
                            let len = s.encode_utf16().count();
                            if (1..=4).contains(&len)
                                && s.encode_utf16()
                                    .any(|ch| matches!(ch, 0xE971 | 0xE972 | 0xE70E | 0xE70D))
                            {
                                return true;
                            }
                        }
                        match walker.GetNextSiblingElement(&child) {
                            Ok(next) => child = next,
                            Err(_) => break,
                        }
                    }
                }
            }
            if let Ok(name) = el.CurrentName() {
                let s = name.to_string();
                if s.contains("显示隐藏的图标")
                    || s.contains("Show hidden icons")
                    || s.contains("Notification Chevron")
                {
                    return true;
                }
            }
            false
        }
    }

    fn invoke_win11_tray_chevron(bridge_hwnd: HWND) -> bool {
        unsafe {
            let co_ok = CoInitializeEx(None, COINIT_MULTITHREADED).is_ok();
            let mut invoked = false;
            if let Ok(uia) = CoCreateInstance::<_, IUIAutomation>(
                &CUIAutomation,
                None,
                CLSCTX_INPROC_SERVER,
            ) {
                if let (Ok(root), Ok(walker)) = (
                    uia.ElementFromHandle(bridge_hwnd),
                    uia.RawViewWalker(),
                ) {
                    let mut stack = vec![(root, 0usize)];
                    let mut visited = 0usize;
                    while let Some((cur, depth)) = stack.pop() {
                        if visited >= 512 {
                            break;
                        }
                        visited += 1;
                        if is_tray_overflow_chevron(&cur, &walker) {
                            if let Ok(pat) = cur.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId) {
                                if pat.Invoke().is_ok() {
                                    invoked = true;
                                }
                            }
                            break;
                        }
                        if depth < 12 {
                            if let Ok(mut child) = walker.GetFirstChildElement(&cur) {
                                loop {
                                    let next = walker.GetNextSiblingElement(&child).ok();
                                    if stack.len() < 512 {
                                        stack.push((child, depth + 1));
                                    }
                                    match next {
                                        Some(n) => child = n,
                                        None => break,
                                    }
                                }
                            }
                        }
                    }
                }
            }
            if co_ok {
                CoUninitialize();
            }
            invoked
        }
    }

    pub struct InputHookRuntime {
        shared: Arc<HookShared>,
        config_mu: Mutex<KeyHookConfig>,
        dispatch_thread: Option<JoinHandle<()>>,
        input_thread: Option<JoinHandle<()>>,
        winevent_thread: Option<JoinHandle<()>>,
    }

    impl InputHookRuntime {
        pub fn start(
            electron_pid: u32,
            initial_config: KeyHookConfig,
            osd: Arc<crate::indicator::OsdIndicatorController>,
            start_menu_takeover: bool,
            callbacks: Arc<dyn WinEventCallbacks>,
        ) -> Result<Self, String> {
            let (tx, rx) = std::sync::mpsc::sync_channel::<serde_json::Value>(256);
            let shared = Arc::new(HookShared {
                callbacks,
                osd,
                start_menu_takeover: AtomicBool::new(start_menu_takeover),
                last_start_menu_tick: AtomicU64::new(0),
                electron_pid,
                config_bits: AtomicU16::new(pack_config(initial_config)),
                config_gen: AtomicU64::new(1),
                reset_gen: AtomicU64::new(0),
                deaf_clear_gen: AtomicU64::new(0),
                overlay_armed: AtomicBool::new(false),
                overlay_seq: AtomicU32::new(0),
                overlay_snap: AtomicOverlaySnap::new(),
                tray_overflow_busy: AtomicBool::new(false),
                last_overflow_hide_tick: AtomicU32::new(0),
                input_thread_id: AtomicU32::new(0),
                winevent_thread_id: AtomicU32::new(0),
                input_init_ok: AtomicBool::new(false),
                stopping: AtomicBool::new(false),
                event_tx: tx,
            });

            let disp_shared = Arc::clone(&shared);
            let dispatch_thread = thread::Builder::new()
                .name("hook-dispatch".into())
                .spawn(move || {
                    while let Ok(ev) = rx.recv() {
                        if ev.get("type").and_then(|v| v.as_str()) == Some("win-foreground") {
                            if let Some(hwnd) = ev.get("hwnd").and_then(|v| v.as_str()) {
                                disp_shared.callbacks.on_foreground_changed(hwnd.to_string());
                            }
                        }
                        disp_shared.callbacks.on_hook_event(ev);
                        if disp_shared.stopping.load(Ordering::Acquire) {
                            break;
                        }
                    }
                })
                .map_err(|e| format!("spawn hook-dispatch: {e}"))?;

            let ready_evt = unsafe { CreateEventW(None, true, false, None) }
                .map_err(|e| format!("CreateEventW input ready: {e}"))?;
            let ready_raw = ready_evt.0 as usize;
            let input_shared = Arc::clone(&shared);
            let input_thread = thread::Builder::new()
                .name("hook-input".into())
                .spawn(move || unsafe {
                    let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST);
                    input_shared.input_thread_id.store(GetCurrentThreadId(), Ordering::Release);
                    let mut msg = MSG::default();
                    let _ = PeekMessageW(&mut msg, None, WM_USER, WM_USER, PM_NOREMOVE);

                    let mut km = KeyMachine::new(unpack_config(input_shared.config_bits.load(Ordering::Relaxed)));
                    km.seed_modifier_mask(read_os_modifier_mask());

                    KB_HOOK.with(|c| c.set(0));
                    MOUSE_HOOK.with(|c| c.set(0));
                    INPUT_SHARED.with(|c| {
                        *c.borrow_mut() = Some(Arc::clone(&input_shared));
                    });
                    INPUT_STATE.with(|c| {
                        *c.borrow_mut() = Some(InputThreadState {
                            shared: Arc::clone(&input_shared),
                            machine: km,
                            last_config_gen: input_shared.config_gen.load(Ordering::Acquire),
                            last_reset_gen: input_shared.reset_gen.load(Ordering::Acquire),
                            last_deaf_clear_gen: input_shared.deaf_clear_gen.load(Ordering::Acquire),
                        });
                    });

                    let hmod = GetModuleHandleW(None).unwrap_or_default();
                    let kb_hook = match SetWindowsHookExW(
                        WH_KEYBOARD_LL,
                        Some(low_level_keyboard_proc),
                        Some(hmod.into()),
                        0,
                    ) {
                        Ok(h) => h,
                        Err(_) => {
                            INPUT_STATE.with(|c| {
                                *c.borrow_mut() = None;
                            });
                            INPUT_SHARED.with(|c| {
                                *c.borrow_mut() = None;
                            });
                            input_shared.input_init_ok.store(false, Ordering::Release);
                            let _ = SetEvent(HANDLE(ready_raw as *mut c_void));
                            return;
                        }
                    };
                    KB_HOOK.with(|c| c.set(kb_hook.0 as isize));
                    let mouse_hook = SetWindowsHookExW(
                        WH_MOUSE_LL,
                        Some(low_level_mouse_proc),
                        Some(hmod.into()),
                        0,
                    )
                    .unwrap_or_default();
                    MOUSE_HOOK.with(|c| c.set(mouse_hook.0 as isize));

                    input_shared.input_init_ok.store(true, Ordering::Release);
                    let _ = SetEvent(HANDLE(ready_raw as *mut c_void));

                    while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                        let _ = TranslateMessage(&msg);
                        DispatchMessageW(&msg);
                    }

                    let kb_raw = KB_HOOK.with(|c| c.replace(0));
                    if kb_raw != 0 {
                        let _ = UnhookWindowsHookEx(HHOOK(kb_raw as *mut c_void));
                    }
                    let mouse_raw = MOUSE_HOOK.with(|c| c.replace(0));
                    if mouse_raw != 0 {
                        let _ = UnhookWindowsHookEx(HHOOK(mouse_raw as *mut c_void));
                    }
                    INPUT_STATE.with(|c| {
                        *c.borrow_mut() = None;
                    });
                    INPUT_SHARED.with(|c| {
                        *c.borrow_mut() = None;
                    });
                })
                .map_err(|e| format!("spawn hook-input: {e}"))?;

            unsafe {
                let _ = WaitForSingleObject(ready_evt, 3000);
                let _ = windows::Win32::Foundation::CloseHandle(ready_evt);
            }

            if !shared.input_init_ok.load(Ordering::Acquire) {
                shared.stopping.store(true, Ordering::Release);
                let input_tid = shared.input_thread_id.load(Ordering::Acquire);
                if input_tid != 0 {
                    unsafe {
                        let _ = PostThreadMessageW(input_tid, WM_QUIT, WPARAM(0), LPARAM(0));
                    }
                }
                let _ = input_thread.join();
                try_emit(&shared, json!({ "type": "stopped" }));
                let _ = dispatch_thread.join();
                return Err("SetWindowsHookExW(WH_KEYBOARD_LL) failed".into());
            }

            let we_shared = Arc::clone(&shared);
            let winevent_thread = thread::Builder::new()
                .name("winevent-wm".into())
                .spawn(move || unsafe {
                    we_shared.winevent_thread_id.store(GetCurrentThreadId(), Ordering::Release);
                    let mut msg = MSG::default();
                    let _ = PeekMessageW(&mut msg, None, WM_USER, WM_USER, PM_NOREMOVE);

                    WINEVENT_DRAG_HOOK.with(|c| c.set(0));
                    WINEVENT_DRAGGING_HWND.with(|c| c.set(0));
                    WINEVENT_LAST_DRAG_EMIT.with(|c| c.set(0));
                    WINEVENT_SHARED.with(|c| {
                        *c.borrow_mut() = Some(Arc::clone(&we_shared));
                    });

                    let flags = WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS;
                    let hooks = [
                        SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, None, Some(win_event_proc), 0, 0, flags),
                        SetWinEventHook(EVENT_SYSTEM_MOVESIZESTART, EVENT_SYSTEM_MOVESIZEEND, None, Some(win_event_proc), 0, 0, flags),
                        SetWinEventHook(EVENT_SYSTEM_MINIMIZESTART, EVENT_SYSTEM_MINIMIZEEND, None, Some(win_event_proc), 0, 0, flags),
                        SetWinEventHook(EVENT_OBJECT_DESTROY, EVENT_OBJECT_HIDE, None, Some(win_event_proc), 0, 0, flags),
                    ];

                    while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                        let _ = TranslateMessage(&msg);
                        DispatchMessageW(&msg);
                    }

                    let drag_raw = WINEVENT_DRAG_HOOK.with(|c| c.replace(0));
                    if drag_raw != 0 {
                        let _ = UnhookWinEvent(HWINEVENTHOOK(drag_raw as *mut c_void));
                    }
                    WINEVENT_DRAGGING_HWND.with(|c| c.set(0));
                    WINEVENT_LAST_DRAG_EMIT.with(|c| c.set(0));
                    WINEVENT_SHARED.with(|c| {
                        *c.borrow_mut() = None;
                    });
                    for h in hooks {
                        if !h.0.is_null() {
                            let _ = UnhookWinEvent(h);
                        }
                    }
                })
                .map_err(|e| format!("spawn winevent-wm: {e}"))?;

            Ok(Self {
                shared,
                config_mu: Mutex::new(initial_config),
                dispatch_thread: Some(dispatch_thread),
                input_thread: Some(input_thread),
                winevent_thread: Some(winevent_thread),
            })
        }

        pub fn configure(&self, cfg: KeyHookConfig) {
            if let Ok(mut guard) = self.config_mu.lock() {
                *guard = cfg;
            }
            self.shared.config_bits.store(pack_config(cfg), Ordering::Release);
            self.shared.config_gen.fetch_add(1, Ordering::Release);
        }

        pub fn current_config(&self) -> KeyHookConfig {
            self.config_mu.lock().map(|g| *g).unwrap_or_default()
        }

        pub fn reset_alt_tab(&self) {
            self.shared.reset_gen.fetch_add(1, Ordering::Release);
        }

        pub fn set_start_menu_takeover(&self, enabled: bool) {
            self.shared.start_menu_takeover.store(enabled, Ordering::Release);
        }

        pub fn set_overlay_catcher(&self, overlay_hwnd: Option<u64>, keep_hwnds: &[u64]) {
            if let Some(ov) = overlay_hwnd {
                self.shared.overlay_seq.fetch_add(1, Ordering::AcqRel);
                std::sync::atomic::fence(Ordering::Release);
                self.shared.overlay_snap.overlay.store(ov as usize, Ordering::Relaxed);
                let cnt = keep_hwnds.len().min(MAX_OVERLAY_KEEP);
                self.shared.overlay_snap.keep_count.store(cnt, Ordering::Relaxed);
                for (slot, &h) in self.shared.overlay_snap.keep.iter().zip(keep_hwnds.iter()).take(cnt) {
                    slot.store(h as usize, Ordering::Relaxed);
                }
                std::sync::atomic::fence(Ordering::Release);
                self.shared.overlay_seq.fetch_add(1, Ordering::AcqRel);
                self.shared.overlay_armed.store(true, Ordering::Release);
            } else {
                self.shared.overlay_armed.store(false, Ordering::Release);
                self.shared.overlay_seq.fetch_add(1, Ordering::AcqRel);
                std::sync::atomic::fence(Ordering::Release);
                self.shared.overlay_snap.overlay.store(0, Ordering::Relaxed);
                self.shared.overlay_snap.keep_count.store(0, Ordering::Relaxed);
                std::sync::atomic::fence(Ordering::Release);
                self.shared.overlay_seq.fetch_add(1, Ordering::AcqRel);
            }
        }

        pub fn toggle_tray_overflow(&self) {
            if self
                .shared
                .tray_overflow_busy
                .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                .is_err()
            {
                return;
            }
            let shared = Arc::clone(&self.shared);
            let _ = thread::Builder::new()
                .name("tray-overflow".into())
                .spawn(move || {
                    unsafe {
                        let ov_xaml = FindWindowW(w!("TopLevelWindowForOverflowXamlIsland"), None).unwrap_or_default();
                        if !ov_xaml.0.is_null() && IsWindowVisible(ov_xaml).as_bool() {
                            let tray = crate::taskbar::get_primary_explorer_taskbar();
                            let bridge = tray.and_then(|t| {
                                FindWindowExW(
                                    Some(t),
                                    None,
                                    w!("Windows.UI.Composition.DesktopWindowContentBridge"),
                                    None,
                                )
                                .ok()
                            });
                            if bridge.map(invoke_win11_tray_chevron).unwrap_or(false) {
                                shared.tray_overflow_busy.store(false, Ordering::Release);
                                return;
                            }
                            let _ = ShowWindowAsync(ov_xaml, SW_HIDE);
                            shared.tray_overflow_busy.store(false, Ordering::Release);
                            return;
                        }
                        let ov_classic = FindWindowW(w!("NotifyIconOverflowWindow"), None).unwrap_or_default();
                        if !ov_classic.0.is_null() && IsWindowVisible(ov_classic).as_bool() {
                            let _ = ShowWindowAsync(ov_classic, SW_HIDE);
                            shared.tray_overflow_busy.store(false, Ordering::Release);
                            return;
                        }
                        let last_hide = shared.last_overflow_hide_tick.load(Ordering::Relaxed);
                        if last_hide != 0 && GetTickCount().wrapping_sub(last_hide) < 350 {
                            shared.tray_overflow_busy.store(false, Ordering::Release);
                            return;
                        }
                        if let Some(tray) = crate::taskbar::get_primary_explorer_taskbar() {
                            if let Ok(bridge) = FindWindowExW(
                                Some(tray),
                                None,
                                w!("Windows.UI.Composition.DesktopWindowContentBridge"),
                                None,
                            ) {
                                if !bridge.0.is_null() && invoke_win11_tray_chevron(bridge) {
                                    for _ in 0..5 {
                                        thread::sleep(std::time::Duration::from_millis(50));
                                        if let Ok(ov) = FindWindowW(w!("TopLevelWindowForOverflowXamlIsland"), None) {
                                            if !ov.0.is_null() && IsWindowVisible(ov).as_bool() {
                                                let _ = AllowSetForegroundWindow(ASFW_ANY);
                                                let _ = SetForegroundWindow(ov);
                                                break;
                                            }
                                        }
                                    }
                                }
                            } else if let Ok(tn) = FindWindowExW(Some(tray), None, w!("TrayNotifyWnd"), None) {
                                if let Ok(btn) = FindWindowExW(Some(tn), None, w!("Button"), None) {
                                    if !btn.0.is_null() {
                                        let _ = PostMessageW(Some(btn), BM_CLICK, WPARAM(0), LPARAM(0));
                                    }
                                }
                            }
                        }
                    }
                    shared.tray_overflow_busy.store(false, Ordering::Release);
                });
        }

        pub fn stop(&mut self) {
            self.shared.stopping.store(true, Ordering::Release);
            let input_tid = self.shared.input_thread_id.load(Ordering::Acquire);
            if input_tid != 0 {
                unsafe {
                    let _ = PostThreadMessageW(input_tid, WM_QUIT, WPARAM(0), LPARAM(0));
                }
            }
            if let Some(h) = self.input_thread.take() {
                let _ = h.join();
            }
            let we_tid = self.shared.winevent_thread_id.load(Ordering::Acquire);
            if we_tid != 0 {
                unsafe {
                    let _ = PostThreadMessageW(we_tid, WM_QUIT, WPARAM(0), LPARAM(0));
                }
            }
            if let Some(h) = self.winevent_thread.take() {
                let _ = h.join();
            }
            try_emit(&self.shared, json!({ "type": "stopped" }));
            if let Some(h) = self.dispatch_thread.take() {
                let _ = h.join();
            }
        }
    }

    impl Drop for InputHookRuntime {
        fn drop(&mut self) {
            self.stop();
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        struct NoopCallbacks;
        impl WinEventCallbacks for NoopCallbacks {
            fn on_hook_event(&self, _event: serde_json::Value) {}
            fn on_foreground_changed(&self, _hwnd: String) {}
        }

        struct TlsCleanup;
        impl Drop for TlsCleanup {
            fn drop(&mut self) {
                KB_HOOK.with(|c| c.set(0));
                MOUSE_HOOK.with(|c| c.set(0));
                INPUT_STATE.with(|c| {
                    *c.borrow_mut() = None;
                });
                INPUT_SHARED.with(|c| {
                    *c.borrow_mut() = None;
                });
            }
        }

        #[test]
        fn keyboard_dispatch_survives_reentrant_suppress_and_sets_deaf_mode() {
            let _cleanup = TlsCleanup;
            let (tx, rx) = std::sync::mpsc::sync_channel::<serde_json::Value>(16);
            let cfg = KeyHookConfig {
                win_tap_enabled: true,
                ..Default::default()
            };
            let shared = Arc::new(HookShared {
                callbacks: Arc::new(NoopCallbacks),
                osd: Arc::new(crate::indicator::OsdIndicatorController::new(false)),
                start_menu_takeover: AtomicBool::new(false),
                last_start_menu_tick: AtomicU64::new(0),
                electron_pid: 0,
                config_bits: AtomicU16::new(pack_config(cfg)),
                config_gen: AtomicU64::new(1),
                reset_gen: AtomicU64::new(0),
                deaf_clear_gen: AtomicU64::new(0),
                overlay_armed: AtomicBool::new(false),
                overlay_seq: AtomicU32::new(0),
                overlay_snap: AtomicOverlaySnap::new(),
                tray_overflow_busy: AtomicBool::new(false),
                last_overflow_hide_tick: AtomicU32::new(0),
                input_thread_id: AtomicU32::new(0),
                winevent_thread_id: AtomicU32::new(0),
                input_init_ok: AtomicBool::new(true),
                stopping: AtomicBool::new(false),
                event_tx: tx,
            });

            INPUT_SHARED.with(|c| {
                *c.borrow_mut() = Some(Arc::clone(&shared));
            });
            INPUT_STATE.with(|c| {
                *c.borrow_mut() = Some(InputThreadState {
                    shared: Arc::clone(&shared),
                    machine: KeyMachine::new(cfg),
                    last_config_gen: 1,
                    last_reset_gen: 0,
                    last_deaf_clear_gen: 0,
                });
            });

            let win_down = KeyInput {
                vk_code: VK_LWIN.0 as u32,
                is_down: true,
                is_up: false,
                alt_down_flag: false,
                injected: false,
                mouse_button_down: false,
            };
            let win_up = KeyInput {
                vk_code: VK_LWIN.0 as u32,
                is_down: false,
                is_up: true,
                alt_down_flag: false,
                injected: false,
                mouse_button_down: false,
            };

            let sw_down = handle_key_event_with(
                win_down,
                || OsModSnapshot { win_down: true, ..Default::default() },
                || false,
                || panic!("suppress should not fire on Win down"),
                || false,
            );
            assert!(!sw_down);

            let mut suppress_calls = 0usize;
            let sw_up = handle_key_event_with(
                win_up,
                OsModSnapshot::default,
                || false,
                || {
                    suppress_calls += 1;
                    // Re-enter with injected VK_NONAME down/up.
                    assert!(!handle_key_event_with(
                        KeyInput {
                            vk_code: VK_NONAME.0 as u32,
                            is_down: true,
                            is_up: false,
                            alt_down_flag: false,
                            injected: true,
                            mouse_button_down: false,
                        },
                        OsModSnapshot::default,
                        || false,
                        || true,
                        || false,
                    ));
                    assert!(!handle_key_event_with(
                        KeyInput {
                            vk_code: VK_NONAME.0 as u32,
                            is_down: false,
                            is_up: true,
                            alt_down_flag: false,
                            injected: true,
                            mouse_button_down: false,
                        },
                        OsModSnapshot::default,
                        || false,
                        || true,
                        || false,
                    ));
                    // Re-enter with non-injected key event.
                    assert!(!handle_key_event_with(
                        KeyInput {
                            vk_code: 0x41,
                            is_down: true,
                            is_up: false,
                            alt_down_flag: false,
                            injected: false,
                            mouse_button_down: false,
                        },
                        OsModSnapshot::default,
                        || false,
                        || true,
                        || false,
                    ));
                    assert!(!handle_key_event_with(
                        KeyInput {
                            vk_code: 0x41,
                            is_down: false,
                            is_up: true,
                            alt_down_flag: false,
                            injected: false,
                            mouse_button_down: false,
                        },
                        OsModSnapshot::default,
                        || false,
                        || true,
                        || false,
                    ));
                    // Simulated mouse-hook TLS read while keyboard dispatch is active.
                    assert!(read_mouse_hook_shared().is_some());
                    true
                },
                || false,
            );
            assert!(!sw_up);
            assert_eq!(suppress_calls, 1);
            let ev = rx.try_recv().expect("expected win-tap event");
            assert_eq!(ev.get("type").and_then(|v| v.as_str()), Some("win-tap"));

            // When suppress_tap fails on non-elevated foreground, deaf_mode turns on cleanly.
            let _ = handle_key_event_with(
                win_down,
                || OsModSnapshot { win_down: true, ..Default::default() },
                || false,
                || true,
                || false,
            );
            let _ = handle_key_event_with(
                win_up,
                OsModSnapshot::default,
                || false,
                || false,
                || false,
            );
            let ev2 = rx.try_recv().expect("expected second win-tap event");
            assert_eq!(ev2.get("type").and_then(|v| v.as_str()), Some("win-tap"));
            let sw_deaf_down = handle_key_event_with(
                win_down,
                || OsModSnapshot { win_down: true, ..Default::default() },
                || false,
                || true,
                || false,
            );
            assert!(sw_deaf_down, "expected deaf_mode to swallow subsequent Win down");
        }

        #[test]
        fn pack_unpack_config_roundtrips_win_q() {
            let cfg = KeyHookConfig {
                win_q_enabled: true,
                win_tap_enabled: true,
                win_arrow_enabled: true,
                ..Default::default()
            };
            let bits = pack_config(cfg);
            assert_eq!(bits & (1 << 8), 1 << 8);
            assert_eq!(unpack_config(bits), cfg);
        }

        #[test]
        fn pack_unpack_config_roundtrips_smart_overlay_flags() {
            let cfg = KeyHookConfig {
                win_s_enabled: true,
                win_arrow_enabled: true,
                start_menu_takeover: true,
                win_arrow_horizontal_only: true,
                ..Default::default()
            };
            let bits = pack_config(cfg);
            assert_eq!(bits & (1 << 9), 1 << 9);
            assert_eq!(bits & (1 << 10), 1 << 10);
            assert_eq!(unpack_config(bits), cfg);
        }
    }
}

#[cfg(windows)]
pub use imp::InputHookRuntime;

#[cfg(not(windows))]
pub struct InputHookRuntime;

#[cfg(not(windows))]
impl InputHookRuntime {
    pub fn start(
        _electron_pid: u32,
        _initial_config: KeyHookConfig,
        _osd: Arc<crate::indicator::OsdIndicatorController>,
        _start_menu_takeover: bool,
        _callbacks: Arc<dyn WinEventCallbacks>,
    ) -> Result<Self, String> {
        Ok(Self)
    }
    pub fn configure(&self, _cfg: KeyHookConfig) {}
    pub fn current_config(&self) -> KeyHookConfig {
        KeyHookConfig::default()
    }
    pub fn reset_alt_tab(&self) {}
    pub fn set_start_menu_takeover(&self, _enabled: bool) {}
    pub fn set_overlay_catcher(&self, _overlay_hwnd: Option<u64>, _keep_hwnds: &[u64]) {}
    pub fn toggle_tray_overflow(&self) {}
    pub fn stop(&mut self) {}
}
