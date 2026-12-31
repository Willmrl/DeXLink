use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::Duration;
use tokio::process::Command;

use crate::types::{
    AdbStatus, DeviceInfo, DexTweaksResult, MdnsService, RemoteFileEntry, WirelessActionResult,
};

#[cfg(windows)]
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

static CACHED_ADB: OnceLock<String> = OnceLock::new();

pub fn hidden_command(program: &str) -> Command {
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd
}

fn candidate_adb_paths() -> Vec<PathBuf> {
    let mut list = Vec::new();
    // 1. Prefer bundled platform-tools shipped with DeXLink
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            list.push(dir.join("platform-tools").join("adb.exe"));
            list.push(dir.join("resources").join("platform-tools").join("adb.exe"));
            list.push(
                dir.join("_up_")
                    .join("resources")
                    .join("platform-tools")
                    .join("adb.exe"),
            );
            // Dev/release layout: src-tauri/target/release/dexlink.exe -> ../../../resources/
            if let Some(root) = dir
                .parent()
                .and_then(|p| p.parent())
                .and_then(|p| p.parent())
            {
                list.push(
                    root.join("resources")
                        .join("platform-tools")
                        .join("adb.exe"),
                );
            }
        }
    }
    // 2. Fallback to installed Android SDK / common paths
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        list.push(
            Path::new(&local)
                .join("Android")
                .join("Sdk")
                .join("platform-tools")
                .join("adb.exe"),
        );
    }
    if let Ok(profile) = std::env::var("USERPROFILE") {
        list.push(
            Path::new(&profile)
                .join("AppData")
                .join("Local")
                .join("Android")
                .join("Sdk")
                .join("platform-tools")
                .join("adb.exe"),
        );
        list.push(Path::new(&profile).join("platform-tools").join("adb.exe"));
    }
    list.push(PathBuf::from(r"C:\platform-tools\adb.exe"));
    if let Some(path) = std::env::var_os("PATH") {
        list.extend(
            std::env::split_paths(&path)
                .filter(|dir| dir.is_absolute())
                .map(|dir| dir.join("adb.exe")),
        );
    }
    list
}

pub async fn find_adb_path() -> Option<String> {
    if let Some(p) = CACHED_ADB.get() {
        if Path::new(p).exists() {
            return Some(p.clone());
        }
    }

    for candidate in candidate_adb_paths() {
        if tokio::fs::metadata(&candidate)
            .await
            .is_ok_and(|meta| meta.is_file())
        {
            let s = candidate.to_string_lossy().to_string();
            let _ = CACHED_ADB.set(s.clone());
            return Some(s);
        }
    }

    None
}

