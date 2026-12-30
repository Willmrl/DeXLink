#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod adb;
mod protocol;
mod server;
mod stream_ws;
mod types;

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use arboard::Clipboard;
use base64::Engine;
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;
use tokio::sync::{broadcast, Mutex};

use crate::adb::{
    apply_dex_tweaks as adb_apply_tweaks, connect_wireless as adb_connect_wireless,
    disconnect_wireless as adb_disconnect_wireless,
    discover_mdns_services as adb_discover_mdns,
    enable_wireless_from_usb as adb_enable_wireless_from_usb, find_adb_path,
    get_adb_status as adb_get_status, list_devices, list_remote_files,
    pair_wireless as adb_pair_wireless, pull_file as adb_pull_file, push_file as adb_push_file,
    revert_dex_tweaks as adb_revert_tweaks,
};
use crate::protocol::{
    control_msg, encode_empty_control, encode_keycode, encode_resize_display, encode_scan_file,
    encode_set_clipboard, encode_set_display_power, ClientEvent, ScrcpyClient,
};
use crate::server::{start_server, ServerHandle};
use crate::stream_ws::StreamBridge;
use crate::types::{
    AdbStatus, DeviceInfo, DexTweaksResult, MdnsService, RemoteFileEntry, SessionConfig,
    SessionConnectionInfo, WirelessActionResult,
};

struct ActiveSession {
    serial: String,
    server: ServerHandle,
    client: ScrcpyClient,
    bridge: StreamBridge,
    event_task: tokio::task::JoinHandle<()>,
    clip_task: tokio::task::JoinHandle<()>,
}

struct AppState {
    session: Arc<Mutex<Option<ActiveSession>>>,
    session_active: Arc<AtomicBool>,
    last_clip: Arc<Mutex<String>>,
    clip_seq: Arc<AtomicU64>,
}

impl Default for AppState {
    fn default() -> Self {
        Self {
            session: Arc::new(Mutex::new(None)),
            session_active: Arc::new(AtomicBool::new(false)),
            last_clip: Arc::new(Mutex::new(String::new())),
            clip_seq: Arc::new(AtomicU64::new(1)),
        }
    }
}

async fn teardown_session(state: &AppState, app: Option<&AppHandle>, notify_reason: Option<String>) {
    let taken = state.session.lock().await.take();
    state.session_active.store(false, Ordering::SeqCst);
    if let Some(mut sess) = taken {
        sess.clip_task.abort();
        sess.event_task.abort();
        sess.bridge.close();
        sess.client.close();
        sess.server.stop().await;
    }
    if let (Some(handle), Some(reason)) = (app, notify_reason) {
        let _ = handle.emit("session:ended", serde_json::json!({ "reason": reason }));
    }
}

#[tauri::command]
async fn get_adb_status() -> AdbStatus {
    adb_get_status().await
}

#[tauri::command]
async fn get_devices() -> Vec<DeviceInfo> {
    list_devices().await
}

#[tauri::command]
async fn apply_dex_tweaks(serial: String) -> DexTweaksResult {
    adb_apply_tweaks(&serial).await
}

#[tauri::command]
async fn revert_dex_tweaks(serial: String) -> DexTweaksResult {
    adb_revert_tweaks(&serial).await
}

#[tauri::command]
async fn discover_mdns_services() -> Vec<MdnsService> {
    adb_discover_mdns().await
}

#[tauri::command]
async fn pair_wireless(address: String, code: String) -> WirelessActionResult {
    adb_pair_wireless(&address, &code).await
}

#[tauri::command]
async fn connect_wireless(address: String) -> WirelessActionResult {
    adb_connect_wireless(&address).await
}

#[tauri::command]
async fn disconnect_wireless(address: String) -> WirelessActionResult {
    adb_disconnect_wireless(&address).await
}

#[tauri::command]
async fn enable_wireless_from_usb(serial: String) -> WirelessActionResult {
    adb_enable_wireless_from_usb(&serial).await
}

#[tauri::command]
async fn launch_windows_miracast() -> WirelessActionResult {
    #[cfg(windows)]
    {
        match std::process::Command::new("explorer.exe")
            .arg(r"shell:AppsFolder\Microsoft.PPIProjection_cw5n1h2txyewy!Microsoft.PPIProjection")
            .spawn()
        {
            Ok(_) => WirelessActionResult {
                success: true,
                message: "Windows Kablosuz Ekran alıcısı açıldı. Şimdi tablet/telefondan 'Kablosuz DeX' seçeneğine dokunun.".to_string(),
                address: None,
            },
            Err(e) => WirelessActionResult {
                success: false,
                message: format!("Kablosuz Ekran alıcısı başlatılamadı: {e}"),
                address: None,
            },
        }
    }
    #[cfg(not(windows))]
    {
        WirelessActionResult {
            success: false,
            message: "Miracast yalnızca Windows üzerinde desteklenir.".to_string(),
            address: None,
        }
    }
}

