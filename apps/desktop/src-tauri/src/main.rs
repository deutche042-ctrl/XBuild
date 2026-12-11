// XBuild 桌面壳（Rust）：窗口 + sidecar 监管 + 就绪握手转发。零业务逻辑、零业务状态。
// host（Node）承担全部桌面服务；core 生命周期由 host 管理。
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
    info: HostInfo,
}

#[derive(Default)]
struct HostState(Mutex<Option<HostProc>>);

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

fn spawn_host(app: &AppHandle) -> Result<(), String> {
    let node = std::env::var("XBUILD_NODE").unwrap_or_else(|_| "node".to_string());
    let entry = host_entry(app)?;
    let mut child = Command::new(&node)
        .arg(&entry)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|e| format!("failed to start host ({node} {entry}): {e}"))?;
    let stdout = child.stdout.take().ok_or("host stdout unavailable")?;
    let app = app.clone();
    std::thread::spawn(move || {
        let mut child_slot = Some(child);
        for line in BufReader::new(stdout).lines() {
            let Ok(line) = line else { break };
            let Some(payload) = line.strip_prefix("XBUILD_READY ") else { continue };
            match serde_json::from_str::<HostInfo>(payload) {
                Ok(info) => {
                    let Some(child) = child_slot.take() else {
                        eprintln!("[xbuild] host printed a second ready frame; ignoring");
                        continue;
                    };
                    let state = app.state::<HostState>();
                    *state.0.lock().expect("host state") = Some(HostProc { child, info: info.clone() });
                    let _ = app.emit("host-ready", info);
                }
                Err(error) => {
                    let _ = app.emit("host-failed", format!("bad host ready frame: {error}"));
                }
            }
        }
        // stdout 关闭：host 进程结束。清理状态并确保子进程不残留。
        let state = app.state::<HostState>();
        let taken = state.0.lock().expect("host state").take();
        if let Some(mut proc) = taken {
            let _ = proc.child.kill();
            let _ = proc.child.wait();
        }
        let _ = app.emit("host-exited", ());
    });
    Ok(())
}

#[tauri::command]
fn host_info(state: State<HostState>) -> Result<HostInfo, String> {
    state
        .0
        .lock()
        .expect("host state")
        .as_ref()
        .map(|proc| proc.info.clone())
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
            if let Some(mut proc) = handle.state::<HostState>().0.lock().expect("host state").take() {
                let _ = proc.child.kill();
                let _ = proc.child.wait();
            }
        }
    });
}