pub async fn run_adb(adb_path: &str, args: &[&str], timeout_secs: u64) -> Result<String, String> {
    let fut = hidden_command(adb_path)
        .kill_on_drop(true)
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output();

    let output = tokio::time::timeout(Duration::from_secs(timeout_secs), fut)
        .await
        .map_err(|_| "ADB komutu zaman aşımına uğradı".to_string())?
        .map_err(|e| format!("ADB çalıştırılamadı: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        return Err(if !stderr.is_empty() { stderr } else { stdout });
    }

    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

pub async fn get_adb_status() -> AdbStatus {
    let Some(adb_path) = find_adb_path().await else {
        return AdbStatus {
            found: false,
            path: None,
            version: None,
        };
    };
    let version = match run_adb(&adb_path, &["version"], 4).await {
        Ok(out) => out
            .lines()
            .find_map(|l| {
                let idx = l.to_lowercase().find("version ")?;
                Some(l[idx + 8..].split_whitespace().next()?.to_string())
            })
            .or_else(|| out.lines().next().map(|s| s.trim().to_string())),
        Err(_) => None,
    };
    AdbStatus {
        found: true,
        path: Some(adb_path),
        version,
    }
}

pub fn format_one_ui(raw: &str) -> String {
    let v = raw.trim();
    if v.len() == 5 && v.bytes().all(|b| b.is_ascii_digit()) {
        let major: u32 = v[0..1].parse().unwrap_or(0);
        let minor: u32 = v[1..3].parse().unwrap_or(0);
        return format!("{major}.{minor}");
    }
    v.to_string()
}

pub fn parse_battery(output: &str) -> (Option<u32>, bool) {
    let mut level = None;
    let mut charging = false;
    for line in output.lines() {
        let t = line.trim();
        if let Some(rest) = t.strip_prefix("level:") {
            level = rest.trim().parse::<u32>().ok();
        } else if ["AC powered:", "USB powered:", "Wireless powered:"]
            .iter()
            .any(|prefix| {
                t.strip_prefix(prefix)
                    .is_some_and(|v| v.trim().eq_ignore_ascii_case("true"))
            })
        {
            charging = true;
        }
    }
    (level, charging)
}

fn parse_wm_size(output: &str) -> String {
    for prefix in ["Override size:", "Physical size:"] {
        for line in output.lines() {
            let t = line.trim();
            if let Some(rest) = t.strip_prefix(prefix) {
                return rest.trim().to_string();
            }
        }
    }
    String::new()
}

pub async fn list_devices() -> Vec<DeviceInfo> {
    let Some(adb_path) = find_adb_path().await else {
        return Vec::new();
    };
    let Ok(stdout) = run_adb(&adb_path, &["devices", "-l"], 6).await else {
        return Vec::new();
    };

    let mut devices = Vec::new();

    for raw_line in stdout.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with("List of devices") || line.starts_with("* daemon") {
            continue;
        }
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() < 2 {
            continue;
        }
        let serial = parts[0].to_string();
        let state = parts[1].to_string();
        let mut model_meta = String::new();
        let mut product_meta = String::new();
        for token in &parts[2..] {
            if let Some(v) = token.strip_prefix("model:") {
                model_meta = v.replace('_', " ");
            } else if let Some(v) = token.strip_prefix("product:") {
                product_meta = v.to_string();
            }
        }
        let connection_type = if serial.contains(':') || serial.contains("_adb-tls-connect._tcp") {
            "wifi".to_string()
        } else {
            "usb".to_string()
        };

        if state != "device" {
            devices.push(DeviceInfo {
                model: if model_meta.is_empty() {
                    serial.clone()
                } else {
                    model_meta
                },
                serial,
                state,
                manufacturer: String::new(),
                product: product_meta,
                android_version: String::new(),
                one_ui_version: String::new(),
                screen_size: String::new(),
                battery_level: None,
                is_charging: false,
                is_samsung: false,
                connection_type,
            });
            continue;
        }

        // One ADB process per connected device. Empty properties retain their line.
        let query = "getprop ro.product.manufacturer; getprop ro.product.model; \
            getprop ro.product.vendor.marketname; getprop ro.build.version.release; \
            getprop ro.build.version.oneui; wm size; dumpsys battery";
        let details = run_adb(&adb_path, &["-s", &serial, "shell", query], 6)
            .await
            .unwrap_or_default();
        let mut props = details.lines().map(str::trim);
        let manufacturer = props.next().unwrap_or_default().to_owned();
        let model = props.next().unwrap_or_default().to_owned();
        let market_name = props.next().unwrap_or_default().to_owned();
        let android_version = props.next().unwrap_or_default().to_owned();
        let one_ui_raw = props.next().unwrap_or_default();
        let (battery_level, is_charging) = parse_battery(&details);
        let is_samsung = manufacturer.to_lowercase().contains("samsung");
        let chosen_model = if !market_name.is_empty() {
            market_name
        } else if !model.is_empty() {
            model
        } else if !model_meta.is_empty() {
            model_meta
        } else {
            serial.clone()
        };

        devices.push(DeviceInfo {
            serial,
            state,
            model: chosen_model,
            manufacturer: if manufacturer.is_empty() {
                "Android".to_string()
            } else {
                manufacturer
            },
            product: product_meta,
            android_version,
            one_ui_version: format_one_ui(one_ui_raw),
            screen_size: parse_wm_size(&details),
            battery_level,
            is_charging,
            is_samsung,
            connection_type,
        });
    }

    devices
}

pub async fn apply_dex_tweaks(serial: &str) -> DexTweaksResult {
    let Some(adb_path) = find_adb_path().await else {
        return DexTweaksResult {
            success: false,
            message: "ADB bulunamadı.".to_string(),
            applied: Vec::new(),
        };
    };

    let settings = [
        (
            "force_desktop_mode_on_external_displays",
            "1",
            "Harici ekranda masaüstü modu",
        ),
        (
            "enable_freeform_support",
            "1",
            "Serbest pencere (freeform) desteği",
        ),
        (
            "enable_non_resizable_multi_window",
            "1",
            "Tüm uygulamalar için yeniden boyutlandırma",
        ),
        (
            "development_settings_enabled",
            "1",
            "Geliştirici pencere ayarları",
        ),
    ];

    let mut applied = Vec::new();
    let mut errors = Vec::new();

    for (key, value, label) in settings {
        match run_adb(
            &adb_path,
            &[
                "-s", serial, "shell", "settings", "put", "global", key, value,
            ],
            5,
        )
        .await
        {
            Ok(_) => applied.push(label.to_string()),
            Err(e) => errors.push(format!("{label}: {e}")),
        }
    }

    if applied.is_empty() {
        return DexTweaksResult {
            success: false,
            message: errors
                .into_iter()
                .next()
                .unwrap_or_else(|| "Ayarlar uygulanamadı.".to_string()),
            applied,
        };
    }

    DexTweaksResult {
        success: true,
        message: if errors.is_empty() {
            "Samsung DeX optimizasyonları uygulandı. Değişikliklerin tam etkili olması için telefonu yeniden başlatmanız önerilir.".to_string()
        } else {
            format!(
                "{} ayar uygulandı ({} atlandı).",
                applied.len(),
                errors.len()
            )
        },
        applied,
    }
}

pub async fn revert_dex_tweaks(serial: &str) -> DexTweaksResult {
    let Some(adb_path) = find_adb_path().await else {
        return DexTweaksResult {
            success: false,
            message: "ADB bulunamadı.".to_string(),
            applied: Vec::new(),
        };
    };

    // Never touch development_settings_enabled so USB Debugging stays enabled.
    let settings = [
        (
            "force_desktop_mode_on_external_displays",
            "0",
            "Harici ekranda masaüstü modu",
        ),
        (
            "enable_freeform_support",
            "0",
            "Serbest pencere (freeform) desteği",
        ),
        (
            "enable_non_resizable_multi_window",
            "0",
            "Tüm uygulamalar için yeniden boyutlandırma",
        ),
    ];

    let mut applied = Vec::new();
    let mut errors = Vec::new();

    for (key, value, label) in settings {
        match run_adb(
            &adb_path,
            &[
                "-s", serial, "shell", "settings", "put", "global", key, value,
            ],
            5,
        )
        .await
        {
            Ok(_) => applied.push(label.to_string()),
            Err(e) => errors.push(format!("{label}: {e}")),
        }
    }

    if applied.is_empty() {
        return DexTweaksResult {
            success: false,
            message: errors
                .into_iter()
                .next()
                .unwrap_or_else(|| "Ayarlar geri alınamadı.".to_string()),
            applied,
        };
    }

    DexTweaksResult {
        success: true,
        message: if errors.is_empty() {
            "Samsung DeX optimizasyonları varsayılana geri alındı.".to_string()
        } else {
            format!(
                "{} ayar geri alındı ({} atlandı).",
                applied.len(),
                errors.len()
            )
        },
        applied,
    }
}

fn escape_shell_single_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

pub fn sanitize_remote_path(remote_path: &str) -> String {
    let trimmed = remote_path;
    if trimmed.is_empty() {
        return "/sdcard/Download".to_string();
    }
    let mut parts = Vec::new();
    for seg in trimmed.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            s => parts.push(s),
        }
    }
    let normalized = format!("/{}", parts.join("/"));
    if !["/sdcard", "/storage/emulated/0"].iter().any(|root| {
        normalized == *root
            || normalized
                .strip_prefix(root)
                .is_some_and(|tail| tail.starts_with('/'))
    }) {
        "/sdcard/Download".to_string()
    } else {
        normalized
    }
}

