#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod adb;
mod protocol;
mod server;
mod stream_ws;
mod types;

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use arboard::Clipboard;
use base64::Engine;
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;
use tokio::sync::{mpsc, Mutex};
use tokio::time::timeout;

use crate::adb::{
    apply_dex_tweaks as adb_apply_tweaks, connect_wireless as adb_connect_wireless,
    disconnect_wireless as adb_disconnect_wireless, discover_mdns_services as adb_discover_mdns,
    enable_wireless_from_usb as adb_enable_wireless_from_usb, find_adb_path,
    get_adb_status as adb_get_status, list_devices, list_remote_files,
    pair_wireless as adb_pair_wireless, pull_file as adb_pull_file, push_file as adb_push_file,
    revert_dex_tweaks as adb_revert_tweaks,
};
use crate::protocol::{
    control_msg, encode_empty_control, encode_keycode, encode_resize_display, encode_scan_file,
    encode_set_clipboard, encode_set_display_power, encode_uhid_destroy, LifecycleEvent,
    ScrcpyClient, HID_ID_KEYBOARD, HID_ID_MOUSE,
};
use crate::server::{start_server, ServerHandle};
use crate::stream_ws::StreamBridge;
use crate::types::{
    AdbStatus, DeviceInfo, DexTweaksResult, MdnsService, RemoteFileEntry, SessionConfig,
    SessionConnectionInfo, WirelessActionResult,
};

struct ActiveSession {
    serial: String,
    game_mode: bool,
    screen_task: Option<tokio::task::JoinHandle<()>>,
    server: ServerHandle,
    client: ScrcpyClient,
    bridge: StreamBridge,
    event_task: tokio::task::JoinHandle<()>,
    clip_task: Option<tokio::task::JoinHandle<()>>,
}

struct AppState {
    session: Arc<Mutex<Option<ActiveSession>>>,
    last_clip: Arc<Mutex<String>>,
    clip_seq: Arc<AtomicU64>,
}

impl Default for AppState {
    fn default() -> Self {
        Self {
            session: Arc::new(Mutex::new(None)),
            last_clip: Arc::new(Mutex::new(String::new())),
            clip_seq: Arc::new(AtomicU64::new(1)),
        }
    }
}

impl ActiveSession {
    async fn stop(mut self, from_event: bool) {
        if !from_event {
            self.event_task.abort();
        }
        if let Some(task) = self.screen_task {
            task.abort();
        }
        if let Some(task) = self.clip_task {
            task.abort();
        }
        self.bridge.close();
        if self.game_mode && self.client.control_tx.capacity() >= 2 {
            for id in [HID_ID_KEYBOARD, HID_ID_MOUSE] {
                let _ = self.client.control_tx.try_send(encode_uhid_destroy(id));
            }
        }
        self.client.close().await;
        self.server.stop().await;
    }
}

