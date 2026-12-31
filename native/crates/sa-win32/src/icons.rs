//! Leak-free icon extraction with 512-entry LRU cache:
//! 1) MSIX / UWP `unplated` light/dark PNG assets from `AppxManifest.xml`
//! 2) `IExtractIconW` + `SHDefExtractIconW` (NEVER uses `IShellItemImageFactory` 48MB leak)
//! 3) `PrivateExtractIconsW` / `ExtractIconExW` fallback for PE icon resources
//! 4) `WM_GETICON` (300ms timeout) fallback for live windows

use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;

const LRU_CAP: usize = 512;

struct LruCache {
    order: VecDeque<String>,
    map: HashMap<String, Option<Vec<u8>>>,
}

impl LruCache {
    fn new() -> Self {
        Self {
            order: VecDeque::new(),
            map: HashMap::new(),
        }
    }

    fn get(&mut self, key: &str) -> Option<Option<Vec<u8>>> {
        let val = self.map.get(key)?.clone();
        if let Some(pos) = self.order.iter().position(|k| k == key) {
            self.order.remove(pos);
        }
        self.order.push_back(key.to_string());
        Some(val)
    }

    fn insert(&mut self, key: String, val: Option<Vec<u8>>) {
        if self.map.contains_key(&key) {
            if let Some(pos) = self.order.iter().position(|k| k == &key) {
                self.order.remove(pos);
            }
        } else if self.order.len() >= LRU_CAP {
            if let Some(oldest) = self.order.pop_front() {
                self.map.remove(&oldest);
            }
        }
        self.order.push_back(key.clone());
        self.map.insert(key, val);
    }
}

pub struct IconExtractor {
    cache: Mutex<LruCache>,
}

impl Default for IconExtractor {
    fn default() -> Self {
        Self {
            cache: Mutex::new(LruCache::new()),
        }
    }
}

impl IconExtractor {
    pub fn extract_target_png(&self, target: &str) -> Option<Vec<u8>> {
        let key = target.trim().to_lowercase();
        if key.is_empty() || key.starts_with("\\\\") || key.starts_with("//") {
            return None;
        }
        if let Ok(mut guard) = self.cache.lock() {
            if let Some(hit) = guard.get(&key) {
                return hit;
            }
        }
        let png = extract_target_png_uncached(target);
        if let Ok(mut guard) = self.cache.lock() {
            guard.insert(key, png.clone());
        }
        png
    }

    pub fn extract_window_icon_png(&self, hwnd_raw: u64) -> Option<Vec<u8>> {
        #[cfg(windows)]
        {
            use std::ffi::c_void;
            use windows::Win32::Foundation::{HWND, LPARAM, WPARAM};
            use windows::Win32::UI::WindowsAndMessaging::{
                GetClassLongPtrW, SendMessageTimeoutW, GCLP_HICON, GCLP_HICONSM, HICON,
                ICON_BIG, ICON_SMALL2, SMTO_ABORTIFHUNG, WM_GETICON,
            };
            let hwnd = HWND(hwnd_raw as usize as *mut c_void);
            if hwnd.0.is_null() {
                return None;
            }
            let try_msg = |kind: u32| -> Option<HICON> {
                let mut res = 0usize;
                let ok = unsafe {
                    SendMessageTimeoutW(
                        hwnd,
                        WM_GETICON,
                        WPARAM(kind as usize),
                        LPARAM(0),
                        SMTO_ABORTIFHUNG,
                        300,
                        Some(&mut res),
                    )
                };
                if ok.0 != 0 && res != 0 {
                    Some(HICON(res as *mut c_void))
                } else {
                    None
                }
            };
            let hicon = try_msg(ICON_BIG)
                .or_else(|| try_msg(ICON_SMALL2))
                .or_else(|| {
                    let v = unsafe { GetClassLongPtrW(hwnd, GCLP_HICON) };
                    if v != 0 { Some(HICON(v as *mut c_void)) } else { None }
                })
                .or_else(|| {
                    let v = unsafe { GetClassLongPtrW(hwnd, GCLP_HICONSM) };
                    if v != 0 { Some(HICON(v as *mut c_void)) } else { None }
                })?;
            // Do NOT DestroyIcon icons owned by another process's window.
            crate::png::hicon_to_png(hicon, 64)
        }
        #[cfg(not(windows))]
        {
            let _ = hwnd_raw;
            None
        }
    }
}

