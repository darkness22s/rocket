// Headless auto-update (see DESIGN.md in the spec). The backend owns everything here:
//   - check GitHub for a newer release (at launch, then every 6 hours, ETag cached),
//   - download its NSIS installer in the background (resumable, size and SHA-256 checked),
//   - on "Restart to update": record the running VMs, stop them and the daemon, run the silent install,
//     and relaunch the app,
//   - on the next launch: start the VMs that were running before the update.
// The UI only sees the state through the `update://state` event and the commands at the bottom.
//
// Network calls use the Windows curl.exe (built into Windows 10 and later), so the app needs no extra
// HTTP or TLS crates. Hashes use certutil, also built in.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::{daemon_up, data_dir, http_request, http_request_from, stop_daemon};

const REPO: &str = "darkness22s/rocket";
const EVENT: &str = "update://state";
const CHECK_EVERY: Duration = Duration::from_secs(6 * 60 * 60);
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

// What the UI shows. `state` is one of: idle, downloading, ready, error.
// "checking" is not sent: the icon stays hidden while a check runs.
#[derive(Clone, Serialize)]
pub struct UpdateView {
    pub state: String,
    pub version: Option<String>,
    pub percent: Option<u8>,
    pub error: Option<String>,
}

impl UpdateView {
    fn idle() -> Self {
        UpdateView { state: "idle".into(), version: None, percent: None, error: None }
    }
}

struct Inner {
    view: UpdateView,
    // The verified installer, set when state is "ready".
    ready_file: Option<PathBuf>,
    // True while a check or download is running, so two never overlap.
    busy: bool,
    // Last GitHub response, for ETag revalidation (a 304 does not count against the API rate limit).
    etag: Option<String>,
    body: Option<String>,
}

pub struct Updater(Mutex<Inner>);

impl Updater {
    pub fn new() -> Self {
        Updater(Mutex::new(Inner {
            view: UpdateView::idle(),
            ready_file: None,
            busy: false,
            etag: None,
            body: None,
        }))
    }
}

struct Release {
    version: String,
    url: String,
    size: u64,
    sha256: String,
}

// ---------- state ----------

fn set_view(app: &AppHandle, view: UpdateView) {
    let upd = app.state::<Updater>();
    if let Ok(mut g) = upd.0.lock() {
        g.view = view.clone();
    }
    let _ = app.emit(EVENT, view);
}

fn set_error(app: &AppHandle, version: Option<String>, msg: String) {
    eprintln!("update: {msg}");
    set_view(app, UpdateView { state: "error".into(), version, percent: None, error: Some(msg) });
}

