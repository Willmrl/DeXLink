use sha2::{Digest, Sha256};
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;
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
        }
        let fwd = format!("tcp:{}", self.port);
        let _ = run_adb(
            &self.adb_path,
            &["-s", &self.serial, "forward", "--remove", &fwd],
            4,
        )
        .await;
    }
}

fn server_candidates() -> Vec<PathBuf> {
    let mut list = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            list.push(dir.join(SCRCPY_SERVER_FILENAME));
            list.push(
                dir.join("_up_")
                    .join("resources")
                    .join(SCRCPY_SERVER_FILENAME),
            );
            list.push(dir.join("resources").join(SCRCPY_SERVER_FILENAME));
            // Dev/release layout: src-tauri/target/release/dexlink.exe -> ../../../resources/
            if let Some(root) = dir
                .parent()
                .and_then(|p| p.parent())
                .and_then(|p| p.parent())
            {
                list.push(root.join("resources").join(SCRCPY_SERVER_FILENAME));
            }
        }
    }
    list
}

fn valid_server(bytes: &[u8]) -> bool {
    const SHA256: [u8; 32] = [
        0x24, 0xc0, 0x77, 0xcb, 0x67, 0x5b, 0x72, 0xad, 0xfa, 0x75, 0x9e, 0x9d, 0x46, 0xa5, 0x61,
        0x58, 0x52, 0x01, 0xa9, 0x99, 0xfb, 0xa1, 0x72, 0xe1, 0x96, 0xde, 0x85, 0xc7, 0x1a, 0xae,
        0x7e, 0x56,
    ];
    Sha256::digest(bytes).as_slice() == SHA256
}

pub async fn ensure_scrcpy_server() -> Result<PathBuf, String> {
    let cache = dirs::cache_dir()
        .ok_or("Önbellek dizini bulunamadı")?
        .join("DeXLink");
    let target = cache.join(SCRCPY_SERVER_FILENAME);
    for candidate in server_candidates().into_iter().chain([target.clone()]) {
        if tokio::fs::metadata(&candidate)
            .await
            .is_ok_and(|m| m.is_file() && m.len() < 2_000_000)
            && tokio::fs::read(&candidate)
                .await
                .is_ok_and(|bytes| valid_server(&bytes))
        {
            return Ok(candidate);
        }
    }
    let client = reqwest::Client::builder()
        .user_agent("DeXLink")
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| e.to_string())?;
    let mut response = client
        .get(SCRCPY_SERVER_URL)
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("scrcpy-server indirilemedi: {e}"))?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|e| e.to_string())? {
        if bytes.len() + chunk.len() > 2_000_000 {
            return Err("scrcpy-server boyutu geçersiz".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    if !valid_server(&bytes) {
        return Err("scrcpy-server bütünlüğü doğrulanamadı.".into());
    }
    tokio::fs::create_dir_all(cache)
        .await
        .map_err(|e| e.to_string())?;
    tokio::fs::write(&target, bytes)
        .await
        .map_err(|e| e.to_string())?;
    Ok(target)
}

pub async fn start_server(adb_path: &str, config: &SessionConfig) -> Result<ServerHandle, String> {
    if !matches!(config.codec.as_str(), "h264" | "h265")
        || !matches!(config.mode.as_str(), "dex" | "mirror" | "game")
        || config.serial.trim().is_empty()
        || !(320..=4096).contains(&config.width)
        || !(240..=4096).contains(&config.height)
        || !(1..=240).contains(&config.max_fps)
        || !(1..=200_000_000).contains(&config.bit_rate)
    {
        return Err("Geçersiz oturum ayarları".into());
    }
    let local_jar = ensure_scrcpy_server().await?;
    let local_jar_str = local_jar.to_string_lossy().to_string();

    run_adb(
        adb_path,
        &[
            "-s",
            &config.serial,
            "push",
            &local_jar_str,
            REMOTE_SERVER_PATH,
        ],
        20,
    )
    .await?;

    let scid_int: u32 = rand::thread_rng().gen::<u32>() & 0x7fff_ffff;
    let scid = format!("{scid_int:08x}");
    let fwd_remote = format!("localabstract:scrcpy_{scid}");
    let port = run_adb(
        adb_path,
        &["-s", &config.serial, "forward", "tcp:0", &fwd_remote],
        6,
    )
    .await?
    .trim()
    .parse::<u16>()
    .map_err(|_| "ADB portu okunamadı")?;
    let mut handle = ServerHandle {
        adb_path: adb_path.to_string(),
        serial: config.serial.clone(),
        port,
        child: None,
    };

    // Minimal scrcpy-server v5.2 options:
    // Keeping cmdline short prevents Samsung One UI 8 libstagefright
    // stack buffer overflow in android::ACodec::reconfigEncoder4OtherApps.
    let aligned_w = (config.width + 4) & !7;
    let aligned_h = (config.height + 4) & !7;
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
    args.push(format!("max_fps={}", config.max_fps));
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
    } else if config.mode == "game" {
        let game_display = config.game_display.as_deref().unwrap_or("mirror");
        if game_display == "dex" {
            args.push(format!("new_display={aligned_w}x{aligned_h}/{dpi}"));
            args.push("vd_destroy_content=false".to_string());
            if config.android_major.unwrap_or(0) >= 17 {
                args.push("vd_desktop_mode=true".to_string());
            }
            args.push("display_ime_policy=hide".to_string());
        } else {
            args.push(format!("max_size={}", aligned_w.max(aligned_h)));
        }
        // Short low-latency codec option (keeps cmdline safe for One UI 8 libstagefright)
        args.push("video_codec_options=i-frame-interval=1,priority=0".to_string());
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
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn();
    match child {
        Ok(child) => {
            handle.child = Some(child);
            Ok(handle)
        }
        Err(e) => {
            handle.stop().await;
            Err(format!("scrcpy-server başlatılamadı: {e}"))
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn server_matches_bundled_version() {
        assert!(super::valid_server(include_bytes!(
            "../../resources/scrcpy-server-v5.2"
        )));
        assert!(!super::valid_server(b"corrupt"));
    }
}