#[cfg(windows)]
fn is_light_theme() -> bool {
    use windows::core::w;
    use windows::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_READ,
    };
    let mut hkey = HKEY::default();
    if unsafe {
        RegOpenKeyExW(
            HKEY_CURRENT_USER,
            w!(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize"),
            Some(0),
            KEY_READ,
            &mut hkey,
        )
    }
    .is_err()
    {
        return false;
    }
    let mut val = 0u32;
    let mut size = std::mem::size_of::<u32>() as u32;
    let ok = unsafe {
        RegQueryValueExW(
            hkey,
            w!("AppsUseLightTheme"),
            None,
            None,
            Some(&mut val as *mut u32 as *mut u8),
            Some(&mut size),
        )
        .is_ok()
    };
    unsafe { let _ = RegCloseKey(hkey); }
    ok && val != 0
}

#[cfg(windows)]
fn resolve_system_target(target: &str) -> Option<String> {
    use std::path::Path;
    let sys_root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into());
    let sys32 = format!(r"{sys_root}\System32");
    let local_app = std::env::var("LOCALAPPDATA").unwrap_or_default();
    let lower = target.trim().to_lowercase();
    let cands: Vec<String> = match lower.as_str() {
        "notepad.exe" | "calc.exe" | "mspaint.exe" | "control.exe" => {
            vec![format!(r"{sys32}\{lower}")]
        }
        "taskmgr.exe" => vec![format!(r"{sys32}\Taskmgr.exe")],
        "explorer.exe" => vec![format!(r"{sys_root}\explorer.exe")],
        "powershell.exe" => vec![format!(r"{sys32}\WindowsPowerShell\v1.0\powershell.exe")],
        "wt.exe" => vec![
            format!(r"{local_app}\Microsoft\WindowsApps\wt.exe"),
            format!(r"{sys32}\cmd.exe"),
        ],
        "ms-settings:" => vec![format!(r"{sys_root}\ImmersiveControlPanel\SystemSettings.exe")],
        _ => Vec::new(),
    };
    cands.into_iter().find(|p| Path::new(p).exists())
}