#[tauri::command]
async fn open_projection_settings() -> Result<(), String> {
    #[cfg(windows)]
    {
        crate::adb::hidden_command("cmd.exe")
            .args(["/C", "start", "", "ms-settings:project"])
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
async fn start_session(
    app: AppHandle,
    state: State<'_, AppState>,
    config: SessionConfig,
) -> Result<SessionConnectionInfo, String> {
    let adb_path = find_adb_path()
        .await
        .ok_or_else(|| "ADB bulunamadı. Lütfen Android platform-tools kurulu olduğundan emin olun.".to_string())?;

    teardown_session(&state, None, None).await;

    let mut server = start_server(&adb_path, &config).await?;
    let client = match ScrcpyClient::connect(server.port, config.audio).await {
        Ok(c) => c,
        Err(e) => {
            server.stop().await;
            return Err(e);
        }
    };

    let bridge = match StreamBridge::start(client.events_tx.subscribe(), client.control_tx.clone()).await {
        Ok(b) => b,
        Err(e) => {
            let mut c = client;
            c.close();
            server.stop().await;
            return Err(e);
        }
    };

    if config.turn_screen_off {
        let tx = client.control_tx.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(600)).await;
            let _ = tx.send(encode_set_display_power(false));
        });
    }

    // Listen for phone clipboard & disconnect events
    let event_task = {
        let mut rx = client.events_tx.subscribe();
        let app_h = app.clone();
        let last_clip = state.last_clip.clone();
        let sess_arc = state.session.clone();
        let active_flag = state.session_active.clone();
        tokio::spawn(async move {
            loop {
                match rx.recv().await {
                    Ok(ClientEvent::Clipboard(text)) => {
                        let mut guard = last_clip.lock().await;
                        if !text.is_empty() && *guard != text {
                            *guard = text.clone();
                            drop(guard);
                            let snippet: String = text.chars().take(80).collect();
                            let _ = tokio::task::spawn_blocking(move || {
                                if let Ok(mut cb) = Clipboard::new() {
                                    let _ = cb.set_text(text);
                                }
                            })
                            .await;
                            let _ = app_h.emit("clipboard:synced", snippet);
                        }
                    }
                    Ok(ClientEvent::Disconnected(reason)) => {
                        let msg = if reason == "video" {
                            "Video bağlantısı kesildi"
                        } else {
                            "Bağlantı kesildi"
                        };
                        let taken = sess_arc.lock().await.take();
                        active_flag.store(false, Ordering::SeqCst);
                        if let Some(mut sess) = taken {
                            sess.clip_task.abort();
                            sess.bridge.close();
                            sess.client.close();
                            sess.server.stop().await;
                        }
                        let _ = app_h.emit("session:ended", serde_json::json!({ "reason": msg }));
                        break;
                    }
                    Ok(_) => {}
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        })
    };

    // Windows clipboard watcher (PC -> phone)
    let clip_task = {
        let tx = client.control_tx.clone();
        let last_clip = state.last_clip.clone();
        let seq = state.clip_seq.clone();
        if let Ok(initial) = tokio::task::spawn_blocking(|| {
            Clipboard::new().and_then(|mut cb| cb.get_text()).unwrap_or_default()
        })
        .await
        {
            *last_clip.lock().await = initial;
        }
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_millis(450)).await;
                let Ok(current) = tokio::task::spawn_blocking(|| {
                    Clipboard::new().and_then(|mut cb| cb.get_text()).unwrap_or_default()
                })
                .await
                else {
                    continue;
                };
                if current.is_empty() {
                    continue;
                }
                let mut guard = last_clip.lock().await;
                if *guard != current {
                    *guard = current.clone();
                    drop(guard);
                    let next_seq = seq.fetch_add(1, Ordering::Relaxed) + 1;
                    let _ = tx.send(encode_set_clipboard(next_seq, false, &current));
                }
            }
        })
    };

    let info = SessionConnectionInfo {
        ws_url: bridge.url.clone(),
        token: bridge.token.clone(),
        mode: config.mode,
        width: config.width,
        height: config.height,
        codec: config.codec,
        audio: client.audio_enabled,
        flex_display: config.flex_display,
        device_name: if client.device_name.is_empty() {
            config.serial.clone()
        } else {
            client.device_name.clone()
        },
    };

    *state.session.lock().await = Some(ActiveSession {
        serial: config.serial,
        server,
        client,
        bridge,
        event_task,
        clip_task,
    });
    state.session_active.store(true, Ordering::SeqCst);

    Ok(info)
}

