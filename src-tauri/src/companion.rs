use serde::{Deserialize, Serialize};
use std::{
    fs::{self, File, OpenOptions},
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

#[cfg(target_os = "windows")]
use std::os::windows::fs::OpenOptionsExt;
#[cfg(unix)]
use std::os::{fd::AsRawFd, unix::process::CommandExt};
#[cfg(target_os = "macos")]
use tauri::ActivationPolicy;
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, PhysicalPosition, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent,
};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use tauri_plugin_updater::UpdaterExt;
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

const WINDOW_LABEL: &str = "main";
const DEFAULT_WIDTH: u32 = 720;
const DEFAULT_HEIGHT: u32 = 760;
const MIN_WIDTH: f64 = 480.0;
const MIN_HEIGHT: f64 = 560.0;
const LISTEN_FD: i32 = 5;
const STOP_TIMEOUT: Duration = Duration::from_secs(5);
const START_TIMEOUT: Duration = Duration::from_secs(15);
const RESTART_DELAY: Duration = Duration::from_secs(2);
const GLOBAL_SHORTCUT_WARNING: &str =
    "Warning: global shortcut is unavailable; tray and window controls remain active";

fn register_global_shortcut_fail_soft<E>(
    register: impl FnOnce() -> Result<(), E>,
    warn: impl FnOnce(&'static str),
) -> bool {
    match register() {
        Ok(()) => true,
        Err(_) => {
            warn(GLOBAL_SHORTCUT_WARNING);
            false
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct WindowPreferences {
    width: u32,
    height: u32,
    x: Option<i32>,
    y: Option<i32>,
    always_on_top: bool,
}

impl Default for WindowPreferences {
    fn default() -> Self {
        Self {
            width: DEFAULT_WIDTH,
            height: DEFAULT_HEIGHT,
            x: None,
            y: None,
            always_on_top: false,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RuntimeDescriptorForActivation {
    schema_version: u8,
    pid: u32,
    origin: String,
    token: String,
    service_version: String,
    protocol_min: u8,
    protocol_max: u8,
    started_at: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeDescriptor<'a> {
    schema_version: u8,
    pid: u32,
    origin: &'a str,
    token: &'a str,
    service_version: &'a str,
    protocol_min: u8,
    protocol_max: u8,
    started_at: &'a str,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ServicePidRecord {
    pid: u32,
    node_path: PathBuf,
    server_path: PathBuf,
}

struct CompanionState {
    child_pid: Mutex<Option<u32>>,
    intentional_stop: AtomicBool,
    generation: AtomicU64,
    lifecycle: Mutex<()>,
    initial_listener: Mutex<Option<TcpListener>>,
    _instance_lock: File,
    app_root: PathBuf,
    node_path: PathBuf,
    server_path: PathBuf,
    data_directory: PathBuf,
    log_path: PathBuf,
    pid_record_path: PathBuf,
    runtime_path: PathBuf,
    window_state_path: PathBuf,
    origin: String,
    port: u16,
    token: String,
    web_token: String,
    service_version: String,
    window_preferences: Mutex<WindowPreferences>,
    pending_open_target: Mutex<Option<BoardOpenTarget>>,
    status_menu: Mutex<Option<MenuItem<tauri::Wry>>>,
    always_on_top_menu: Mutex<Option<CheckMenuItem<tauri::Wry>>>,
}

impl CompanionState {
    #[allow(clippy::too_many_arguments)]
    fn new(
        instance_lock: File,
        listener: TcpListener,
        app_root: PathBuf,
        node_path: PathBuf,
        data_directory: PathBuf,
        log_directory: PathBuf,
        port: u16,
        token: String,
        web_token: String,
        service_version: String,
    ) -> Self {
        let server_path = app_root.join("server/index.mjs");
        let runtime_path = data_directory.join("runtime-descriptor.json");
        let window_state_path = data_directory.join("companion-window.json");
        let window_preferences = read_window_preferences(&window_state_path);
        Self {
            child_pid: Mutex::new(None),
            intentional_stop: AtomicBool::new(false),
            generation: AtomicU64::new(0),
            lifecycle: Mutex::new(()),
            initial_listener: Mutex::new(Some(listener)),
            _instance_lock: instance_lock,
            app_root,
            node_path,
            server_path,
            pid_record_path: data_directory.join("companion-service.json"),
            runtime_path,
            window_state_path,
            data_directory,
            log_path: log_directory.join("codex-taskboard-companion.log"),
            origin: format!("http://127.0.0.1:{port}"),
            port,
            token,
            web_token,
            service_version,
            window_preferences: Mutex::new(window_preferences),
            pending_open_target: Mutex::new(None),
            status_menu: Mutex::new(None),
            always_on_top_menu: Mutex::new(None),
        }
    }
}

#[cfg(unix)]
fn acquire_instance_lock(path: &Path) -> Result<Option<File>, std::io::Error> {
    let file = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .open(path)?;
    let result = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    if result == 0 {
        Ok(Some(file))
    } else {
        let error = std::io::Error::last_os_error();
        if error.kind() == std::io::ErrorKind::WouldBlock {
            Ok(None)
        } else {
            Err(error)
        }
    }
}

#[cfg(target_os = "windows")]
fn acquire_instance_lock(path: &Path) -> Result<Option<File>, std::io::Error> {
    match OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .share_mode(0)
        .open(path)
    {
        Ok(file) => Ok(Some(file)),
        Err(error) if error.raw_os_error() == Some(32) => Ok(None),
        Err(error) => Err(error),
    }
}

fn random_token() -> Result<String, String> {
    let mut bytes = [0_u8; 32];
    getrandom::fill(&mut bytes).map_err(|error| error.to_string())?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn reserve_loopback_port() -> Result<(TcpListener, u16), String> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|error| error.to_string())?;
    let port = listener
        .local_addr()
        .map_err(|error| error.to_string())?
        .port();
    Ok((listener, port))
}

fn append_log(state: &CompanionState, message: &str) {
    let timestamp = OffsetDateTime::now_utc()
        .format(&Rfc3339)
        .unwrap_or_else(|_| "unknown-time".into());
    let mut options = OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    if let Ok(mut file) = options.open(&state.log_path) {
        let redacted = message
            .replace(&state.token, "[REDACTED_OWNER_TOKEN]")
            .replace(&state.web_token, "[REDACTED_WEB_TOKEN]");
        let _ = writeln!(file, "[{timestamp}] {redacted}");
    }
}

fn read_window_preferences(path: &Path) -> WindowPreferences {
    fs::read_to_string(path)
        .ok()
        .and_then(|content| serde_json::from_str(&content).ok())
        .filter(|preferences: &WindowPreferences| {
            preferences.width >= MIN_WIDTH as u32
                && preferences.height >= MIN_HEIGHT as u32
                && preferences.width <= 4096
                && preferences.height <= 4096
        })
        .unwrap_or_default()
}

fn persist_window_preferences(state: &CompanionState) {
    let preferences = state.window_preferences.lock().unwrap().clone();
    if let Ok(content) = serde_json::to_vec(&preferences) {
        let temporary = state.window_state_path.with_extension("json.tmp");
        if fs::write(&temporary, content).is_ok() {
            let _ = fs::rename(temporary, &state.window_state_path);
        }
    }
}

fn write_owner_only(path: &Path, content: &[u8]) -> Result<(), String> {
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| "Runtime descriptor path has no valid file name".to_string())?;
    let nonce = random_token()?;
    let temporary = path.with_file_name(format!(".{file_name}.{}.tmp", &nonce[..16]));
    let mut options = OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let result = (|| {
        let mut file = options
            .open(&temporary)
            .map_err(|error| error.to_string())?;
        file.write_all(content).map_err(|error| error.to_string())?;
        file.sync_all().map_err(|error| error.to_string())?;
        drop(file);
        fs::rename(&temporary, path).map_err(|error| error.to_string())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn publish_runtime_descriptor(state: &CompanionState, pid: u32) -> Result<(), String> {
    let started_at = OffsetDateTime::now_utc()
        .format(&Rfc3339)
        .map_err(|error| error.to_string())?;
    let descriptor = RuntimeDescriptor {
        schema_version: 2,
        pid,
        origin: &state.origin,
        token: &state.token,
        service_version: &state.service_version,
        protocol_min: 1,
        protocol_max: 1,
        started_at: &started_at,
    };
    let content = serde_json::to_vec(&descriptor).map_err(|error| error.to_string())?;
    write_owner_only(&state.runtime_path, &content)
}

fn clear_runtime_descriptor(state: &CompanionState, pid: u32) {
    let matches = fs::read_to_string(&state.runtime_path)
        .ok()
        .and_then(|content| serde_json::from_str::<RuntimeDescriptorForActivation>(&content).ok())
        .is_some_and(|descriptor| descriptor.pid == pid && descriptor.token == state.token);
    if matches {
        let _ = fs::remove_file(&state.runtime_path);
    }
}

fn restrict_private_directory(path: &Path) -> Result<(), std::io::Error> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

fn write_pid_record(state: &CompanionState, pid: u32) -> Result<(), String> {
    let record = ServicePidRecord {
        pid,
        node_path: state.node_path.clone(),
        server_path: state.server_path.clone(),
    };
    let content = serde_json::to_vec(&record).map_err(|error| error.to_string())?;
    fs::write(&state.pid_record_path, content).map_err(|error| error.to_string())
}

fn clear_pid_record(state: &CompanionState, pid: u32) {
    let matches = fs::read_to_string(&state.pid_record_path)
        .ok()
        .and_then(|content| serde_json::from_str::<ServicePidRecord>(&content).ok())
        .is_some_and(|record| record.pid == pid);
    if matches {
        let _ = fs::remove_file(&state.pid_record_path);
    }
}

#[cfg(unix)]
fn process_is_running(pid: u32) -> bool {
    unsafe { libc::kill(pid as i32, 0) == 0 }
}

#[cfg(target_os = "windows")]
fn process_is_running(pid: u32) -> bool {
    Command::new("tasklist.exe")
        .args(["/FI", &format!("PID eq {pid}"), "/NH"])
        .output()
        .is_ok_and(|output| String::from_utf8_lossy(&output.stdout).contains(&pid.to_string()))
}

fn wait_for_process_exit(pid: u32, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while process_is_running(pid) && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(100));
    }
    !process_is_running(pid)
}

#[cfg(unix)]
fn terminate_process_group(pid: u32) {
    unsafe {
        libc::kill(-(pid as i32), libc::SIGTERM);
    }
    if !wait_for_process_exit(pid, STOP_TIMEOUT) {
        unsafe {
            libc::kill(-(pid as i32), libc::SIGKILL);
        }
        let _ = wait_for_process_exit(pid, Duration::from_secs(1));
    }
}

#[cfg(target_os = "windows")]
fn terminate_process_group(pid: u32) {
    if process_is_running(pid) {
        let _ = Command::new("taskkill.exe")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .status();
    }
}

#[cfg(unix)]
fn process_matches_record(record: &ServicePidRecord) -> bool {
    Command::new("/bin/ps")
        .args(["-p", &record.pid.to_string(), "-o", "command="])
        .output()
        .is_ok_and(|output| {
            let command = String::from_utf8_lossy(&output.stdout);
            command.contains(&*record.node_path.to_string_lossy())
                && command.contains(&*record.server_path.to_string_lossy())
        })
}

#[cfg(target_os = "windows")]
fn process_matches_record(record: &ServicePidRecord) -> bool {
    Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            &format!(
                "(Get-CimInstance Win32_Process -Filter 'ProcessId = {}').CommandLine",
                record.pid
            ),
        ])
        .output()
        .is_ok_and(|output| {
            let command = String::from_utf8_lossy(&output.stdout);
            command.contains(&*record.node_path.to_string_lossy())
                && command.contains(&*record.server_path.to_string_lossy())
        })
}

fn stop_recorded_service(state: &CompanionState) {
    let record = fs::read_to_string(&state.pid_record_path)
        .ok()
        .and_then(|content| serde_json::from_str::<ServicePidRecord>(&content).ok());
    if let Some(record) = record {
        if process_matches_record(&record) {
            append_log(
                state,
                &format!("Stopping verified stale local service {}", record.pid),
            );
            terminate_process_group(record.pid);
        }
    }
    let _ = fs::remove_file(&state.pid_record_path);
}

fn set_service_status(state: &CompanionState, text: &str) {
    if let Some(item) = state.status_menu.lock().unwrap().as_ref() {
        let _ = item.set_text(text);
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BoardOpenTarget {
    project_id: Option<String>,
    task_id: Option<String>,
    task_identifier: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WindowControlEnvelope {
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    target: Option<BoardOpenTarget>,
}

enum WindowControlMessage {
    Show(Option<BoardOpenTarget>),
    Hide,
}

fn window_control_message(line: &str) -> Option<WindowControlMessage> {
    let Ok(envelope) = serde_json::from_str::<WindowControlEnvelope>(line) else {
        return None;
    };
    if let Some(target) = &envelope.target {
        let valid_project = target.project_id.as_ref().is_none_or(|project_id| {
            !project_id.is_empty()
                && project_id.len() <= 64
                && project_id
                    .bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
        });
        let valid_task_id = target.task_id.as_ref().is_none_or(|task_id| {
            !task_id.is_empty()
                && task_id.len() <= 256
                && task_id
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"-._:/".contains(&byte))
        });
        let valid_identifier = target.task_identifier.as_ref().is_none_or(|identifier| {
            !identifier.is_empty()
                && identifier.len() <= 256
                && identifier
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"-._:".contains(&byte))
        });
        if !valid_project || !valid_task_id || !valid_identifier {
            return None;
        }
    }
    match envelope.kind.as_str() {
        "taskboard.window.show" => Some(WindowControlMessage::Show(envelope.target)),
        "taskboard.window.hide" if envelope.target.is_none() => Some(WindowControlMessage::Hide),
        _ => None,
    }
}

fn watch_service_output<R: Read + Send + 'static>(
    reader: R,
    is_stderr: bool,
    app: AppHandle,
    state: Arc<CompanionState>,
    ready: Option<mpsc::Sender<()>>,
) {
    thread::spawn(move || {
        let mut ready = ready;
        for line in BufReader::new(reader).lines().map_while(Result::ok) {
            if !is_stderr {
                match window_control_message(&line) {
                    Some(WindowControlMessage::Show(target)) => {
                        if let Some(target) = target {
                            *state.pending_open_target.lock().unwrap() = Some(target);
                        }
                        show_target_and_focus(&app, &state);
                        continue;
                    }
                    Some(WindowControlMessage::Hide) => {
                        if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
                            let _ = window.hide();
                        }
                        continue;
                    }
                    None => {}
                }
            }
            if !is_stderr && line.contains("Codex Taskboard listening") {
                if let Some(sender) = ready.take() {
                    let _ = sender.send(());
                }
            }
            if is_stderr {
                append_log(&state, &format!("stderr: {line}"));
            } else {
                append_log(&state, &line);
            }
        }
    });
}

fn watch_service_exit(
    mut child: Child,
    app: AppHandle,
    state: Arc<CompanionState>,
    pid: u32,
    generation: u64,
) {
    thread::spawn(move || {
        let status = child.wait();
        if state.generation.load(Ordering::SeqCst) != generation {
            return;
        }
        if state.child_pid.lock().unwrap().as_ref() == Some(&pid) {
            *state.child_pid.lock().unwrap() = None;
        }
        clear_pid_record(&state, pid);
        clear_runtime_descriptor(&state, pid);
        let intentional = state.intentional_stop.load(Ordering::SeqCst);
        append_log(
            &state,
            &format!(
                "Local service {pid} exited{}",
                status
                    .map(|value| format!(" with {value}"))
                    .unwrap_or_else(|error| format!(": {error}"))
            ),
        );
        if intentional {
            set_service_status(&state, "服务状态：已停止");
            return;
        }
        set_service_status(&state, "服务状态：正在恢复");
        thread::sleep(RESTART_DELAY);
        if state.generation.load(Ordering::SeqCst) != generation {
            return;
        }
        let app_for_restart = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            if let Err(error) = start_service(&app_for_restart, &state) {
                append_log(
                    &state,
                    &format!("Automatic service restart failed: {error}"),
                );
                set_service_status(&state, "服务状态：恢复失败");
            } else if let Some(window) = app_for_restart.get_webview_window(WINDOW_LABEL) {
                let _ = window.eval("window.location.reload()");
            }
        });
    });
}

fn next_listener(state: &CompanionState) -> Result<TcpListener, String> {
    if let Some(listener) = state.initial_listener.lock().unwrap().take() {
        return Ok(listener);
    }
    TcpListener::bind(("127.0.0.1", state.port)).map_err(|error| error.to_string())
}

fn start_service_locked(app: &AppHandle, state: &Arc<CompanionState>) -> Result<(), String> {
    if state.child_pid.lock().unwrap().is_some() {
        return Ok(());
    }
    if !state.node_path.is_file() {
        return Err(format!(
            "Bundled Node runtime is missing: {}",
            state.node_path.display()
        ));
    }
    if !state.server_path.is_file() {
        return Err(format!(
            "Bundled taskboard server is missing: {}",
            state.server_path.display()
        ));
    }

    let listener = next_listener(state)?;
    let generation = state.generation.fetch_add(1, Ordering::SeqCst) + 1;
    state.intentional_stop.store(false, Ordering::SeqCst);
    set_service_status(state, "服务状态：启动中");

    let mut command = Command::new(&state.node_path);
    command
        .arg(&state.server_path)
        .current_dir(&state.app_root)
        .env("CODEX_TASKBOARD_HOST", "127.0.0.1")
        .env("CODEX_TASKBOARD_PORT", state.port.to_string())
        .env("CODEX_TASKBOARD_DATA_DIR", &state.data_directory)
        .env("CODEX_TASKBOARD_DESCRIPTOR_PATH", &state.runtime_path)
        .env("CODEX_TASKBOARD_ORIGIN", &state.origin)
        .env("CODEX_TASKBOARD_TOKEN", &state.token)
        .env("CODEX_TASKBOARD_WEB_TOKEN", &state.web_token)
        .env("CODEX_TASKBOARD_VERSION", &state.service_version)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(unix)]
    {
        let listen_fd = listener.as_raw_fd();
        command.env("CODEX_TASKBOARD_LISTEN_FD", LISTEN_FD.to_string());
        unsafe {
            command.pre_exec(move || {
                if libc::setpgid(0, 0) != 0 {
                    return Err(std::io::Error::last_os_error());
                }
                if libc::dup2(listen_fd, LISTEN_FD) < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }
    #[cfg(target_os = "windows")]
    drop(listener);

    let mut child = command.spawn().map_err(|error| error.to_string())?;
    #[cfg(unix)]
    drop(listener);
    let pid = child.id();
    *state.child_pid.lock().unwrap() = Some(pid);
    if let Err(error) = write_pid_record(state, pid) {
        *state.child_pid.lock().unwrap() = None;
        state.generation.fetch_add(1, Ordering::SeqCst);
        state.intentional_stop.store(true, Ordering::SeqCst);
        terminate_process_group(pid);
        let _ = child.wait();
        return Err(format!("Cannot persist local service ownership: {error}"));
    }
    if let Err(error) = publish_runtime_descriptor(state, pid) {
        *state.child_pid.lock().unwrap() = None;
        state.generation.fetch_add(1, Ordering::SeqCst);
        state.intentional_stop.store(true, Ordering::SeqCst);
        terminate_process_group(pid);
        let _ = child.wait();
        clear_pid_record(state, pid);
        return Err(format!("Cannot publish runtime descriptor: {error}"));
    }

    let (ready_tx, ready_rx) = mpsc::channel();
    if let Some(stdout) = child.stdout.take() {
        watch_service_output(
            stdout,
            false,
            app.clone(),
            Arc::clone(state),
            Some(ready_tx),
        );
    }
    if let Some(stderr) = child.stderr.take() {
        watch_service_output(stderr, true, app.clone(), Arc::clone(state), None);
    }
    watch_service_exit(child, app.clone(), Arc::clone(state), pid, generation);

    if ready_rx.recv_timeout(START_TIMEOUT).is_err() {
        stop_service_locked(state);
        return Err("Local taskboard service did not become ready within 15 seconds".into());
    }
    append_log(
        state,
        &format!("Local service {pid} is ready at {}", state.origin),
    );
    set_service_status(state, "服务状态：运行中");
    Ok(())
}

fn start_service(app: &AppHandle, state: &Arc<CompanionState>) -> Result<(), String> {
    let _lifecycle = state.lifecycle.lock().unwrap();
    start_service_locked(app, state)
}

fn stop_service_locked(state: &Arc<CompanionState>) {
    state.generation.fetch_add(1, Ordering::SeqCst);
    state.intentional_stop.store(true, Ordering::SeqCst);
    if let Some(pid) = state.child_pid.lock().unwrap().take() {
        append_log(state, &format!("Stopping local service {pid}"));
        terminate_process_group(pid);
        clear_pid_record(state, pid);
        clear_runtime_descriptor(state, pid);
    }
    set_service_status(state, "服务状态：已停止");
}

fn stop_service(state: &Arc<CompanionState>) {
    let _lifecycle = state.lifecycle.lock().unwrap();
    stop_service_locked(state);
}

fn restart_service(app: &AppHandle, state: &Arc<CompanionState>) -> Result<(), String> {
    let _lifecycle = state.lifecycle.lock().unwrap();
    stop_service_locked(state);
    start_service_locked(app, state)
}

async fn check_and_install_update(
    app: &AppHandle,
    state: &Arc<CompanionState>,
) -> Result<bool, String> {
    let update = app
        .updater()
        .map_err(|error| error.to_string())?
        .check()
        .await
        .map_err(|error| error.to_string())?;
    let Some(update) = update else {
        append_log(
            state,
            "OpenX123 updater reports the current version is latest",
        );
        return Ok(false);
    };
    let version = update.version.clone();
    append_log(
        state,
        &format!("Downloading signed OpenX123 update {version}"),
    );
    let bytes = update
        .download(|_, _| {}, || {})
        .await
        .map_err(|error| error.to_string())?;
    stop_service(state);
    if let Err(error) = update.install(&bytes) {
        let recovery = start_service(app, state);
        if let Err(recovery_error) = recovery {
            append_log(
                state,
                &format!("Service recovery after updater failure failed: {recovery_error}"),
            );
        }
        return Err(error.to_string());
    }
    append_log(state, &format!("Installed update {version}; restarting"));
    app.restart()
}

fn create_window(
    app: &AppHandle,
    state: &Arc<CompanionState>,
) -> Result<WebviewWindow, Box<dyn std::error::Error>> {
    let preferences = state.window_preferences.lock().unwrap().clone();
    let bootstrap = serde_json::json!({
        "origin": &state.origin,
    });
    let initialization_script =
        format!("window.__CODEX_TASKBOARD_BOOTSTRAP__ = Object.freeze({bootstrap});");
    let pending_target = state.pending_open_target.lock().unwrap().clone();
    let url = pending_target
        .as_ref()
        .and_then(|target| board_target_url(&state.origin, target))
        .unwrap_or(state.origin.parse()?);
    let allowed_origin = state.origin.clone();
    let window = WebviewWindowBuilder::new(app, WINDOW_LABEL, WebviewUrl::External(url))
        .title("Codex Taskboard")
        .inner_size(preferences.width as f64, preferences.height as f64)
        .min_inner_size(MIN_WIDTH, MIN_HEIGHT)
        .resizable(true)
        .always_on_top(preferences.always_on_top)
        .visible(false)
        .initialization_script(initialization_script)
        .on_navigation(move |url| url.origin().ascii_serialization() == allowed_origin)
        .build()?;
    if pending_target.is_some() {
        *state.pending_open_target.lock().unwrap() = None;
    }
    if let (Some(x), Some(y)) = (preferences.x, preferences.y) {
        let _ = window.set_position(PhysicalPosition::new(x, y));
    }

    let state_for_events = Arc::clone(state);
    let window_for_events = window.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            let _ = window_for_events.hide();
            persist_window_preferences(&state_for_events);
        }
        WindowEvent::Moved(position) => {
            let mut preferences = state_for_events.window_preferences.lock().unwrap();
            preferences.x = Some(position.x);
            preferences.y = Some(position.y);
            drop(preferences);
            persist_window_preferences(&state_for_events);
        }
        WindowEvent::Resized(size) => {
            if size.width >= MIN_WIDTH as u32 && size.height >= MIN_HEIGHT as u32 {
                let mut preferences = state_for_events.window_preferences.lock().unwrap();
                preferences.width = size.width;
                preferences.height = size.height;
                drop(preferences);
                persist_window_preferences(&state_for_events);
            }
        }
        _ => {}
    });
    Ok(window)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WebviewSession {
    origin: String,
    token: String,
}

#[tauri::command]
fn taskboard_web_session(
    window: WebviewWindow,
    state: State<'_, Arc<CompanionState>>,
) -> Result<WebviewSession, String> {
    if window.label() != WINDOW_LABEL {
        return Err("Taskboard session is available only to the main window".into());
    }
    let url = window.url().map_err(|error| error.to_string())?;
    if url.origin().ascii_serialization() != state.origin {
        return Err("Taskboard session requires the companion origin".into());
    }
    Ok(WebviewSession {
        origin: state.origin.clone(),
        token: state.web_token.clone(),
    })
}

fn show_and_focus(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn board_target_url(origin: &str, target: &BoardOpenTarget) -> Option<tauri::Url> {
    if target.project_id.is_none() && target.task_identifier.is_none() {
        return None;
    }
    let mut url = origin.parse::<tauri::Url>().ok()?;
    {
        let mut query = url.query_pairs_mut();
        if let Some(project_id) = &target.project_id {
            query.append_pair("project", project_id);
        }
        if let Some(identifier) = &target.task_identifier {
            query.append_pair("issue", identifier);
        }
    }
    Some(url)
}

fn show_target_and_focus(app: &AppHandle, state: &CompanionState) {
    if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
        let target = state.pending_open_target.lock().unwrap().take();
        if let Some(target_url) = target
            .as_ref()
            .and_then(|value| board_target_url(&state.origin, value))
        {
            if let Err(error) = window.navigate(target_url) {
                append_log(
                    state,
                    &format!("Cannot navigate to requested board target: {error}"),
                );
                *state.pending_open_target.lock().unwrap() = target;
            }
        }
    }
    show_and_focus(app);
}

fn toggle_window(app: &AppHandle) {
    let Some(window) = app.get_webview_window(WINDOW_LABEL) else {
        return;
    };
    if window.is_visible().unwrap_or(false) {
        let _ = window.hide();
    } else {
        show_and_focus(app);
    }
}

fn toggle_always_on_top(app: &AppHandle, state: &Arc<CompanionState>) {
    let enabled = {
        let mut preferences = state.window_preferences.lock().unwrap();
        preferences.always_on_top = !preferences.always_on_top;
        preferences.always_on_top
    };
    if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
        let _ = window.set_always_on_top(enabled);
    }
    if let Some(item) = state.always_on_top_menu.lock().unwrap().as_ref() {
        let _ = item.set_checked(enabled);
    }
    persist_window_preferences(state);
}