pub fn parse_ls_output(safe_path: &str, out: &str) -> Vec<RemoteFileEntry> {
    let mut entries = Vec::new();
    for raw_line in out.lines() {
        let line = raw_line.trim_start();
        if line.is_empty() || line.starts_with("total ") {
            continue;
        }
        let tokens: Vec<&str> = line.split_whitespace().collect();
        if tokens.len() < 8 {
            continue;
        }
        let perms = tokens[0];
        if perms.len() != 10 {
            continue;
        }
        let size = tokens[4].parse::<u64>().unwrap_or(0);
        let date = tokens[5];
        let time = tokens[6];
        let modified = format!("{date} {time}");

        // Find exact start of filename after the time token to preserve spaces in names
        let marker = format!("{date} {time} ");
        let Some(pos) = line.find(&marker) else {
            continue;
        };
        let mut name = line[pos + marker.len()..].to_string();
        if perms.starts_with('l') {
            if let Some((left, _)) = name.split_once(" -> ") {
                name = left.to_string();
            }
        }
        if name.is_empty() || name == "." || name == ".." || name.contains(['/', '\\']) {
            continue;
        }
        let is_dir = perms.starts_with('d');
        let full_path = if safe_path.ends_with('/') {
            format!("{safe_path}{name}")
        } else {
            format!("{safe_path}/{name}")
        };
        entries.push(RemoteFileEntry {
            name,
            path: full_path,
            is_dir,
            size,
            modified,
        });
    }

    entries.sort_by_cached_key(|item| (!item.is_dir, item.name.to_lowercase()));
    entries
}

