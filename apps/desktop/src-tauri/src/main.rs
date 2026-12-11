// XBuild desktop shell (Rust): window + sidecar supervision + ready handshake forwarding.
// Zero business logic, zero business state. The host (Node) owns all desktop services.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, RunEvent, State};

#[derive(Clone, Debug, Serialize, Deserialize)]
struct HostInfo {
    port: u16,
    token: String,
}

struct HostProc {
    child: Child,
    info: Option<HostInfo>,
}

#[derive(Default)]
struct HostState(Mutex<Option<HostProc>>);

fn lock_host(state: &HostState) -> std::sync::MutexGuard<'_, Option<HostProc>> {
    state.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn host_entry(app: &AppHandle) -> Result<String, String> {
    if let Ok(entry) = std::env::var("XBUILD_HOST_ENTRY") {
        return Ok(entry);
    }
    if cfg!(debug_assertions) {
        Ok(format!("{}/../../host/src/main.mjs", env!("CARGO_MANIFEST_DIR")))
    } else {
        let dir = app.path().resource_dir().map_err(|e| e.to_string())?;
        Ok(dir.join("host/src/main.mjs").to_string_lossy().into_owned())
    }
}

/// Kill the host and every descendant (pi-core, tool shells). On Windows
/// Child::kill only terminates one process, so use taskkill /T for the tree.
fn kill_tree(child: &mut Child) {
    #[cfg(windows)]
    {
        let _ = Command::new("taskkill")
            .args(["/PID", &child.id().to_string(), "/T", "/F"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn spawn_host(app: &AppHandle) -> Result<(), String> {
    let node = std::env::var("XBUILD_NODE").unwrap_or_else(|_| "node".to_string());
    // Tolerate values like "C:\Program Files\nodejs\node.exe" pasted with quotes.
    let node = node.trim_matches('"').to_string();
    let entry = host_entry(app)?;

    let mut command = Command::new(&node);
    command.arg(&entry).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(all(windows, not(debug_assertions)))]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }

    let mut child = command
        .spawn()
        .map_err(|e| format!("failed to start host ({node} {entry}): {e}"))?;
    let stdout = child.stdout.take().ok_or("host stdout unavailable")?;

    // Release builds have no console: persist host stderr to a log file instead.
    if let Some(stderr) = child.stderr.take() {
        let log_path = app.path().app_log_dir().ok().map(|dir| dir.join("host.log"));
        std::thread::spawn(move || {
            use std::io::Write;
            for line in BufReader::new(stderr).lines() {
                let Ok(line) = line else { continue };
                match &log_path {
                    Some(path) => {
                        if let Some(dir) = path.parent() {
                            let _ = std::fs::create_dir_all(dir);
                        }
                        if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
                            let _ = writeln!(file, "[host] {line}");
                        }
                    }
                    None => eprintln!("[host] {line}"),
                }
            }
        });
    }

    // Store the child immediately so app-exit can always reach it, even before the ready frame.
    {
        let state = app.state::<HostState>();
        *lock_host(&state) = Some(HostProc { child, info: None });
    }

    let app = app.clone();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines() {
            let line = match line {
                Ok(line) => line,
                Err(error) if error.kind() == std::io::ErrorKind::InvalidData => continue,
                Err(_) => break,
            };
            let Some(payload) = line.strip_prefix("XBUILD_READY ") else { continue };
            match serde_json::from_str::<HostInfo>(payload) {
                Ok(info) => {
                    {
                        let state = app.state::<HostState>();
                        let mut guard = lock_host(&state);
                        if let Some(proc) = guard.as_mut() {
                            if proc.info.is_none() {
                                proc.info = Some(info.clone());
                            } else {
                                eprintln!("[xbuild] host printed a second ready frame; ignoring");
                                continue;
                            }
                        }
                    }
                    let _ = app.emit("host-ready", info);
                }
                Err(error) => {
                    let _ = app.emit("host-failed", format!("bad host ready frame: {error}"));
                }
            }
        }
        // stdout closed: the host process ended. Clean up and make sure nothing is left.
        let state = app.state::<HostState>();
        let taken = lock_host(&state).take();
        if let Some(mut proc) = taken {
            kill_tree(&mut proc.child);
        }
        let _ = app.emit("host-exited", ());
    });
    Ok(())
}

#[tauri::command]
fn host_info(state: State<HostState>) -> Result<HostInfo, String> {
    lock_host(&state)
        .as_ref()
        .and_then(|proc| proc.info.clone())
        .ok_or_else(|| "host is not ready".to_string())
}

fn main() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(HostState::default())
        .invoke_handler(tauri::generate_handler![host_info])
        .setup(|app| {
            let handle = app.handle().clone();
            if let Err(error) = spawn_host(&handle) {
                let _ = handle.emit("host-failed", error);
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building the XBuild shell");

    app.run(|handle, event| {
        if let RunEvent::Exit = event {
            let state = handle.state::<HostState>();
            let taken = lock_host(&state).take();
            if let Some(mut proc) = taken {
                kill_tree(&mut proc.child);
            }
        }
    });
}
