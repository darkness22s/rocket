#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

// Rocket desktop backend. It does four things:
//   1. make sure the Rocket daemon is running (starts the bundled sidecar if needed),
//   2. read the daemon's API token so the UI can call the local API,
//   3. load the machine list at launch, so the UI has it at first render (see startup_status),
//   4. copy the bundled vmctl skill into an agent's skills folder,
//   5. keep the app up to date in the background (see update.rs).
// Everything else the UI does goes through the daemon's HTTP API.

mod update;

use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

use tauri::path::BaseDirectory;
use tauri::{AppHandle, Manager, RunEvent, State};

// The daemon process this app started. Only that one is stopped on exit; a daemon that was
// already running before the app launched belongs to someone else and is left alone.
struct DaemonProc(Mutex<Option<Child>>);

// What the launch-time startup has produced so far. The UI polls it through startup_status while
// the splash shows. `vms` is the daemon's raw GET /vms JSON body.
#[derive(Default)]
struct StartupSnap {
    done: bool,
    error: Option<String>,
    token: Option<String>,
    vms: Option<String>,
}

struct StartupState(Mutex<StartupSnap>);

const PORT: u16 = 7878;
const DAEMON_NAME: &str = "vmctl-daemon.exe";

fn addr() -> SocketAddr {
    SocketAddr::from(([127, 0, 0, 1], PORT))
}

pub(crate) fn daemon_up() -> bool {
    TcpStream::connect_timeout(&addr(), Duration::from_millis(300)).is_ok()
}

// Same rule as the CLI: VMCTL_HOME, else %LOCALAPPDATA%\vmctl.
pub(crate) fn data_dir() -> PathBuf {
    if let Ok(v) = std::env::var("VMCTL_HOME") {
        return PathBuf::from(v);
    }
    let base = std::env::var("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."));
    base.join("vmctl")
}

// The sidecar sits next to the app's executable in an installed build. In a dev run it is
// under src-tauri/binaries, so both places are checked.
fn daemon_path() -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    if let Some(dir) = exe.parent() {
        let beside = dir.join(DAEMON_NAME);
        if beside.exists() {
            return Ok(beside);
        }
    }
    let dev = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("binaries")
        .join("vmctl-daemon-x86_64-pc-windows-msvc.exe");
    if dev.exists() {
        return Ok(dev);
    }
    Err("Rocket daemon executable not found; reinstall Rocket".into())
}

// Starts the daemon unless one is already listening. Runs on the startup thread, never on the UI thread.
fn start_daemon(state: &DaemonProc) -> Result<(), String> {
    if daemon_up() {
        return Ok(());
    }
    let exe = daemon_path()?;
    let mut cmd = Command::new(&exe);
    cmd.arg("serve");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW: no console window for the daemon.
        cmd.creation_flags(0x0800_0000);
    }
    let child = cmd
        .spawn()
        .map_err(|e| format!("could not start daemon: {e}"))?;
    if let Ok(mut slot) = state.0.lock() {
        *slot = Some(child);
    }

    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(15) {
        if daemon_up() {
            return Ok(());
        }
        thread::sleep(Duration::from_millis(200));
    }
    Err("daemon did not start within 15 seconds".into())
}

// Minimal HTTP request to the daemon on loopback. Returns the response body on 200.
pub(crate) fn http_request(method: &str, path: &str, token: &str) -> Result<String, String> {
    http_request_from(method, path, token, None)
}

