use futures_util::{SinkExt, StreamExt};
use rand::RngCore;
use serde_json::Value;
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio::time::timeout;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::http::StatusCode;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{accept_hdr_async_with_config, tungstenite::protocol::WebSocketConfig};

use crate::protocol::{
    control_msg, encode_back_or_screen_on, encode_keycode, encode_resize_display, encode_scroll,
    encode_text, encode_touch, encode_uhid_create, encode_uhid_destroy,
    encode_uhid_keyboard_report, encode_uhid_mouse_report, ControlSender, LifecycleEvent,
    MediaEvent, HID_ID_KEYBOARD, HID_ID_MOUSE, HID_KEYBOARD_REPORT_DESC, HID_MOUSE_REPORT_DESC,
};

// Binary control fast-path opcodes (zero-JSON overhead for high-frequency input)
pub const BIN_CTRL_UHID_MOUSE: u8 = 0x10; // [0x10][buttons:u8][dx:i16BE][dy:i16BE][wheel:i8][hwheel:i8] (8 B)
pub const BIN_CTRL_UHID_KEY: u8 = 0x11; // [0x11][mods:u8][k0..k5:u8*6] (8 B)
pub const BIN_CTRL_TOUCH: u8 = 0x12; // [0x12][action:u8][ptr:i32BE][x:u16BE][y:u16BE][sw:u16BE][sh:u16BE][p:u8][ab:u16BE][b:u16BE] (19 B)

