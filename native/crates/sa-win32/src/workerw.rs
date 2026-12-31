//! WorkerW desktop layer attach / detach manager (supports Win10 / Win11 23H2 sibling & 24H2 child WorkerW).

use sa_core::RectPx;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopAttachStatus {
    pub supported: bool,
    pub attached: bool,
    pub mode: String,
    pub message: String,
}

impl Default for DesktopAttachStatus {
    fn default() -> Self {
        Self {
            supported: cfg!(windows),
            attached: false,
            mode: "detached".into(),
            message: "未挂载至系统壁纸层（独立窗口模式）".into(),
        }
    }
}

#[cfg(windows)]
#[derive(Default)]
pub struct WorkerWManager {
    status: DesktopAttachStatus,
    original_parents: HashMap<u64, u64>,
}

#[cfg(windows)]
impl WorkerWManager {
    pub fn status(&self) -> DesktopAttachStatus {
        self.status.clone()
    }

    pub fn mark_bottom_lock(&mut self) {
        self.status = DesktopAttachStatus {
            supported: true,
            attached: true,
            mode: "bottom-lock".into(),
            message: "已锁定至桌面底层 (高于 WorkerW/Progman)".into(),
        };
    }

    pub fn attach_desktop(&mut self, hwnd_raw: u64, bounds_px: Option<RectPx>) -> DesktopAttachStatus {
        use std::ffi::c_void;
        use windows::core::{w, BOOL};
        use windows::Win32::Foundation::{GetLastError, SetLastError, ERROR_SUCCESS, HWND, LPARAM, WPARAM};
        use windows::Win32::UI::WindowsAndMessaging::{
            EnumWindows, FindWindowExW, FindWindowW, GetAncestor, GetSystemMetrics,
            SendMessageTimeoutW, SetParent, SetWindowPos, GA_PARENT, HWND_BOTTOM, SMTO_NORMAL,
            SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN,
            SWP_ASYNCWINDOWPOS, SWP_NOACTIVATE,
        };

        let my_hwnd = HWND(hwnd_raw as usize as *mut c_void);
        if my_hwnd.0.is_null() {
            return self.status();
        }
        let Ok(progman) = (unsafe { FindWindowW(w!("Progman"), None) }) else {
            self.status = DesktopAttachStatus {
                supported: true,
                attached: false,
                mode: "fallback".into(),
                message: "未找到 Progman 桌面句柄，保持独立窗口模式".into(),
            };
            return self.status();
        };
        if progman.0.is_null() {
            self.status = DesktopAttachStatus {
                supported: true,
                attached: false,
                mode: "fallback".into(),
                message: "未找到 Progman 桌面句柄，保持独立窗口模式".into(),
            };
            return self.status();
        }

        let mut out_val = 0usize;
        unsafe {
            let _ = SendMessageTimeoutW(
                progman,
                0x052C,
                WPARAM(0x0D),
                LPARAM(1),
                SMTO_NORMAL,
                1000,
                Some(&mut out_val),
            );
        }

        struct FindWorkerCtx {
            worker_w: HWND,
        }
        unsafe extern "system" fn cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
            let ctx = &mut *(lparam.0 as *mut FindWorkerCtx);
            let has_dv = FindWindowExW(Some(hwnd), None, w!("SHELLDLL_DefView"), None)
                .map(|v| !v.0.is_null())
                .unwrap_or(false);
            if has_dv {
                if let Ok(next) = FindWindowExW(None, Some(hwnd), w!("WorkerW"), None) {
                    if !next.0.is_null() {
                        ctx.worker_w = next;
                        return false.into();
                    }
                }
            }
            true.into()
        }

        let mut ctx = FindWorkerCtx {
            worker_w: HWND(std::ptr::null_mut()),
        };
        unsafe {
            let _ = EnumWindows(Some(cb), LPARAM(&mut ctx as *mut FindWorkerCtx as isize));
        }

        let mut mode = "workerw-sibling";
        let mut worker_w = ctx.worker_w;
        if worker_w.0.is_null() {
            if let Ok(child) = unsafe { FindWindowExW(Some(progman), None, w!("WorkerW"), None) } {
                if !child.0.is_null() {
                    worker_w = child;
                    mode = "workerw-child";
                }
            }
        }