#[tauri::command]
async fn stop_session(state: State<'_, AppState>) -> Result<(), String> {
    teardown_session(&state, None, None).await;
    Ok(())
}

#[tauri::command]
async fn set_display_power(state: State<'_, AppState>, on: bool) -> Result<(), String> {
    if let Some(sess) = state.session.lock().await.as_ref() {
        sess.client.send(encode_set_display_power(on));
    }
    Ok(())
}

#[tauri::command]
async fn resize_display(state: State<'_, AppState>, width: u32, height: u32) -> Result<(), String> {
    if let Some(sess) = state.session.lock().await.as_ref() {
        sess.client.send(encode_resize_display(width, height));
    }
    Ok(())
}

#[tauri::command]
async fn send_nav_key(state: State<'_, AppState>, key: String) -> Result<(), String> {
    if let Some(sess) = state.session.lock().await.as_ref() {
        if key == "rotate" {
            sess.client.send(encode_empty_control(control_msg::ROTATE_DEVICE));
            return Ok(());
        }
        let code = match key.as_str() {
            "back" => 4,
            "home" => 3,
            _ => 187,
        };
        sess.client.send(encode_keycode(0, code, 0, 0));
        sess.client.send(encode_keycode(1, code, 0, 0));
    }
    Ok(())
}

#[tauri::command]
async fn sync_clipboard_to_phone(state: State<'_, AppState>, paste: Option<bool>) -> Result<(), String> {
    let text = tokio::task::spawn_blocking(|| {
        Clipboard::new().and_then(|mut cb| cb.get_text()).unwrap_or_default()
    })
    .await
    .unwrap_or_default();
    if text.is_empty() {
        return Ok(());
    }
    *state.last_clip.lock().await = text.clone();
    let seq = state.clip_seq.fetch_add(1, Ordering::Relaxed) + 1;
    if let Some(sess) = state.session.lock().await.as_ref() {
        sess.client.send(encode_set_clipboard(seq, paste.unwrap_or(false), &text));
    }
    Ok(())
}

#[tauri::command]
async fn list_files(
    state: State<'_, AppState>,
    serial: String,
    remote_path: String,
) -> Result<Vec<RemoteFileEntry>, String> {
    let target = if !serial.is_empty() {
        serial
    } else {
        state
            .session
            .lock()
            .await
            .as_ref()
            .map(|s| s.serial.clone())
            .unwrap_or_default()
    };
    if target.is_empty() {
        return Err("Bağlı cihaz yok".to_string());
    }
    list_remote_files(&target, &remote_path).await
}

#[tauri::command]
async fn push_files(
    state: State<'_, AppState>,
    serial: String,
    local_paths: Vec<String>,
    remote_dir: Option<String>,
) -> Result<Vec<String>, String> {
    let dir = remote_dir.unwrap_or_else(|| "/sdcard/Download".to_string());
    let target = if !serial.is_empty() {
        serial
    } else {
        state
            .session
            .lock()
            .await
            .as_ref()
            .map(|s| s.serial.clone())
            .ok_or_else(|| "Bağlı cihaz yok".to_string())?
    };

    let mut pushed = Vec::new();
    for local in local_paths {
        if local.is_empty() {
            continue;
        }
        let remote = adb_push_file(&target, &local, &dir).await?;
        if let Some(sess) = state.session.lock().await.as_ref() {
            sess.client.send(encode_scan_file(&remote));
        }
        pushed.push(remote);
    }
    Ok(pushed)
}

#[tauri::command]
async fn pick_and_push_files(
    app: AppHandle,
    state: State<'_, AppState>,
    serial: String,
    remote_dir: Option<String>,
) -> Result<Vec<String>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("Telefona gönderilecek dosyaları seçin")
        .pick_files(move |paths| {
            let _ = tx.send(paths);
        });
    let Some(selected) = rx.await.map_err(|e| e.to_string())? else {
        return Ok(Vec::new());
    };
    let local_paths: Vec<String> = selected
        .into_iter()
        .filter_map(|fp| fp.into_path().ok().map(|p| p.to_string_lossy().to_string()))
        .collect();
    if local_paths.is_empty() {
        return Ok(Vec::new());
    }
    push_files(state, serial, local_paths, remote_dir).await
}