// Same as http_request. `source` is sent as X-Rocket-Source, so the daemon records who started a VM.
pub(crate) fn http_request_from(
    method: &str,
    path: &str,
    token: &str,
    source: Option<&str>,
) -> Result<String, String> {
    let mut s = TcpStream::connect_timeout(&addr(), Duration::from_secs(2))
        .map_err(|e| e.to_string())?;
    s.set_read_timeout(Some(Duration::from_secs(150))).ok();
    let source_line = source.map(|src| format!("X-Rocket-Source: {src}\r\n")).unwrap_or_default();
    let req = format!(
        "{} {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\n{}Content-Length: 0\r\nConnection: close\r\n\r\n",
        method, path, PORT, token, source_line
    );
    s.write_all(req.as_bytes()).map_err(|e| e.to_string())?;
    let mut buf = Vec::new();
    s.read_to_end(&mut buf).map_err(|e| e.to_string())?;
    let split = buf.windows(4).position(|w| w == b"\r\n\r\n");
    let (head, body) = match split {
        Some(i) => (&buf[..i], &buf[i + 4..]),
        None => (&buf[..], &buf[0..0]),
    };
    let head = String::from_utf8_lossy(head);
    let status = head.lines().next().unwrap_or("no response from daemon").to_string();
    if !status.contains(" 200 ") {
        return Err(status);
    }
    // Node sends a body with no Content-Length as chunked (writeHead, then end), so the framing must be removed.
    let chunked = head.lines().any(|l| {
        let l = l.to_ascii_lowercase();
        l.starts_with("transfer-encoding:") && l.contains("chunked")
    });
    let body = if chunked { decode_chunked(body)? } else { body.to_vec() };
    Ok(String::from_utf8_lossy(&body).into_owned())
}

// Removes HTTP/1.1 chunked framing: each chunk is "<hex size>\r\n<data>\r\n", ended by a zero-size chunk.
fn decode_chunked(mut raw: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    loop {
        let line_end = raw
            .windows(2)
            .position(|w| w == b"\r\n")
            .ok_or("malformed chunked response from daemon")?;
        let size_text = String::from_utf8_lossy(&raw[..line_end]);
        let size_hex = size_text.split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(size_hex, 16)
            .map_err(|_| "malformed chunk size from daemon".to_string())?;
        raw = &raw[line_end + 2..];
        if size == 0 {
            return Ok(out);
        }
        if raw.len() < size {
            return Err("truncated chunked response from daemon".into());
        }
        out.extend_from_slice(&raw[..size]);
        raw = raw.get(size + 2..).ok_or("malformed chunk end from daemon")?;
    }
}

// The daemon writes its token file when it starts, so it can appear a moment after the port opens.
fn read_token_wait(limit: Duration) -> Result<String, String> {
    let start = Instant::now();
    loop {
        if let Some(t) = read_token() {
            return Ok(t);
        }
        if start.elapsed() >= limit {
            return Err("daemon token not found yet; the daemon may still be starting".into());
        }
        thread::sleep(Duration::from_millis(200));
    }
}