fn configure_tray(
    app: &tauri::App,
    state: &Arc<CompanionState>,
) -> Result<(), Box<dyn std::error::Error>> {
    let version = app.package_info().version.to_string();
    let app_info = MenuItem::with_id(
        app,
        "app-info",
        format!("Codex Taskboard {version}"),
        false,
        None::<&str>,
    )?;
    let service_status = MenuItem::with_id(
        app,
        "service-status",
        "服务状态：运行中",
        false,
        None::<&str>,
    )?;
    *state.status_menu.lock().unwrap() = Some(service_status.clone());
    let toggle = MenuItem::with_id(app, "toggle", "显示/隐藏看板", true, None::<&str>)?;
    let always_on_top = CheckMenuItem::with_id(
        app,
        "always-on-top",
        "窗口置顶",
        true,
        state.window_preferences.lock().unwrap().always_on_top,
        None::<&str>,
    )?;
    *state.always_on_top_menu.lock().unwrap() = Some(always_on_top.clone());
    let restart = MenuItem::with_id(app, "restart", "重启本地服务", true, None::<&str>)?;
    let updater = MenuItem::with_id(app, "check-update", "检查并安装更新", true, None::<&str>)?;
    let autostart_enabled = app.autolaunch().is_enabled()?;
    let autostart = CheckMenuItem::with_id(
        app,
        "autostart",
        "开机自启动",
        true,
        autostart_enabled,
        None::<&str>,
    )?;
    let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[
            &app_info,
            &service_status,
            &toggle,
            &always_on_top,
            &restart,
            &updater,
            &autostart,
            &quit,
        ],
    )?;

    let autostart_for_menu = autostart.clone();
    let updater_for_menu = updater.clone();
    TrayIconBuilder::new()
        .icon(tauri::include_image!("icons/tray-taskboard.png"))
        .icon_as_template(true)
        .tooltip("Codex Taskboard")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                toggle_window(tray.app_handle());
            }
        })
        .on_menu_event(move |app, event| match event.id().as_ref() {
            "toggle" => toggle_window(app),
            "always-on-top" => {
                if let Some(state) = app.try_state::<Arc<CompanionState>>() {
                    toggle_always_on_top(app, state.inner());
                }
            }
            "restart" => {
                if let Some(state) = app.try_state::<Arc<CompanionState>>() {
                    let state = Arc::clone(state.inner());
                    let app = app.clone();
                    tauri::async_runtime::spawn_blocking(move || {
                        if let Err(error) = restart_service(&app, &state) {
                            append_log(&state, &format!("Manual service restart failed: {error}"));
                            set_service_status(&state, "服务状态：重启失败");
                        } else if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
                            let _ = window.eval("window.location.reload()");
                        }
                    });
                }
            }
            "check-update" => {
                if let Some(state) = app.try_state::<Arc<CompanionState>>() {
                    let state = Arc::clone(state.inner());
                    let app = app.clone();
                    let updater = updater_for_menu.clone();
                    let _ = updater.set_enabled(false);
                    let _ = updater.set_text("正在检查更新…");
                    tauri::async_runtime::spawn(async move {
                        let result = check_and_install_update(&app, &state).await;
                        match result {
                            Ok(false) => {
                                let _ = updater.set_text("当前已是最新版本");
                            }
                            Ok(true) => {}
                            Err(error) => {
                                append_log(&state, &format!("Update failed: {error}"));
                                let _ = updater.set_text("更新失败，点此重试");
                            }
                        }
                        let _ = updater.set_enabled(true);
                    });
                }
            }
            "autostart" => {
                let manager = app.autolaunch();
                let result = manager.is_enabled().and_then(|enabled| {
                    if enabled {
                        manager.disable()
                    } else {
                        manager.enable()
                    }
                });
                let enabled = manager.is_enabled().unwrap_or(false);
                let _ = autostart_for_menu.set_checked(enabled);
                if let Err(error) = result {
                    if let Some(state) = app.try_state::<Arc<CompanionState>>() {
                        append_log(&state, &format!("Autostart setting failed: {error}"));
                    }
                }
            }
            "quit" => {
                if let Some(state) = app.try_state::<Arc<CompanionState>>() {
                    stop_service(state.inner());
                }
                app.exit(0);
            }
            _ => {}
        })
        .build(app)?;
    Ok(())
}