fn update_dir() -> Result<PathBuf, String> {
    let dir = data_dir().join("update");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

// ---------- curl and hashing (Windows built-ins) ----------

#[cfg(windows)]
fn hide_window(cmd: &mut Command) {
    use std::os::windows::process::CommandExt;
    cmd.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(not(windows))]
fn hide_window(_cmd: &mut Command) {}

fn curl(args: &[String]) -> Result<String, String> {
    let mut cmd = Command::new("curl.exe");
    cmd.args(args);
    hide_window(&mut cmd);
    let out = cmd.output().map_err(|e| format!("could not run curl: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(format!("network error: {}", if err.is_empty() { "curl failed".into() } else { err }));
    }
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}

fn sha256_of(path: &Path) -> Result<String, String> {
    let mut cmd = Command::new("certutil");
    cmd.arg("-hashfile").arg(path).arg("SHA256");
    hide_window(&mut cmd);
    let out = cmd.output().map_err(|e| format!("could not hash the download: {e}"))?;
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(|l| l.replace(' ', "").trim().to_lowercase())
        .find(|l| l.len() == 64 && l.chars().all(|c| c.is_ascii_hexdigit()))
        .ok_or_else(|| "could not hash the download".to_string())
}

// ---------- version and release ----------

fn parse_ver(s: &str) -> Option<(u64, u64, u64)> {
    let mut parts = s.trim().trim_start_matches('v').split('.').map(|p| p.parse::<u64>().ok());
    let a = parts.next()??;
    let b = parts.next()??;
    let c = parts.next()??;
    Some((a, b, c))
}

// Only a strictly newer version counts. Anything that does not parse as major.minor.patch is ignored.
fn is_newer(remote: &str, local: &str) -> bool {
    match (parse_ver(remote), parse_ver(local)) {
        (Some(r), Some(l)) => r > l,
        _ => false,
    }
}

// Asks GitHub for the latest release. Returns it only if it is newer than this app and has an installer.
fn fetch_release(app: &AppHandle) -> Result<Option<Release>, String> {
    let (etag, cached) = {
        let upd = app.state::<Updater>();
        let g = upd.0.lock().map_err(|_| "update state unavailable".to_string())?;
        (g.etag.clone(), g.body.clone())
    };

    let mut args: Vec<String> = [
        "-sS", "-i", "--max-time", "30",
        "-H", "Accept: application/vnd.github+json",
        "-H", "User-Agent: rocket-desktop",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    if let Some(tag) = &etag {
        args.push("-H".into());
        args.push(format!("If-None-Match: {tag}"));
    }
    args.push(format!("https://api.github.com/repos/{REPO}/releases/latest"));

    // With -i, curl prints the status line and headers, a blank line, then the body.
    let out = curl(&args)?;
    let (head, raw_body) = out.split_once("\r\n\r\n").ok_or("unexpected response from GitHub")?;
    let status: u16 = head
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|c| c.parse().ok())
        .ok_or("unexpected response from GitHub")?;

    let body: String = match status {
        304 => cached.ok_or("cached release is missing")?,
        200 => {
            let new_etag = head.lines().find_map(|l| {
                let (k, v) = l.split_once(':')?;
                if k.trim().eq_ignore_ascii_case("etag") { Some(v.trim().to_string()) } else { None }
            });
            let upd = app.state::<Updater>();
            if let Ok(mut g) = upd.0.lock() {
                g.etag = new_etag;
                g.body = Some(raw_body.to_string());
            }
            raw_body.to_string()
        }
        other => return Err(format!("GitHub returned HTTP {other}")),
    };

    let v: Value = serde_json::from_str(&body).map_err(|e| e.to_string())?;
    let tag = v["tag_name"].as_str().ok_or("release has no tag")?;
    let version = tag.trim_start_matches('v').to_string();
    let local = app.package_info().version.to_string();
    if !is_newer(&version, &local) {
        return Ok(None);
    }

    let asset = v["assets"]
        .as_array()
        .and_then(|list| {
            list.iter()
                .find(|a| a["name"].as_str().map_or(false, |n| n.ends_with("-setup.exe")))
        })
        .ok_or("release has no installer")?;
    Ok(Some(Release {
        version,
        url: asset["browser_download_url"].as_str().ok_or("installer has no download URL")?.to_string(),
        size: asset["size"].as_u64().ok_or("installer has no size")?,
        sha256: asset["digest"]
            .as_str()
            .and_then(|d| d.strip_prefix("sha256:"))
            .map(|d| d.to_lowercase())
            .ok_or("installer has no SHA-256 digest")?,
    }))
}

// ---------- download ----------

// Size and SHA-256 must both match the release. A bad file is deleted by the caller.
fn verify(path: &Path, rel: &Release) -> Result<(), String> {
    let len = fs::metadata(path).map(|m| m.len()).map_err(|e| e.to_string())?;
    if len != rel.size {
        return Err("download size does not match the release".into());
    }
    if sha256_of(path)? != rel.sha256 {
        return Err("download checksum does not match the release".into());
    }
    Ok(())
}

// Returns the verified installer. Keeps the partial file on a network error so the next try resumes it.
fn try_download(app: &AppHandle, rel: &Release) -> Result<PathBuf, String> {
    let dir = update_dir()?;
    let file = dir.join(format!("Rocket_{}-setup.exe", rel.version));
    let part = dir.join(format!("Rocket_{}.part", rel.version));

    if file.exists() {
        if verify(&file, rel).is_ok() {
            return Ok(file); // downloaded before, for example by an earlier try
        }
        let _ = fs::remove_file(&file);
    }

    let mut have = fs::metadata(&part).map(|m| m.len()).unwrap_or(0);
    if have > rel.size {
        let _ = fs::remove_file(&part);
        have = 0;
    }
    if have < rel.size {
        let mut cmd = Command::new("curl.exe");
        // -C - resumes from the bytes already in the .part file. -f makes HTTP errors fail.
        cmd.args(["-L", "-f", "-sS", "-C", "-", "-o"]).arg(&part).arg(&rel.url);
        hide_window(&mut cmd);
        let mut child = cmd.spawn().map_err(|e| format!("could not run curl: {e}"))?;

        let mut last_pct: Option<u8> = None;
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status,
                Ok(None) => {}
                Err(e) => return Err(e.to_string()),
            }
            if let Ok(meta) = fs::metadata(&part) {
                let pct = (meta.len().saturating_mul(100) / rel.size.max(1)).min(99) as u8;
                if last_pct != Some(pct) {
                    last_pct = Some(pct);
                    set_view(app, UpdateView {
                        state: "downloading".into(),
                        version: Some(rel.version.clone()),
                        percent: Some(pct),
                        error: None,
                    });
                }
            }
            thread::sleep(Duration::from_millis(400));
        };
        if !status.success() {
            return Err(format!(
                "download failed (curl exit {:?}); it will resume on the next try",
                status.code()
            ));
        }
    }

    if let Err(e) = verify(&part, rel) {
        let _ = fs::remove_file(&part);
        return Err(e);
    }
    fs::rename(&part, &file).map_err(|e| e.to_string())?;
    Ok(file)
}