#[cfg(windows)]
fn try_msix_unplated_png(aumid: &str) -> Option<Vec<u8>> {
    use std::fs;
    use std::path::{Path, PathBuf};
    use windows::core::{w, PCWSTR};
    use windows::Win32::System::Registry::{
        RegCloseKey, RegEnumKeyExW, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER,
        KEY_READ,
    };

    let family = aumid.split('!').next()?.trim();
    if family.is_empty() {
        return None;
    }
    let family_lower = family.to_lowercase();
    let pkg_prefix = family_lower.split('_').next().unwrap_or(&family_lower);
    let mut base_key = HKEY::default();
    if unsafe {
        RegOpenKeyExW(
            HKEY_CURRENT_USER,
            w!(r"Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages"),
            Some(0),
            KEY_READ,
            &mut base_key,
        )
    }
    .is_err()
    {
        return None;
    }

    let mut pkg_root: Option<PathBuf> = None;
    let mut idx = 0u32;
    loop {
        let mut buf = [0u16; 256];
        let mut len = buf.len() as u32;
        if unsafe {
            RegEnumKeyExW(
                base_key,
                idx,
                Some(windows::core::PWSTR(buf.as_mut_ptr())),
                &mut len,
                None,
                None,
                None,
                None,
            )
        }
        .is_err()
        {
            break;
        }
        idx += 1;
        let sub = String::from_utf16_lossy(&buf[..len as usize]);
        let sub_lower = sub.to_lowercase();
        if sub_lower.starts_with(pkg_prefix) && sub_lower.contains(family_lower.split('_').next_back().unwrap_or("")) {
            let mut sub_key = HKEY::default();
            let sub_w: Vec<u16> = sub.encode_utf16().chain(Some(0)).collect();
            if unsafe { RegOpenKeyExW(base_key, PCWSTR(sub_w.as_ptr()), Some(0), KEY_READ, &mut sub_key) }.is_ok() {
                let mut sz = 0u32;
                let _ = unsafe { RegQueryValueExW(sub_key, w!("PackageRootFolder"), None, None, None, Some(&mut sz)) };
                if sz >= 2 {
                    let mut raw = vec![0u8; sz as usize];
                    if unsafe {
                        RegQueryValueExW(sub_key, w!("PackageRootFolder"), None, None, Some(raw.as_mut_ptr()), Some(&mut sz))
                    }
                    .is_ok()
                    {
                        let u16s: Vec<u16> = raw[..sz as usize].as_chunks::<2>().0.iter().map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
                        let end = u16s.iter().position(|&u| u == 0).unwrap_or(u16s.len());
                        pkg_root = Some(PathBuf::from(String::from_utf16_lossy(&u16s[..end])));
                    }
                }
                unsafe { let _ = RegCloseKey(sub_key); }
                if pkg_root.is_some() {
                    break;
                }
            }
        }
    }
    unsafe { let _ = RegCloseKey(base_key); }

    let root = pkg_root?;
    let manifest = fs::read_to_string(root.join("AppxManifest.xml")).ok()?;
    let rel_logo = extract_xml_attr(&manifest, "Square44x44Logo")
        .or_else(|| extract_xml_attr(&manifest, "Logo"))?;
    let logo_path = root.join(rel_logo.replace('/', "\\"));
    let parent = logo_path.parent()?;
    let stem = logo_path.file_stem()?.to_string_lossy().to_lowercase();
    let light = is_light_theme();
    let rd = fs::read_dir(parent).ok()?;
    let mut best: Option<(i32, PathBuf)> = None;
    for entry in rd.flatten() {
        let p = entry.path();
        if p.extension().and_then(|e| e.to_str()).map(|s| s.eq_ignore_ascii_case("png")) != Some(true) {
            continue;
        }
        let name = p.file_stem().and_then(|s| s.to_str()).unwrap_or("").to_lowercase();
        if !name.starts_with(&stem) {
            continue;
        }
        let score = if light && name.contains("altform-lightunplated") && name.contains("targetsize-48") {
            100
        } else if light && name.contains("altform-lightunplated") && name.contains("targetsize-64") {
            95
        } else if !light && name.contains("altform-unplated") && name.contains("targetsize-48") {
            100
        } else if !light && name.contains("altform-unplated") && name.contains("targetsize-64") {
            95
        } else if name.contains("targetsize-64") {
            85
        } else if name.contains("targetsize-48") {
            80
        } else if name.contains("scale-200") {
            70
        } else if name.contains("scale-150") {
            60
        } else if name.contains("scale-100") {
            50
        } else if name == stem {
            40
        } else {
            10
        };
        if best.as_ref().map(|b| score > b.0).unwrap_or(true) {
            best = Some((score, p));
        }
    }
    let chosen = best.map(|b| b.1).unwrap_or(logo_path);
    if Path::new(&chosen).is_file() {
        fs::read(chosen).ok()
    } else {
        None
    }
}

#[cfg(windows)]
fn extract_xml_attr(xml: &str, attr: &str) -> Option<String> {
    let pat = format!("{attr}=\"");
    let start = xml.find(&pat)? + pat.len();
    let end = xml[start..].find('"')? + start;
    Some(xml[start..end].to_string())
}