fn activate_running_instance(runtime_path: &Path) {
    let Ok(content) = fs::read_to_string(runtime_path) else {
        return;
    };
    let Ok(descriptor) = serde_json::from_str::<RuntimeDescriptorForActivation>(&content) else {
        return;
    };
    if descriptor.schema_version != 2
        || descriptor.protocol_min > 1
        || descriptor.protocol_max < 1
        || descriptor.token.is_empty()
        || descriptor.service_version.is_empty()
        || descriptor.started_at.is_empty()
    {
        return;
    }
    let Ok(url) = descriptor.origin.parse::<tauri::Url>() else {
        return;
    };
    if url.scheme() != "http" || url.host_str() != Some("127.0.0.1") {
        return;
    }
    let Some(port) = url.port() else {
        return;
    };
    let Ok(mut stream) = TcpStream::connect_timeout(
        &std::net::SocketAddr::from(([127, 0, 0, 1], port)),
        Duration::from_millis(750),
    ) else {
        return;
    };
    let request = format!(
        "POST /v1/board/open HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        descriptor.token
    );
    let _ = stream.write_all(request.as_bytes());
}

fn companion_directories(
    app: &tauri::App,
) -> Result<(PathBuf, PathBuf), Box<dyn std::error::Error>> {
    // Use Tauri's bundle-identifier-scoped directories. Dashi v1 used the
    // shared display-name directory "Codex Taskboard"; reusing it would turn
    // a new OpenX install into an in-place migration of another application.
    Ok((app.path().app_data_dir()?, app.path().app_log_dir()?))
}