pub async fn list_remote_files(
    serial: &str,
    remote_path: &str,
) -> Result<Vec<RemoteFileEntry>, String> {
    let adb_path = find_adb_path()
        .await
        .ok_or_else(|| "ADB bulunamadı".to_string())?;
    let safe_path = sanitize_remote_path(remote_path);
    let cmd = format!("ls -la {}", escape_shell_single_quote(&safe_path));
    let out = run_adb(&adb_path, &["-s", serial, "shell", &cmd], 8).await?;
    Ok(parse_ls_output(&safe_path, &out))
}

pub async fn push_file(serial: &str, local_path: &str, remote_dir: &str) -> Result<String, String> {
    let adb_path = find_adb_path()
        .await
        .ok_or_else(|| "ADB bulunamadı".to_string())?;
    let safe_dir = sanitize_remote_path(remote_dir);
    let file_name = Path::new(local_path)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .ok_or_else(|| "Geçersiz dosya adı".to_string())?;
    let remote_path = if safe_dir.ends_with('/') {
        format!("{safe_dir}{file_name}")
    } else {
        format!("{safe_dir}/{file_name}")
    };
    run_adb(
        &adb_path,
        &["-s", serial, "push", local_path, &remote_path],
        120,
    )
    .await?;
    Ok(remote_path)
}

pub async fn pull_file(serial: &str, remote_path: &str, local_path: &str) -> Result<(), String> {
    let adb_path = find_adb_path()
        .await
        .ok_or_else(|| "ADB bulunamadı".to_string())?;
    let safe_path = sanitize_remote_path(remote_path);
    run_adb(
        &adb_path,
        &["-s", serial, "pull", &safe_path, local_path],
        120,
    )
    .await?;
    Ok(())
}

// ---------- Wireless ADB & mDNS Discovery ----------

pub fn parse_mdns_services(out: &str) -> Vec<MdnsService> {
    let mut list = Vec::new();
    for raw_line in out.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with("List of discovered") || line.starts_with("* daemon")
        {
            continue;
        }
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 3 {
            continue;
        }
        let name = cols[0].to_string();
        let service_type = cols[1].to_string();
        let address = cols[2].to_string();
        let is_pairing = service_type.contains("pairing");
        list.push(MdnsService {
            name,
            service_type,
            address,
            is_pairing,
        });
    }
    list
}

