//! Application-agnostic host runner supporting interactive console mode and native Windows Service SCM.
use crate::logging;
use axum::Router;
use std::future::Future;
use std::net::SocketAddr;
use std::pin::Pin;
use tokio::net::TcpListener;
use tokio::sync::watch;

pub type ServiceError = Box<dyn std::error::Error + Send + Sync>;
pub type ServiceResult<T> = Result<T, ServiceError>;

pub struct PreparedServer {
    pub listener: TcpListener,
    pub router: Router,
    pub bind_addr: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LaunchMode {
    Console,
    WindowsService,
}

pub fn resolve_launch_mode<'a, I>(args: I, detected_scm: bool) -> LaunchMode
where
    I: IntoIterator<Item = &'a str>,
{
    for arg in args {
        if arg == "--console" {
            return LaunchMode::Console;
        }
        if arg == "--service" {
            return LaunchMode::WindowsService;
        }
    }
    if detected_scm {
        LaunchMode::WindowsService
    } else {
        LaunchMode::Console
    }
}

pub fn run_service<F, Fut>(default_service_name: &str, prepare: F) -> ServiceResult<()>
where
    F: FnOnce() -> Fut + Send + 'static,
    Fut: Future<Output = ServiceResult<PreparedServer>> + Send + 'static,
{
    let service_name = std::env::var("AK0_SERVICE_NAME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| default_service_name.to_string());
    let args: Vec<String> = std::env::args().skip(1).collect();
    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let mode = resolve_launch_mode(arg_refs, detect_scm_parent());

    match mode {
        LaunchMode::Console => run_console(&service_name, prepare),
        LaunchMode::WindowsService => run_windows_service(&service_name, prepare),
    }
}

fn run_console<F, Fut>(service_name: &str, prepare: F) -> ServiceResult<()>
where
    F: FnOnce() -> Fut + Send + 'static,
    Fut: Future<Output = ServiceResult<PreparedServer>> + Send + 'static,
{
    logging::set_console_echo(true);
    logging::init_from_env(service_name, None);

    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    let result = rt.block_on(async move {
        let prepared = prepare().await?;
        logging::log_line(
            "INFO",
            &format!(
                "AK0/0.3 service '{service_name}' listening on http://{}",
                prepared.bind_addr
            ),
        );
        serve_until_shutdown(prepared, wait_console_shutdown()).await
    });
    if let Err(ref err) = result {
        logging::log_line("ERROR", &format!("service failed: {err}"));
    }
    result
}

async fn serve_until_shutdown<S>(prepared: PreparedServer, shutdown: S) -> ServiceResult<()>
where
    S: Future<Output = ()> + Send + 'static,
{
    axum::serve(
        prepared.listener,
        prepared
            .router
            .into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown)
    .await?;
    Ok(())
}

async fn wait_console_shutdown() {
    #[cfg(unix)]
    {
        let ctrl_c = async {
            let _ = tokio::signal::ctrl_c().await;
        };
        let terminate = async {
            if let Ok(mut sig) =
                tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            {
                let _ = sig.recv().await;
            } else {
                std::future::pending::<()>().await;
            }
        };
        tokio::select! {
            () = ctrl_c => {},
            () = terminate => {},
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
    logging::log_line("INFO", "shutdown signal received; stopping service");
}

async fn wait_watch_shutdown(mut rx: watch::Receiver<bool>) {
    if *rx.borrow() {
        return;
    }
    while rx.changed().await.is_ok() {
        if *rx.borrow() {
            return;
        }
    }
}

#[cfg(not(windows))]
fn detect_scm_parent() -> bool {
    false
}

#[cfg(not(windows))]
fn run_windows_service<F, Fut>(service_name: &str, prepare: F) -> ServiceResult<()>
where
    F: FnOnce() -> Fut + Send + 'static,
    Fut: Future<Output = ServiceResult<PreparedServer>> + Send + 'static,
{
    run_console(service_name, prepare)
}

#[cfg(windows)]
fn detect_scm_parent() -> bool {
    win_scm::is_launched_by_scm()
}

#[cfg(windows)]
fn run_windows_service<F, Fut>(service_name: &str, prepare: F) -> ServiceResult<()>
where
    F: FnOnce() -> Fut + Send + 'static,
    Fut: Future<Output = ServiceResult<PreparedServer>> + Send + 'static,
{
    let boxed: BoxedPrepare = Box::new(move || Box::pin(prepare()));
    win_scm::run(service_name, boxed)
}

#[cfg(windows)]
type BoxedPrepare =
    Box<dyn FnOnce() -> Pin<Box<dyn Future<Output = ServiceResult<PreparedServer>> + Send>> + Send>;

#[cfg(windows)]
mod win_scm {
    use super::*;
    use std::ffi::c_void;
    use std::path::PathBuf;
    use std::ptr;
    use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_CALL_NOT_IMPLEMENTED, ERROR_SERVICE_SPECIFIC_ERROR,
        INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::Services::{
        RegisterServiceCtrlHandlerExW, SetServiceStatus, StartServiceCtrlDispatcherW,
        SERVICE_ACCEPT_SHUTDOWN, SERVICE_ACCEPT_STOP, SERVICE_CONTROL_INTERROGATE,
        SERVICE_CONTROL_SHUTDOWN, SERVICE_CONTROL_STOP, SERVICE_RUNNING, SERVICE_START_PENDING,
        SERVICE_STATUS, SERVICE_STATUS_HANDLE, SERVICE_STOPPED, SERVICE_STOP_PENDING,
        SERVICE_TABLE_ENTRYW, SERVICE_WIN32_OWN_PROCESS,
    };
    use windows_sys::Win32::System::Threading::GetCurrentProcessId;

    const WIN32_NO_ERROR: u32 = 0;

    struct PendingStart {
        service_name: String,
        prepare: BoxedPrepare,
    }

    static PENDING_START: Mutex<Option<PendingStart>> = Mutex::new(None);

    struct ScmControl {
        handle: AtomicUsize,
        shutdown_tx: watch::Sender<bool>,
        checkpoint: AtomicU32,
        status_lock: Mutex<()>,
    }

    impl ScmControl {
        fn set_status(
            &self,
            state: u32,
            controls_accepted: u32,
            win32_exit: u32,
            specific_exit: u32,
            wait_hint_ms: u32,
        ) {
            let _guard = self.status_lock.lock().unwrap_or_else(|e| e.into_inner());
            let raw_handle = self.handle.load(Ordering::Acquire);
            if raw_handle == 0 {
                return;
            }
            let checkpoint = match state {
                SERVICE_START_PENDING | SERVICE_STOP_PENDING => {
                    self.checkpoint.fetch_add(1, Ordering::SeqCst) + 1
                }
                _ => 0,
            };
            let status = SERVICE_STATUS {
                dwServiceType: SERVICE_WIN32_OWN_PROCESS,
                dwCurrentState: state,
                dwControlsAccepted: controls_accepted,
                dwWin32ExitCode: win32_exit,
                dwServiceSpecificExitCode: specific_exit,
                dwCheckPoint: checkpoint,
                dwWaitHint: wait_hint_ms,
            };
            unsafe {
                let _ = SetServiceStatus(raw_handle as SERVICE_STATUS_HANDLE, &status);
            }
        }
    }

    fn utf16_nul(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// Mirrors .NET's WindowsServiceHelpers.IsWindowsService(): true iff parent process is services.exe.
    pub(super) fn is_launched_by_scm() -> bool {
        unsafe {
            let my_pid = GetCurrentProcessId();
            let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snapshot == INVALID_HANDLE_VALUE || snapshot.is_null() {
                return false;
            }
            let mut parent_pid: Option<u32> = None;
            let mut entries: Vec<(u32, String)> = Vec::new();
            let mut entry: PROCESSENTRY32W = std::mem::zeroed();
            entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;

            if Process32FirstW(snapshot, &mut entry) != 0 {
                loop {
                    let len = entry
                        .szExeFile
                        .iter()
                        .position(|&c| c == 0)
                        .unwrap_or(entry.szExeFile.len());
                    let name = String::from_utf16_lossy(&entry.szExeFile[..len]);
                    if entry.th32ProcessID == my_pid {
                        parent_pid = Some(entry.th32ParentProcessID);
                    }
                    entries.push((entry.th32ProcessID, name));
                    if Process32NextW(snapshot, &mut entry) == 0 {
                        break;
                    }
                }
            }
            CloseHandle(snapshot);

            let Some(ppid) = parent_pid else {
                return false;
            };
            entries
                .into_iter()
                .find(|(pid, _)| *pid == ppid)
                .is_some_and(|(_, name)| name.eq_ignore_ascii_case("services.exe"))
        }
    }

    pub(super) fn run(service_name: &str, prepare: BoxedPrepare) -> ServiceResult<()> {
        // Windows Services start in C:\Windows\System32; switch CWD to the install folder first.
        let fallback_log_dir: Option<PathBuf> = std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(PathBuf::from))
            .inspect(|dir| {
                let _ = std::env::set_current_dir(dir);
            })
            .map(|dir| dir.join("logs"));

        logging::set_console_echo(false);
        logging::init_from_env(service_name, fallback_log_dir);

        {
            let mut slot = PENDING_START.lock().unwrap_or_else(|e| e.into_inner());
            *slot = Some(PendingStart {
                service_name: service_name.to_string(),
                prepare,
            });
        }

        let mut wide_name = utf16_nul(service_name);
        let table = [
            SERVICE_TABLE_ENTRYW {
                lpServiceName: wide_name.as_mut_ptr(),
                lpServiceProc: Some(service_main),
            },
            SERVICE_TABLE_ENTRYW {
                lpServiceName: ptr::null_mut(),
                lpServiceProc: None,
            },
        ];

        let ok = unsafe { StartServiceCtrlDispatcherW(table.as_ptr()) };
        if ok == 0 {
            let err = unsafe { GetLastError() };
            let msg = format!("StartServiceCtrlDispatcherW failed with Win32 error {err}");
            logging::log_line("ERROR", &msg);
            return Err(msg.into());
        }
        Ok(())
    }

    unsafe extern "system" fn service_ctrl_handler(
        control: u32,
        _event_type: u32,
        _event_data: *mut c_void,
        context: *mut c_void,
    ) -> u32 {
        if context.is_null() {
            return WIN32_NO_ERROR;
        }
        let ctrl = unsafe { &*(context as *const ScmControl) };
        match control {
            SERVICE_CONTROL_STOP | SERVICE_CONTROL_SHUTDOWN => {
                logging::log_line("INFO", "Windows Service SCM requested stop/shutdown");
                ctrl.set_status(SERVICE_STOP_PENDING, 0, WIN32_NO_ERROR, 0, 10_000);
                let _ = ctrl.shutdown_tx.send(true);
                WIN32_NO_ERROR
            }
            SERVICE_CONTROL_INTERROGATE => WIN32_NO_ERROR,
            _ => ERROR_CALL_NOT_IMPLEMENTED,
        }
    }

    unsafe extern "system" fn service_main(_argc: u32, _argv: *mut *mut u16) {
        let pending = PENDING_START
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        let Some(PendingStart {
            service_name,
            prepare,
        }) = pending
        else {
            logging::log_line("ERROR", "service_main invoked without pending start state");
            return;
        };

        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let ctrl = Arc::new(ScmControl {
            handle: AtomicUsize::new(0),
            shutdown_tx,
            checkpoint: AtomicU32::new(0),
            status_lock: Mutex::new(()),
        });
        let raw_ctx = Arc::into_raw(ctrl) as *mut c_void;
        let wide_name = utf16_nul(&service_name);
        let status_handle = unsafe {
            RegisterServiceCtrlHandlerExW(wide_name.as_ptr(), Some(service_ctrl_handler), raw_ctx)
        };
        if status_handle.is_null() {
            let err = unsafe { GetLastError() };
            logging::log_line(
                "ERROR",
                &format!("RegisterServiceCtrlHandlerExW failed with Win32 error {err}"),
            );
            let _ = unsafe { Arc::from_raw(raw_ctx as *const ScmControl) };
            return;
        }
        let ctrl_ref = unsafe { &*(raw_ctx as *const ScmControl) };
        ctrl_ref
            .handle
            .store(status_handle as usize, Ordering::Release);

        ctrl_ref.set_status(SERVICE_START_PENDING, 0, WIN32_NO_ERROR, 0, 15_000);
        logging::log_line("INFO", &format!("starting Windows Service '{service_name}'"));

        let svc_name_for_rt = service_name.clone();
        let outcome: ServiceResult<()> = (|| {
            let rt = tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()?;
            rt.block_on(async move {
                let prepared = prepare().await?;
                logging::log_line(
                    "INFO",
                    &format!(
                        "Windows Service '{svc_name_for_rt}' listening on http://{}",
                        prepared.bind_addr
                    ),
                );
                ctrl_ref.set_status(
                    SERVICE_RUNNING,
                    SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN,
                    WIN32_NO_ERROR,
                    0,
                    0,
                );
                serve_until_shutdown(prepared, wait_watch_shutdown(shutdown_rx)).await
            })
        })();

        match outcome {
            Ok(()) => {
                logging::log_line("INFO", &format!("Windows Service '{service_name}' stopped cleanly"));
                ctrl_ref.set_status(SERVICE_STOPPED, 0, WIN32_NO_ERROR, 0, 0);
            }
            Err(err) => {
                logging::log_line(
                    "ERROR",
                    &format!("Windows Service '{service_name}' failed: {err}"),
                );
                ctrl_ref.set_status(SERVICE_STOPPED, 0, ERROR_SERVICE_SPECIFIC_ERROR, 1, 0);
            }
        }
        // Safe to drop after SERVICE_STOPPED: SCM will never invoke the control handler again.
        let _ = unsafe { Arc::from_raw(raw_ctx as *const ScmControl) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::routing::get;

    #[test]
    fn launch_mode_flags_override_detection() {
        assert_eq!(resolve_launch_mode([], false), LaunchMode::Console);
        assert_eq!(resolve_launch_mode([], true), LaunchMode::WindowsService);
        assert_eq!(
            resolve_launch_mode(["--service"], false),
            LaunchMode::WindowsService
        );
        assert_eq!(
            resolve_launch_mode(["--console"], true),
            LaunchMode::Console
        );
    }

    #[test]
    fn test_runner_is_not_detected_as_scm_service() {
        assert!(!detect_scm_parent());
    }

    #[tokio::test]
    async fn graceful_shutdown_closes_server_cleanly() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let prepared = PreparedServer {
            listener,
            router: Router::new().route("/ping", get(|| async { "pong" })),
            bind_addr: addr.to_string(),
        };
        let (tx, rx) = watch::channel(false);
        let task = tokio::spawn(serve_until_shutdown(prepared, wait_watch_shutdown(rx)));
        tx.send(true).unwrap();
        task.await.unwrap().unwrap();
    }
}
