use std::path::PathBuf;
use std::process::Stdio;
use tokio::net::TcpListener;
use tokio::process::Child;

use rand::Rng;

use crate::adb::{hidden_command, run_adb};
use crate::types::SessionConfig;

pub const SCRCPY_VERSION: &str = "5.2";
const SCRCPY_SERVER_FILENAME: &str = "scrcpy-server-v5.2";
const SCRCPY_SERVER_URL: &str =
    "https://github.com/Genymobile/scrcpy/releases/download/v5.2/scrcpy-server-v5.2";
const REMOTE_SERVER_PATH: &str = "/data/local/tmp/scrcpy-server.jar";

pub struct ServerHandle {
    pub adb_path: String,
    pub serial: String,
    pub port: u16,
    child: Option<Child>,
}

impl ServerHandle {
    pub async fn stop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill().await;
            let _ = child.wait().await;
        }
        let fwd = format!("tcp:{}", self.port);
        let _ = run_adb(&self.adb_path, &["-s", &self.serial, "forward", "--remove", &fwd], 4).await;
    }
}

fn server_candidates() -> Vec<PathBuf> {
    let mut list = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        list.push(cwd.join("resources").join(SCRCPY_SERVER_FILENAME));
        list.push(cwd.join("..").join("resources").join(SCRCPY_SERVER_FILENAME));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            list.push(dir.join(SCRCPY_SERVER_FILENAME));
            list.push(dir.join("resources").join(SCRCPY_SERVER_FILENAME));
            // Dev/release layout: src-tauri/target/release/dexlink.exe -> ../../../resources/
            if let Some(root) = dir.parent().and_then(|p| p.parent()).and_then(|p| p.parent()) {
                list.push(root.join("resources").join(SCRCPY_SERVER_FILENAME));
            }
        }
    }
    list
}

pub async fn ensure_scrcpy_server() -> Result<PathBuf, String> {
    for candidate in server_candidates() {
        if let Ok(meta) = std::fs::metadata(&candidate) {
            if meta.is_file() && meta.len() > 50_000 {
                return Ok(candidate);
            }
        }
    }

    // Fallback download into ./resources/scrcpy-server-v5.2
    let target = std::env::current_dir()
        .map_err(|e| e.to_string())?
        .join("resources")
        .join(SCRCPY_SERVER_FILENAME);
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }

    let client = reqwest::Client::builder()
        .user_agent("DeXLink")
        .build()
        .map_err(|e| e.to_string())?;
    let bytes = client
        .get(SCRCPY_SERVER_URL)
        .send()
        .await
        .map_err(|e| format!("scrcpy-server indirilemedi: {e}"))?
        .error_for_status()
        .map_err(|e| format!("scrcpy-server HTTP hatası: {e}"))?
        .bytes()
        .await
        .map_err(|e| format!("scrcpy-server okunamadı: {e}"))?;

    if bytes.len() < 50_000 {
        return Err("İndirilen scrcpy-server dosyası eksik görünüyor.".to_string());
    }
    std::fs::write(&target, &bytes).map_err(|e| e.to_string())?;
    Ok(target)
}

pub async fn get_free_port() -> Result<u16, String> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("Boş port bulunamadı: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Port okunamadı: {e}"))?
        .port();
    drop(listener);
    Ok(port)
}

pub async fn start_server(adb_path: &str, config: &SessionConfig) -> Result<ServerHandle, String> {
    let local_jar = ensure_scrcpy_server().await?;
    let local_jar_str = local_jar.to_string_lossy().to_string();

    run_adb(adb_path, &["-s", &config.serial, "push", &local_jar_str, REMOTE_SERVER_PATH], 20).await?;

    let scid_int: u32 = rand::thread_rng().gen::<u32>() & 0x7fff_ffff;
    let scid = format!("{scid_int:08x}");
    let port = get_free_port().await?;
    let fwd_local = format!("tcp:{port}");
    let fwd_remote = format!("localabstract:scrcpy_{scid}");

    run_adb(adb_path, &["-s", &config.serial, "forward", &fwd_local, &fwd_remote], 6).await?;

    // Minimal scrcpy-server v5.2 options:
    // Keeping cmdline short prevents Samsung One UI 8 libstagefright
    // stack buffer overflow in android::ACodec::reconfigEncoder4OtherApps.
    let aligned_w = ((config.width as f64 / 8.0).round() as u32 * 8).max(320);
    let aligned_h = ((config.height as f64 / 8.0).round() as u32 * 8).max(240);
    let dpi = config.dpi.clamp(120, 480);

    let mut args = vec![
        format!("scid={scid}"),
        "tunnel_forward=true".to_string(),
        "log_level=info".to_string(),
    ];

    if config.codec != "h264" {
        args.push(format!("video_codec={}", config.codec));
    }
    if config.bit_rate != 8_000_000 {
        args.push(format!("video_bit_rate={}", config.bit_rate));
    }
    if config.max_fps != 60 {
        args.push(format!("max_fps={}", config.max_fps));
    }
    if !config.audio {
        args.push("audio=false".to_string());
    }
    args.push("stay_awake=true".to_string());

    if config.mode == "dex" {
        args.push(format!("new_display={aligned_w}x{aligned_h}/{dpi}"));
        args.push("vd_destroy_content=false".to_string());
        if config.flex_display {
            args.push("flex_display=true".to_string());
        }
        // Native virtual display desktop mode is supported on Android 17+ (e.g. Tab S11 / One UI 9.0)
        if config.android_major.unwrap_or(0) >= 17 {
            args.push("vd_desktop_mode=true".to_string());
        }
        args.push("display_ime_policy=hide".to_string());
    } else {
        args.push(format!("max_size={}", aligned_w.max(aligned_h)));
    }

    let shell_cmd = format!(
        "CLASSPATH={REMOTE_SERVER_PATH} app_process / com.genymobile.scrcpy.Server {SCRCPY_VERSION} {}",
        args.join(" ")
    );

    let child = hidden_command(adb_path)
        .args(["-s", &config.serial, "shell", &shell_cmd])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("scrcpy-server başlatılamadı: {e}"))?;

    Ok(ServerHandle {
        adb_path: adb_path.to_string(),
        serial: config.serial.clone(),
        port,
        child: Some(child),
    })
}