pub fn extract_wlan_ip(output: &str) -> Option<String> {
    for line in output.lines() {
        let tokens: Vec<&str> = line.split_whitespace().collect();
        // The default route can belong to a VPN or cellular data.
        let address = if tokens.first() == Some(&"inet") {
            tokens.get(1)
        } else if tokens
            .windows(2)
            .any(|p| p[0] == "dev" && p[1].starts_with("wlan"))
        {
            tokens.windows(2).find(|p| p[0] == "src").map(|p| &p[1])
        } else {
            None
        };
        let Some(ip) = address
            .and_then(|s| s.split('/').next())
            .and_then(|s| s.parse::<std::net::Ipv4Addr>().ok())
        else {
            continue;
        };
        if !ip.is_loopback() && !ip.is_unspecified() && !ip.is_multicast() && !ip.is_broadcast() {
            return Some(ip.to_string());
        }
    }
    None
}

pub async fn discover_mdns_services() -> Vec<MdnsService> {
    let Some(adb_path) = find_adb_path().await else {
        return Vec::new();
    };
    match run_adb(&adb_path, &["mdns", "services"], 6).await {
        Ok(out) => parse_mdns_services(&out),
        Err(_) => Vec::new(),
    }
}

pub async fn pair_wireless(address: &str, code: &str) -> WirelessActionResult {
    let Some(adb_path) = find_adb_path().await else {
        return WirelessActionResult {
            success: false,
            message: "ADB bulunamadı.".to_string(),
            address: None,
        };
    };
    let addr = address.trim();
    let pin = code.trim();
    if addr.is_empty() || pin.len() != 6 || !pin.bytes().all(|b| b.is_ascii_digit()) {
        return WirelessActionResult {
            success: false,
            message: "Lütfen eşleştirme adresi (IP:Port) ve 6 haneli kodu girin.".to_string(),
            address: None,
        };
    }

    match run_adb(&adb_path, &["pair", addr, pin], 15).await {
        Ok(out) => {
            let trimmed = out.trim().to_string();
            let ok = trimmed.to_lowercase().contains("successfully paired");
            WirelessActionResult {
                success: ok,
                message: if ok {
                    "Eşleştirme başarılı! Şimdi bağlanabilirsiniz.".to_string()
                } else {
                    trimmed
                },
                address: Some(addr.to_string()),
            }
        }
        Err(e) => WirelessActionResult {
            success: false,
            message: format!("Eşleştirme başarısız: {e}"),
            address: None,
        },
    }
}

pub async fn connect_wireless(address: &str) -> WirelessActionResult {
    let Some(adb_path) = find_adb_path().await else {
        return WirelessActionResult {
            success: false,
            message: "ADB bulunamadı.".to_string(),
            address: None,
        };
    };
    let raw = address.trim();
    if raw.is_empty() {
        return WirelessActionResult {
            success: false,
            message: "Lütfen cihaz IP adresini girin (ör. 192.168.1.45:5555).".to_string(),
            address: None,
        };
    }
    let normalized = if raw.contains(':') {
        raw.to_string()
    } else {
        format!("{raw}:5555")
    };

    match run_adb(&adb_path, &["connect", &normalized], 12).await {
        Ok(out) => {
            let trimmed = out.trim().to_string();
            let lower = trimmed.to_lowercase();
            let ok = lower.trim_start().starts_with("connected to ")
                || lower.trim_start().starts_with("already connected to ");
            WirelessActionResult {
                success: ok,
                message: if ok {
                    format!("Kablosuz bağlantı kuruldu ({normalized}).")
                } else {
                    trimmed
                },
                address: if ok { Some(normalized) } else { None },
            }
        }
        Err(e) => WirelessActionResult {
            success: false,
            message: format!("Bağlantı başarısız: {e}"),
            address: None,
        },
    }
}

pub async fn disconnect_wireless(address: &str) -> WirelessActionResult {
    let Some(adb_path) = find_adb_path().await else {
        return WirelessActionResult {
            success: false,
            message: "ADB bulunamadı.".to_string(),
            address: None,
        };
    };
    let addr = address.trim();
    match run_adb(&adb_path, &["disconnect", addr], 6).await {
        Ok(_) => WirelessActionResult {
            success: true,
            message: format!("Kablosuz bağlantı kesildi ({addr})."),
            address: Some(addr.to_string()),
        },
        Err(e) => WirelessActionResult {
            success: false,
            message: format!("Bağlantı kesilemedi: {e}"),
            address: None,
        },
    }
}

