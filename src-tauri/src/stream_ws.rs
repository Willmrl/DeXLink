use std::sync::Arc;
use futures_util::{SinkExt, StreamExt};
use rand::RngCore;
use serde_json::Value;
use tokio::net::TcpListener;
use tokio::sync::{broadcast, mpsc, Mutex};
use tokio_tungstenite::accept_hdr_async;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::http::StatusCode;
use tokio_tungstenite::tungstenite::Message;

use crate::protocol::{
    encode_back_or_screen_on, encode_keycode, encode_resize_display, encode_scroll, encode_text,
    encode_touch, ClientEvent,
};
use crate::types::{StreamPacketMeta, VideoSessionMeta};

pub const WS_CHANNEL_VIDEO: u8 = 0x01;
pub const WS_CHANNEL_AUDIO: u8 = 0x02;

fn pack_media_frame(channel: u8, pkt: &StreamPacketMeta) -> Vec<u8> {
    let mut out = Vec::with_capacity(10 + pkt.data.len());
    out.push(channel);
    let flags = (if pkt.is_config { 1 } else { 0 }) | (if pkt.is_key_frame { 2 } else { 0 });
    out.push(flags);
    out.extend_from_slice(&pkt.pts.to_be_bytes());
    out.extend_from_slice(&pkt.data);
    out
}

