#[cfg(windows)]
fn safe_guard_working_dir() -> std::path::PathBuf {
    std::env::temp_dir()
}

#[cfg(windows)]
pub fn spawn_detached_guard(daemon_pid: u32, electron_pid: u32, userdata_dir: &str) -> Result<(), String> {
    use std::process::{Command, Stdio};
    let exe = std::env::current_exe().map_err(|e| format!("current_exe: {e}"))?;
    let mut cmd = Command::new(exe);
    cmd.args([
        "--guard",
        &daemon_pid.to_string(),
        &electron_pid.to_string(),
        userdata_dir,
    ])
    .current_dir(safe_guard_working_dir())
    .stdin(Stdio::null())
    .stdout(Stdio::null())
    .stderr(Stdio::null());
    let _child = cmd.spawn().map_err(|e| format!("spawn --guard trampoline: {e}"))?;
    Ok(())
}

#[cfg(windows)]
pub fn run_guard_trampoline(daemon_pid: u32, electron_pid: u32, userdata_dir: &str) -> i32 {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
    const DETACHED_PROCESS: u32 = 0x0000_0008;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let safe_dir = safe_guard_working_dir();
    let _ = std::env::set_current_dir(&safe_dir);
    let Ok(exe) = std::env::current_exe() else {
        return 1;
    };
    let mut cmd = Command::new(exe);
    cmd.args([
        "--watch",
        &daemon_pid.to_string(),
        &electron_pid.to_string(),
        userdata_dir,
    ])
    .current_dir(&safe_dir)
    .stdin(Stdio::null())
    .stdout(Stdio::null())
    .stderr(Stdio::null())
    .creation_flags(CREATE_NEW_PROCESS_GROUP | DETACHED_PROCESS | CREATE_NO_WINDOW);

    if cmd.spawn().is_err() {
        return 1;
    }
    0
}

#[cfg(windows)]
fn is_process_alive(pid: u32) -> bool {
    use windows::Win32::Foundation::{CloseHandle, WAIT_TIMEOUT};
    use windows::Win32::System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE};

    if pid == 0 {
        return false;
    }
    unsafe {
        let Ok(h) = OpenProcess(PROCESS_SYNCHRONIZE, false, pid) else {
            return false;
        };
        let res = WaitForSingleObject(h, 0);
        let _ = CloseHandle(h);
        res == WAIT_TIMEOUT
    }
}

/// Restore-only detached guardian. NEVER restarts Electron or sa-native-core.exe.
#[cfg(windows)]
pub fn run_watch_guardian(daemon_pid: u32, electron_pid: u32, userdata_dir: &str) -> i32 {
    use std::time::Duration;
    use windows::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0};
    use windows::Win32::System::Threading::{
        GetCurrentProcess, OpenProcess, SetProcessWorkingSetSize, WaitForSingleObject, INFINITE,
        PROCESS_SYNCHRONIZE,
    };

    let _ = std::env::set_current_dir(safe_guard_working_dir());

    unsafe {
        // Trim working set so resident guardian stays < 2 MB.
        let _ = SetProcessWorkingSetSize(GetCurrentProcess(), usize::MAX, usize::MAX);

        if daemon_pid > 0 {
            if let Ok(proc_h) = OpenProcess(PROCESS_SYNCHRONIZE, false, daemon_pid) {
                let res = WaitForSingleObject(proc_h, INFINITE);
                let _ = CloseHandle(proc_h);
                if res != WAIT_OBJECT_0 {
                    return 0;
                }
            }
        }
    }

    // If Electron is still alive, give its single-restart-owner transport up to 600ms
    // to spawn a replacement daemon before we restore. If Electron is dead, restore immediately.
    if electron_pid > 0 && is_process_alive(electron_pid) {
        for _ in 0..6 {
            std::thread::sleep(Duration::from_millis(100));
            if crate::locks::is_shell_takeover_mutex_held() {
                return 0;
            }
        }
    } else {
        std::thread::sleep(Duration::from_millis(50));
    }

    let Ok(Some(_guard)) = crate::locks::try_acquire_shell_takeover_lock() else {
        // Another daemon currently holds the shell takeover lock.
        return 0;
    };

    // Restore TaskbandHWND & OSD indicators before retrying taskbar restore loop.
    crate::tray::restore_taskband_prop();
    crate::indicator::restore_all_osd_indicators();

    // Retry for up to 10 minutes (300 * 2s) in case Explorer is restarting.
    for attempt in 0..300 {
        match crate::taskbar::restore_from_ledger_or_props(userdata_dir) {
            Ok(true) => break,
            Ok(false) => {
                if attempt + 1 < 300 {
                    std::thread::sleep(Duration::from_millis(2000));
                }
            }
            Err(_) => {
                if attempt + 1 < 300 {
                    std::thread::sleep(Duration::from_millis(2000));
                }
            }
        }
    }
    0
}

#[cfg(windows)]
pub fn run_cli_restore(userdata_dir: &str) -> i32 {
    crate::tray::restore_taskband_prop();
    crate::indicator::restore_all_osd_indicators();
    match crate::taskbar::restore_from_ledger_or_props(userdata_dir) {
        Ok(true) => 0,
        Ok(false) => 2,
        Err(_) => 1,
    }
}

#[cfg(not(windows))]
pub fn spawn_detached_guard(_daemon_pid: u32, _electron_pid: u32, _userdata_dir: &str) -> Result<(), String> {
    Ok(())
}

#[cfg(not(windows))]
pub fn run_guard_trampoline(_daemon_pid: u32, _electron_pid: u32, _userdata_dir: &str) -> i32 {
    0
}

#[cfg(not(windows))]
pub fn run_watch_guardian(_daemon_pid: u32, _electron_pid: u32, _userdata_dir: &str) -> i32 {
    0
}

#[cfg(not(windows))]
pub fn run_cli_restore(_userdata_dir: &str) -> i32 {
    0
}