fn generate_token() -> String {
    use base64::Engine;
    let mut bytes = [0u8; 24];
    rand::thread_rng().fill_bytes(&mut bytes);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

pub struct StreamBridge {
    pub url: String,
    pub token: String,
    server_task: tokio::task::JoinHandle<()>,
}

impl StreamBridge {
    pub async fn start(
        mut media_rx: mpsc::Receiver<MediaEvent>,
        control_tx: ControlSender,
        events: mpsc::Sender<LifecycleEvent>,
    ) -> Result<Self, String> {
        let token = generate_token();
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| format!("Yerel akış sunucusu başlatılamadı: {e}"))?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        let expected = token.clone();
        let server_task = tokio::spawn(async move {
            // Only one WebView owns input. Keep the media queue intact until authenticated.
            let accept = async {
                loop {
                    let (stream, _) = listener.accept().await.ok()?;
                    let _ = stream.set_nodelay(true);
                    #[allow(clippy::result_large_err)] // Signature required by tungstenite.
                    let callback =
                        |req: &Request, resp: Response| -> Result<Response, ErrorResponse> {
                            if req.uri().query().and_then(|q| q.strip_prefix("token="))
                                == Some(&expected)
                            {
                                Ok(resp)
                            } else {
                                let mut err = ErrorResponse::new(None);
                                *err.status_mut() = StatusCode::FORBIDDEN;
                                Err(err)
                            }
                        };
                    let config = WebSocketConfig {
                        max_message_size: Some(16 * 1024),
                        max_frame_size: Some(16 * 1024),
                        ..Default::default()
                    };
                    let handshake = accept_hdr_async_with_config(stream, callback, Some(config));
                    if let Ok(Ok(ws)) = timeout(Duration::from_secs(2), handshake).await {
                        return Some(ws);
                    }
                }
            };
            if let Ok(Some(ws)) = timeout(Duration::from_secs(12), accept).await {
                drop(listener);
                let (mut write, mut read) = ws.split();
                let writer = async {
                    while let Some(event) = media_rx.recv().await {
                        let msg = match event {
                            MediaEvent::VideoSession(meta) => Message::Text(
                                serde_json::json!({
                                    "type": "video-session",
                                    "width": meta.width,
                                    "height": meta.height,
                                    "codecId": meta.codec_id,
                                    "isClientResize": meta.is_client_resize,
                                })
                                .to_string(),
                            ),
                            MediaEvent::Packet(frame) => Message::Binary(frame),
                            MediaEvent::AudioDisabled => {
                                Message::Text(r#"{"type":"audio-disabled"}"#.into())
                            }
                        };
                        if !matches!(
                            timeout(Duration::from_secs(3), write.send(msg)).await,
                            Ok(Ok(()))
                        ) {
                            break;
                        }
                    }
                };
                let reader = async {
                    while let Some(Ok(msg)) = read.next().await {
                        match msg {
                            Message::Binary(data) => {
                                handle_control_binary(&data, &control_tx).await
                            }
                            Message::Text(text) => handle_control_json(&text, &control_tx).await,
                            Message::Close(_) => break,
                            _ => {}
                        }
                    }
                };
                // Dropping either half cancels the other. No detached connection tasks.
                tokio::select! { _ = writer => {}, _ = reader => {} }
            }
            let _ = events.send(LifecycleEvent::Disconnected("ws")).await;
        });
        Ok(Self {
            url: format!("ws://127.0.0.1:{port}/"),
            token,
            server_task,
        })
    }

    pub fn close(&self) {
        self.server_task.abort();
    }
}

async fn dispatch_uhid_mouse(
    ctrl_tx: &ControlSender,
    buttons: u8,
    mut dx: i64,
    mut dy: i64,
    mut wheel: i8,
    mut hwheel: i8,
) {
    dx = dx.clamp(i16::MIN as i64, i16::MAX as i64);
    dy = dy.clamp(i16::MIN as i64, i16::MAX as i64);
    loop {
        let step_x = dx.clamp(-127, 127) as i8;
        let step_y = dy.clamp(-127, 127) as i8;
        if ctrl_tx
            .send(encode_uhid_mouse_report(
                buttons, step_x, step_y, wheel, hwheel,
            ))
            .await
            .is_err()
        {
            break;
        }
        dx -= step_x as i64;
        dy -= step_y as i64;
        wheel = 0;
        hwheel = 0;
        if dx == 0 && dy == 0 {
            break;
        }
    }
}

async fn handle_control_binary(data: &[u8], ctrl_tx: &ControlSender) {
    if data.is_empty() {
        return;
    }
    match data[0] {
        BIN_CTRL_UHID_MOUSE if data.len() == 8 => {
            let buttons = data[1];
            let dx = i16::from_be_bytes([data[2], data[3]]) as i64;
            let dy = i16::from_be_bytes([data[4], data[5]]) as i64;
            let wheel = (data[6] as i8).max(-127);
            let hwheel = (data[7] as i8).max(-127);
            dispatch_uhid_mouse(ctrl_tx, buttons, dx, dy, wheel, hwheel).await;
        }
        BIN_CTRL_UHID_KEY if data.len() == 8 => {
            let mods = data[1];
            let keys: [u8; 6] = [data[2], data[3], data[4], data[5], data[6], data[7]];
            let _ = ctrl_tx.send(encode_uhid_keyboard_report(mods, keys)).await;
        }
        BIN_CTRL_TOUCH if data.len() == 19 => {
            let action = data[1];
            let pointer_id = i32::from_be_bytes([data[2], data[3], data[4], data[5]]) as i64;
            let x = u16::from_be_bytes([data[6], data[7]]) as f64;
            let y = u16::from_be_bytes([data[8], data[9]]) as f64;
            let sw = u16::from_be_bytes([data[10], data[11]]) as f64;
            let sh = u16::from_be_bytes([data[12], data[13]]) as f64;
            let pressure = (data[14] as f64) / 255.0;
            let action_btn = u16::from_be_bytes([data[15], data[16]]) as i32;
            let buttons = u16::from_be_bytes([data[17], data[18]]) as i32;
            let _ = ctrl_tx
                .send(encode_touch(
                    action, pointer_id, x, y, sw, sh, pressure, action_btn, buttons,
                ))
                .await;
        }
        _ => {}
    }
}

async fn handle_control_json(text: &str, ctrl_tx: &ControlSender) {
    let Ok(v) = serde_json::from_str::<Value>(text) else {
        return;
    };
    let Some(kind) = v.get("type").and_then(|t| t.as_str()) else {
        return;
    };
    match kind {
        "touch" => {
            let action = v.get("action").and_then(|x| x.as_u64()).unwrap_or(0) as u8;
            let pointer_id = v
                .get("pointerId")
                .and_then(|x| {
                    x.as_str()
                        .and_then(|s| s.parse::<i64>().ok())
                        .or_else(|| x.as_i64())
                })
                .unwrap_or(-1);
            let x = v.get("x").and_then(|x| x.as_f64()).unwrap_or(0.0);
            let y = v.get("y").and_then(|x| x.as_f64()).unwrap_or(0.0);
            let sw = v.get("screenW").and_then(|x| x.as_f64()).unwrap_or(1.0);
            let sh = v.get("screenH").and_then(|x| x.as_f64()).unwrap_or(1.0);
            let pressure = v.get("pressure").and_then(|x| x.as_f64()).unwrap_or(1.0);
            let action_btn = v.get("actionButton").and_then(|x| x.as_i64()).unwrap_or(0) as i32;
            let buttons = v.get("buttons").and_then(|x| x.as_i64()).unwrap_or(0) as i32;
            let _ = ctrl_tx
                .send(encode_touch(
                    action, pointer_id, x, y, sw, sh, pressure, action_btn, buttons,
                ))
                .await;
        }
        "scroll" => {
            let x = v.get("x").and_then(|x| x.as_f64()).unwrap_or(0.0);
            let y = v.get("y").and_then(|x| x.as_f64()).unwrap_or(0.0);
            let sw = v.get("screenW").and_then(|x| x.as_f64()).unwrap_or(1.0);
            let sh = v.get("screenH").and_then(|x| x.as_f64()).unwrap_or(1.0);
            let hs = v.get("hScroll").and_then(|x| x.as_f64()).unwrap_or(0.0);
            let vs = v.get("vScroll").and_then(|x| x.as_f64()).unwrap_or(0.0);
            let buttons = v.get("buttons").and_then(|x| x.as_i64()).unwrap_or(0) as i32;
            let _ = ctrl_tx
                .send(encode_scroll(x, y, sw, sh, hs, vs, buttons))
                .await;
        }
        "key" => {
            let action = v.get("action").and_then(|x| x.as_u64()).unwrap_or(0) as u8;
            let keycode = v.get("keycode").and_then(|x| x.as_i64()).unwrap_or(0) as i32;
            let repeat = v.get("repeat").and_then(|x| x.as_i64()).unwrap_or(0) as i32;
            let meta = v.get("metaState").and_then(|x| x.as_i64()).unwrap_or(0) as i32;
            let _ = ctrl_tx
                .send(encode_keycode(action, keycode, repeat, meta))
                .await;
        }
        "text" => {
            if let Some(s) = v.get("text").and_then(|x| x.as_str()) {
                let _ = ctrl_tx.send(encode_text(s)).await;
            }
        }
        "back_or_screen_on" => {
            let action = v.get("action").and_then(|x| x.as_u64()).unwrap_or(0) as u8;
            let _ = ctrl_tx.send(encode_back_or_screen_on(action)).await;
        }
        "reset_video" => {
            let _ = ctrl_tx.send(vec![control_msg::RESET_VIDEO]).await;
        }
        "resize" => {
            let w = v.get("width").and_then(|x| x.as_u64()).unwrap_or(1920) as u32;
            let h = v.get("height").and_then(|x| x.as_u64()).unwrap_or(1080) as u32;
            let _ = ctrl_tx.send(encode_resize_display(w, h)).await;
        }
        "uhid_init" => {
            let _ = ctrl_tx
                .send(encode_uhid_create(
                    HID_ID_KEYBOARD,
                    0,
                    0,
                    "DeXLink Keyboard",
                    HID_KEYBOARD_REPORT_DESC,
                ))
                .await;
            let _ = ctrl_tx
                .send(encode_uhid_create(
                    HID_ID_MOUSE,
                    0,
                    0,
                    "DeXLink Mouse",
                    HID_MOUSE_REPORT_DESC,
                ))
                .await;
        }
        "uhid_destroy" => {
            let _ = ctrl_tx.send(encode_uhid_destroy(HID_ID_KEYBOARD)).await;
            let _ = ctrl_tx.send(encode_uhid_destroy(HID_ID_MOUSE)).await;
        }
        "uhid_mouse" => {
            let buttons = v.get("buttons").and_then(|x| x.as_u64()).unwrap_or(0) as u8;
            let dx = v.get("dx").and_then(|x| x.as_i64()).unwrap_or(0);
            let dy = v.get("dy").and_then(|x| x.as_i64()).unwrap_or(0);
            let wheel = v
                .get("wheel")
                .and_then(|x| x.as_i64())
                .unwrap_or(0)
                .clamp(-127, 127) as i8;
            let hwheel = v
                .get("hwheel")
                .and_then(|x| x.as_i64())
                .unwrap_or(0)
                .clamp(-127, 127) as i8;
            dispatch_uhid_mouse(ctrl_tx, buttons, dx, dy, wheel, hwheel).await;
        }
        "uhid_keyboard" => {
            let mods = v.get("mods").and_then(|x| x.as_u64()).unwrap_or(0) as u8;
            let mut keys = [0u8; 6];
            if let Some(arr) = v.get("keys").and_then(|x| x.as_array()) {
                for (i, item) in arr.iter().take(6).enumerate() {
                    keys[i] = item.as_u64().unwrap_or(0) as u8;
                }
            }
            let _ = ctrl_tx.send(encode_uhid_keyboard_report(mods, keys)).await;
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::control_msg;

    #[tokio::test]
    async fn bridge_preserves_first_frame_and_propagates_close() {
        let (media, rx) = mpsc::channel(2);
        let (control, mut inputs) = mpsc::channel(1);
        let (events, mut lifecycle) = mpsc::channel(1);
        let bridge = StreamBridge::start(rx, control, events).await.unwrap();
        media.send(MediaEvent::Packet(vec![1, 2, 3])).await.unwrap();
        assert!(
            matches!(tokio_tungstenite::connect_async(&bridge.url).await, Err(tokio_tungstenite::tungstenite::Error::Http(ref response)) if response.status() == StatusCode::FORBIDDEN)
        );
        let url = format!("{}?token={}", bridge.url, bridge.token);
        let (mut ws, _) = tokio_tungstenite::connect_async(url).await.unwrap();
        assert_eq!(
            ws.next().await.unwrap().unwrap(),
            Message::Binary(vec![1, 2, 3])
        );
        ws.send(Message::Text(r#"{"type":"reset_video"}"#.into()))
            .await
            .unwrap();
        assert_eq!(inputs.recv().await.unwrap(), [control_msg::RESET_VIDEO]);
        ws.close(None).await.unwrap();
        assert!(matches!(
            lifecycle.recv().await,
            Some(LifecycleEvent::Disconnected("ws"))
        ));
    }

    #[tokio::test]
    async fn test_binary_control_fast_path() {
        let (tx, mut rx) = mpsc::channel(8);

        // 0x10 UHID Mouse with dx = 200 (must split into 127 + 73)
        let mut mouse = vec![BIN_CTRL_UHID_MOUSE, 0x01];
        mouse.extend_from_slice(&200i16.to_be_bytes());
        mouse.extend_from_slice(&(-15i16).to_be_bytes());
        mouse.push(0);
        mouse.push(0);
        handle_control_binary(&mouse, &tx).await;

        let m1 = rx.try_recv().unwrap();
        let m2 = rx.try_recv().unwrap();
        assert_eq!(m1[0], control_msg::UHID_INPUT);
        assert_eq!(m1[6] as i8, 127);
        assert_eq!(m1[7] as i8, -15);
        assert_eq!(m2[6] as i8, 73);
        assert_eq!(m2[7] as i8, 0);

        // 0x11 UHID Keyboard
        let kb = [BIN_CTRL_UHID_KEY, 0x02, 0x04, 0x1a, 0, 0, 0, 0];
        handle_control_binary(&kb, &tx).await;
        let k1 = rx.try_recv().unwrap();
        assert_eq!(k1.len(), 13);
        assert_eq!(k1[5], 0x02);
        assert_eq!(k1[7], 0x04);

        // 0x12 Touch (19 bytes)
        let mut touch = Vec::with_capacity(19);
        touch.push(BIN_CTRL_TOUCH);
        touch.push(0); // DOWN
        touch.extend_from_slice(&(-1i32).to_be_bytes());
        touch.extend_from_slice(&960u16.to_be_bytes());
        touch.extend_from_slice(&540u16.to_be_bytes());
        touch.extend_from_slice(&1920u16.to_be_bytes());
        touch.extend_from_slice(&1080u16.to_be_bytes());
        touch.push(255);
        touch.extend_from_slice(&1u16.to_be_bytes());
        touch.extend_from_slice(&1u16.to_be_bytes());
        assert_eq!(touch.len(), 19);
        handle_control_binary(&touch, &tx).await;
        let t1 = rx.try_recv().unwrap();
        assert_eq!(t1.len(), 32);
        assert_eq!(t1[0], control_msg::INJECT_TOUCH_EVENT);
        assert_eq!(i64::from_be_bytes(t1[2..10].try_into().unwrap()), -1);
    }
}