fn wireless_target_ready(result: &str, usb_id: &str) -> bool {
    !usb_id.is_empty() && result.trim() == usb_id
}

// ADB can exit successfully before the wireless transport is usable.
// Only switch the UI after a command answers on the selected tablet.
async fn connect_usb_target(adb: &str, target: &str, usb_id: &str) -> Result<(), String> {
    let mut last_error = String::new();
    for delay in [0, 400, 800, 1200, 1800, 2400] {
        tokio::time::sleep(Duration::from_millis(delay)).await;
        let connect = run_adb(adb, &["connect", target], 3).await;
        let reply = run_adb(adb, &["-s", target, "shell", "getprop", "ro.serialno"], 3).await;
        match reply {
            Ok(id) if wireless_target_ready(&id, usb_id) => return Ok(()),
            Ok(id) if !id.trim().is_empty() => {
                return Err("Bu IP adresinde farklı bir cihaz yanıt verdi.".into());
            }
            Err(e) if e.contains("unauthorized") => {
                return Err("Tablette hata ayıklama iznini onaylayıp yeniden deneyin.".into());
            }
            Err(e) if e.contains("offline") => {
                // Clear only this stale transport, never all connected devices.
                let _ = run_adb(adb, &["disconnect", target], 2).await;
                last_error = "Cihaz çevrimdışı.".into();
            }
            _ => last_error = connect.unwrap_or_else(|e| e).trim().to_owned(),
        }
    }
    Err(format!("Cihaz Wi-Fi üzerinden yanıt vermedi. {last_error}"))
}