#[cfg(windows)]
fn resolve_lnk_icon(lnk_path: &str) -> Option<(String, i32)> {
    use windows::core::{Interface, PCWSTR};
    use windows::Win32::System::Com::{
        CoCreateInstance, IPersistFile, CLSCTX_INPROC_SERVER, STGM_READ,
    };
    use windows::Win32::UI::Shell::{IShellLinkW, ShellLink};
    let link: IShellLinkW = unsafe { CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).ok()? };
    let pf: IPersistFile = link.cast().ok()?;
    let w_lnk: Vec<u16> = lnk_path.encode_utf16().chain(Some(0)).collect();
    unsafe { pf.Load(PCWSTR(w_lnk.as_ptr()), STGM_READ).ok()? };
    let mut icon_buf = [0u16; 520];
    let mut icon_idx = 0i32;
    if unsafe { link.GetIconLocation(&mut icon_buf, &mut icon_idx) }.is_ok() {
        let len = icon_buf.iter().position(|&u| u == 0).unwrap_or(icon_buf.len());
        let s = String::from_utf16_lossy(&icon_buf[..len]).trim().to_string();
        if !s.is_empty() && std::path::Path::new(&s).exists() {
            return Some((s, icon_idx));
        }
    }
    let mut tgt_buf = [0u16; 520];
    if unsafe { link.GetPath(&mut tgt_buf, std::ptr::null_mut(), 0) }.is_ok() {
        let len = tgt_buf.iter().position(|&u| u == 0).unwrap_or(tgt_buf.len());
        let s = String::from_utf16_lossy(&tgt_buf[..len]).trim().to_string();
        if !s.is_empty() && std::path::Path::new(&s).exists() {
            return Some((s, 0));
        }
    }
    None
}

