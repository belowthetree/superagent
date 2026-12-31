use serde::{Deserialize, Serialize};
use std::sync::Arc;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SmtcState {
    pub available: bool,
    pub has_session: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_app_id: Option<String>,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub playback_status: String,
    pub position_ms: i64,
    pub duration_ms: i64,
    pub can_play: bool,
    pub can_pause: bool,
    pub can_next: bool,
    pub can_previous: bool,
    pub has_cover: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioDeviceInfo {
    pub id: String,
    pub name: String,
    pub is_default: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioAppSessionInfo {
    pub session_id: String,
    pub pid: u32,
    pub process_name: String,
    pub display_name: String,
    pub volume: u32,
    pub muted: bool,
    pub state: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PrivacyOccupancy {
    pub mic_in_use: bool,
    pub mic_apps: Vec<String>,
    pub camera_in_use: bool,
    pub camera_apps: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CoreAudioState {
    pub available: bool,
    pub master_volume: u32,
    pub master_muted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_device_id: Option<String>,
    pub devices: Vec<AudioDeviceInfo>,
    pub app_sessions: Vec<AudioAppSessionInfo>,
    pub privacy: PrivacyOccupancy,
}

pub trait AudioMediaCallbacks: Send + Sync {
    fn on_media_state(&self, state: SmtcState, cover_bytes: Option<Vec<u8>>);
    fn on_audio_state(&self, state: CoreAudioState);
}

#[cfg(windows)]
mod imp {
    use super::*;
    use std::collections::hash_map::DefaultHasher;
    use std::ffi::c_void;
    use std::hash::{Hash, Hasher};
    use std::path::Path;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Mutex;
    use std::thread::{self, JoinHandle};
    use windows::core::{GUID, HRESULT, Interface, PCWSTR, PWSTR};
    use windows::Media::Control::{
        GlobalSystemMediaTransportControlsSessionManager,
        GlobalSystemMediaTransportControlsSessionPlaybackStatus,
    };
    use windows::Storage::Streams::DataReader;
    use windows::Win32::Foundation::{CloseHandle, HANDLE, PROPERTYKEY, WAIT_OBJECT_0};
    use windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume;
    use windows::Win32::Media::Audio::{
        eCapture, eConsole, eRender, AudioSessionStateActive, AudioSessionStateInactive,
        IAudioSessionControl, IAudioSessionControl2, IAudioSessionManager2, IMMDevice,
        IMMDeviceEnumerator, ISimpleAudioVolume, MMDeviceEnumerator, DEVICE_STATE_ACTIVE,
    };
    use windows::Win32::System::Com::StructuredStorage::PropVariantClear;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
        COINIT_MULTITHREADED, STGM_READ,
    };
    use windows::Win32::System::Registry::{
        RegCloseKey, RegEnumKeyExW, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER,
        KEY_READ, REG_QWORD, REG_VALUE_TYPE,
    };
    use windows::Win32::System::Threading::{
        CreateEventW, OpenProcess, QueryFullProcessImageNameW, SetEvent, WaitForMultipleObjects,
        PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    const MAX_COVER_BYTES: u32 = 512 * 1024;
    const PKEY_DEVICE_FRIENDLY_NAME: PROPERTYKEY = PROPERTYKEY {
        fmtid: GUID::from_u128(0xa45c254e_df1c_4efd_8020_67d146a850e0),
        pid: 14,
    };
    const CLSID_POLICY_CONFIG: GUID = GUID::from_u128(0x870af99c_171d_4f9e_af0d_e63df40c2bc9);
    const IID_POLICY_CONFIG: GUID = GUID::from_u128(0xf8679f50_850a_41cf_9c72_430f290290c8);

    struct CoUninitGuard(bool);
    impl Drop for CoUninitGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }

    fn init_mta() -> CoUninitGuard {
        let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        CoUninitGuard(hr.is_ok())
    }

    fn hash_bytes(bytes: &[u8]) -> u64 {
        let mut h = DefaultHasher::new();
        bytes.hash(&mut h);
        h.finish()
    }

    fn read_pwstr_and_free(pw: PWSTR) -> String {
        if pw.is_null() {
            return String::new();
        }
        let s = unsafe { pw.to_string().unwrap_or_default() };
        unsafe {
            CoTaskMemFree(Some(pw.0 as *const c_void));
        }
        s
    }

    fn get_process_name(pid: u32) -> String {
        if pid == 0 {
            return "System".to_string();
        }
        let Ok(proc_h) = (unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) })
        else {
            return format!("pid-{pid}");
        };
        let mut buf = vec![0u16; 260];
        let mut size = buf.len() as u32;
        let ok = unsafe {
            QueryFullProcessImageNameW(proc_h, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut size)
        };
        unsafe {
            let _ = CloseHandle(proc_h);
        }
        if ok.is_err() || size == 0 {
            return format!("pid-{pid}");
        }
        let full = String::from_utf16_lossy(&buf[..size as usize]);
        Path::new(&full)
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| format!("pid-{pid}"))
    }

    fn read_device_friendly_name(dev: &IMMDevice) -> String {
        let Ok(store) = (unsafe { dev.OpenPropertyStore(STGM_READ) }) else {
            return "Audio Device".to_string();
        };
        let Ok(mut prop) = (unsafe { store.GetValue(&PKEY_DEVICE_FRIENDLY_NAME) }) else {
            return "Audio Device".to_string();
        };
        let out = prop.to_string();
        unsafe {
            let _ = PropVariantClear(&mut prop);
        }
        let trimmed = out.trim();
        if trimmed.is_empty() {
            "Audio Device".to_string()
        } else {
            trimmed.to_string()
        }
    }

    pub fn query_smtc_state() -> (SmtcState, Option<Vec<u8>>) {
        let _co = init_mta();
        let Ok(op) = GlobalSystemMediaTransportControlsSessionManager::RequestAsync() else {
            return (SmtcState::default(), None);
        };
        let Ok(mgr) = op.join() else {
            return (SmtcState::default(), None);
        };
        let Ok(session) = mgr.GetCurrentSession() else {
            return (
                SmtcState {
                    available: true,
                    has_session: false,
                    playback_status: "stopped".to_string(),
                    ..SmtcState::default()
                },
                None,
            );
        };
        let source_app_id = session.SourceAppUserModelId().ok().map(|s| s.to_string());
        let mut title = String::new();
        let mut artist = String::new();
        let mut album = String::new();
        let mut cover_bytes = None;

        if let Ok(props_op) = session.TryGetMediaPropertiesAsync() {
            if let Ok(props) = props_op.join() {
                title = props.Title().map(|s| s.to_string()).unwrap_or_default();
                artist = props.Artist().map(|s| s.to_string()).unwrap_or_default();
                album = props.AlbumTitle().map(|s| s.to_string()).unwrap_or_default();
                if let Ok(thumb_ref) = props.Thumbnail() {
                    if let Ok(stream_op) = thumb_ref.OpenReadAsync() {
                        if let Ok(stream) = stream_op.join() {
                            if let Ok(size) = stream.Size() {
                                let len = size.min(MAX_COVER_BYTES as u64) as u32;
                                if len > 0 {
                                    if let Ok(input) = stream.GetInputStreamAt(0) {
                                        if let Ok(reader) = DataReader::CreateDataReader(&input) {
                                            if reader.LoadAsync(len).and_then(|o| o.join()).is_ok() {
                                                let mut buf = vec![0u8; len as usize];
                                                if reader.ReadBytes(&mut buf).is_ok() {
                                                    cover_bytes = Some(buf);
                                                }
                                            }
                                            let _ = reader.Close();
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        let (playback_status, can_play, can_pause, can_next, can_previous) =
            match session.GetPlaybackInfo() {
                Ok(info) => {
                    let st = match info.PlaybackStatus().unwrap_or(
                        GlobalSystemMediaTransportControlsSessionPlaybackStatus::Closed,
                    ) {
                        GlobalSystemMediaTransportControlsSessionPlaybackStatus::Playing => "playing",
                        GlobalSystemMediaTransportControlsSessionPlaybackStatus::Paused => "paused",
                        GlobalSystemMediaTransportControlsSessionPlaybackStatus::Stopped => "stopped",
                        GlobalSystemMediaTransportControlsSessionPlaybackStatus::Changing => "changing",
                        _ => "closed",
                    };
                    let controls = info.Controls().ok();
                    (
                        st.to_string(),
                        controls.as_ref().and_then(|c| c.IsPlayEnabled().ok()).unwrap_or(false),
                        controls.as_ref().and_then(|c| c.IsPauseEnabled().ok()).unwrap_or(false),
                        controls.as_ref().and_then(|c| c.IsNextEnabled().ok()).unwrap_or(false),
                        controls.as_ref().and_then(|c| c.IsPreviousEnabled().ok()).unwrap_or(false),
                    )
                }
                Err(_) => ("stopped".to_string(), false, false, false, false),
            };

        let (position_ms, duration_ms) = match session.GetTimelineProperties() {
            Ok(tl) => {
                let pos = tl.Position().map(|d| d.Duration / 10_000).unwrap_or(0);
                let start = tl.StartTime().map(|d| d.Duration / 10_000).unwrap_or(0);
                let end = tl.EndTime().map(|d| d.Duration / 10_000).unwrap_or(0);
                (pos.max(0), (end - start).max(0))
            }
            Err(_) => (0, 0),
        };

        let has_cover = cover_bytes.is_some();
        (
            SmtcState {
                available: true,
                has_session: true,
                source_app_id,
                title,
                artist,
                album,
                playback_status,
                position_ms,
                duration_ms,
                can_play,
                can_pause,
                can_next,
                can_previous,
                has_cover,
            },
            cover_bytes,
        )
    }

    pub fn control_smtc(action: &str, position_ms: Option<i64>) -> bool {
        let _co = init_mta();
        let Ok(op) = GlobalSystemMediaTransportControlsSessionManager::RequestAsync() else {
            return false;
        };
        let Ok(mgr) = op.join() else {
            return false;
        };
        let Ok(session) = mgr.GetCurrentSession() else {
            return false;
        };
        match action {
            "play" => session.TryPlayAsync().and_then(|o| o.join()).unwrap_or(false),
            "pause" => session.TryPauseAsync().and_then(|o| o.join()).unwrap_or(false),
            "toggle" | "playPause" => session
                .TryTogglePlayPauseAsync()
                .and_then(|o| o.join())
                .unwrap_or(false),
            "next" => session.TrySkipNextAsync().and_then(|o| o.join()).unwrap_or(false),
            "previous" | "prev" => session
                .TrySkipPreviousAsync()
                .and_then(|o| o.join())
                .unwrap_or(false),
            "stop" => session.TryStopAsync().and_then(|o| o.join()).unwrap_or(false),
            "seek" => {
                let ticks = position_ms.unwrap_or(0).max(0).saturating_mul(10_000);
                session
                    .TryChangePlaybackPositionAsync(ticks)
                    .and_then(|o| o.join())
                    .unwrap_or(false)
            }
            _ => false,
        }
    }

    fn read_reg_qword(root: HKEY, name: &str) -> Option<u64> {
        let wide: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
        let mut ty = REG_VALUE_TYPE::default();
        let mut val = 0u64;
        let mut len = std::mem::size_of::<u64>() as u32;
        let res = unsafe {
            RegQueryValueExW(
                root,
                PCWSTR(wide.as_ptr()),
                None,
                Some(&mut ty),
                Some(&mut val as *mut u64 as *mut u8),
                Some(&mut len),
            )
        };
        if res.is_ok() && ty == REG_QWORD { Some(val) } else { None }
    }

    fn scan_consent_store(subpath: &str) -> Vec<String> {
        let mut apps = Vec::new();
        let wide: Vec<u16> = subpath.encode_utf16().chain(std::iter::once(0)).collect();
        let mut root = HKEY::default();
        if unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, PCWSTR(wide.as_ptr()), None, KEY_READ, &mut root) }.is_err() {
            return apps;
        }
        let mut idx = 0u32;
        loop {
            let mut name_buf = [0u16; 260];
            let mut name_len = name_buf.len() as u32;
            let rc = unsafe {
                RegEnumKeyExW(
                    root,
                    idx,
                    Some(PWSTR(name_buf.as_mut_ptr())),
                    &mut name_len,
                    None,
                    None,
                    None,
                    None,
                )
            };
            if rc.is_err() {
                break;
            }
            idx += 1;
            let name = String::from_utf16_lossy(&name_buf[..name_len as usize]);
            if name.eq_ignore_ascii_case("NonPackaged") {
                continue;
            }
            let child_path = format!(r"{subpath}\{name}");
            let wide_child: Vec<u16> = child_path.encode_utf16().chain(std::iter::once(0)).collect();
            let mut child_h = HKEY::default();
            if unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, PCWSTR(wide_child.as_ptr()), None, KEY_READ, &mut child_h) }.is_ok() {
                let start = read_reg_qword(child_h, "LastUsedTimeStart").unwrap_or(0);
                let stop = read_reg_qword(child_h, "LastUsedTimeStop").unwrap_or(1);
                unsafe {
                    let _ = RegCloseKey(child_h);
                }
                if start > 0 && stop == 0 {
                    let clean = name.split('#').next_back().unwrap_or(&name).to_string();
                    if !apps.contains(&clean) {
                        apps.push(clean);
                    }
                }
            }
        }
        unsafe {
            let _ = RegCloseKey(root);
        }
        apps
    }

    fn query_privacy_occupancy(enumerator: &IMMDeviceEnumerator) -> PrivacyOccupancy {
        let mut mic_apps = scan_consent_store(
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone",
        );
        for app in scan_consent_store(
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone\NonPackaged",
        ) {
            if !mic_apps.contains(&app) {
                mic_apps.push(app);
            }
        }
        let mut cam_apps = scan_consent_store(
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\webcam",
        );
        for app in scan_consent_store(
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\webcam\NonPackaged",
        ) {
            if !cam_apps.contains(&app) {
                cam_apps.push(app);
            }
        }

        // Cross-check active eCapture CoreAudio sessions for non-packaged mic activity.
        if let Ok(cap_dev) = unsafe { enumerator.GetDefaultAudioEndpoint(eCapture, eConsole) } {
            if let Ok(mgr) = unsafe { cap_dev.Activate::<IAudioSessionManager2>(CLSCTX_ALL, None) } {
                if let Ok(sessions) = unsafe { mgr.GetSessionEnumerator() } {
                    let count = unsafe { sessions.GetCount() }.unwrap_or(0);
                    for i in 0..count {
                        if let Ok(ctrl) = unsafe { sessions.GetSession(i) } {
                            if let Ok(state) = unsafe { ctrl.GetState() } {
                                if state == AudioSessionStateActive {
                                    if let Ok(c2) = ctrl.cast::<IAudioSessionControl2>() {
                                        if let Ok(pid) = unsafe { c2.GetProcessId() } {
                                            if pid != 0 {
                                                let pname = get_process_name(pid);
                                                if !mic_apps.contains(&pname) {
                                                    mic_apps.push(pname);
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        PrivacyOccupancy {
            mic_in_use: !mic_apps.is_empty(),
            mic_apps,
            camera_in_use: !cam_apps.is_empty(),
            camera_apps: cam_apps,
        }
    }

    pub fn query_core_audio_state() -> CoreAudioState {
        let _co = init_mta();
        let Ok(enumerator): Result<IMMDeviceEnumerator, _> =
            (unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) })
        else {
            return CoreAudioState::default();
        };
        let default_dev = unsafe { enumerator.GetDefaultAudioEndpoint(eRender, eConsole) }.ok();
        let default_id = default_dev
            .as_ref()
            .and_then(|d| unsafe { d.GetId() }.ok())
            .map(read_pwstr_and_free);

        let mut master_volume = 0u32;
        let mut master_muted = false;
        let mut app_sessions = Vec::new();
        if let Some(ref dev) = default_dev {
            if let Ok(ep_vol) = unsafe { dev.Activate::<IAudioEndpointVolume>(CLSCTX_ALL, None) } {
                if let Ok(scalar) = unsafe { ep_vol.GetMasterVolumeLevelScalar() } {
                    master_volume = (scalar.clamp(0.0, 1.0) * 100.0).round() as u32;
                }
                master_muted = unsafe { ep_vol.GetMute() }.map(|b| b.as_bool()).unwrap_or(false);
            }
            if let Ok(mgr) = unsafe { dev.Activate::<IAudioSessionManager2>(CLSCTX_ALL, None) } {
                if let Ok(sessions) = unsafe { mgr.GetSessionEnumerator() } {
                    let count = unsafe { sessions.GetCount() }.unwrap_or(0);
                    for i in 0..count {
                        let Ok(ctrl): Result<IAudioSessionControl, _> =
                            (unsafe { sessions.GetSession(i) })
                        else {
                            continue;
                        };
                        let Ok(c2) = ctrl.cast::<IAudioSessionControl2>() else {
                            continue;
                        };
                        let pid = unsafe { c2.GetProcessId() }.unwrap_or(0);
                        if pid == 0 {
                            continue;
                        }
                        let session_id = unsafe { c2.GetSessionInstanceIdentifier() }
                            .map(read_pwstr_and_free)
                            .unwrap_or_else(|_| format!("pid-{pid}-{i}"));
                        let process_name = get_process_name(pid);
                        let raw_disp = unsafe { ctrl.GetDisplayName() }
                            .map(read_pwstr_and_free)
                            .unwrap_or_default();
                        let display_name = if raw_disp.is_empty() || raw_disp.starts_with('@') {
                            process_name.clone()
                        } else {
                            raw_disp
                        };
                        let (volume, muted) = match ctrl.cast::<ISimpleAudioVolume>() {
                            Ok(sv) => {
                                let v = unsafe { sv.GetMasterVolume() }
                                    .map(|f| (f.clamp(0.0, 1.0) * 100.0).round() as u32)
                                    .unwrap_or(100);
                                let m = unsafe { sv.GetMute() }
                                    .map(|b| b.as_bool())
                                    .unwrap_or(false);
                                (v, m)
                            }
                            Err(_) => (100, false),
                        };
                        let state = match unsafe { ctrl.GetState() }.unwrap_or(AudioSessionStateInactive) {
                            s if s == AudioSessionStateActive => "active",
                            s if s == AudioSessionStateInactive => "inactive",
                            _ => "expired",
                        };
                        app_sessions.push(AudioAppSessionInfo {
                            session_id,
                            pid,
                            process_name,
                            display_name,
                            volume,
                            muted,
                            state: state.to_string(),
                        });
                    }
                }
            }
        }

        let mut devices = Vec::new();
        if let Ok(col) = unsafe { enumerator.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE) } {
            let count = unsafe { col.GetCount() }.unwrap_or(0);
            for i in 0..count {
                if let Ok(dev) = unsafe { col.Item(i) } {
                    let id = unsafe { dev.GetId() }
                        .map(read_pwstr_and_free)
                        .unwrap_or_default();
                    if id.is_empty() {
                        continue;
                    }
                    let is_default = default_id.as_deref() == Some(id.as_str());
                    let name = read_device_friendly_name(&dev);
                    devices.push(AudioDeviceInfo {
                        id,
                        name,
                        is_default,
                    });
                }
            }
        }

        let privacy = query_privacy_occupancy(&enumerator);
        CoreAudioState {
            available: true,
            master_volume,
            master_muted,
            default_device_id: default_id,
            devices,
            app_sessions,
            privacy,
        }
    }

    pub fn set_master_volume(volume_pct: u32) -> bool {
        let _co = init_mta();
        let Ok(enumerator): Result<IMMDeviceEnumerator, _> =
            (unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) })
        else {
            return false;
        };
        let Ok(dev) = (unsafe { enumerator.GetDefaultAudioEndpoint(eRender, eConsole) }) else {
            return false;
        };
        let Ok(ep_vol) = (unsafe { dev.Activate::<IAudioEndpointVolume>(CLSCTX_ALL, None) }) else {
            return false;
        };
        let scalar = (volume_pct.min(100) as f32) / 100.0;
        unsafe { ep_vol.SetMasterVolumeLevelScalar(scalar, std::ptr::null()) }.is_ok()
    }

    pub fn set_master_mute(muted: bool) -> bool {
        let _co = init_mta();
        let Ok(enumerator): Result<IMMDeviceEnumerator, _> =
            (unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) })
        else {
            return false;
        };
        let Ok(dev) = (unsafe { enumerator.GetDefaultAudioEndpoint(eRender, eConsole) }) else {
            return false;
        };
        let Ok(ep_vol) = (unsafe { dev.Activate::<IAudioEndpointVolume>(CLSCTX_ALL, None) }) else {
            return false;
        };
        unsafe { ep_vol.SetMute(muted, std::ptr::null()) }.is_ok()
    }

    pub fn set_app_volume(pid: u32, volume_pct: Option<u32>, muted: Option<bool>) -> bool {
        if pid == 0 {
            return false;
        }
        let _co = init_mta();
        let Ok(enumerator): Result<IMMDeviceEnumerator, _> =
            (unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) })
        else {
            return false;
        };
        let Ok(dev) = (unsafe { enumerator.GetDefaultAudioEndpoint(eRender, eConsole) }) else {
            return false;
        };
        let Ok(mgr) = (unsafe { dev.Activate::<IAudioSessionManager2>(CLSCTX_ALL, None) }) else {
            return false;
        };
        let Ok(sessions) = (unsafe { mgr.GetSessionEnumerator() }) else {
            return false;
        };
        let count = unsafe { sessions.GetCount() }.unwrap_or(0);
        let mut updated = false;
        for i in 0..count {
            let Ok(ctrl) = (unsafe { sessions.GetSession(i) }) else {
                continue;
            };
            let Ok(c2) = ctrl.cast::<IAudioSessionControl2>() else {
                continue;
            };
            if unsafe { c2.GetProcessId() }.unwrap_or(0) != pid {
                continue;
            }
            if let Ok(sv) = ctrl.cast::<ISimpleAudioVolume>() {
                if let Some(v) = volume_pct {
                    let scalar = (v.min(100) as f32) / 100.0;
                    if unsafe { sv.SetMasterVolume(scalar, std::ptr::null()) }.is_ok() {
                        updated = true;
                    }
                }
                if let Some(m) = muted {
                    if unsafe { sv.SetMute(m, std::ptr::null()) }.is_ok() {
                        updated = true;
                    }
                }
            }
        }
        updated
    }

    #[repr(C)]
    struct IPolicyConfigVtbl {
        base: [usize; 13], // IUnknown (3) + 10 IPolicyConfig methods before SetDefaultEndpoint
        set_default_endpoint:
            unsafe extern "system" fn(this: *mut c_void, wsz_device_id: PCWSTR, role: u32) -> HRESULT,
    }

    #[repr(C)]
    struct IPolicyConfigRaw {
        lp_vtbl: *const IPolicyConfigVtbl,
    }

    pub fn set_default_audio_device(device_id: &str) -> bool {
        if device_id.is_empty() {
            return false;
        }
        let _co = init_mta();
        let raw_unk: Result<windows::core::IUnknown, _> =
            unsafe { CoCreateInstance(&CLSID_POLICY_CONFIG, None, CLSCTX_ALL) };
        let Ok(unk) = raw_unk else {
            return false;
        };
        let mut policy_ptr: *mut c_void = std::ptr::null_mut();
        let hr = unsafe { unk.query(&IID_POLICY_CONFIG, &mut policy_ptr) };
        if hr.is_err() || policy_ptr.is_null() {
            return false;
        }
        let wide_id: Vec<u16> = device_id.encode_utf16().chain(std::iter::once(0)).collect();
        let mut ok = true;
        unsafe {
            let vtbl = (*(*(policy_ptr as *mut IPolicyConfigRaw)).lp_vtbl).set_default_endpoint;
            for role in 0u32..=2 {
                if vtbl(policy_ptr, PCWSTR(wide_id.as_ptr()), role).is_err() {
                    ok = false;
                }
            }
            // Release queried interface pointer.
            let release_fn: unsafe extern "system" fn(*mut c_void) -> u32 =
                std::mem::transmute((*(*(policy_ptr as *mut IPolicyConfigRaw)).lp_vtbl).base[2]);
            let _ = release_fn(policy_ptr);
        }
        ok
    }

    struct WorkerHandle {
        stop_event: HANDLE,
        wake_event: HANDLE,
        thread: Option<JoinHandle<()>>,
    }
    unsafe impl Send for WorkerHandle {}

    pub struct AudioMediaController {
        callbacks: Arc<dyn AudioMediaCallbacks>,
        media_enabled: Arc<AtomicBool>,
        audio_enabled: Arc<AtomicBool>,
        worker: Mutex<Option<WorkerHandle>>,
    }

    impl AudioMediaController {
        pub fn new(callbacks: Arc<dyn AudioMediaCallbacks>) -> Self {
            Self {
                callbacks,
                media_enabled: Arc::new(AtomicBool::new(false)),
                audio_enabled: Arc::new(AtomicBool::new(false)),
                worker: Mutex::new(None),
            }
        }

        pub fn set_media_enabled(&self, enabled: bool) {
            self.media_enabled.store(enabled, Ordering::Release);
            self.reconcile_worker();
        }

        pub fn set_audio_enabled(&self, enabled: bool) {
            self.audio_enabled.store(enabled, Ordering::Release);
            self.reconcile_worker();
        }

        pub fn wake(&self) {
            if let Ok(g) = self.worker.lock() {
                if let Some(ref w) = *g {
                    unsafe {
                        let _ = SetEvent(w.wake_event);
                    }
                }
            }
        }

        fn reconcile_worker(&self) {
            let need = self.media_enabled.load(Ordering::Acquire)
                || self.audio_enabled.load(Ordering::Acquire);
            if !need {
                self.stop_worker_only();
                return;
            }
            let mut guard = match self.worker.lock() {
                Ok(g) => g,
                Err(_) => return,
            };
            if let Some(ref w) = *guard {
                unsafe {
                    let _ = SetEvent(w.wake_event);
                }
                return;
            }
            let Ok(stop_event) = (unsafe { CreateEventW(None, true, false, None) }) else {
                return;
            };
            let Ok(wake_event) = (unsafe { CreateEventW(None, false, true, None) }) else {
                unsafe {
                    let _ = CloseHandle(stop_event);
                }
                return;
            };
            let stop_addr = stop_event.0 as usize;
            let wake_addr = wake_event.0 as usize;
            let media_flag = Arc::clone(&self.media_enabled);
            let audio_flag = Arc::clone(&self.audio_enabled);
            let cbs = Arc::clone(&self.callbacks);
            let spawned = thread::Builder::new()
                .name("winrt-audio-media".into())
                .spawn(move || {
                    let stop_h = HANDLE(stop_addr as *mut c_void);
                    let wake_h = HANDLE(wake_addr as *mut c_void);
                    run_loop(stop_h, wake_h, media_flag, audio_flag, cbs);
                })
                .ok();
            if let Some(t) = spawned {
                *guard = Some(WorkerHandle {
                    stop_event,
                    wake_event,
                    thread: Some(t),
                });
            } else {
                unsafe {
                    let _ = CloseHandle(stop_event);
                    let _ = CloseHandle(wake_event);
                }
            }
        }

        fn stop_worker_only(&self) {
            let taken = self.worker.lock().ok().and_then(|mut g| g.take());
            if let Some(mut w) = taken {
                unsafe {
                    let _ = SetEvent(w.stop_event);
                }
                if let Some(t) = w.thread.take() {
                    let _ = t.join();
                }
                unsafe {
                    let _ = CloseHandle(w.stop_event);
                    let _ = CloseHandle(w.wake_event);
                }
            }
        }

        pub fn stop(&self) {
            self.media_enabled.store(false, Ordering::Release);
            self.audio_enabled.store(false, Ordering::Release);
            self.stop_worker_only();
        }
    }

    impl Drop for AudioMediaController {
        fn drop(&mut self) {
            self.stop();
        }
    }

    fn run_loop(
        stop_event: HANDLE,
        wake_event: HANDLE,
        media_enabled: Arc<AtomicBool>,
        audio_enabled: Arc<AtomicBool>,
        callbacks: Arc<dyn AudioMediaCallbacks>,
    ) {
        let mut last_media_json = String::new();
        let mut last_cover_hash = 0u64;
        let mut last_audio_json = String::new();
        let handles = [stop_event, wake_event];
        loop {
            let wait = unsafe { WaitForMultipleObjects(&handles, false, 2000) };
            if wait == WAIT_OBJECT_0 {
                break;
            }
            if media_enabled.load(Ordering::Acquire) {
                let (state, cover) = query_smtc_state();
                let cover_hash = cover.as_deref().map(hash_bytes).unwrap_or(0);
                let json = serde_json::to_string(&state).unwrap_or_default();
                if json != last_media_json || cover_hash != last_cover_hash {
                    let send_cover = if cover_hash != 0 && cover_hash != last_cover_hash {
                        cover
                    } else {
                        None
                    };
                    last_media_json = json;
                    last_cover_hash = cover_hash;
                    callbacks.on_media_state(state, send_cover);
                }
            }
            if audio_enabled.load(Ordering::Acquire) {
                let state = query_core_audio_state();
                let json = serde_json::to_string(&state).unwrap_or_default();
                if json != last_audio_json {
                    last_audio_json = json;
                    callbacks.on_audio_state(state);
                }
            }
            if !media_enabled.load(Ordering::Acquire) && !audio_enabled.load(Ordering::Acquire) {
                break;
            }
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};

    pub struct AudioMediaController {
        media_enabled: AtomicBool,
        audio_enabled: AtomicBool,
    }
    impl AudioMediaController {
        pub fn new(_callbacks: Arc<dyn AudioMediaCallbacks>) -> Self {
            Self {
                media_enabled: AtomicBool::new(false),
                audio_enabled: AtomicBool::new(false),
            }
        }
        pub fn set_media_enabled(&self, enabled: bool) {
            self.media_enabled.store(enabled, Ordering::Release);
        }
        pub fn set_audio_enabled(&self, enabled: bool) {
            self.audio_enabled.store(enabled, Ordering::Release);
        }
        pub fn wake(&self) {}
        pub fn stop(&self) {
            self.media_enabled.store(false, Ordering::Release);
            self.audio_enabled.store(false, Ordering::Release);
        }
    }
    pub fn query_smtc_state() -> (SmtcState, Option<Vec<u8>>) {
        (SmtcState::default(), None)
    }
    pub fn control_smtc(_action: &str, _position_ms: Option<i64>) -> bool {
        false
    }
    pub fn query_core_audio_state() -> CoreAudioState {
        CoreAudioState::default()
    }
    pub fn set_master_volume(_volume_pct: u32) -> bool {
        false
    }
    pub fn set_master_mute(_muted: bool) -> bool {
        false
    }
    pub fn set_app_volume(_pid: u32, _volume_pct: Option<u32>, _muted: Option<bool>) -> bool {
        false
    }
    pub fn set_default_audio_device(_device_id: &str) -> bool {
        false
    }
}

pub use imp::{
    control_smtc, query_core_audio_state, query_smtc_state, set_app_volume,
    set_default_audio_device, set_master_mute, set_master_volume, AudioMediaController,
};
