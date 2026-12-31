//! Comprehensive Windows application scanner:
//! 1) Classic 9 system tools
//! 2) `FOLDERID_AppsFolder` via `IShellItem2` (includes MSIX / UWP)
//! 3) Start Menu & Desktop `.lnk` / `.url` shortcuts
//! 4) Steam games (`libraryfolders.vdf` + `appmanifest_*.acf`)
//! 5) Registry Uninstall entries

use serde::{Deserialize, Serialize};
#[cfg(windows)]
use std::collections::HashSet;
#[cfg(windows)]
use std::fs;
#[cfg(windows)]
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub id: String,
    pub name: String,
    pub path: String,
    pub category: String,
}

#[cfg(windows)]
fn is_junk_name(name: &str) -> bool {
    let lower = name.to_lowercase();
    lower.contains("uninstall")
        || lower.contains("卸载")
        || lower.contains("readme")
        || lower == "help"
        || lower.contains("帮助")
}

#[cfg(windows)]
pub fn scan_applications() -> Vec<AppInfo> {
    use std::ffi::c_void;
    use windows::core::{w, Interface, GUID, PCWSTR, PWSTR};
    use windows::Win32::System::Com::{
        CoInitializeEx, CoTaskMemFree, CoUninitialize, COINIT_APARTMENTTHREADED,
    };
    use windows::Win32::Foundation::PROPERTYKEY;
    use windows::Win32::UI::Shell::{
        BHID_EnumItems, FOLDERID_AppsFolder, IEnumShellItems, IShellItem, IShellItem2,
        SHGetKnownFolderItem, KF_FLAG_DEFAULT, SIGDN_DESKTOPABSOLUTEPARSING, SIGDN_NORMALDISPLAY,
    };

    const PKEY_AUMID: PROPERTYKEY = PROPERTYKEY {
        fmtid: GUID::from_u128(0x9F4C2855_9F79_4B39_A8D0_E1D42DE1D5F3),
        pid: 5,
    };

    struct ComGuard(bool);
    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize(); }
            }
        }
    }

    unsafe fn take_pwstr(pw: PWSTR) -> Option<String> {
        if pw.0.is_null() {
            return None;
        }
        let s = pw.to_string().ok();
        CoTaskMemFree(Some(pw.0 as *const c_void));
        s
    }

    let mut apps: Vec<AppInfo> = Vec::new();
    let mut seen_names: HashSet<String> = HashSet::new();
    let mut seen_paths: HashSet<String> = HashSet::new();

    let push_app = |apps: &mut Vec<AppInfo>,
                    seen_names: &mut HashSet<String>,
                    seen_paths: &mut HashSet<String>,
                    id: String,
                    name: String,
                    target: String,
                    category: &str| {
        let name = name.trim().to_string();
        let target = target.trim().to_string();
        if name.is_empty() || target.is_empty() || is_junk_name(&name) {
            return;
        }
        let nkey = name.to_lowercase();
        let pkey = target.to_lowercase();
        if seen_paths.contains(&pkey) || (category != "system" && seen_names.contains(&nkey)) {
            return;
        }
        seen_names.insert(nkey);
        seen_paths.insert(pkey);
        apps.push(AppInfo {
            id,
            name,
            path: target,
            category: category.into(),
        });
    };

    // 1) Classic built-in Windows system tools (always present for Spotlight UX & tests).
    const BUILTINS: &[(&str, &str)] = &[
        ("记事本 (Notepad)", "notepad.exe"),
        ("计算器 (Calculator)", "calc.exe"),
        ("终端 (Windows Terminal)", "wt.exe"),
        ("PowerShell", "powershell.exe"),
        ("文件资源管理器", "explorer.exe"),
        ("画图 (Paint)", "mspaint.exe"),
        ("任务管理器", "taskmgr.exe"),
        ("控制面板", "control.exe"),
        ("系统设置", "ms-settings:"),
    ];
    for (name, target) in BUILTINS {
        push_app(
            &mut apps,
            &mut seen_names,
            &mut seen_paths,
            format!("sys:{target}"),
            (*name).into(),
            (*target).into(),
            "system",
        );
    }

    // 2) FOLDERID_AppsFolder via IShellItem2 (covers MSIX/UWP + registered desktop apps).
    let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
    let _com = ComGuard(hr.is_ok());
    if let Ok(folder) =
        unsafe { SHGetKnownFolderItem::<IShellItem>(&FOLDERID_AppsFolder, KF_FLAG_DEFAULT, None) }
    {
        if let Ok(enum_items) =
            unsafe { folder.BindToHandler::<_, IEnumShellItems>(None, &BHID_EnumItems) }
        {
            let mut batch: [Option<IShellItem>; 16] = Default::default();
            loop {
                let mut fetched = 0u32;
                let ok = unsafe { enum_items.Next(&mut batch, Some(&mut fetched)) }.is_ok();
                if !ok || fetched == 0 {
                    break;
                }
                for slot in batch.iter_mut().take(fetched as usize) {
                    if let Some(item) = slot.take() {
                        if let Ok(item2) = item.cast::<IShellItem2>() {
                            let name = unsafe { item2.GetDisplayName(SIGDN_NORMALDISPLAY) }
                                .ok()
                                .and_then(|p| unsafe { take_pwstr(p) });
                            let aumid = unsafe { item2.GetString(&PKEY_AUMID) }
                                .ok()
                                .and_then(|p| unsafe { take_pwstr(p) });
                            let parsing = unsafe { item2.GetDisplayName(SIGDN_DESKTOPABSOLUTEPARSING) }
                                .ok()
                                .and_then(|p| unsafe { take_pwstr(p) });
                            if let Some(name) = name {
                                let target = if let Some(ref id) = aumid {
                                    if id.contains('!') {
                                        format!("shell:AppsFolder\\{id}")
                                    } else if let Some(ref p) = parsing {
                                        if Path::new(p).exists() {
                                            p.clone()
                                        } else {
                                            format!("shell:AppsFolder\\{id}")
                                        }
                                    } else {
                                        format!("shell:AppsFolder\\{id}")
                                    }
                                } else if let Some(p) = parsing {
                                    if Path::new(&p).exists() {
                                        p
                                    } else {
                                        format!("shell:AppsFolder\\{p}")
                                    }
                                } else {
                                    continue;
                                };
                                let id_key = aumid
                                    .unwrap_or_else(|| target.clone())
                                    .to_lowercase();
                                push_app(
                                    &mut apps,
                                    &mut seen_names,
                                    &mut seen_paths,
                                    format!("appsfolder:{id_key}"),
                                    name,
                                    target,
                                    "app",
                                );
                            }
                        }
                    }
                    if apps.len() >= 450 {
                        break;
                    }
                }
                if apps.len() >= 450 {
                    break;
                }
            }
        }
    }

    // 3) Start Menu & Desktop `.lnk` / `.url` shortcuts.
    let program_data =
        std::env::var("ProgramData").unwrap_or_else(|_| "C:\\ProgramData".into());
    let home = std::env::var("USERPROFILE").unwrap_or_default();
    let mut shortcut_dirs = vec![PathBuf::from(program_data).join(r"Microsoft\Windows\Start Menu\Programs")];
    if !home.is_empty() {
        shortcut_dirs.push(PathBuf::from(&home).join(r"AppData\Roaming\Microsoft\Windows\Start Menu\Programs"));
        shortcut_dirs.push(PathBuf::from(&home).join("Desktop"));
    }
    for dir in shortcut_dirs {
        collect_shortcuts(&dir, 0, &mut apps, &mut seen_names, &mut seen_paths);
    }

    // 4) Steam library games.
    collect_steam_games(&mut apps, &mut seen_names, &mut seen_paths);

    // 5) Registry Uninstall desktop executables (for apps missing Start Menu shortcuts).
    collect_uninstall_apps(&mut apps, &mut seen_names, &mut seen_paths);

    // Ensure registry helpers keep clean warnings; avoid unused import warnings.
    let _ = (w!(""), PCWSTR::null());

    apps.sort_by_key(|a| a.name.to_lowercase());
    apps.truncate(500);
    apps
}