fn download(app: &AppHandle, rel: Release) {
    set_view(app, UpdateView {
        state: "downloading".into(),
        version: Some(rel.version.clone()),
        percent: Some(0),
        error: None,
    });
    match try_download(app, &rel) {
        Ok(file) => {
            let upd = app.state::<Updater>();
            if let Ok(mut g) = upd.0.lock() {
                g.ready_file = Some(file);
            }
            set_view(app, UpdateView {
                state: "ready".into(),
                version: Some(rel.version),
                percent: None,
                error: None,
            });
        }
        Err(e) => set_error(app, Some(rel.version), e),
    }
}

// ---------- check ----------

// One check, plus a download if a newer release exists. A failed check is silent: it is retried on the
// next run. A failed download shows the error state, and the user can click to retry.
pub fn check(app: &AppHandle) {
    {
        let upd = app.state::<Updater>();
        let Ok(mut g) = upd.0.lock() else { return };
        if g.busy || g.view.state == "downloading" || g.view.state == "ready" {
            return;
        }
        g.busy = true;
    }

    match fetch_release(app) {
        Ok(Some(rel)) => download(app, rel),
        Ok(None) => {
            let upd = app.state::<Updater>();
            let was_error = upd.0.lock().map(|g| g.view.state == "error").unwrap_or(false);
            if was_error {
                set_view(app, UpdateView::idle());
            }
        }
        Err(e) => eprintln!("update check failed: {e}"),
    }

    let upd = app.state::<Updater>();
    if let Ok(mut g) = upd.0.lock() {
        g.busy = false;
    };
}

// ---------- restart to update ----------

fn ready_target(app: &AppHandle) -> Result<(PathBuf, String), String> {
    let upd = app.state::<Updater>();
    let g = upd.0.lock().map_err(|_| "update state unavailable".to_string())?;
    let r = match (&g.ready_file, &g.view.version) {
        (Some(file), Some(version)) if g.view.state == "ready" => Ok((file.clone(), version.clone())),
        _ => Err("no update is ready".to_string()),
    };
    r
}

fn running_vms(token: &str) -> Result<Vec<String>, String> {
    let body = http_request("GET", "/vms", token)?;
    let list: Vec<Value> = serde_json::from_str(&body).map_err(|e| e.to_string())?;
    Ok(list
        .iter()
        .filter(|v| v["running"].as_bool() == Some(true))
        .filter_map(|v| v["name"].as_str().map(String::from))
        .collect())
}

// resume.json is read once by the next launch (see restore_vms). It only counts for this long after it is written.
const RESUME_MAX_AGE_SECS: u64 = 10 * 60;

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

fn restart_now(app: &AppHandle) -> Result<(), String> {
    let resume = update_dir()?.join("resume.json");
    match restart_steps(app, &resume) {
        Ok(()) => {
            // 4. Exit this app. The installer and the relaunch run after it.
            app.exit(0);
            Ok(())
        }
        Err(e) => {
            // Every failure path removes resume.json, so a stale file cannot start VMs on a later launch.
            let _ = fs::remove_file(&resume);
            Err(e)
        }
    }
}