fn read_token() -> Option<String> {
    fs::read_to_string(data_dir().join("token"))
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

// Launch-time work: start the daemon, read its token, load the machine list. Stores the result in
// StartupState; the UI picks it up through startup_status.
fn run_startup(app: AppHandle) {
    let result = (|| -> Result<(String, String), String> {
        start_daemon(&app.state::<DaemonProc>())?;
        let token = read_token_wait(Duration::from_secs(5))?;
        let vms = http_request("GET", "/vms", &token)?;
        if !vms.trim_start().starts_with('[') {
            return Err("daemon returned an unexpected machine list".into());
        }
        Ok((token, vms))
    })();

    let state = app.state::<StartupState>();
    if let Ok(mut snap) = state.0.lock() {
        match result {
            Ok((token, vms)) => {
                snap.token = Some(token);
                snap.vms = Some(vms);
            }
            Err(e) => snap.error = Some(e),
        }
        snap.done = true;
    };
}

// Escapes a string as a JSON string literal.
fn json_string(s: &str) -> String {
    let mut out = String::from("\"");
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

// JSON: {"done": bool, "error": string|null, "token": string|null, "vms": array|null}.
// Read by the UI while the splash shows. Only locks the snapshot briefly.
#[tauri::command]
fn startup_status(state: State<StartupState>) -> String {
    let Ok(snap) = state.0.lock() else {
        return r#"{"done":true,"error":"internal error during startup","token":null,"vms":null}"#.into();
    };
    format!(
        "{{\"done\":{},\"error\":{},\"token\":{},\"vms\":{}}}",
        snap.done,
        snap.error.as_deref().map(json_string).unwrap_or_else(|| "null".into()),
        snap.token.as_deref().map(json_string).unwrap_or_else(|| "null".into()),
        snap.vms.as_deref().map(|v| v.trim().to_string()).unwrap_or_else(|| "null".into()),
    )
}

// On app exit: ask the daemon to stop its VMs and end, then force-kill it if it does not exit.
// The shutdown request is sent to any running daemon with a token, even one this app did not start
// (for example one left behind by a crash), so no VM outlives the app by accident.
pub(crate) fn stop_daemon(app: &AppHandle) {
    let state = app.state::<DaemonProc>();
    let child = state.0.lock().ok().and_then(|mut slot| slot.take());

    if let Some(token) = read_token() {
        if daemon_up() {
            let _ = http_request("POST", "/shutdown", &token);
        }
    }

    let Some(mut child) = child else {
        return;
    };

    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(15) {
        match child.try_wait() {
            Ok(Some(_)) => return,
            Ok(None) => thread::sleep(Duration::from_millis(200)),
            Err(_) => break,
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

#[tauri::command]
fn api_token() -> Result<String, String> {
    read_token().ok_or_else(|| "daemon token not found yet; the daemon may still be starting".into())
}

// Skill target folders. Same paths as scripts/install-skill.mjs.
fn skill_target(key: &str) -> Result<PathBuf, String> {
    let home = std::env::var("USERPROFILE")
        .map(PathBuf::from)
        .map_err(|_| "USERPROFILE is not set".to_string())?;
    let rel: &[&str] = match key {
        "sparky" => &[".sparky", "skills", "vmctl"],
        "codex" => &[".codex", "skills", "vmctl"],
        "opencode" => &[".config", "opencode", "skills", "vmctl"],
        "claude" => &[".claude", "skills", "vmctl"],
        other => return Err(format!("unknown skill target: {other}")),
    };
    Ok(rel.iter().fold(home, |p, part| p.join(part)))
}

fn copy_dir(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| e.to_string())?;
    for entry in fs::read_dir(src).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let to = dst.join(entry.file_name());
        if entry.file_type().map_err(|e| e.to_string())?.is_dir() {
            copy_dir(&entry.path(), &to)?;
        } else {
            fs::copy(entry.path(), &to).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[tauri::command]
fn install_skill(app: AppHandle, target: String) -> Result<String, String> {
    let src = app
        .path()
        .resolve("skills/vmctl", BaseDirectory::Resource)
        .map_err(|e| e.to_string())?;
    if !src.join("SKILL.md").exists() {
        return Err("bundled skill is missing; reinstall Rocket".into());
    }
    let dst = skill_target(&target)?;
    if dst.exists() {
        fs::remove_dir_all(&dst).map_err(|e| e.to_string())?;
    }
    copy_dir(&src, &dst)?;
    Ok(dst.display().to_string())
}

#[tauri::command]
fn api_base() -> String {
    format!("http://127.0.0.1:{PORT}")
}

fn main() {
    let app = tauri::Builder::default()
        .manage(DaemonProc(Mutex::new(None)))
        .manage(StartupState(Mutex::new(StartupSnap::default())))
        .manage(update::Updater::new())
        .setup(|app| {
            // Startup runs off the UI thread. The splash polls startup_status until it is done.
            let handle = app.handle().clone();
            thread::spawn(move || run_startup(handle));
            update::start(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            startup_status,
            api_token,
            api_base,
            install_skill,
            update::update_state,
            update::update_retry,
            update::update_restart
        ])
        .build(tauri::generate_context!())
        .expect("error while building Rocket");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            stop_daemon(app_handle);
        }
    });
}