#[tauri::command]
async fn pull_file(
    app: AppHandle,
    state: State<'_, AppState>,
    serial: String,
    remote_path: String,
    file_name: String,
) -> Result<Option<String>, String> {
    let default_dir = dirs::download_dir().unwrap_or_default();
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("Dosyayı bilgisayara kaydet")
        .set_directory(default_dir)
        .set_file_name(&file_name)
        .save_file(move |path| {
            let _ = tx.send(path);
        });
    let Some(dest) = rx.await.map_err(|e| e.to_string())? else {
        return Ok(None);
    };
    let local_path = dest
        .into_path()
        .map_err(|e| e.to_string())?
        .to_string_lossy()
        .to_string();
    let target = if !serial.is_empty() {
        serial
    } else {
        state
            .session
            .lock()
            .await
            .as_ref()
            .map(|s| s.serial.clone())
            .ok_or_else(|| "Bağlı cihaz yok".to_string())?
    };
    adb_pull_file(&target, &remote_path, &local_path).await?;
    Ok(Some(local_path))
}

#[tauri::command]
async fn save_screenshot(data_url: String) -> Result<String, String> {
    let b64 = data_url
        .strip_prefix("data:image/png;base64,")
        .unwrap_or(&data_url);
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64)
        .map_err(|e| format!("Ekran görüntüsü çözülemedi: {e}"))?;
    let base_dir = dirs::picture_dir()
        .unwrap_or_else(|| std::env::current_dir().unwrap_or_default())
        .join("DeXLink");
    std::fs::create_dir_all(&base_dir).map_err(|e| e.to_string())?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let full_path = base_dir.join(format!("DeXLink-{stamp}.png"));
    std::fs::write(&full_path, bytes).map_err(|e| e.to_string())?;
    let path_str = full_path.to_string_lossy().to_string();
    #[cfg(windows)]
    {
        let _ = crate::adb::hidden_command("explorer.exe")
            .arg(format!("/select,{path_str}"))
            .spawn();
    }
    Ok(path_str)
}

#[tauri::command]
async fn window_minimize(window: WebviewWindow) {
    let _ = window.minimize();
}

#[tauri::command]
async fn window_maximize(window: WebviewWindow) {
    if window.is_maximized().unwrap_or(false) {
        let _ = window.unmaximize();
    } else {
        let _ = window.maximize();
    }
}

#[tauri::command]
async fn window_close(window: WebviewWindow) {
    let _ = window.close();
}

#[tauri::command]
async fn toggle_fullscreen(window: WebviewWindow) -> bool {
    let current = window.is_fullscreen().unwrap_or(false);
    let next = !current;
    let _ = window.set_fullscreen(next);
    next
}

fn main() {
    let app_state = AppState::default();
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(app_state)
        .invoke_handler(tauri::generate_handler![
            get_adb_status,
            get_devices,
            apply_dex_tweaks,
            revert_dex_tweaks,
            discover_mdns_services,
            pair_wireless,
            connect_wireless,
            disconnect_wireless,
            enable_wireless_from_usb,
            launch_windows_miracast,
            open_projection_settings,
            start_session,
            stop_session,
            set_display_power,
            resize_display,
            send_nav_key,
            sync_clipboard_to_phone,
            list_files,
            push_files,
            pick_and_push_files,
            pull_file,
            save_screenshot,
            window_minimize,
            window_maximize,
            window_close,
            toggle_fullscreen,
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            let active_flag = app.state::<AppState>().session_active.clone();
            tauri::async_runtime::spawn(async move {
                let mut last_snapshot = String::new();
                loop {
                    if !active_flag.load(Ordering::SeqCst) {
                        let devices = list_devices().await;
                        let snap = serde_json::to_string(
                            &devices
                                .iter()
                                .map(|d| (&d.serial, &d.state, &d.model, d.battery_level, d.is_charging))
                                .collect::<Vec<_>>(),
                        )
                        .unwrap_or_default();
                        if snap != last_snapshot {
                            last_snapshot = snap;
                            let _ = handle.emit("adb:devices-changed", devices);
                        }
                    }
                    tokio::time::sleep(Duration::from_millis(2500)).await;
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("DeXLink başlatılamadı");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            let state = app_handle.state::<AppState>();
            tauri::async_runtime::block_on(teardown_session(&state, None, None));
        }
    });
}