        if worker_w.0.is_null() {
            self.status = DesktopAttachStatus {
                supported: true,
                attached: false,
                mode: "fallback".into(),
                message: "未检测到可挂载的 WorkerW 层，保持独立置底窗口模式".into(),
            };
            return self.status();
        }

        unsafe { SetLastError(ERROR_SUCCESS); }
        let set_res = unsafe { SetParent(my_hwnd, Some(worker_w)) };
        let last_err = unsafe { GetLastError() };
        let actual_parent = unsafe { GetAncestor(my_hwnd, GA_PARENT) };
        let attached_ok = match set_res {
            Ok(_) => true,
            Err(_) => last_err == ERROR_SUCCESS || actual_parent == worker_w,
        };
        if !attached_ok || actual_parent != worker_w {
            self.status = DesktopAttachStatus {
                supported: true,
                attached: false,
                mode: "fallback".into(),
                message: format!("SetParent 挂载至 WorkerW 失败 (err={})，保持独立窗口模式", last_err.0),
            };
            return self.status();
        }
        let prev_parent = set_res.unwrap_or(HWND(std::ptr::null_mut()));
        self.original_parents
            .entry(hwnd_raw)
            .or_insert(prev_parent.0 as usize as u64);

        let (vx, vy, vw, vh) = unsafe {
            (
                GetSystemMetrics(SM_XVIRTUALSCREEN),
                GetSystemMetrics(SM_YVIRTUALSCREEN),
                GetSystemMetrics(SM_CXVIRTUALSCREEN),
                GetSystemMetrics(SM_CYVIRTUALSCREEN),
            )
        };
        let rect = bounds_px.unwrap_or(RectPx {
            left: vx,
            top: vy,
            right: vx + vw,
            bottom: vy + vh,
        });
        let local_x = rect.left - vx;
        let local_y = rect.top - vy;
        let w = (rect.right - rect.left).max(1);
        let h = (rect.bottom - rect.top).max(1);
        unsafe {
            let _ = SetWindowPos(
                my_hwnd,
                Some(HWND_BOTTOM),
                local_x,
                local_y,
                w,
                h,
                SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS,
            );
        }

        self.status = DesktopAttachStatus {
            supported: true,
            attached: true,
            mode: mode.into(),
            message: format!("已挂载至 Windows 桌面层 ({mode}, HWND={:x})", worker_w.0 as usize),
        };
        self.status()
    }

    pub fn detach_desktop(&mut self, hwnd_raw: u64) -> DesktopAttachStatus {
        use std::ffi::c_void;
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::{
            GetAncestor, GetClassNameW, GetParent, SetParent, GA_PARENT,
        };

        let my_hwnd = HWND(hwnd_raw as usize as *mut c_void);
        if !my_hwnd.0.is_null() {
            if let Some(orig) = self.original_parents.remove(&hwnd_raw) {
                let parent = if orig != 0 {
                    Some(HWND(orig as usize as *mut c_void))
                } else {
                    None
                };
                unsafe {
                    let _ = SetParent(my_hwnd, parent);
                }
            } else {
                // Daemon restart fallback: detach if the window is still parented under WorkerW.
                let cur_parent = unsafe {
                    GetParent(my_hwnd)
                        .ok()
                        .filter(|h| !h.0.is_null())
                        .unwrap_or_else(|| GetAncestor(my_hwnd, GA_PARENT))
                };
                if !cur_parent.0.is_null() {
                    let mut buf = [0u16; 64];
                    let len = unsafe { GetClassNameW(cur_parent, &mut buf) };
                    if len > 0 && String::from_utf16_lossy(&buf[..len as usize]) == "WorkerW" {
                        unsafe {
                            let _ = SetParent(my_hwnd, None);
                        }
                    }
                }
            }
        }
        if self.original_parents.is_empty() {
            self.status = DesktopAttachStatus {
                supported: true,
                attached: false,
                mode: "detached".into(),
                message: "已脱离系统壁纸层，恢复独立窗口模式".into(),
            };
        }
        self.status()
    }
}