#[cfg(windows)]
fn extract_via_shell_or_pe(path: &str, icon_index: i32) -> Option<Vec<u8>> {
    use std::ffi::c_void;
    use windows::core::PCWSTR;
    use windows::Win32::System::Com::CoTaskMemFree;
    use windows::Win32::UI::Shell::{
        IExtractIconW, IShellFolder, SHBindToParent, SHDefExtractIconW, SHParseDisplayName,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        DestroyIcon, PrivateExtractIconsW, HICON,
    };

    let wide: Vec<u16> = path.encode_utf16().chain(Some(0)).collect();
    let lower = path.to_lowercase();
    let is_pe_res = lower.ends_with(".exe")
        || lower.ends_with(".dll")
        || lower.ends_with(".ico")
        || lower.ends_with(".cpl")
        || lower.ends_with(".mun");

    // 1) For PE resources, try PrivateExtractIconsW(64,64) first for crisp 64x64 icons.
    if is_pe_res && wide.len() <= 260 {
        let mut fixed = [0u16; 260];
        let copy_len = wide.len().min(259);
        fixed[..copy_len].copy_from_slice(&wide[..copy_len]);
        let mut hicons = [HICON::default(); 1];
        let mut ids = [0u32; 1];
        let n = unsafe {
            PrivateExtractIconsW(
                &fixed,
                icon_index,
                64,
                64,
                Some(&mut hicons),
                Some(ids.as_mut_ptr()),
                0,
            )
        };
        if n > 0 && n != u32::MAX && !hicons[0].0.is_null() {
            let png = crate::png::hicon_to_png(hicons[0], 64);
            unsafe { let _ = DestroyIcon(hicons[0]); }
            if png.is_some() {
                return png;
            }
        }
    }

    // 2) SHDefExtractIconW (zero shell image cache leak).
    let mut hicon_large = HICON::default();
    if unsafe { SHDefExtractIconW(PCWSTR(wide.as_ptr()), icon_index, 0, Some(&mut hicon_large), None, 64) }.is_ok()
        && !hicon_large.0.is_null()
    {
        let png = crate::png::hicon_to_png(hicon_large, 64);
        unsafe { let _ = DestroyIcon(hicon_large); }
        if png.is_some() {
            return png;
        }
    }

    // 3) IExtractIconW via SHBindToParent.
    let mut pidl = std::ptr::null_mut();
    let mut sfgaof = 0u32;
    if unsafe { SHParseDisplayName(PCWSTR(wide.as_ptr()), None, &mut pidl, 0, Some(&mut sfgaof)) }.is_ok()
        && !pidl.is_null()
    {
        struct PidlGuard(*mut windows::Win32::UI::Shell::Common::ITEMIDLIST);
        impl Drop for PidlGuard {
            fn drop(&mut self) {
                if !self.0.is_null() {
                    unsafe { CoTaskMemFree(Some(self.0 as *const c_void)); }
                }
            }
        }
        let _pidl_guard = PidlGuard(pidl);
        let mut child_pidl: *mut windows::Win32::UI::Shell::Common::ITEMIDLIST = std::ptr::null_mut();
        let folder_res: windows::core::Result<IShellFolder> =
            unsafe { SHBindToParent(pidl, Some(&mut child_pidl)) };
        if let Ok(folder) = folder_res {
            if !child_pidl.is_null() {
                if let Ok(ext_icon) =
                    unsafe { folder.GetUIObjectOf::<IExtractIconW>(windows::Win32::Foundation::HWND::default(), &[child_pidl as *const _], None) }
                {
                    let mut loc = [0u16; 520];
                    let mut idx = 0i32;
                    let mut flags = 0u32;
                    if unsafe { ext_icon.GetIconLocation(0, &mut loc, &mut idx, &mut flags) }.is_ok() {
                        let mut lg = HICON::default();
                        let mut sm = HICON::default();
                        if unsafe { ext_icon.Extract(PCWSTR(loc.as_ptr()), idx as u32, Some(&mut lg), Some(&mut sm), 64 | (16 << 16)) }.is_ok() {
                            let png = if !lg.0.is_null() {
                                crate::png::hicon_to_png(lg, 64)
                            } else if !sm.0.is_null() {
                                crate::png::hicon_to_png(sm, 64)
                            } else {
                                None
                            };
                            if !lg.0.is_null() { unsafe { let _ = DestroyIcon(lg); } }
                            if !sm.0.is_null() { unsafe { let _ = DestroyIcon(sm); } }
                            if png.is_some() {
                                return png;
                            }
                        }
                    }
                }
            }
        }
    }
    None
}

#[cfg(windows)]
fn extract_target_png_uncached(target: &str) -> Option<Vec<u8>> {
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED};
    let trimmed = target.trim();
    if let Some(aumid) = trimmed.strip_prefix("shell:AppsFolder\\").or_else(|| trimmed.strip_prefix("shell:appsfolder\\")) {
        if let Some(png) = try_msix_unplated_png(aumid) {
            return Some(png);
        }
    }
    let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
    let need_uninit = hr.is_ok();
    let res = (|| {
        let lower = trimmed.to_lowercase();
        if lower.ends_with(".lnk") {
            if let Some((icon_path, idx)) = resolve_lnk_icon(trimmed) {
                if let Some(png) = extract_via_shell_or_pe(&icon_path, idx) {
                    return Some(png);
                }
            }
            return extract_via_shell_or_pe(trimmed, 0);
        }
        if lower.ends_with(':') || (!std::path::Path::new(trimmed).is_absolute() && !lower.contains('\\')) {
            if let Some(sys_path) = resolve_system_target(trimmed) {
                return extract_via_shell_or_pe(&sys_path, 0);
            }
            return None;
        }
        extract_via_shell_or_pe(trimmed, 0)
    })();
    if need_uninit {
        unsafe { CoUninitialize(); }
    }
    res
}

#[cfg(not(windows))]
fn extract_target_png_uncached(_target: &str) -> Option<Vec<u8>> {
    None
}