// Steps 1-3 of a restart. Returns Ok once the installer is running and resume.json is written.
fn restart_steps(app: &AppHandle, resume: &Path) -> Result<(), String> {
    let (file, version) = ready_target(app)?;
    let token = std::fs::read_to_string(data_dir().join("token"))
        .ok()
        .map(|t| t.trim().to_string());

    // 1. Remember which VMs are running, so they can be started again after the update.
    let vms = match &token {
        Some(t) if daemon_up() => running_vms(t)?,
        _ => Vec::new(),
    };

    // 2. Stop each VM cleanly (the daemon waits up to 60 s per VM, then kills it), then end the daemon.
    if let Some(t) = &token {
        let _ = http_request("POST", "/shutdown", t);
    }
    stop_daemon(app);
    let deadline = Instant::now() + Duration::from_secs(20);
    while daemon_up() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(250));
    }
    if daemon_up() {
        return Err("the Rocket daemon did not stop".into());
    }

    // 3. Silent install, then relaunch. The ping waits a few seconds so this app has exited and the files
    //    are unlocked. The "&" (not "&&") means the app still relaunches if the install fails.
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let script = format!(
        "ping -n 4 127.0.0.1 >nul & \"{}\" /S & start \"\" \"{}\"",
        file.display(),
        exe.display()
    );
    let mut cmd = Command::new("cmd");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP);
        cmd.raw_arg(format!("/C {script}"));
    }
    cmd.spawn().map_err(|e| format!("could not start the installer: {e}"))?;

    // resume.json is the last step, after the installer is running and just before this app exits. It records
    // the version being installed, so the new app restores VMs only if the update went through.
    let info = serde_json::json!({ "to": version, "vms": vms, "writtenAt": now_secs() });
    if let Err(e) = fs::write(resume, info.to_string()) {
        eprintln!("update: could not write resume.json, VMs will not be restarted: {e}");
    }
    Ok(())
}

// ---------- start up: restore VMs and check on a timer ----------

// After an update the new app starts the VMs that were running before. Runs once per launch.
// resume.json is consumed here: it is deleted before anything else, so a bad or old file is never acted on twice.
// VMs start only when the file is recent and its version is this app's version.
fn restore_vms(app: &AppHandle) {
    let Ok(dir) = update_dir() else { return };
    let path = dir.join("resume.json");
    if !path.exists() {
        return;
    }
    let text = fs::read_to_string(&path).unwrap_or_default();
    let _ = fs::remove_file(&path);

    let info: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
    let to = info["to"].as_str().unwrap_or("").to_string();
    let written = info["writtenAt"].as_u64().unwrap_or(0);
    if written == 0 || now_secs().saturating_sub(written) >= RESUME_MAX_AGE_SECS {
        return; // not written by a recent restart
    }

    let current = app.package_info().version.to_string();
    if to != current {
        // The update did not finish: show the error, and do not start any VM.
        if !to.is_empty() {
            set_error(
                app,
                Some(to.clone()),
                format!("Update to {to} did not finish. Click to retry"),
            );
        }
        return;
    }

    // Wait for the daemon (started by the UI) to answer, for up to 5 minutes.
    let start = Instant::now();
    let token = loop {
        if daemon_up() {
            if let Ok(t) = fs::read_to_string(data_dir().join("token")) {
                break t.trim().to_string();
            }
        }
        if start.elapsed() > Duration::from_secs(300) {
            return;
        }
        thread::sleep(Duration::from_secs(1));
    };

    for name in info["vms"].as_array().into_iter().flatten().filter_map(|v| v.as_str()) {
        if let Err(e) = http_request_from("POST", &format!("/vms/{name}/start"), &token, Some("restore")) {
            eprintln!("update: could not start {name}: {e}");
        }
    }
}

pub fn start(app: AppHandle) {
    let restore_app = app.clone();
    thread::spawn(move || restore_vms(&restore_app));
    thread::spawn(move || loop {
        check(&app);
        thread::sleep(CHECK_EVERY);
    });
}

// ---------- commands for the UI ----------

#[tauri::command]
pub fn update_state(upd: State<Updater>) -> UpdateView {
    upd.0
        .lock()
        .map(|g| g.view.clone())
        .unwrap_or_else(|_| UpdateView::idle())
}

// Click on the error icon: check again (and download, resuming any partial file).
#[tauri::command]
pub fn update_retry(app: AppHandle) {
    thread::spawn(move || check(&app));
}

// Click on the ready icon. Returns at once; the restart runs in the background.
#[tauri::command]
pub fn update_restart(app: AppHandle) -> Result<(), String> {
    ready_target(&app)?;
    thread::spawn(move || {
        if let Err(e) = restart_now(&app) {
            set_error(&app, None, format!("Update failed. Click to retry ({e})"));
        }
    });
    Ok(())
}
