//! Logical drive enumeration with per-drive timeout protection against stalled SMB shares.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriveInfo {
    pub id: String,
    pub root_path: String,
    pub label: String,
    pub display_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_system: Option<String>,
    pub drive_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub free_bytes: Option<u64>,
}

#[cfg(windows)]
pub fn list_logical_drives() -> Vec<DriveInfo> {
    use std::sync::mpsc;
    use std::thread;
    use std::time::Duration;
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::{
        GetDiskFreeSpaceExW, GetDriveTypeW, GetLogicalDrives, GetVolumeInformationW,
    };
    use windows::Win32::System::Diagnostics::Debug::{
        SetThreadErrorMode, SEM_FAILCRITICALERRORS, THREAD_ERROR_MODE,
    };

    struct ErrModeGuard(THREAD_ERROR_MODE, bool);
    impl Drop for ErrModeGuard {
        fn drop(&mut self) {
            if self.1 {
                let mut ignored = THREAD_ERROR_MODE(0);
                unsafe { let _ = SetThreadErrorMode(self.0, Some(&mut ignored)); }
            }
        }
    }

    let mut old_mode = THREAD_ERROR_MODE(0);
    let changed = unsafe { SetThreadErrorMode(SEM_FAILCRITICALERRORS, Some(&mut old_mode)).is_ok() };
    let _guard = ErrModeGuard(old_mode, changed);

    let mask = unsafe { GetLogicalDrives() };
    let mut meta = Vec::new();
    for i in 0..26u8 {
        if (mask & (1u32 << i)) == 0 {
            continue;
        }
        let letter = (b'A' + i) as char;
        let root_path = format!("{letter}:\\");
        let root_w: Vec<u16> = root_path.encode_utf16().chain(Some(0)).collect();
        let dtype_raw = unsafe { GetDriveTypeW(PCWSTR(root_w.as_ptr())) };
        let drive_type = match dtype_raw {
            2 => "removable",
            3 => "fixed",
            4 => "network",
            5 => "cdrom",
            6 => "ram",
            _ => "unknown",
        };

        let mut label = String::new();
        let mut file_system = None;
        // Skip synchronous GetVolumeInformationW on network drives so disconnected SMB volumes never stall.
        if drive_type != "network" {
            let mut vol_buf = [0u16; 261];
            let mut fs_buf = [0u16; 65];
            let ok = unsafe {
                GetVolumeInformationW(
                    PCWSTR(root_w.as_ptr()),
                    Some(&mut vol_buf),
                    None,
                    None,
                    None,
                    Some(&mut fs_buf),
                )
                .is_ok()
            };
            if ok {
                let vlen = vol_buf.iter().position(|&u| u == 0).unwrap_or(vol_buf.len());
                label = String::from_utf16_lossy(&vol_buf[..vlen]).trim().to_string();
                let flen = fs_buf.iter().position(|&u| u == 0).unwrap_or(fs_buf.len());
                let fs_name = String::from_utf16_lossy(&fs_buf[..flen]).trim().to_string();
                if !fs_name.is_empty() {
                    file_system = Some(fs_name);
                }
            }
        }
        meta.push((letter, root_path, drive_type.to_string(), label, file_system));
    }

    // Query disk space concurrently with independent per-drive timeout.
    let receivers: Vec<_> = meta
        .iter()
        .map(|(_, root, dtype, _, _)| {
            let root_clone = root.clone();
            let timeout = Duration::from_millis(if dtype == "network" { 1200 } else { 3000 });
            let (tx, rx) = mpsc::sync_channel(1);
            let _ = thread::Builder::new()
                .name("sa-drive-stat".into())
                .spawn(move || {
                    let mut old = THREAD_ERROR_MODE(0);
                    let ch = unsafe {
                        SetThreadErrorMode(SEM_FAILCRITICALERRORS, Some(&mut old)).is_ok()
                    };
                    let _g = ErrModeGuard(old, ch);
                    let w: Vec<u16> = root_clone.encode_utf16().chain(Some(0)).collect();
                    let (mut avail, mut total, mut free) = (0u64, 0u64, 0u64);
                    let ok = unsafe {
                        GetDiskFreeSpaceExW(
                            PCWSTR(w.as_ptr()),
                            Some(&mut avail),
                            Some(&mut total),
                            Some(&mut free),
                        )
                        .is_ok()
                    };
                    let _ = tx.send(if ok && total > 0 {
                        Some((total, avail))
                    } else {
                        None
                    });
                });
            (rx, timeout)
        })
        .collect();

    meta.into_iter()
        .zip(receivers)
        .map(|((letter, root_path, drive_type, label, file_system), (rx, timeout))| {
            let space = rx.recv_timeout(timeout).ok().flatten();
            let default_label = match drive_type.as_str() {
                "removable" => "可移动磁盘",
                "network" => "网络驱动器",
                "cdrom" => "光驱",
                _ => "本地磁盘",
            };
            let display_name = if !label.is_empty() {
                format!("{label} ({letter}:)")
            } else {
                format!("{default_label} ({letter}:)")
            };
            DriveInfo {
                id: root_path.clone(),
                root_path,
                label: if label.is_empty() {
                    default_label.to_string()
                } else {
                    label
                },
                display_name,
                file_system,
                drive_type,
                total_bytes: space.map(|s| s.0),
                free_bytes: space.map(|s| s.1),
            }
        })
        .collect()
}

#[cfg(not(windows))]
pub fn list_logical_drives() -> Vec<DriveInfo> {
    vec![DriveInfo {
        id: "/".into(),
        root_path: "/".into(),
        label: "根目录".into(),
        display_name: "根目录 (/)".into(),
        file_system: None,
        drive_type: "fixed".into(),
        total_bytes: None,
        free_bytes: None,
    }]
}