fn generate_token() -> String {
    let mut bytes = [0u8; 24];
    rand::thread_rng().fill_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub struct StreamBridge {
    pub url: String,
    pub token: String,
    server_task: tokio::task::JoinHandle<()>,
    cache_task: tokio::task::JoinHandle<()>,
}

impl StreamBridge {
    pub async fn start(
        mut events_rx: broadcast::Receiver<ClientEvent>,
        control_tx: mpsc::UnboundedSender<Vec<u8>>,
    ) -> Result<Self, String> {
        let token = generate_token();
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| format!("Yerel akış sunucusu başlatılamadı: {e}"))?;
        let port = listener
            .local_addr()
            .map_err(|e| e.to_string())?
            .port();

        let last_session: Arc<Mutex<Option<VideoSessionMeta>>> = Arc::new(Mutex::new(None));
        let last_video_cfg: Arc<Mutex<Option<StreamPacketMeta>>> = Arc::new(Mutex::new(None));
        let last_audio_cfg: Arc<Mutex<Option<StreamPacketMeta>>> = Arc::new(Mutex::new(None));

        let (ws_out_tx, _) = broadcast::channel::<Message>(256);

        // Cache latest configs and fan out ClientEvents -> WS Messages
        let cache_task = {
            let ls = last_session.clone();
            let lvc = last_video_cfg.clone();
            let lac = last_audio_cfg.clone();
            let out_tx = ws_out_tx.clone();
            tokio::spawn(async move {
                loop {
                    match events_rx.recv().await {
                        Ok(ClientEvent::VideoSession(meta)) => {
                            *ls.lock().await = Some(meta.clone());
                            let json = serde_json::json!({
                                "type": "video-session",
                                "width": meta.width,
                                "height": meta.height,
                                "codecId": meta.codec_id,
                                "isClientResize": meta.is_client_resize,
                            });
                            let _ = out_tx.send(Message::Text(json.to_string()));
                        }
                        Ok(ClientEvent::VideoPacket(pkt)) => {
                            if pkt.is_config {
                                *lvc.lock().await = Some(pkt.clone());
                            }
                            let _ = out_tx.send(Message::Binary(pack_media_frame(WS_CHANNEL_VIDEO, &pkt)));
                        }
                        Ok(ClientEvent::AudioPacket(pkt)) => {
                            if pkt.is_config {
                                *lac.lock().await = Some(pkt.clone());
                            }
                            let _ = out_tx.send(Message::Binary(pack_media_frame(WS_CHANNEL_AUDIO, &pkt)));
                        }
                        Ok(ClientEvent::AudioDisabled) => {
                            let _ = out_tx.send(Message::Text(r#"{"type":"audio-disabled"}"#.to_string()));
                        }
                        Ok(ClientEvent::Disconnected(reason)) => {
                            let json = serde_json::json!({ "type": "disconnected", "reason": reason });
                            let _ = out_tx.send(Message::Text(json.to_string()));
                            break;
                        }
                        Ok(ClientEvent::Clipboard(_)) => {}
                        Err(broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(broadcast::error::RecvError::Closed) => break,
                    }
                }
            })
        };

        // Accept WebSocket connections with query token check
        let server_task = {
            let expected_token = token.clone();
            let ls = last_session;
            let lvc = last_video_cfg;
            let lac = last_audio_cfg;
            let out_tx = ws_out_tx;
            tokio::spawn(async move {
                loop {
                    let Ok((stream, _)) = listener.accept().await else {
                        break;
                    };
                    let _ = stream.set_nodelay(true);
                    let expected = expected_token.clone();
                    let ls = ls.clone();
                    let lvc = lvc.clone();
                    let lac = lac.clone();
                    let mut out_rx = out_tx.subscribe();
                    let ctrl_tx = control_tx.clone();

                    tokio::spawn(async move {
                        let callback = |req: &Request, resp: Response| -> Result<Response, ErrorResponse> {
                            let query = req.uri().query().unwrap_or("");
                            let ok = query
                                .split('&')
                                .any(|kv| kv.strip_prefix("token=") == Some(expected.as_str()));
                            if ok {
                                Ok(resp)
                            } else {
                                let mut err = ErrorResponse::new(Some("Unauthorized".to_string()));
                                *err.status_mut() = StatusCode::FORBIDDEN;
                                Err(err)
                            }
                        };

                        let Ok(ws) = accept_hdr_async(stream, callback).await else {
                            return;
                        };
                        let (mut write, mut read) = ws.split();

                        // Replay cached session metadata & decoder configs immediately
                        if let Some(meta) = ls.lock().await.clone() {
                            let json = serde_json::json!({
                                "type": "video-session",
                                "width": meta.width,
                                "height": meta.height,
                                "codecId": meta.codec_id,
                                "isClientResize": meta.is_client_resize,
                            });
                            let _ = write.send(Message::Text(json.to_string())).await;
                        }
                        if let Some(cfg) = lvc.lock().await.clone() {
                            let _ = write.send(Message::Binary(pack_media_frame(WS_CHANNEL_VIDEO, &cfg))).await;
                        }
                        if let Some(cfg) = lac.lock().await.clone() {
                            let _ = write.send(Message::Binary(pack_media_frame(WS_CHANNEL_AUDIO, &cfg))).await;
                        }

                        loop {
                            tokio::select! {
                                outbound = out_rx.recv() => {
                                    match outbound {
                                        Ok(msg) => {
                                            if write.send(msg).await.is_err() {
                                                break;
                                            }
                                        }
                                        Err(broadcast::error::RecvError::Lagged(_)) => continue,
                                        Err(broadcast::error::RecvError::Closed) => break,
                                    }
                                }
                                inbound = read.next() => {
                                    match inbound {
                                        Some(Ok(Message::Text(text))) => {
                                            handle_control_json(&text, &ctrl_tx);
                                        }
                                        Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                                        _ => {}
                                    }
                                }
                            }
                        }
                    });
                }
            })
        };

        Ok(Self {
            url: format!("ws://127.0.0.1:{port}"),
            token,
            server_task,
            cache_task,
        })
    }

    pub fn close(&self) {
        self.server_task.abort();
        self.cache_task.abort();
    }
}

fn handle_control_json(text: &str, ctrl_tx: &mpsc::UnboundedSender<Vec<u8>>) {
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
                .and_then(|x| x.as_str().and_then(|s| s.parse::<i64>().ok()).or_else(|| x.as_i64()))
                .unwrap_or(-1);
            let x = v.get("x").and_then(|x| x.as_f64()).unwrap_or(0.0);
            let y = v.get("y").and_then(|x| x.as_f64()).unwrap_or(0.0);
            let sw = v.get("screenW").and_then(|x| x.as_f64()).unwrap_or(1.0);
            let sh = v.get("screenH").and_then(|x| x.as_f64()).unwrap_or(1.0);
            let pressure = v.get("pressure").and_then(|x| x.as_f64()).unwrap_or(1.0);
            let action_btn = v.get("actionButton").and_then(|x| x.as_i64()).unwrap_or(0) as i32;
            let buttons = v.get("buttons").and_then(|x| x.as_i64()).unwrap_or(0) as i32;
            let _ = ctrl_tx.send(encode_touch(action, pointer_id, x, y, sw, sh, pressure, action_btn, buttons));
        }
        "scroll" => {
            let x = v.get("x").and_then(|x| x.as_f64()).unwrap_or(0.0);
            let y = v.get("y").and_then(|x| x.as_f64()).unwrap_or(0.0);
            let sw = v.get("screenW").and_then(|x| x.as_f64()).unwrap_or(1.0);
            let sh = v.get("screenH").and_then(|x| x.as_f64()).unwrap_or(1.0);
            let hs = v.get("hScroll").and_then(|x| x.as_f64()).unwrap_or(0.0);
            let vs = v.get("vScroll").and_then(|x| x.as_f64()).unwrap_or(0.0);
            let buttons = v.get("buttons").and_then(|x| x.as_i64()).unwrap_or(0) as i32;
            let _ = ctrl_tx.send(encode_scroll(x, y, sw, sh, hs, vs, buttons));
        }
        "key" => {
            let action = v.get("action").and_then(|x| x.as_u64()).unwrap_or(0) as u8;
            let keycode = v.get("keycode").and_then(|x| x.as_i64()).unwrap_or(0) as i32;
            let repeat = v.get("repeat").and_then(|x| x.as_i64()).unwrap_or(0) as i32;
            let meta = v.get("metaState").and_then(|x| x.as_i64()).unwrap_or(0) as i32;
            let _ = ctrl_tx.send(encode_keycode(action, keycode, repeat, meta));
        }
        "text" => {
            if let Some(s) = v.get("text").and_then(|x| x.as_str()) {
                let _ = ctrl_tx.send(encode_text(s));
            }
        }
        "back_or_screen_on" => {
            let action = v.get("action").and_then(|x| x.as_u64()).unwrap_or(0) as u8;
            let _ = ctrl_tx.send(encode_back_or_screen_on(action));
        }
        "resize" => {
            let w = v.get("width").and_then(|x| x.as_u64()).unwrap_or(1920) as u32;
            let h = v.get("height").and_then(|x| x.as_u64()).unwrap_or(1080) as u32;
            let _ = ctrl_tx.send(encode_resize_display(w, h));
        }
        _ => {}
    }
}