#[cfg(windows)]
fn collect_shortcuts(
    dir: &Path,
    depth: usize,
    apps: &mut Vec<AppInfo>,
    seen_names: &mut HashSet<String>,
    seen_paths: &mut HashSet<String>,
) {
    if depth > 3 || apps.len() >= 480 {
        return;
    }
    let Ok(rd) = fs::read_dir(dir) else { return };
    for entry in rd.flatten() {
        if apps.len() >= 480 {
            return;
        }
        let path = entry.path();
        if path.is_dir() {
            collect_shortcuts(&path, depth + 1, apps, seen_names, seen_paths);
            continue;
        }
        let Some(ext) = path.extension().and_then(|e| e.to_str()) else { continue };
        let lower_ext = ext.to_ascii_lowercase();
        if lower_ext != "lnk" && lower_ext != "url" {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else { continue };
        if is_junk_name(stem) {
            continue;
        }
        let target = path.to_string_lossy().to_string();
        let nkey = stem.trim().to_lowercase();
        let pkey = target.to_lowercase();
        if seen_paths.contains(&pkey) || seen_names.contains(&nkey) {
            continue;
        }
        seen_names.insert(nkey.clone());
        seen_paths.insert(pkey);
        apps.push(AppInfo {
            id: format!("{lower_ext}:{nkey}"),
            name: stem.trim().to_string(),
            path: target,
            category: "shortcut".into(),
        });
    }
}

#[cfg(windows)]
fn read_reg_string(
    root: windows::Win32::System::Registry::HKEY,
    subkey: &str,
    value: &str,
) -> Option<String> {
    use windows::core::PCWSTR;
    use windows::Win32::System::Environment::ExpandEnvironmentStringsW;
    use windows::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, KEY_READ, REG_EXPAND_SZ,
        REG_VALUE_TYPE,
    };
    let sk: Vec<u16> = subkey.encode_utf16().chain(Some(0)).collect();
    let val: Vec<u16> = value.encode_utf16().chain(Some(0)).collect();
    let mut hkey = HKEY::default();
    if unsafe { RegOpenKeyExW(root, PCWSTR(sk.as_ptr()), Some(0), KEY_READ, &mut hkey) }.is_err() {
        return None;
    }
    let mut ty = REG_VALUE_TYPE(0);
    let mut size = 0u32;
    let first = unsafe { RegQueryValueExW(hkey, PCWSTR(val.as_ptr()), None, Some(&mut ty), None, Some(&mut size)) };
    if first.is_err() || size < 2 {
        unsafe { let _ = RegCloseKey(hkey); }
        return None;
    }
    let mut buf = vec![0u8; size as usize];
    let second = unsafe {
        RegQueryValueExW(
            hkey,
            PCWSTR(val.as_ptr()),
            None,
            Some(&mut ty),
            Some(buf.as_mut_ptr()),
            Some(&mut size),
        )
    };
    unsafe { let _ = RegCloseKey(hkey); }
    if second.is_err() {
        return None;
    }
    let units: Vec<u16> = buf[..size as usize]
        .as_chunks::<2>()
        .0
        .iter()
        .map(|c| u16::from_le_bytes([c[0], c[1]]))
        .collect();
    let end = units.iter().position(|&u| u == 0).unwrap_or(units.len());
    let s = String::from_utf16_lossy(&units[..end]).trim().to_string();
    if s.is_empty() {
        return None;
    }
    if ty == REG_EXPAND_SZ {
        let src_w: Vec<u16> = s.encode_utf16().chain(Some(0)).collect();
        let req = unsafe { ExpandEnvironmentStringsW(PCWSTR(src_w.as_ptr()), None) };
        if req > 0 {
            let mut dst = vec![0u16; req as usize];
            let wrote = unsafe {
                ExpandEnvironmentStringsW(PCWSTR(src_w.as_ptr()), Some(&mut dst))
            };
            if wrote > 0 {
                let d_end = dst.iter().position(|&u| u == 0).unwrap_or(dst.len());
                let expanded = String::from_utf16_lossy(&dst[..d_end]).trim().to_string();
                if !expanded.is_empty() {
                    return Some(expanded);
                }
            }
        }
    }
    Some(s)
}