pub async fn enable_wireless_from_usb(serial: &str) -> WirelessActionResult {
    let Some(adb_path) = find_adb_path().await else {
        return WirelessActionResult {
            success: false,
            message: "ADB bulunamadı.".to_string(),
            address: None,
        };
    };

    let ip_out = run_adb(
        &adb_path,
        &[
            "-s", serial, "shell", "ip", "-f", "inet", "addr", "show", "wlan0",
        ],
        5,
    )
    .await
    .unwrap_or_default();
    let mut ip = extract_wlan_ip(&ip_out);
    if ip.is_none() {
        let route_out = run_adb(&adb_path, &["-s", serial, "shell", "ip", "route"], 5)
            .await
            .unwrap_or_default();
        ip = extract_wlan_ip(&route_out);
    }

    let Some(device_ip) = ip else {
        return WirelessActionResult {
            success: false,
            message: "Cihazın Wi-Fi IP adresi alınamadı. Cihazın aynı Wi-Fi ağına bağlı olduğundan emin olun.".to_string(),
            address: None,
        };
    };

    let target = format!("{device_ip}:5555");
    let props = run_adb(
        &adb_path,
        &[
            "-s",
            serial,
            "shell",
            "getprop ro.serialno; getprop service.adb.tcp.port",
        ],
        5,
    )
    .await;
    let Ok(props) = props else {
        return WirelessActionResult {
            success: false,
            message: "USB bağlantısı kesildi. Kabloyu takıp tekrar deneyin.".into(),
            address: None,
        };
    };
    let mut lines = props.lines().map(str::trim);
    let usb_id = lines.next().filter(|s| !s.is_empty()).unwrap_or(serial);
    if lines.next() != Some("5555") {
        if let Err(e) = run_adb(&adb_path, &["-s", serial, "tcpip", "5555"], 8).await {
            return WirelessActionResult {
                success: false,
                message: format!("TCP/IP modu açılamadı: {e}"),
                address: None,
            };
        }
    }

    match tokio::time::timeout(
        Duration::from_secs(20),
        connect_usb_target(&adb_path, &target, usb_id),
    )
    .await
    .unwrap_or_else(|_| {
        Err("Süre doldu. İki cihazın aynı Wi-Fi ağına bağlı olduğunu kontrol edin.".into())
    }) {
        Ok(()) => WirelessActionResult {
            success: true,
            message: format!(
                "Wi-Fi bağlantısı doğrulandı ({target}). USB kablosunu çıkarabilirsiniz."
            ),
            address: Some(target),
        },
        Err(e) => WirelessActionResult {
            success: false,
            message: format!("Kablosuz bağlantı kurulamadı ({target}): {e}"),
            address: None,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_format_one_ui() {
        assert_eq!(format_one_ui("60100"), "6.1");
        assert_eq!(format_one_ui("80000"), "8.0");
        assert_eq!(format_one_ui("90000"), "9.0");
        assert_eq!(format_one_ui(""), "");
    }

    #[test]
    fn test_parse_battery() {
        let sample = "  AC powered: false\n  USB powered: true\n  level: 80\n";
        assert_eq!(parse_battery(sample), (Some(80), true));
    }

    #[test]
    fn test_sanitize_remote_path() {
        assert_eq!(
            sanitize_remote_path("/sdcard/Download/../DCIM"),
            "/sdcard/DCIM"
        );
        assert_eq!(sanitize_remote_path("/etc/passwd"), "/sdcard/Download");
        assert_eq!(sanitize_remote_path("/sdcard2/a"), "/sdcard/Download");
        assert_eq!(
            sanitize_remote_path("/storage/emulated/01/a"),
            "/sdcard/Download"
        );
        assert_eq!(sanitize_remote_path(""), "/sdcard/Download");
    }

    #[test]
    fn test_parse_ls_output() {
        let out = "total 8\n\
drwxrws--- 2 u0_a123 media_rw 4096 2026-12-20 14:32 My Folder\n\
-rw-rw---- 1 u0_a123 media_rw 12345 2026-12-21 09:10 rapor 1.pdf\n";
        let list = parse_ls_output("/sdcard/Download", out);
        assert_eq!(list.len(), 2);
        assert!(list[0].is_dir);
        assert_eq!(list[0].name, "My Folder");
        assert!(!list[1].is_dir);
        assert_eq!(list[1].name, "rapor 1.pdf");
        assert_eq!(list[1].size, 12345);
    }

    #[test]
    fn test_parse_mdns_services() {
        let out = "List of discovered mdns services\n\
adb-R5GYC2K32QD-abc123\t_adb-tls-connect._tcp.\t192.168.1.42:40123\n\
adb-R5GYC2K32QD-abc123\t_adb-tls-pairing._tcp.\t192.168.1.42:37891\n";
        let list = parse_mdns_services(out);
        assert_eq!(list.len(), 2);
        assert!(!list[0].is_pairing);
        assert_eq!(list[0].address, "192.168.1.42:40123");
        assert!(list[1].is_pairing);
        assert_eq!(list[1].address, "192.168.1.42:37891");
    }

    #[test]
    fn test_extract_wlan_ip() {
        let addr_out = "32: wlan0: <BROADCAST,MULTICAST,UP>\n    inet 192.168.1.77/24 brd 192.168.1.255 scope global wlan0\n";
        assert_eq!(extract_wlan_ip(addr_out), Some("192.168.1.77".to_string()));
        let route_out = "192.168.1.0/24 dev wlan0 proto kernel scope link src 192.168.1.88\n";
        assert_eq!(extract_wlan_ip(route_out), Some("192.168.1.88".to_string()));
        assert_eq!(extract_wlan_ip("inet 127.0.0.1/8 scope host lo\n"), None);
        assert_eq!(
            extract_wlan_ip("default dev rmnet0 src 10.1.1.2\n10.0.0.0/24 dev wlan1 src 10.0.0.12"),
            Some("10.0.0.12".into())
        );
        assert_eq!(extract_wlan_ip("default dev tun0 src 10.0.0.1"), None);
        assert_eq!(extract_wlan_ip("inet 300.4.5.6/24"), None);
    }

    #[test]
    fn wifi_handoff_requires_the_usb_device_to_reply() {
        assert!(wireless_target_ready("tablet\r\n", "tablet"));
        assert!(!wireless_target_ready("other", "tablet"));
        assert!(!wireless_target_ready("", ""));
        assert!(!wireless_target_ready(
            "already connected to 192.168.1.42:5555",
            "tablet"
        ));
    }
}
