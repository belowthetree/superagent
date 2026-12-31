use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};

pub const SHELL_TAKEOVER_MUTEX_NAME: &str = r"Local\SuperagentShellTakeoverSession";

pub fn compute_host_id(userdata_dir: &str) -> String {
    let normalized = userdata_dir.trim().to_ascii_lowercase().replace('/', "\\");
    let mut hasher = DefaultHasher::new();
    normalized.hash(&mut hasher);
    format!("{:016x}", hasher.finish())
}

pub fn instance_mutex_name(userdata_dir: &str) -> String {
    format!(r"Local\SuperagentNativeCore-{}", compute_host_id(userdata_dir))
}

#[cfg(windows)]
pub struct NamedMutexGuard {
    handle: windows::Win32::Foundation::HANDLE,
}

#[cfg(windows)]
unsafe impl Send for NamedMutexGuard {}
#[cfg(windows)]
unsafe impl Sync for NamedMutexGuard {}

#[cfg(windows)]
impl Drop for NamedMutexGuard {
    fn drop(&mut self) {
        if !self.handle.is_invalid() && !self.handle.0.is_null() {
            unsafe {
                let _ = windows::Win32::Foundation::CloseHandle(self.handle);
            }
        }
    }
}

#[cfg(windows)]
fn to_wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Acquires an exclusive instance mutex scoped to `userdata_dir`.
/// Returns `Ok(Some(guard))` if acquired, or `Ok(None)` if already held.
#[cfg(windows)]
pub fn acquire_instance_lock(userdata_dir: &str) -> Result<Option<NamedMutexGuard>, String> {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS};
    use windows::Win32::System::Threading::CreateMutexW;

    let name = to_wide_null(&instance_mutex_name(userdata_dir));
    unsafe {
        let handle = CreateMutexW(None, false, PCWSTR(name.as_ptr()))
            .map_err(|e| format!("CreateMutexW instance lock failed: {e}"))?;
        if GetLastError() == ERROR_ALREADY_EXISTS {
            let _ = CloseHandle(handle);
            return Ok(None);
        }
        Ok(Some(NamedMutexGuard { handle }))
    }
}

/// Attempts to acquire the Windows logon-session singleton shell takeover mutex.
/// Second instances MUST degrade to read-only no-takeover when `None` is returned.
#[cfg(windows)]
pub fn try_acquire_shell_takeover_lock() -> Result<Option<NamedMutexGuard>, String> {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS};
    use windows::Win32::System::Threading::CreateMutexW;

    let name = to_wide_null(SHELL_TAKEOVER_MUTEX_NAME);
    unsafe {
        let handle = CreateMutexW(None, false, PCWSTR(name.as_ptr()))
            .map_err(|e| format!("CreateMutexW shell lock failed: {e}"))?;
        if GetLastError() == ERROR_ALREADY_EXISTS {
            let _ = CloseHandle(handle);
            return Ok(None);
        }
        Ok(Some(NamedMutexGuard { handle }))
    }
}

/// Retries acquiring the session shell takeover mutex briefly so a restarted daemon
/// can take over once an exiting `--watch` guardian finishes cleanup.
pub fn try_acquire_shell_takeover_lock_with_retry(
    max_attempts: usize,
    delay_ms: u64,
) -> Result<Option<NamedMutexGuard>, String> {
    let attempts = max_attempts.max(1);
    for i in 0..attempts {
        if let Some(guard) = try_acquire_shell_takeover_lock()? {
            return Ok(Some(guard));
        }
        if i + 1 < attempts {
            std::thread::sleep(std::time::Duration::from_millis(delay_ms));
        }
    }
    Ok(None)
}

#[cfg(windows)]
pub fn is_shell_takeover_mutex_held() -> bool {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{OpenMutexW, SYNCHRONIZATION_ACCESS_RIGHTS};

    const SYNCHRONIZE_FLAG: u32 = 0x0010_0000;
    let name = to_wide_null(SHELL_TAKEOVER_MUTEX_NAME);
    unsafe {
        if let Ok(h) = OpenMutexW(SYNCHRONIZATION_ACCESS_RIGHTS(SYNCHRONIZE_FLAG), false, PCWSTR(name.as_ptr())) {
            let _ = CloseHandle(h);
            return true;
        }
        false
    }
}

#[cfg(not(windows))]
pub struct NamedMutexGuard;

#[cfg(not(windows))]
pub fn acquire_instance_lock(_userdata_dir: &str) -> Result<Option<NamedMutexGuard>, String> {
    Ok(Some(NamedMutexGuard))
}

#[cfg(not(windows))]
pub fn try_acquire_shell_takeover_lock() -> Result<Option<NamedMutexGuard>, String> {
    Ok(Some(NamedMutexGuard))
}

#[cfg(not(windows))]
pub fn is_shell_takeover_mutex_held() -> bool {
    false
}