#[cfg(windows)]
fn collect_steam_games(
    apps: &mut Vec<AppInfo>,
    seen_names: &mut HashSet<String>,
    seen_paths: &mut HashSet<String>,
) {
    use windows::Win32::System::Registry::HKEY_CURRENT_USER;
    let Some(steam_path) = read_reg_string(HKEY_CURRENT_USER, r"Software\Valve\Steam", "SteamPath")
    else {
        return;
    };
    let mut libs = vec![PathBuf::from(steam_path.replace('/', "\\"))];
    let vdf_path = libs[0].join("steamapps").join("libraryfolders.vdf");
    if let Ok(text) = fs::read_to_string(&vdf_path) {
        for line in text.lines() {
            let trimmed = line.trim();
            if let Some(rest) = trimmed.strip_prefix("\"path\"") {
                if let Some(val) = rest.trim().strip_prefix('"').and_then(|s| s.strip_suffix('"')) {
                    let lib = PathBuf::from(val.replace("\\\\", "\\"));
                    if !libs.iter().any(|l| l == &lib) {
                        libs.push(lib);
                    }
                }
            }
        }
    }
    for lib in libs {
        let steamapps = lib.join("steamapps");
        let Ok(rd) = fs::read_dir(&steamapps) else { continue };
        for entry in rd.flatten() {
            let fname = entry.file_name().to_string_lossy().to_lowercase();
            if !fname.starts_with("appmanifest_") || !fname.ends_with(".acf") {
                continue;
            }
            let Ok(text) = fs::read_to_string(entry.path()) else { continue };
            let (mut appid, mut name) = (None, None);
            for line in text.lines() {
                let t = line.trim();
                if let Some(rest) = t.strip_prefix("\"appid\"") {
                    appid = rest.trim().strip_prefix('"').and_then(|s| s.strip_suffix('"')).map(|s| s.to_string());
                } else if let Some(rest) = t.strip_prefix("\"name\"") {
                    name = rest.trim().strip_prefix('"').and_then(|s| s.strip_suffix('"')).map(|s| s.to_string());
                }
            }
            if let (Some(id), Some(name)) = (appid, name) {
                if name.to_lowercase().contains("steamworks common") || name.to_lowercase().contains("proton") {
                    continue;
                }
                let target = format!("steam://rungameid/{id}");
                let nkey = name.to_lowercase();
                if !seen_names.contains(&nkey) && !seen_paths.contains(&target) {
                    seen_names.insert(nkey);
                    seen_paths.insert(target.clone());
                    apps.push(AppInfo {
                        id: format!("steam:{id}"),
                        name,
                        path: target,
                        category: "app".into(),
                    });
                }
            }
        }
    }
}

