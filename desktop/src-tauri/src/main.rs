#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

// Rocket desktop backend. It does three things:
//   1. make sure the Rocket daemon is running (starts the bundled sidecar if needed),
//   2. read the daemon's API token so the UI can call the local API,
//   3. copy the bundled vmctl skill into an agent's skills folder.
// Everything else the UI does goes through the daemon's HTTP API.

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

const PORT: u16 = 7878;
const DAEMON_NAME: &str = "vmctl-daemon.exe";

fn addr() -> SocketAddr {
    SocketAddr::from(([127, 0, 0, 1], PORT))
}

fn daemon_up() -> bool {
    TcpStream::connect_timeout(&addr(), Duration::from_millis(300)).is_ok()
}

// Same rule as the CLI: VMCTL_HOME, else %LOCALAPPDATA%\vmctl.
fn data_dir() -> PathBuf {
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

#[tauri::command]
fn ensure_daemon(state: State<DaemonProc>) -> Result<String, String> {
    if daemon_up() {
        return Ok("running".into());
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
            return Ok("started".into());
        }
        thread::sleep(Duration::from_millis(200));
    }
    Err("daemon did not start within 15 seconds".into())
}

// Minimal HTTP POST to the daemon on loopback. Returns the full response on 200.
fn http_post(path: &str, token: &str) -> Result<String, String> {
    let mut s = TcpStream::connect_timeout(&addr(), Duration::from_secs(2))
        .map_err(|e| e.to_string())?;
    s.set_read_timeout(Some(Duration::from_secs(150))).ok();
    let req = format!(
        "POST {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        path, PORT, token
    );
    s.write_all(req.as_bytes()).map_err(|e| e.to_string())?;
    let mut buf = String::new();
    s.read_to_string(&mut buf).map_err(|e| e.to_string())?;
    if buf.lines().next().unwrap_or("").contains(" 200 ") {
        Ok(buf)
    } else {
        Err(buf.lines().next().unwrap_or("no response from daemon").to_string())
    }
}

// On app exit: ask the daemon to stop its VMs and end, then force-kill it if it does not exit.
fn stop_daemon(app: &AppHandle) {
    let state = app.state::<DaemonProc>();
    let child = state.0.lock().ok().and_then(|mut slot| slot.take());
    let Some(mut child) = child else {
        return;
    };

    if let Ok(token) = fs::read_to_string(data_dir().join("token")) {
        let _ = http_post("/shutdown", token.trim());
    }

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
    let f = data_dir().join("token");
    fs::read_to_string(&f)
        .map(|s| s.trim().to_string())
        .map_err(|_| "daemon token not found yet; the daemon may still be starting".into())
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
        .invoke_handler(tauri::generate_handler![
            ensure_daemon,
            api_token,
            api_base,
            install_skill
        ])
        .build(tauri::generate_context!())
        .expect("error while building Rocket");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            stop_daemon(app_handle);
        }
    });
}
