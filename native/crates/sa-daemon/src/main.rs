mod runtime;
mod server;

use sa_protocol::PROTOCOL_VERSION;
use sa_win32::{
    enable_per_monitor_dpi_awareness, run_cli_restore, run_guard_trampoline,
    run_shell_context_cli, run_watch_guardian,
};
use std::sync::OnceLock;

static CRASH_USERDATA_DIR: OnceLock<String> = OnceLock::new();

#[cfg(windows)]
unsafe extern "system" fn unhandled_exception_filter(
    _info: *const windows::Win32::System::Diagnostics::Debug::EXCEPTION_POINTERS,
) -> i32 {
    sa_win32::restore_taskband_prop();
    sa_win32::restore_all_osd_indicators();
    if let Some(dir) = CRASH_USERDATA_DIR.get() {
        let _ = sa_win32::taskbar::restore_from_ledger_or_props(dir);
    }
    // EXCEPTION_EXECUTE_HANDLER = 1
    1
}

#[cfg(windows)]
fn install_crash_handler() {
    use windows::Win32::System::Diagnostics::Debug::SetUnhandledExceptionFilter;
    unsafe {
        SetUnhandledExceptionFilter(Some(unhandled_exception_filter));
    }
}

#[cfg(not(windows))]
fn install_crash_handler() {}

fn main() {
    enable_per_monitor_dpi_awareness();
    let args: Vec<String> = std::env::args().collect();

    if args.len() < 2 {
        eprintln!("Usage: sa-native-core --serve | --shell-context ... | --guard ... | --watch ... | --restore <dir> | --version");
        std::process::exit(1);
    }

    match args[1].as_str() {
        "--version" => {
            println!(
                "{{\"name\":\"sa-native-core\",\"version\":\"{}\",\"protocolVersion\":{}}}",
                env!("CARGO_PKG_VERSION"),
                PROTOCOL_VERSION
            );
            std::process::exit(0);
        }
        "--shell-context" => {
            let code = run_shell_context_cli(&args[2..]);
            std::process::exit(code);
        }
        "--guard" => {
            let daemon_pid = args.get(2).and_then(|s| s.parse::<u32>().ok()).unwrap_or(0);
            let electron_pid = args.get(3).and_then(|s| s.parse::<u32>().ok()).unwrap_or(0);
            let userdata_dir = args.get(4).map(|s| s.as_str()).unwrap_or("");
            std::process::exit(run_guard_trampoline(daemon_pid, electron_pid, userdata_dir));
        }
        "--watch" => {
            let daemon_pid = args.get(2).and_then(|s| s.parse::<u32>().ok()).unwrap_or(0);
            let electron_pid = args.get(3).and_then(|s| s.parse::<u32>().ok()).unwrap_or(0);
            let userdata_dir = args.get(4).map(|s| s.as_str()).unwrap_or("");
            std::process::exit(run_watch_guardian(daemon_pid, electron_pid, userdata_dir));
        }
        "--restore" => {
            let userdata_dir = args.get(2).map(|s| s.as_str()).unwrap_or("");
            std::process::exit(run_cli_restore(userdata_dir));
        }
        "--serve" => {
            let _ = std::env::set_current_dir(std::env::temp_dir());
            install_crash_handler();
            match server::read_bootstrap_config_from_stdin() {
                Ok(cfg) => {
                    let _ = CRASH_USERDATA_DIR.set(cfg.userdata_dir.clone());
                    let code = server::run_server(cfg);
                    std::process::exit(code);
                }
                Err(err) => {
                    eprintln!("[sa-native-core] bootstrap error: {err}");
                    std::process::exit(2);
                }
            }
        }
        other => {
            eprintln!("[sa-native-core] unknown mode: {other}");
            std::process::exit(1);
        }
    }
}
