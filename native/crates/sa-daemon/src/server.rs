use crate::runtime::{DaemonRuntime, OutboundSender};
use sa_protocol::{
    constant_time_eq, encode_frame, validate_pipe_name, BootstrapConfig, Frame, FrameDecoder,
    FramePriority, FrameType, HelloRequest, HelloResponse, PriorityOutboundQueue, RpcErrorPayload,
    RpcRequest, PROTOCOL_VERSION,
};
use std::io::BufRead;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::Notify;

pub fn read_bootstrap_config_from_stdin() -> Result<BootstrapConfig, String> {
    let stdin = std::io::stdin();
    let mut line = String::new();
    {
        let mut locked = stdin.lock();
        locked
            .read_line(&mut line)
            .map_err(|e| format!("read stdin bootstrap: {e}"))?;
    }
    // Note: parent immediately closes stdin write end after sending the single bootstrap line.
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return Err("empty stdin bootstrap payload".into());
    }
    let cfg: BootstrapConfig =
        serde_json::from_str(trimmed).map_err(|e| format!("parse bootstrap json: {e}"))?;
    if cfg.protocol_version != PROTOCOL_VERSION {
        return Err(format!(
            "unsupported protocol version {} (expected {})",
            cfg.protocol_version, PROTOCOL_VERSION
        ));
    }
    if !validate_pipe_name(&cfg.pipe_name) {
        return Err("invalid pipeName prefix or characters".into());
    }
    if cfg.token.len() < 16 {
        return Err("bootstrap token too short".into());
    }
    Ok(cfg)
}

#[cfg(windows)]
mod imp {
    use super::*;
    use std::ffi::c_void;
    use tokio::net::windows::named_pipe::NamedPipeServer;
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Foundation::{
        CloseHandle, GetLastError, LocalFree, ERROR_ACCESS_DENIED, HANDLE, HLOCAL,
        INVALID_HANDLE_VALUE,
    };
    use windows::Win32::Security::Authorization::{
        ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
        SDDL_REVISION_1,
    };
    use windows::Win32::Security::{
        GetTokenInformation, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER,
        TokenUser,
    };
    use windows::Win32::Storage::FileSystem::{
        FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED, PIPE_ACCESS_DUPLEX,
    };
    use windows::Win32::System::Pipes::{
        CreateNamedPipeW, GetNamedPipeClientProcessId, PIPE_READMODE_BYTE,
        PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_WAIT,
    };
    use windows::Win32::System::Threading::{
        GetCurrentProcess, OpenProcess, OpenProcessToken, WaitForSingleObject, INFINITE,
        PROCESS_SYNCHRONIZE,
    };