#[cfg(unix)]
fn install_termination_signal_handler(
    app: AppHandle,
    state: Arc<CompanionState>,
) -> Result<(), std::io::Error> {
    let mut signals = signal_hook::iterator::Signals::new([
        signal_hook::consts::SIGINT,
        signal_hook::consts::SIGTERM,
    ])?;
    thread::Builder::new()
        .name("taskboard-termination".into())
        .spawn(move || {
            if signals.forever().next().is_some() {
                stop_service(&state);
                app.exit(0);
            }
        })?;
    Ok(())
}

pub fn run() {
    let app = tauri::Builder::default()
        .enable_macos_default_menu(false)
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if event.state() == ShortcutState::Pressed {
                        toggle_window(app);
                    }
                })
                .build(),
        )
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![taskboard_web_session])
        .setup(|app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(ActivationPolicy::Accessory);

            let (data_directory, log_directory) = companion_directories(app)?;
            fs::create_dir_all(&data_directory)?;
            fs::create_dir_all(&log_directory)?;
            restrict_private_directory(&data_directory)?;
            restrict_private_directory(&log_directory)?;
            let runtime_path = data_directory.join("runtime-descriptor.json");
            let Some(instance_lock) = acquire_instance_lock(&data_directory.join("launcher.lock"))?
            else {
                activate_running_instance(&runtime_path);
                app.handle().exit(0);
                return Ok(());
            };

            let resource_directory = app.path().resource_dir()?;
            let app_root = resource_directory.join("app");
            let executable_directory = std::env::current_exe()?
                .parent()
                .ok_or("Cannot resolve executable directory")?
                .to_path_buf();
            let node_path = executable_directory.join(if cfg!(target_os = "windows") {
                "node.exe"
            } else {
                "node"
            });
            let (listener, port) = reserve_loopback_port().map_err(std::io::Error::other)?;
            let token = random_token().map_err(std::io::Error::other)?;
            let web_token = random_token().map_err(std::io::Error::other)?;
            let state = Arc::new(CompanionState::new(
                instance_lock,
                listener,
                app_root,
                node_path,
                data_directory,
                log_directory,
                port,
                token,
                web_token,
                app.package_info().version.to_string(),
            ));
            app.manage(Arc::clone(&state));
            #[cfg(unix)]
            install_termination_signal_handler(app.handle().clone(), Arc::clone(&state))?;
            stop_recorded_service(&state);
            start_service(app.handle(), &state).map_err(std::io::Error::other)?;
            create_window(app.handle(), &state)?;
            configure_tray(app, &state)?;
            let _shortcut_registered = register_global_shortcut_fail_soft(
                || app.global_shortcut().register("CommandOrControl+Alt+B"),
                |warning| append_log(&state, warning),
            );
            show_and_focus(app.handle());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to build Codex Taskboard companion");

    app.run(|app_handle, event| match event {
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Reopen { .. } => show_and_focus(app_handle),
        tauri::RunEvent::ExitRequested { .. } => {
            if let Some(state) = app_handle.try_state::<Arc<CompanionState>>() {
                stop_service(state.inner());
            }
        }
        tauri::RunEvent::Exit => {
            if let Some(state) = app_handle.try_state::<Arc<CompanionState>>() {
                stop_service(state.inner());
            }
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn global_shortcut_registration_failure_is_fail_soft_and_sanitized() {
        let mut warnings = Vec::new();
        let registered = register_global_shortcut_fail_soft(
            || Err::<(), _>("conflict owner-token=secret-value"),
            |warning| warnings.push(warning.to_owned()),
        );

        assert!(!registered);
        assert_eq!(warnings, vec![GLOBAL_SHORTCUT_WARNING]);
        assert!(!warnings[0].contains("owner-token"));
        assert!(!warnings[0].contains("secret-value"));
        assert!(!warnings[0].contains("conflict"));
    }

    #[test]
    fn global_shortcut_registration_success_emits_no_warning() {
        let mut warnings = Vec::new();
        let registered = register_global_shortcut_fail_soft(
            || Ok::<(), &str>(()),
            |warning| warnings.push(warning.to_owned()),
        );

        assert!(registered);
        assert!(warnings.is_empty());
    }

    #[test]
    fn window_control_parser_accepts_only_validated_targets() {
        let message = window_control_message(
            r#"{"type":"taskboard.window.show","target":{"projectId":"local","taskId":"task-1","taskIdentifier":"LOCAL-7"}}"#,
        );
        let Some(WindowControlMessage::Show(Some(target))) = message else {
            panic!("expected a targeted show control message");
        };
        assert_eq!(target.project_id.as_deref(), Some("local"));
        assert_eq!(target.task_id.as_deref(), Some("task-1"));
        assert_eq!(target.task_identifier.as_deref(), Some("LOCAL-7"));

        assert!(window_control_message(
            r#"{"type":"taskboard.window.show","target":{"projectId":"../../escape","taskId":null,"taskIdentifier":null}}"#,
        )
        .is_none());
        assert!(window_control_message(
            r#"{"type":"taskboard.window.show","target":null,"unexpected":true}"#,
        )
        .is_none());
    }

    #[test]
    fn targeted_board_url_uses_the_public_project_and_issue_route() {
        let target = BoardOpenTarget {
            project_id: Some("project-alpha".into()),
            task_id: Some("4b8a1d6e-ef08-4ca1-82ec-6314fd75aa99".into()),
            task_identifier: Some("ALPHA-12".into()),
        };
        let url = board_target_url("http://127.0.0.1:49152", &target).unwrap();
        assert_eq!(url.origin().ascii_serialization(), "http://127.0.0.1:49152");
        assert_eq!(
            url.query_pairs().collect::<Vec<_>>(),
            vec![
                ("project".into(), "project-alpha".into()),
                ("issue".into(), "ALPHA-12".into()),
            ]
        );
        assert!(!url.as_str().contains(target.task_id.as_deref().unwrap()));
    }
}
