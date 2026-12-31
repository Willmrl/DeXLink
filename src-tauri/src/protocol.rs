use std::time::Duration;
use tokio::io::{self, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::sync::mpsc;
use tokio::time::timeout;

use crate::types::VideoSessionMeta;

pub mod control_msg {
    pub const INJECT_KEYCODE: u8 = 0;
    pub const INJECT_TEXT: u8 = 1;
    pub const INJECT_TOUCH_EVENT: u8 = 2;
    pub const INJECT_SCROLL_EVENT: u8 = 3;
    pub const BACK_OR_SCREEN_ON: u8 = 4;
    pub const SET_CLIPBOARD: u8 = 9;
    pub const SET_DISPLAY_POWER: u8 = 10;
    pub const ROTATE_DEVICE: u8 = 11;
    pub const UHID_CREATE: u8 = 12;
    pub const UHID_INPUT: u8 = 13;
    pub const UHID_DESTROY: u8 = 14;
    pub const RESET_VIDEO: u8 = 17;
    pub const RESIZE_DISPLAY: u8 = 21;
    pub const SCAN_FILE: u8 = 22;
}

pub const HID_ID_KEYBOARD: u16 = 1;
pub const HID_ID_MOUSE: u16 = 2;

/// Standard USB HID 1.11 mouse report descriptor (5 bytes: buttons, dx, dy, wheel, hwheel).
/// Matches scrcpy v5.2 `hid_mouse.c`.
pub const HID_MOUSE_REPORT_DESC: &[u8] = &[
    0x05, 0x01, // Usage Page (Generic Desktop)
    0x09, 0x02, // Usage (Mouse)
    0xA1, 0x01, // Collection (Application)
    0x09, 0x01, //   Usage (Pointer)
    0xA1, 0x00, //   Collection (Physical)
    0x05, 0x09, //     Usage Page (Buttons)
    0x19, 0x01, //     Usage Minimum (1)
    0x29, 0x05, //     Usage Maximum (5)
    0x15, 0x00, //     Logical Minimum (0)
    0x25, 0x01, //     Logical Maximum (1)
    0x95, 0x05, //     Report Count (5)
    0x75, 0x01, //     Report Size (1)
    0x81, 0x02, //     Input (Data, Variable, Absolute): 5 button bits
    0x95, 0x01, //     Report Count (1)
    0x75, 0x03, //     Report Size (3)
    0x81, 0x01, //     Input (Constant): 3 padding bits
    0x05, 0x01, //     Usage Page (Generic Desktop)
    0x09, 0x30, //     Usage (X)
    0x09, 0x31, //     Usage (Y)
    0x09, 0x38, //     Usage (Wheel)
    0x15, 0x81, //     Logical Minimum (-127)
    0x25, 0x7F, //     Logical Maximum (127)
    0x75, 0x08, //     Report Size (8)
    0x95, 0x03, //     Report Count (3)
    0x81, 0x06, //     Input (Data, Variable, Relative): X, Y, Wheel
    0x05, 0x0C, //     Usage Page (Consumer)
    0x0A, 0x38, 0x02, // Usage (AC Pan)
    0x15, 0x81, //     Logical Minimum (-127)
    0x25, 0x7F, //     Logical Maximum (127)
    0x75, 0x08, //     Report Size (8)
    0x95, 0x01, //     Report Count (1)
    0x81, 0x06, //     Input (Data, Variable, Relative): AC Pan
    0xC0, //   End Collection
    0xC0, // End Collection
];

/// Standard USB HID 1.11 boot keyboard report descriptor (8 bytes: mods, reserved, 6 keys).
/// Matches scrcpy v5.2 `hid_keyboard.c`.
pub const HID_KEYBOARD_REPORT_DESC: &[u8] = &[
    0x05, 0x01, // Usage Page (Generic Desktop)
    0x09, 0x06, // Usage (Keyboard)
    0xA1, 0x01, // Collection (Application)
    0x05, 0x07, //   Usage Page (Key Codes)
    0x19, 0xE0, //   Usage Minimum (224)
    0x29, 0xE7, //   Usage Maximum (231)
    0x15, 0x00, //   Logical Minimum (0)
    0x25, 0x01, //   Logical Maximum (1)
    0x75, 0x01, //   Report Size (1)
    0x95, 0x08, //   Report Count (8)
    0x81, 0x02, //   Input (Data, Variable, Absolute): Modifier byte
    0x95, 0x01, //   Report Count (1)
    0x75, 0x08, //   Report Size (8)
    0x81, 0x01, //   Input (Constant): Reserved byte
    0x95, 0x06, //   Report Count (6)
    0x75, 0x08, //   Report Size (8)
    0x15, 0x00, //   Logical Minimum (0)
    0x25, 0x65, //   Logical Maximum (101)
    0x05, 0x07, //   Usage Page (Key Codes)
    0x19, 0x00, //   Usage Minimum (0)
    0x29, 0x65, //   Usage Maximum (101)
    0x81, 0x00, //   Input (Data, Array): Key array (6 keys)
    0xC0, // End Collection
];

pub mod device_msg {
    pub const CLIPBOARD: u8 = 0;
    pub const ACK_CLIPBOARD: u8 = 1;
    pub const UHID_OUTPUT: u8 = 2;
}

pub const PACKET_FLAG_SESSION: u64 = 1u64 << 63;
pub const PACKET_FLAG_CONFIG: u64 = 1u64 << 62;
pub const PACKET_FLAG_KEY_FRAME: u64 = 1u64 << 61;
pub const PACKET_PTS_MASK: u64 = (1u64 << 61) - 1;

const MAX_CONTROL_SIZE: usize = 1 << 18;
const MAX_VIDEO_SIZE: usize = 16 << 20;
const MAX_AUDIO_SIZE: usize = 256 << 10;
const FRAME_PREFIX: usize = 10;

#[derive(Debug)]
pub enum MediaEvent {
    VideoSession(VideoSessionMeta),
    Packet(Vec<u8>),
    AudioDisabled,
}

// Read directly into the WebSocket message, reserving its 10-byte prefix.
async fn read_frame(
    stream: &mut (impl AsyncRead + Unpin),
    video_codec: Option<u32>,
) -> io::Result<MediaEvent> {
    let flags = stream.read_u64().await?;
    let size = stream.read_u32().await?;
    if flags & PACKET_FLAG_SESSION != 0 {
        let width = flags as u32;
        let codec_id = video_codec.ok_or(io::ErrorKind::InvalidData)?;
        if !(1..=8192).contains(&width) || !(1..=8192).contains(&size) {
            return Err(io::ErrorKind::InvalidData.into());
        }
        return Ok(MediaEvent::VideoSession(VideoSessionMeta {
            width,
            height: size,
            codec_id,
            is_client_resize: flags & (1 << 32) != 0,
        }));
    }

    let size = size as usize;
    let (channel, limit) = if video_codec.is_some() {
        (1, MAX_VIDEO_SIZE)
    } else {
        (2, MAX_AUDIO_SIZE)
    };
    if size > limit {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let config = flags & PACKET_FLAG_CONFIG != 0;
    let key = !config && flags & PACKET_FLAG_KEY_FRAME != 0;
    let pts = if config { 0 } else { flags & PACKET_PTS_MASK };
    let mut frame = vec![0; FRAME_PREFIX + size];
    frame[0] = channel;
    frame[1] = u8::from(config) | (u8::from(key) << 1);
    frame[2..FRAME_PREFIX].copy_from_slice(&pts.to_be_bytes());
    stream.read_exact(&mut frame[FRAME_PREFIX..]).await?;
    Ok(MediaEvent::Packet(frame))
}

// ---------- Exact scrcpy-server v5.2 Big-Endian Control Encoders ----------

pub fn encode_keycode(action: u8, keycode: i32, repeat: i32, meta_state: i32) -> Vec<u8> {
    let mut b = Vec::with_capacity(14);
    b.push(control_msg::INJECT_KEYCODE);
    b.push(action);
    b.extend_from_slice(&keycode.to_be_bytes());
    b.extend_from_slice(&repeat.to_be_bytes());
    b.extend_from_slice(&meta_state.to_be_bytes());
    b
}

pub fn encode_text(text: &str) -> Vec<u8> {
    let raw = text.as_bytes();
    let mut b = Vec::with_capacity(5 + raw.len());
    b.push(control_msg::INJECT_TEXT);
    b.extend_from_slice(&(raw.len() as u32).to_be_bytes());
    b.extend_from_slice(raw);
    b
}

#[allow(clippy::too_many_arguments)]
pub fn encode_touch(
    action: u8,
    pointer_id: i64,
    x: f64,
    y: f64,
    screen_w: f64,
    screen_h: f64,
    pressure: f64,
    action_button: i32,
    buttons: i32,
) -> Vec<u8> {
    let mut b = Vec::with_capacity(32);
    let p_fixed = (pressure.clamp(0.0, 1.0) * 65535.0).round() as u16;
    let sw = (screen_w.round() as i64).clamp(1, 0xffff) as u16;
    let sh = (screen_h.round() as i64).clamp(1, 0xffff) as u16;
    b.push(control_msg::INJECT_TOUCH_EVENT);
    b.push(action);
    b.extend_from_slice(&pointer_id.to_be_bytes());
    b.extend_from_slice(&(x.round() as i32).to_be_bytes());
    b.extend_from_slice(&(y.round() as i32).to_be_bytes());
    b.extend_from_slice(&sw.to_be_bytes());
    b.extend_from_slice(&sh.to_be_bytes());
    b.extend_from_slice(&p_fixed.to_be_bytes());
    b.extend_from_slice(&action_button.to_be_bytes());
    b.extend_from_slice(&buttons.to_be_bytes());
    b
}

pub fn encode_scroll(
    x: f64,
    y: f64,
    screen_w: f64,
    screen_h: f64,
    h_scroll: f64,
    v_scroll: f64,
    buttons: i32,
) -> Vec<u8> {
    let to_fixed16 = |v: f64| -> i16 {
        let norm = (v / 16.0).clamp(-1.0, 1.0);
        (norm * 32767.0).round().clamp(-32768.0, 32767.0) as i16
    };
    let mut b = Vec::with_capacity(21);
    let sw = (screen_w.round() as i64).clamp(1, 0xffff) as u16;
    let sh = (screen_h.round() as i64).clamp(1, 0xffff) as u16;
    b.push(control_msg::INJECT_SCROLL_EVENT);
    b.extend_from_slice(&(x.round() as i32).to_be_bytes());
    b.extend_from_slice(&(y.round() as i32).to_be_bytes());
    b.extend_from_slice(&sw.to_be_bytes());
    b.extend_from_slice(&sh.to_be_bytes());
    b.extend_from_slice(&to_fixed16(h_scroll).to_be_bytes());
    b.extend_from_slice(&to_fixed16(v_scroll).to_be_bytes());
    b.extend_from_slice(&buttons.to_be_bytes());
    b
}

pub fn encode_back_or_screen_on(action: u8) -> Vec<u8> {
    vec![control_msg::BACK_OR_SCREEN_ON, action]
}

pub fn encode_set_clipboard(sequence: u64, paste: bool, text: &str) -> Vec<u8> {
    let sliced = &text.as_bytes()[..text.floor_char_boundary(MAX_CONTROL_SIZE - 14)];
    let mut b = Vec::with_capacity(14 + sliced.len());
    b.push(control_msg::SET_CLIPBOARD);
    b.extend_from_slice(&sequence.to_be_bytes());
    b.push(if paste { 1 } else { 0 });
    b.extend_from_slice(&(sliced.len() as u32).to_be_bytes());
    b.extend_from_slice(sliced);
    b
}

pub fn encode_set_display_power(on: bool) -> Vec<u8> {
    vec![control_msg::SET_DISPLAY_POWER, if on { 1 } else { 0 }]
}

pub fn encode_resize_display(width: u32, height: u32) -> Vec<u8> {
    let w = ((width.clamp(320, 4096) + 4) & !7) as u16;
    let h = ((height.clamp(240, 4096) + 4) & !7) as u16;
    let mut b = Vec::with_capacity(5);
    b.push(control_msg::RESIZE_DISPLAY);
    b.extend_from_slice(&w.to_be_bytes());
    b.extend_from_slice(&h.to_be_bytes());
    b
}

pub fn encode_scan_file(path: &str) -> Vec<u8> {
    let raw = path.as_bytes();
    let mut b = Vec::with_capacity(5 + raw.len());
    b.push(control_msg::SCAN_FILE);
    b.extend_from_slice(&(raw.len() as u32).to_be_bytes());
    b.extend_from_slice(raw);
    b
}

pub fn encode_empty_control(msg_type: u8) -> Vec<u8> {
    vec![msg_type]
}

pub fn encode_uhid_create(
    id: u16,
    vendor_id: u16,
    product_id: u16,
    name: &str,
    report_desc: &[u8],
) -> Vec<u8> {
    let name_bytes = name.as_bytes();
    let name_len = name_bytes.len().min(127);
    let mut b = Vec::with_capacity(10 + name_len + report_desc.len());
    b.push(control_msg::UHID_CREATE);
    b.extend_from_slice(&id.to_be_bytes());
    b.extend_from_slice(&vendor_id.to_be_bytes());
    b.extend_from_slice(&product_id.to_be_bytes());
    b.push(name_len as u8);
    b.extend_from_slice(&name_bytes[..name_len]);
    b.extend_from_slice(&(report_desc.len() as u16).to_be_bytes());
    b.extend_from_slice(report_desc);
    b
}

pub fn encode_uhid_input(id: u16, data: &[u8]) -> Vec<u8> {
    let mut b = Vec::with_capacity(5 + data.len());
    b.push(control_msg::UHID_INPUT);
    b.extend_from_slice(&id.to_be_bytes());
    b.extend_from_slice(&(data.len() as u16).to_be_bytes());
    b.extend_from_slice(data);
    b
}

pub fn encode_uhid_destroy(id: u16) -> Vec<u8> {
    let mut b = Vec::with_capacity(3);
    b.push(control_msg::UHID_DESTROY);
    b.extend_from_slice(&id.to_be_bytes());
    b
}

pub fn encode_uhid_mouse_report(buttons: u8, dx: i8, dy: i8, wheel: i8, hwheel: i8) -> Vec<u8> {
    encode_uhid_input(
        HID_ID_MOUSE,
        &[
            buttons & 0x1f,
            dx as u8,
            dy as u8,
            wheel as u8,
            hwheel as u8,
        ],
    )
}

pub fn encode_uhid_keyboard_report(mods: u8, keys: [u8; 6]) -> Vec<u8> {
    encode_uhid_input(
        HID_ID_KEYBOARD,
        &[
            mods, 0, keys[0], keys[1], keys[2], keys[3], keys[4], keys[5],
        ],
    )
}

// ---------- Live Async Client ----------

#[derive(Debug)]
pub enum LifecycleEvent {
    Clipboard(String),
    Disconnected(&'static str),
}

pub type ControlSender = mpsc::Sender<Vec<u8>>;

pub struct ScrcpyClient {
    pub device_name: String,
    pub audio_enabled: bool,
    pub control_tx: ControlSender,
    readers: tokio::task::JoinSet<()>,
    writer: tokio::task::JoinHandle<()>,
}

async fn read_device_message(stream: &mut (impl AsyncRead + Unpin)) -> io::Result<Option<String>> {
    match stream.read_u8().await? {
        device_msg::CLIPBOARD => {
            let len = stream.read_u32().await? as usize;
            if len > MAX_CONTROL_SIZE - 5 {
                return Err(io::ErrorKind::InvalidData.into());
            }
            let mut bytes = vec![0; len];
            stream.read_exact(&mut bytes).await?;
            return Ok(Some(String::from_utf8_lossy(&bytes).into_owned()));
        }
        device_msg::ACK_CLIPBOARD => {
            stream.read_u64().await?;
        }
        device_msg::UHID_OUTPUT => {
            let _id = stream.read_u16().await?;
            let len = stream.read_u16().await? as usize;
            stream.read_exact(&mut vec![0; len]).await?;
        }
        _ => return Err(io::ErrorKind::InvalidData.into()),
    }
    Ok(None)
}

impl ScrcpyClient {
    pub async fn connect(
        port: u16,
        want_audio: bool,
        media_tx: mpsc::Sender<MediaEvent>,
        events: mpsc::Sender<LifecycleEvent>,
    ) -> Result<Self, String> {
        let mut video_stream = connect_video_with_retry(port, Duration::from_secs(12)).await?;

        let audio_stream = if want_audio {
            Some(
                connect_tcp(port)
                    .await
                    .map_err(|e| format!("Ses soketi hatası: {e}"))?,
            )
        } else {
            None
        };

        let control_stream = connect_tcp(port)
            .await
            .map_err(|e| format!("Kontrol soketi hatası: {e}"))?;

        // Read 64-byte device name
        let mut name_buf = [0u8; 64];
        video_stream
            .read_exact(&mut name_buf)
            .await
            .map_err(|e| format!("Cihaz adı okunamadı: {e}"))?;
        let end = name_buf.iter().position(|&b| b == 0).unwrap_or(64);
        let device_name = String::from_utf8_lossy(&name_buf[..end]).trim().to_string();

        // Read 4-byte video codec ID
        let mut vcodec_buf = [0u8; 4];
        video_stream
            .read_exact(&mut vcodec_buf)
            .await
            .map_err(|e| format!("Video codec okunamadı: {e}"))?;
        let video_codec_id = u32::from_be_bytes(vcodec_buf);
        if video_codec_id == 0 || video_codec_id == 1 {
            return Err("Cihaz video akışını başlatamadı.".to_string());
        }

        // Complete all handshakes before spawning tasks so cancellation drops the sockets.
        let audio = if let Some(mut stream) = audio_stream {
            match timeout(Duration::from_secs(3), stream.read_u32()).await {
                Ok(Ok(id)) if id > 1 => Some(stream),
                _ => None,
            }
        } else {
            None
        };
        let audio_enabled = audio.is_some();
        let (control_tx, mut control_rx) = mpsc::channel::<Vec<u8>>(256);
        let mut readers = tokio::task::JoinSet::new();

        let video_events = events.clone();
        let video_tx = media_tx.clone();
        readers.spawn(async move {
            let mut stream = BufReader::with_capacity(64 * 1024, video_stream);
            while let Ok(frame) = read_frame(&mut stream, Some(video_codec_id)).await {
                // Preserve reference frames, including the first keyframe before WS opens.
                if video_tx.send(frame).await.is_err() {
                    return;
                }
            }
            let _ = video_events
                .send(LifecycleEvent::Disconnected("video"))
                .await;
        });

        if let Some(stream) = audio {
            readers.spawn(async move {
                let mut stream = BufReader::new(stream);
                while let Ok(MediaEvent::Packet(packet)) = read_frame(&mut stream, None).await {
                    let config = packet[1] & 1 != 0;
                    let frame = MediaEvent::Packet(packet);
                    if config {
                        if media_tx.send(frame).await.is_err() {
                            return;
                        }
                    } else if let Err(mpsc::error::TrySendError::Closed(_)) =
                        media_tx.try_send(frame)
                    {
                        return;
                    }
                }
                let _ = media_tx.send(MediaEvent::AudioDisabled).await;
            });
        }

        let (ctrl_read, mut ctrl_write) = control_stream.into_split();
        let writer_events = events.clone();
        let writer = tokio::spawn(async move {
            let mut batch = Vec::with_capacity(4096);
            while let Some(msg) = control_rx.recv().await {
                batch.clear();
                batch.extend_from_slice(&msg);
                while batch.len() < 4096 {
                    match control_rx.try_recv() {
                        Ok(more) => batch.extend_from_slice(&more),
                        Err(_) => break,
                    }
                }
                if !matches!(
                    timeout(Duration::from_secs(3), ctrl_write.write_all(&batch)).await,
                    Ok(Ok(()))
                ) {
                    let _ = writer_events
                        .send(LifecycleEvent::Disconnected("control"))
                        .await;
                    break;
                }
            }
        });

        readers.spawn(async move {
            let mut stream = BufReader::new(ctrl_read);
            while let Ok(msg) = read_device_message(&mut stream).await {
                if let Some(text) = msg {
                    let _ = events.try_send(LifecycleEvent::Clipboard(text));
                }
            }
            let _ = events.send(LifecycleEvent::Disconnected("control")).await;
        });

        Ok(Self {
            device_name,
            audio_enabled,
            control_tx,
            readers,
            writer,
        })
    }

    pub async fn close(mut self) {
        self.readers.abort_all();
        drop(self.control_tx);
        // Flush queued key-up and UHID destroy messages within a bounded grace period.
        if timeout(Duration::from_millis(200), &mut self.writer)
            .await
            .is_err()
        {
            self.writer.abort();
        }
    }
}

async fn connect_tcp(port: u16) -> std::io::Result<TcpStream> {
    let stream = TcpStream::connect(("127.0.0.1", port)).await?;
    let _ = stream.set_nodelay(true);
    Ok(stream)
}

async fn connect_video_with_retry(port: u16, max_wait: Duration) -> Result<TcpStream, String> {
    let deadline = tokio::time::Instant::now() + max_wait;
    let mut last_err = String::new();
    while tokio::time::Instant::now() < deadline {
        match connect_tcp(port).await {
            Ok(mut stream) => {
                let mut dummy = [0u8; 1];
                match tokio::time::timeout_at(deadline, stream.read_exact(&mut dummy)).await {
                    Ok(Ok(_)) if dummy[0] == 0 => return Ok(stream),
                    Ok(Ok(_)) => return Err("Geçersiz scrcpy bağlantısı".to_string()),
                    Ok(Err(e)) => last_err = e.to_string(),
                    Err(_) => return Err("scrcpy yanıtı zaman aşımına uğradı".to_string()),
                }
            }
            Err(e) => last_err = e.to_string(),
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    Err(format!("scrcpy-server bağlantısı kurulamadı: {last_err}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn silent_forward_respects_deadline() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let result = timeout(
            Duration::from_secs(2),
            connect_video_with_retry(port, Duration::from_millis(80)),
        )
        .await;
        assert!(matches!(result, Ok(Err(_))));
    }

    #[tokio::test]
    async fn device_messages_preserve_boundaries() {
        let mut bytes: &[u8] = &[
            1, 0, 0, 0, 0, 0, 0, 0, 1, 2, 0, 1, 0, 2, 8, 9, 0, 0, 0, 0, 2, 0xc3, 0xbc,
        ];
        assert_eq!(read_device_message(&mut bytes).await.unwrap(), None);
        assert_eq!(read_device_message(&mut bytes).await.unwrap(), None);
        assert_eq!(
            read_device_message(&mut bytes).await.unwrap().as_deref(),
            Some("ü")
        );
        assert!(bytes.is_empty());
    }

    #[tokio::test]
    async fn test_stream_parser_split_chunks() {
        let mut session = [0u8; 12];
        session[0..4].copy_from_slice(&(((PACKET_FLAG_SESSION >> 32) as u32) | 1).to_be_bytes());
        session[4..8].copy_from_slice(&1920u32.to_be_bytes());
        session[8..12].copy_from_slice(&1080u32.to_be_bytes());

        let cfg_payload = vec![0x00, 0x00, 0x00, 0x01, 0x67, 0x64, 0x00, 0x28];
        let mut cfg_hdr = [0u8; 12];
        cfg_hdr[0..8].copy_from_slice(&PACKET_FLAG_CONFIG.to_be_bytes());
        cfg_hdr[8..12].copy_from_slice(&(cfg_payload.len() as u32).to_be_bytes());

        let key_payload = vec![0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84];
        let mut key_hdr = [0u8; 12];
        key_hdr[0..8].copy_from_slice(&(PACKET_FLAG_KEY_FRAME | 123_456u64).to_be_bytes());
        key_hdr[8..12].copy_from_slice(&(key_payload.len() as u32).to_be_bytes());

        let mut all = Vec::new();
        all.extend_from_slice(&session);
        all.extend_from_slice(&cfg_hdr);
        all.extend_from_slice(&cfg_payload);
        all.extend_from_slice(&key_hdr);
        all.extend_from_slice(&key_payload);

        let (mut tx, mut rx) = tokio::io::duplex(5);
        tokio::spawn(async move { tx.write_all(&all).await.unwrap() });
        let codec = Some(0x6832_3634);
        let MediaEvent::VideoSession(meta) = read_frame(&mut rx, codec).await.unwrap() else {
            panic!()
        };
        assert_eq!((meta.width, meta.height), (1920, 1080));
        assert!(meta.is_client_resize);
        let MediaEvent::Packet(cfg) = read_frame(&mut rx, codec).await.unwrap() else {
            panic!()
        };
        assert_eq!(&cfg[..2], &[1, 1]);
        assert_eq!(&cfg[10..], cfg_payload);
        let MediaEvent::Packet(key) = read_frame(&mut rx, codec).await.unwrap() else {
            panic!()
        };
        assert_eq!(&key[..2], &[1, 2]);
        assert_eq!(&key[2..10], &123456u64.to_be_bytes());
        assert_eq!(&key[10..], key_payload);
    }

    #[tokio::test]
    async fn rejects_oversized_headers_before_reading_payload() {
        let mut header = [0; 12];
        header[8..].fill(255);
        for codec in [None, Some(1)] {
            assert_eq!(
                read_frame(&mut &header[..], codec)
                    .await
                    .unwrap_err()
                    .kind(),
                io::ErrorKind::InvalidData
            );
        }
        assert_eq!(
            read_device_message(&mut &header[7..])
                .await
                .unwrap_err()
                .kind(),
            io::ErrorKind::InvalidData
        );
    }

    #[test]
    fn clipboard_truncation_preserves_utf8() {
        let msg = encode_set_clipboard(1, false, &"€".repeat(100_000));
        assert!(msg.len() <= MAX_CONTROL_SIZE);
        assert!(std::str::from_utf8(&msg[14..]).is_ok());
        assert_eq!(
            u32::from_be_bytes(msg[10..14].try_into().unwrap()) as usize,
            msg.len() - 14
        );
    }

    #[test]
    fn test_control_encoders_lengths() {
        assert_eq!(encode_keycode(0, 4, 0, 0).len(), 14);
        assert_eq!(encode_text("ğüşiöç").len(), 5 + "ğüşiöç".len());
        let touch = encode_touch(0, -1, 960.0, 540.0, 1920.0, 1080.0, 1.0, 1, 1);
        assert_eq!(touch.len(), 32);
        assert_eq!(i64::from_be_bytes(touch[2..10].try_into().unwrap()), -1);
        assert_eq!(
            u16::from_be_bytes(touch[22..24].try_into().unwrap()),
            0xffff
        );
        assert_eq!(
            encode_scroll(500.0, 500.0, 1920.0, 1080.0, 0.0, -2.0, 0).len(),
            21
        );
        assert_eq!(encode_back_or_screen_on(0).len(), 2);
        assert_eq!(encode_set_clipboard(1, true, "hello").len(), 19);
        assert_eq!(encode_set_display_power(false).len(), 2);
        let resize = encode_resize_display(1923, 1085);
        assert_eq!(resize.len(), 5);
        assert_eq!(u16::from_be_bytes(resize[1..3].try_into().unwrap()) % 8, 0);
        assert_eq!(u16::from_be_bytes(resize[3..5].try_into().unwrap()) % 8, 0);
        assert_eq!(encode_scan_file("/sdcard/Download/a.pdf").len(), 5 + 22);
    }

    #[test]
    fn test_uhid_encoders() {
        let create_kb = encode_uhid_create(HID_ID_KEYBOARD, 0, 0, "KB", HID_KEYBOARD_REPORT_DESC);
        assert_eq!(create_kb[0], control_msg::UHID_CREATE);
        assert_eq!(
            u16::from_be_bytes(create_kb[1..3].try_into().unwrap()),
            HID_ID_KEYBOARD
        );
        assert_eq!(create_kb[7], 2);
        assert_eq!(create_kb.len(), 10 + 2 + HID_KEYBOARD_REPORT_DESC.len());

        let create_mouse = encode_uhid_create(HID_ID_MOUSE, 0, 0, "Mouse", HID_MOUSE_REPORT_DESC);
        assert_eq!(create_mouse.len(), 10 + 5 + HID_MOUSE_REPORT_DESC.len());

        let mouse_rep = encode_uhid_mouse_report(0x01, 10, -5, 1, 0);
        assert_eq!(mouse_rep.len(), 5 + 5);
        assert_eq!(mouse_rep[0], control_msg::UHID_INPUT);
        assert_eq!(mouse_rep[5], 0x01);
        assert_eq!(mouse_rep[6] as i8, 10);
        assert_eq!(mouse_rep[7] as i8, -5);

        let kb_rep = encode_uhid_keyboard_report(0x02, [0x04, 0x1A, 0, 0, 0, 0]);
        assert_eq!(kb_rep.len(), 5 + 8);
        assert_eq!(kb_rep[5], 0x02);
        assert_eq!(kb_rep[6], 0x00);
        assert_eq!(kb_rep[7], 0x04);
        assert_eq!(kb_rep[8], 0x1A);

        let destroy = encode_uhid_destroy(HID_ID_MOUSE);
        assert_eq!(destroy, vec![control_msg::UHID_DESTROY, 0x00, 0x02]);
    }
}