async fn teardown_session(state: &AppState) {
    let mut slot = state.session.lock().await;
    if let Some(session) = slot.take() {
        session.stop(false).await;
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

fn clipboard_sequence() -> u32 {
    #[cfg(windows)]
    {
        // SAFETY: GetClipboardSequenceNumber takes no arguments and needs no open clipboard.
        unsafe { windows_sys::Win32::System::DataExchange::GetClipboardSequenceNumber() }
    }
    #[cfg(not(windows))]
    {
        0
    }
}

#[tauri::command]
async fn start_session(
    app: AppHandle,
    state: State<'_, AppState>,
    config: SessionConfig,
) -> Result<SessionConnectionInfo, String> {
    let adb_path = find_adb_path().await.ok_or_else(|| {
        "ADB bulunamadı. Lütfen Android platform-tools kurulu olduğundan emin olun.".to_string()
    })?;

    // Serialize starts, explicit stops and device disconnects through publication.
    let mut slot = state.session.lock().await;
    if slot.is_some() {
        return Err("Zaten açık bir oturum var.".into());
    }
    let mut server = start_server(&adb_path, &config).await?;
    let (media_tx, media_rx) = mpsc::channel(12);
    let (events, mut rx) = mpsc::channel(16);
    let connect = ScrcpyClient::connect(server.port, config.audio, media_tx, events.clone());
    let client = match timeout(Duration::from_secs(18), connect)
        .await
        .unwrap_or_else(|_| Err("scrcpy bağlantısı zaman aşımına uğradı".into()))
    {
        Ok(client) => client,
        Err(e) => {
            server.stop().await;
            return Err(e);
        }
    };
    let bridge = match StreamBridge::start(media_rx, client.control_tx.clone(), events).await {
        Ok(b) => b,
        Err(e) => {
            client.close().await;
            server.stop().await;
            return Err(e);
        }
    };

    let screen_task = config.turn_screen_off.then(|| {
        let tx = client.control_tx.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(600)).await;
            let _ = tx.send(encode_set_display_power(false)).await;
        })
    });

    let is_game_mode = config.mode == "game";
    // Seed the cache before either sync direction starts.
    *state.last_clip.lock().await = if is_game_mode {
        String::new()
    } else {
        tokio::task::spawn_blocking(|| {
            Clipboard::new()
                .and_then(|mut cb| cb.get_text())
                .unwrap_or_default()
        })
        .await
        .unwrap_or_default()
    };

    // Listen ONLY to low-frequency lifecycle events (clipboard + disconnect)
    let event_task = {
        let session_url = bridge.url.clone();
        let app_h = app.clone();
        let last_clip = state.last_clip.clone();
        let sess_arc = state.session.clone();
        tokio::spawn(async move {
            loop {
                match rx.recv().await {
                    Some(LifecycleEvent::Clipboard(text)) => {
                        let mut guard = last_clip.lock().await;
                        if !text.is_empty() && *guard != text {
                            let snippet: String = text.chars().take(80).collect();
                            let synced = tokio::task::spawn_blocking(move || {
                                Clipboard::new()
                                    .and_then(|mut cb| cb.set_text(text.as_str()))
                                    .ok()
                                    .map(|_| text)
                            })
                            .await;
                            if let Ok(Some(text)) = synced {
                                *guard = text;
                                drop(guard);
                                let _ = app_h.emit("clipboard:synced", snippet);
                            }
                        }
                    }
                    Some(LifecycleEvent::Disconnected(reason)) => {
                        let msg = if reason == "video" {
                            "Video bağlantısı kesildi"
                        } else {
                            "Bağlantı kesildi"
                        };
                        let mut slot = sess_arc.lock().await;
                        if slot.as_ref().is_some_and(|s| s.bridge.url == session_url) {
                            if let Some(session) = slot.take() {
                                session.stop(true).await;
                            }
                            let _ = app_h.emit(
                                "session:ended",
                                serde_json::json!({
                                    "reason": msg, "wsUrl": session_url
                                }),
                            );
                        }
                        break;
                    }
                    None => break,
                }
            }
        })
    };

    // Windows clipboard watcher (disabled in Game Mode to avoid OpenClipboard micro-stutters)
    let clip_task = (!is_game_mode).then(|| {
        let tx = client.control_tx.clone();
        let last_clip = state.last_clip.clone();
        let seq = state.clip_seq.clone();
        tokio::spawn(async move {
            let mut last_sequence = 0;
            loop {
                tokio::time::sleep(Duration::from_millis(450)).await;
                let sequence = clipboard_sequence();
                if sequence != 0 && sequence == last_sequence {
                    continue;
                }
                let Ok(Ok(current)) = tokio::task::spawn_blocking(|| {
                    Clipboard::new().and_then(|mut cb| cb.get_text())
                })
                .await
                else {
                    continue;
                };
                last_sequence = sequence;
                if current.is_empty() {
                    continue;
                }
                let mut guard = last_clip.lock().await;
                if sequence != 0 && sequence != clipboard_sequence() {
                    continue;
                }
                if *guard != current {
                    *guard = current.clone();
                    drop(guard);
                    let next_seq = seq.fetch_add(1, Ordering::Relaxed) + 1;
                    if tx
                        .send(encode_set_clipboard(next_seq, false, &current))
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
            }
        })
    });

    let game_input_mode = config
        .game_input_mode
        .clone()
        .unwrap_or_else(|| "uhid".to_string());

    let info = SessionConnectionInfo {
        serial: config.serial.clone(),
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
        game_mode: is_game_mode,
        game_input_mode,
        low_latency: is_game_mode,
    };

    *slot = Some(ActiveSession {
        screen_task,
        serial: config.serial,
        game_mode: is_game_mode,
        server,
        client,
        bridge,
        event_task,
        clip_task,
    });

    Ok(info)
}

