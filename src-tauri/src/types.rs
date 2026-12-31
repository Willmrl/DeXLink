use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub serial: String,
    pub state: String,
    pub model: String,
    pub manufacturer: String,
    pub product: String,
    pub android_version: String,
    pub one_ui_version: String,
    pub screen_size: String,
    pub battery_level: Option<u32>,
    pub is_charging: bool,
    pub is_samsung: bool,
    pub connection_type: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionConfig {
    pub serial: String,
    pub mode: String,
    pub width: u32,
    pub height: u32,
    pub dpi: u32,
    pub max_fps: u32,
    pub bit_rate: u32,
    pub codec: String,
    pub audio: bool,
    pub turn_screen_off: bool,
    pub flex_display: bool,
    #[serde(default)]
    pub android_major: Option<u32>,
    #[serde(default)]
    pub game_display: Option<String>,
    #[serde(default)]
    pub game_input_mode: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionConnectionInfo {
    pub serial: String,
    pub ws_url: String,
    pub token: String,
    pub mode: String,
    pub width: u32,
    pub height: u32,
    pub codec: String,
    pub audio: bool,
    pub flex_display: bool,
    pub device_name: String,
    pub game_mode: bool,
    pub game_input_mode: String,
    pub low_latency: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteFileEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub modified: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdbStatus {
    pub found: bool,
    pub path: Option<String>,
    pub version: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DexTweaksResult {
    pub success: bool,
    pub message: String,
    pub applied: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MdnsService {
    pub name: String,
    pub service_type: String,
    pub address: String,
    pub is_pairing: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WirelessActionResult {
    pub success: bool,
    pub message: String,
    pub address: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoSessionMeta {
    pub width: u32,
    pub height: u32,
    pub codec_id: u32,
    pub is_client_resize: bool,
}