#[cfg(windows)]
fn collect_uninstall_apps(
    apps: &mut Vec<AppInfo>,
    seen_names: &mut HashSet<String>,
    seen_paths: &mut HashSet<String>,
) {
    use windows::core::PCWSTR;
    use windows::Win32::System::Registry::{
        RegCloseKey, RegEnumKeyExW, RegOpenKeyExW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE,
        KEY_READ,
    };
    let roots = [
        (HKEY_LOCAL_MACHINE, r"Software\Microsoft\Windows\CurrentVersion\Uninstall"),
        (HKEY_LOCAL_MACHINE, r"Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall"),
        (HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Uninstall"),
    ];
    for (root, path) in roots {
        let sk: Vec<u16> = path.encode_utf16().chain(Some(0)).collect();
        let mut hkey = HKEY::default();
        if unsafe { RegOpenKeyExW(root, PCWSTR(sk.as_ptr()), Some(0), KEY_READ, &mut hkey) }.is_err() {
            continue;
        }
        let mut idx = 0u32;
        loop {
            if apps.len() >= 500 {
                break;
            }
            let mut name_buf = [0u16; 256];
            let mut name_len = name_buf.len() as u32;
            let res = unsafe {
                RegEnumKeyExW(hkey, idx, Some(windows::core::PWSTR(name_buf.as_mut_ptr())), &mut name_len, None, None, None, None)
            };
            idx += 1;
            if res.is_err() {
                break;
            }
            let sub = format!("{path}\\{}", String::from_utf16_lossy(&name_buf[..name_len as usize]));
            let Some(display_name) = read_reg_string(root, &sub, "DisplayName") else { continue };
            if is_junk_name(&display_name) {
                continue;
            }
            let nkey = display_name.to_lowercase();
            if seen_names.contains(&nkey) {
                continue;
            }
            let Some(raw_icon) = read_reg_string(root, &sub, "DisplayIcon") else { continue };
            let clean = raw_icon
                .split(',')
                .next()
                .unwrap_or("")
                .trim()
                .trim_matches('"')
                .to_string();
            if !clean.to_lowercase().ends_with(".exe") || !Path::new(&clean).exists() {
                continue;
            }
            let pkey = clean.to_lowercase();
            if seen_paths.contains(&pkey) {
                continue;
            }
            seen_names.insert(nkey.clone());
            seen_paths.insert(pkey);
            apps.push(AppInfo {
                id: format!("reg:{nkey}"),
                name: display_name,
                path: clean,
                category: "app".into(),
            });
        }
        unsafe { let _ = RegCloseKey(hkey); }
    }
}

#[cfg(not(windows))]
pub fn scan_applications() -> Vec<AppInfo> {
    Vec::new()
}