#[tauri::command]
async fn stop_session(state: State<'_, AppState>) -> Result<(), String> {
    teardown_session(&state).await;
    Ok(())
}

#[tauri::command]
async fn set_display_power(state: State<'_, AppState>, on: bool) -> Result<(), String> {
    let tx = {
        let mut slot = state.session.lock().await;
        let sess = slot.as_mut().ok_or("Bağlı cihaz yok")?;
        if let Some(task) = sess.screen_task.take() {
            task.abort();
        }
        sess.client.control_tx.clone()
    };
    tx.send(encode_set_display_power(on))
        .await
        .map_err(|_| "Bağlantı kesildi".into())
}

async fn send_control(state: &AppState, data: Vec<u8>) -> Result<(), String> {
    let tx = state
        .session
        .lock()
        .await
        .as_ref()
        .ok_or("Bağlı cihaz yok")?
        .client
        .control_tx
        .clone();
    tx.send(data).await.map_err(|_| "Bağlantı kesildi".into())
}

#[tauri::command]
async fn resize_display(state: State<'_, AppState>, width: u32, height: u32) -> Result<(), String> {
    send_control(&state, encode_resize_display(width, height)).await
}

#[tauri::command]
async fn send_nav_key(state: State<'_, AppState>, key: String) -> Result<(), String> {
    let code = match key.as_str() {
        "rotate" => {
            return send_control(&state, encode_empty_control(control_msg::ROTATE_DEVICE)).await
        }
        "back" => 4,
        "home" => 3,
        "recents" => 187,
        _ => return Err("Geçersiz tuş".into()),
    };
    let mut pair = encode_keycode(0, code, 0, 0);
    pair.extend(encode_keycode(1, code, 0, 0));
    send_control(&state, pair).await
}

#[tauri::command]
async fn sync_clipboard_to_phone(
    state: State<'_, AppState>,
    paste: Option<bool>,
) -> Result<(), String> {
    let text = tokio::task::spawn_blocking(|| {
        Clipboard::new()
            .and_then(|mut cb| cb.get_text())
            .unwrap_or_default()
    })
    .await
    .unwrap_or_default();
    if text.is_empty() {
        return Ok(());
    }
    *state.last_clip.lock().await = text.clone();
    let seq = state.clip_seq.fetch_add(1, Ordering::Relaxed) + 1;
    send_control(
        &state,
        encode_set_clipboard(seq, paste.unwrap_or(false), &text),
    )
    .await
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
        let tx = state
            .session
            .lock()
            .await
            .as_ref()
            .filter(|s| s.serial == target)
            .map(|s| s.client.control_tx.clone());
        if let Some(tx) = tx {
            let _ = tx.send(encode_scan_file(&remote)).await;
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
    if file_name.contains(['/', '\\', ':'])
        || file_name.is_empty()
        || matches!(file_name.as_str(), "." | "..")
    {
        return Err("Geçersiz dosya adı".into());
    }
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
    tokio::task::spawn_blocking(move || write_screenshot(&data_url))
        .await
        .map_err(|e| e.to_string())?
}

fn write_screenshot(data_url: &str) -> Result<String, String> {
    let b64 = data_url
        .strip_prefix("data:image/png;base64,")
        .unwrap_or(data_url);
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64)
        .map_err(|e| format!("Ekran görüntüsü çözülemedi: {e}"))?;
    let base_dir = dirs::picture_dir()
        .unwrap_or_else(|| std::env::current_dir().unwrap_or_default())
        .join("DeXLink");
    std::fs::create_dir_all(&base_dir).map_err(|e| e.to_string())?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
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
            let session = app.state::<AppState>().session.clone();
            tauri::async_runtime::spawn(async move {
                let mut last_snapshot = Vec::new();
                loop {
                    if session.try_lock().is_ok_and(|slot| slot.is_none()) {
                        let devices = list_devices().await;
                        if devices != last_snapshot
                            && session.try_lock().is_ok_and(|slot| slot.is_none())
                        {
                            let _ = handle.emit("adb:devices-changed", &devices);
                            last_snapshot = devices;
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
            tauri::async_runtime::block_on(teardown_session(&state));
        }
    });
}