    fn create_current_user_only_sd() -> Result<PSECURITY_DESCRIPTOR, String> {
        unsafe {
            let mut token = HANDLE::default();
            OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token)
                .map_err(|e| format!("OpenProcessToken: {e}"))?;

            let mut needed = 0u32;
            let _ = GetTokenInformation(token, TokenUser, None, 0, &mut needed);
            if needed == 0 {
                let _ = CloseHandle(token);
                return Err("GetTokenInformation size 0".into());
            }
            let mut buf = vec![0u8; needed as usize];
            let info_ok = GetTokenInformation(
                token,
                TokenUser,
                Some(buf.as_mut_ptr() as *mut c_void),
                needed,
                &mut needed,
            );
            let _ = CloseHandle(token);
            info_ok.map_err(|e| format!("GetTokenInformation: {e}"))?;

            let user = &*(buf.as_ptr() as *const TOKEN_USER);
            let mut sid_str = PWSTR::null();
            ConvertSidToStringSidW(user.User.Sid, &mut sid_str)
                .map_err(|e| format!("ConvertSidToStringSidW: {e}"))?;
            let sid = sid_str.to_string().map_err(|e| format!("SID utf16: {e}"))?;
            let _ = LocalFree(Some(HLOCAL(sid_str.0 as *mut c_void)));

            // Grant generic all ONLY to current user SID.
            let sddl = format!("D:(A;;GA;;;{sid})");
            let sddl_w: Vec<u16> = sddl.encode_utf16().chain(std::iter::once(0)).collect();
            let mut sd = PSECURITY_DESCRIPTOR::default();
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                PCWSTR(sddl_w.as_ptr()),
                SDDL_REVISION_1,
                &mut sd,
                None,
            )
            .map_err(|e| format!("ConvertStringSecurityDescriptor: {e}"))?;
            Ok(sd)
        }
    }

    fn create_secure_first_instance_pipe(pipe_name: &str) -> Result<HANDLE, String> {
        let sd = create_current_user_only_sd()?;
        let wide_name: Vec<u16> = pipe_name.encode_utf16().chain(std::iter::once(0)).collect();
        let sa = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: sd.0,
            bInheritHandle: false.into(),
        };
        unsafe {
            let handle = CreateNamedPipeW(
                PCWSTR(wide_name.as_ptr()),
                PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE | FILE_FLAG_OVERLAPPED,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                1,
                64 * 1024,
                64 * 1024,
                0,
                Some(&sa),
            );
            let _ = LocalFree(Some(HLOCAL(sd.0)));
            if handle == INVALID_HANDLE_VALUE || handle.0.is_null() {
                let err = GetLastError();
                if err == ERROR_ACCESS_DENIED {
                    return Err("pipe creation denied (possible squatting attempt)".into());
                }
                return Err(format!("CreateNamedPipeW failed: {:?}", err));
            }
            Ok(handle)
        }
    }

    fn read_peer_pid(server: &NamedPipeServer) -> Option<u32> {
        use std::os::windows::io::AsRawHandle;
        let mut pid = 0u32;
        let ok = unsafe { GetNamedPipeClientProcessId(HANDLE(server.as_raw_handle()), &mut pid) };
        if ok.is_ok() {
            Some(pid)
        } else {
            None
        }
    }

    fn spawn_electron_watcher(electron_pid: u32, runtime: Arc<DaemonRuntime>) {
        if electron_pid == 0 {
            return;
        }
        let _ = std::thread::Builder::new()
            .name("electron-watch".into())
            .spawn(move || unsafe {
                if let Ok(h) = OpenProcess(PROCESS_SYNCHRONIZE, false, electron_pid) {
                    let _ = WaitForSingleObject(h, INFINITE);
                    let _ = CloseHandle(h);
                }
                if !runtime.shutdown_flag.load(Ordering::Acquire) {
                    runtime.shutdown_flag.store(true, Ordering::Release);
                    runtime.graceful_shutdown();
                    runtime.shutdown_notify.notify_waiters();
                }
            });
    }

    pub fn run_server(cfg: BootstrapConfig) -> i32 {
        let pipe_handle = match create_secure_first_instance_pipe(&cfg.pipe_name) {
            Ok(h) => h,
            Err(err) => {
                eprintln!("[sa-native-core] {err}");
                return 3;
            }
        };

        let outbound_queue = Arc::new(Mutex::new(PriorityOutboundQueue::new()));
        let outbound_notify = Arc::new(Notify::new());
        let outbound = OutboundSender::new(Arc::clone(&outbound_queue), Arc::clone(&outbound_notify));

        let runtime = match DaemonRuntime::start(&cfg, outbound.clone()) {
            Ok(rt) => Arc::new(rt),
            Err(err) => {
                unsafe {
                    let _ = CloseHandle(pipe_handle);
                }
                eprintln!("[sa-native-core] runtime init failed: {err}");
                return 4;
            }
        };

        spawn_electron_watcher(cfg.electron_pid, Arc::clone(&runtime));

        let tokio_rt = match tokio::runtime::Builder::new_current_thread()
            .enable_io()
            .enable_time()
            .build()
        {
            Ok(r) => r,
            Err(err) => {
                runtime.graceful_shutdown();
                unsafe {
                    let _ = CloseHandle(pipe_handle);
                }
                eprintln!("[sa-native-core] tokio runtime init failed: {err}");
                return 5;
            }
        };

        let expected_token = cfg.token.clone();
        let expected_pid = cfg.electron_pid;
        let has_shell_lock = runtime.has_shell_lock;

        let rt_async = Arc::clone(&runtime);
        let exit_code = tokio_rt.block_on(async move {
            let runtime = rt_async;
            let server = match unsafe { NamedPipeServer::from_raw_handle(pipe_handle.0 as _) } {
                Ok(s) => s,
                Err(err) => {
                    eprintln!("[sa-native-core] NamedPipeServer::from_raw_handle: {err}");
                    return 6;
                }
            };

            let connect_res = tokio::select! {
                r = tokio::time::timeout(Duration::from_millis(10_000), server.connect()) => r,
                _ = runtime.shutdown_notify.notified() => return 0,
            };
            match connect_res {
                Ok(Ok(())) => {}
                _ => {
                    eprintln!("[sa-native-core] pipe connect timeout or failed");
                    return 7;
                }
            }

            if expected_pid > 0 {
                match read_peer_pid(&server) {
                    Some(peer_pid) if peer_pid == expected_pid => {}
                    other => {
                        eprintln!(
                            "[sa-native-core] rejected peer pid {:?} (expected {})",
                            other, expected_pid
                        );
                        return 8;
                    }
                }
            }

            let (mut reader, mut writer) = tokio::io::split(server);
            let mut decoder = FrameDecoder::new();
            let mut tmp = vec![0u8; 16 * 1024];

            // Enforce 3000ms hello handshake deadline.
            let hello_frame = tokio::time::timeout(Duration::from_millis(3000), async {
                loop {
                    if let Ok(Some(f)) = decoder.next_frame() {
                        return Some(f);
                    }
                    match reader.read(&mut tmp).await {
                        Ok(0) | Err(_) => return None,
                        Ok(n) => decoder.push(&tmp[..n]),
                    }
                }
            })
            .await;

            let Some(hello_frame) = hello_frame.ok().flatten() else {
                eprintln!("[sa-native-core] hello handshake timed out");
                return 9;
            };
            if hello_frame.frame_type != FrameType::Req {
                return 9;
            }
            let Ok(rpc_req) = serde_json::from_slice::<RpcRequest>(&hello_frame.payload) else {
                return 9;
            };
            if rpc_req.method != "hello" {
                return 9;
            }
            let Ok(hello) = serde_json::from_value::<HelloRequest>(rpc_req.params) else {
                return 9;
            };

            let auth_ok = hello.protocol_version == PROTOCOL_VERSION
                && constant_time_eq(hello.token.as_bytes(), expected_token.as_bytes())
                && (expected_pid == 0 || hello.pid == expected_pid);

            let resp = HelloResponse {
                ok: auth_ok,
                daemon_pid: std::process::id(),
                protocol_version: PROTOCOL_VERSION,
                has_shell_lock,
                error: if auth_ok {
                    None
                } else {
                    Some("unauthorized".into())
                },
            };
            let resp_frame = Frame::json(
                if auth_ok {
                    FrameType::ResOk
                } else {
                    FrameType::ResErr
                },
                FramePriority::High,
                hello_frame.req_id,
                &resp,
            );
            if let Ok(f) = resp_frame {
                if let Ok(bytes) = encode_frame(&f) {
                    let _ = writer.write_all(&bytes).await;
                    let _ = writer.flush().await;
                }
            }
            if !auth_ok {
                return 10;
            }

            let w_queue = Arc::clone(&outbound_queue);
            let w_notify = Arc::clone(&outbound_notify);
            let w_shutdown = Arc::clone(&runtime.shutdown_flag);
            let w_shutdown_notify = Arc::clone(&runtime.shutdown_notify);

            let write_task = tokio::spawn(async move {
                loop {
                    let next = w_queue.lock().ok().and_then(|mut q| q.pop_next());
                    if let Some(frame) = next {
                        if let Ok(bytes) = encode_frame(&frame) {
                            if writer.write_all(&bytes).await.is_err() {
                                break;
                            }
                            if w_queue.lock().map(|q| q.is_empty()).unwrap_or(true) {
                                let _ = writer.flush().await;
                            }
                        }
                        continue;
                    }
                    if w_shutdown.load(Ordering::Acquire) {
                        break;
                    }
                    tokio::select! {
                        _ = w_notify.notified() => {}
                        _ = w_shutdown_notify.notified() => {}
                    }
                }
                let _ = writer.flush().await;
            });

            let mut break_for_shutdown = false;
            loop {
                while let Ok(Some(frame)) = decoder.next_frame() {
                    match frame.frame_type {
                        FrameType::Ping => {
                            let ts = if frame.payload.len() == 8 {
                                u64::from_le_bytes(frame.payload.try_into().unwrap())
                            } else {
                                0
                            };
                            outbound.send(Frame::pong(ts));
                        }
                        FrameType::Req => {
                            let req_id = frame.req_id;
                            let req_res = serde_json::from_slice::<RpcRequest>(&frame.payload);
                            match req_res {
                                Ok(req) => {
                                    // Filter stale layoutEpoch frames synchronously in arrival order.
                                    if !runtime.prepare_layout_epoch(&req) {
                                        if req_id != 0 {
                                            if let Ok(res_frame) = Frame::json(
                                                FrameType::ResOk,
                                                FramePriority::Normal,
                                                req_id,
                                                &serde_json::json!({ "ok": true, "coalesced": true }),
                                            ) {
                                                outbound.send(res_frame);
                                            }
                                        }
                                        continue;
                                    }

                                    let is_shutdown = req.method == "lifecycle.shutdown";
                                    let rt_ref = Arc::clone(&runtime);
                                    let out_ref = outbound.clone();
                                    if is_shutdown {
                                        let reply_res = rt_ref.handle_rpc(req, req_id).await;
                                        if req_id != 0 {
                                            match reply_res {
                                                Ok(val) => {
                                                    if let Ok(res_frame) = Frame::json(
                                                        FrameType::ResOk,
                                                        FramePriority::High,
                                                        req_id,
                                                        &val,
                                                    ) {
                                                        out_ref.send(res_frame);
                                                    }
                                                }
                                                Err(err_payload) => {
                                                    if let Ok(res_frame) = Frame::json(
                                                        FrameType::ResErr,
                                                        FramePriority::High,
                                                        req_id,
                                                        &err_payload,
                                                    ) {
                                                        out_ref.send(res_frame);
                                                    }
                                                }
                                            }
                                        }
                                        break_for_shutdown = true;
                                        break;
                                    }

                                    // Dispatch non-shutdown RPCs asynchronously so pipe-ipc never blocks on Explorer.
                                    tokio::spawn(async move {
                                        let reply_res = rt_ref.handle_rpc(req, req_id).await;
                                        if req_id == 0 {
                                            // Fire-and-forget notification: skip redundant reply frame.
                                            return;
                                        }
                                        match reply_res {
                                            Ok(val) => {
                                                if let Ok(res_frame) = Frame::json(
                                                    FrameType::ResOk,
                                                    FramePriority::Normal,
                                                    req_id,
                                                    &val,
                                                ) {
                                                    out_ref.send(res_frame);
                                                }
                                            }
                                            Err(err_payload) => {
                                                if let Ok(res_frame) = Frame::json(
                                                    FrameType::ResErr,
                                                    FramePriority::Normal,
                                                    req_id,
                                                    &err_payload,
                                                ) {
                                                    out_ref.send(res_frame);
                                                }
                                            }
                                        }
                                    });
                                }
                                Err(e) => {
                                    if req_id != 0 {
                                        let err = RpcErrorPayload {
                                            code: "invalid_json".into(),
                                            message: e.to_string(),
                                            retryable: false,
                                        };
                                        if let Ok(res_frame) = Frame::json(
                                            FrameType::ResErr,
                                            FramePriority::Normal,
                                            req_id,
                                            &err,
                                        ) {
                                            outbound.send(res_frame);
                                        }
                                    }
                                }
                            }
                        }
                        _ => {}
                    }
                }

                if break_for_shutdown || runtime.shutdown_flag.load(Ordering::Acquire) {
                    break;
                }

                tokio::select! {
                    read_res = reader.read(&mut tmp) => {
                        match read_res {
                            Ok(0) | Err(_) => break,
                            Ok(n) => {
                                decoder.push(&tmp[..n]);
                            }
                        }
                    }
                    _ = runtime.shutdown_notify.notified() => break,
                }
            }

            runtime.shutdown_flag.store(true, Ordering::Release);
            runtime.shutdown_notify.notify_waiters();
            // Resolves immediately once write_task flushes the final frame.
            let _ = tokio::time::timeout(Duration::from_millis(250), write_task).await;
            0
        });

        runtime.graceful_shutdown();
        exit_code
    }
}

#[cfg(windows)]
pub use imp::run_server;

#[cfg(not(windows))]
pub fn run_server(_cfg: BootstrapConfig) -> i32 {
    eprintln!("[sa-native-core] named pipe server is only supported on Windows");
    1
}
