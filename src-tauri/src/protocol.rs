use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{broadcast, mpsc};

use crate::types::{StreamPacketMeta, VideoSessionMeta};

pub mod control_msg {
    pub const INJECT_KEYCODE: u8 = 0;
    pub const INJECT_TEXT: u8 = 1;
    pub const INJECT_TOUCH_EVENT: u8 = 2;
    pub const INJECT_SCROLL_EVENT: u8 = 3;
    pub const BACK_OR_SCREEN_ON: u8 = 4;
    pub const SET_CLIPBOARD: u8 = 9;
    pub const SET_DISPLAY_POWER: u8 = 10;
    pub const ROTATE_DEVICE: u8 = 11;
    pub const RESIZE_DISPLAY: u8 = 21;
    pub const SCAN_FILE: u8 = 22;
}

pub mod device_msg {
    pub const CLIPBOARD: u8 = 0;
    pub const ACK_CLIPBOARD: u8 = 1;
    pub const UHID_OUTPUT: u8 = 2;
}

pub const PACKET_FLAG_SESSION: u64 = 1u64 << 63;
pub const PACKET_FLAG_CONFIG: u64 = 1u64 << 62;
pub const PACKET_FLAG_KEY_FRAME: u64 = 1u64 << 61;
pub const PACKET_PTS_MASK: u64 = (1u64 << 61) - 1;

#[derive(Debug, Clone)]
pub enum ParsedStreamFrame {
    Session(VideoSessionMeta),
    Packet(StreamPacketMeta),
}

pub struct ScrcpyStreamParser {
    buf: Vec<u8>,
    pending_payload_size: Option<usize>,
    pending_is_config: bool,
    pending_is_key_frame: bool,
    pending_pts: u64,
    codec_id: u32,
    allow_session_meta: bool,
}

impl ScrcpyStreamParser {
    pub fn new(codec_id: u32, allow_session_meta: bool) -> Self {
        Self {
            buf: Vec::with_capacity(64 * 1024),
            pending_payload_size: None,
            pending_is_config: false,
            pending_is_key_frame: false,
            pending_pts: 0,
            codec_id,
            allow_session_meta,
        }
    }

    pub fn push(&mut self, chunk: &[u8]) -> Vec<ParsedStreamFrame> {
        self.buf.extend_from_slice(chunk);
        let mut out = Vec::new();

        loop {
            if self.pending_payload_size.is_none() {
                if self.buf.len() < 12 {
                    break;
                }
                let header: [u8; 12] = self.buf[..12].try_into().unwrap();
                self.buf.drain(..12);

                let pts_and_flags = u64::from_be_bytes(header[0..8].try_into().unwrap());
                let word2 = u32::from_be_bytes(header[8..12].try_into().unwrap());

                if self.allow_session_meta && (pts_and_flags & PACKET_FLAG_SESSION) != 0 {
                    let flags = u32::from_be_bytes(header[0..4].try_into().unwrap());
                    let width = u32::from_be_bytes(header[4..8].try_into().unwrap());
                    out.push(ParsedStreamFrame::Session(VideoSessionMeta {
                        width,
                        height: word2,
                        codec_id: self.codec_id,
                        is_client_resize: (flags & 1) != 0,
                    }));
                    continue;
                }

                let is_config = (pts_and_flags & PACKET_FLAG_CONFIG) != 0;
                let is_key_frame = !is_config && (pts_and_flags & PACKET_FLAG_KEY_FRAME) != 0;
                let pts = if is_config { 0 } else { pts_and_flags & PACKET_PTS_MASK };

                if word2 == 0 {
                    out.push(ParsedStreamFrame::Packet(StreamPacketMeta {
                        is_config,
                        is_key_frame,
                        pts,
                        data: Vec::new(),
                    }));
                    continue;
                }

                self.pending_payload_size = Some(word2 as usize);
                self.pending_is_config = is_config;
                self.pending_is_key_frame = is_key_frame;
                self.pending_pts = pts;
            }

            let need = self.pending_payload_size.unwrap();
            if self.buf.len() < need {
                break;
            }
            let data = self.buf.drain(..need).collect();
            out.push(ParsedStreamFrame::Packet(StreamPacketMeta {
                is_config: self.pending_is_config,
                is_key_frame: self.pending_is_key_frame,
                pts: self.pending_pts,
                data,
            }));
            self.pending_payload_size = None;
        }

        out
    }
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
    let max_len = (1usize << 18) - 14;
    let raw = text.as_bytes();
    let sliced = if raw.len() > max_len { &raw[..max_len] } else { raw };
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
    let w = (((width as f64 / 8.0).round() as u32) * 8).clamp(320, 4096) as u16;
    let h = (((height as f64 / 8.0).round() as u32) * 8).clamp(240, 4096) as u16;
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

// ---------- Live Async Client ----------

#[derive(Debug, Clone)]
pub enum ClientEvent {
    VideoSession(VideoSessionMeta),
    VideoPacket(StreamPacketMeta),
    AudioPacket(StreamPacketMeta),
    AudioDisabled,
    Clipboard(String),
    Disconnected(String),
}

pub struct ScrcpyClient {
    pub device_name: String,
    pub audio_enabled: bool,
    pub control_tx: mpsc::UnboundedSender<Vec<u8>>,
    pub events_tx: broadcast::Sender<ClientEvent>,
    tasks: Vec<tokio::task::JoinHandle<()>>,
}

impl ScrcpyClient {
    pub async fn connect(port: u16, want_audio: bool) -> Result<Self, String> {
        let mut video_stream = connect_video_with_retry(port, Duration::from_secs(12)).await?;

        let audio_stream = if want_audio {
            Some(connect_tcp(port).await.map_err(|e| format!("Ses soketi hatası: {e}"))?)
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

        let (events_tx, _) = broadcast::channel::<ClientEvent>(256);
        let (control_tx, mut control_rx) = mpsc::unbounded_channel::<Vec<u8>>();
        let mut tasks = Vec::new();

        // Video reader task
        {
            let tx = events_tx.clone();
            tasks.push(tokio::spawn(async move {
                let mut parser = ScrcpyStreamParser::new(video_codec_id, true);
                let mut chunk = vec![0u8; 64 * 1024];
                loop {
                    match video_stream.read(&mut chunk).await {
                        Ok(0) | Err(_) => {
                            let _ = tx.send(ClientEvent::Disconnected("video".to_string()));
                            break;
                        }
                        Ok(n) => {
                            for frame in parser.push(&chunk[..n]) {
                                match frame {
                                    ParsedStreamFrame::Session(meta) => {
                                        let _ = tx.send(ClientEvent::VideoSession(meta));
                                    }
                                    ParsedStreamFrame::Packet(pkt) => {
                                        let _ = tx.send(ClientEvent::VideoPacket(pkt));
                                    }
                                }
                            }
                        }
                    }
                }
            }));
        }

        // Audio reader task
        let mut audio_enabled = false;
        if let Some(mut stream) = audio_stream {
            let mut acodec_buf = [0u8; 4];
            if stream.read_exact(&mut acodec_buf).await.is_ok() {
                let acodec_id = u32::from_be_bytes(acodec_buf);
                if acodec_id > 1 {
                    audio_enabled = true;
                    let tx = events_tx.clone();
                    tasks.push(tokio::spawn(async move {
                        let mut parser = ScrcpyStreamParser::new(acodec_id, false);
                        let mut chunk = vec![0u8; 16 * 1024];
                        loop {
                            match stream.read(&mut chunk).await {
                                Ok(0) | Err(_) => break,
                                Ok(n) => {
                                    for frame in parser.push(&chunk[..n]) {
                                        if let ParsedStreamFrame::Packet(pkt) = frame {
                                            let _ = tx.send(ClientEvent::AudioPacket(pkt));
                                        }
                                    }
                                }
                            }
                        }
                    }));
                } else {
                    let _ = events_tx.send(ClientEvent::AudioDisabled);
                }
            } else {
                let _ = events_tx.send(ClientEvent::AudioDisabled);
            }
        }

        // Split control socket into writer & reader tasks
        let (mut ctrl_read, mut ctrl_write) = control_stream.into_split();

        tasks.push(tokio::spawn(async move {
            while let Some(msg) = control_rx.recv().await {
                if ctrl_write.write_all(&msg).await.is_err() {
                    break;
                }
            }
        }));

        {
            let tx = events_tx.clone();
            tasks.push(tokio::spawn(async move {
                let mut buf = Vec::with_capacity(4096);
                let mut tmp = vec![0u8; 4096];
                loop {
                    match ctrl_read.read(&mut tmp).await {
                        Ok(0) | Err(_) => {
                            let _ = tx.send(ClientEvent::Disconnected("control".to_string()));
                            break;
                        }
                        Ok(n) => {
                            buf.extend_from_slice(&tmp[..n]);
                            while !buf.is_empty() {
                                match buf[0] {
                                    device_msg::CLIPBOARD => {
                                        if buf.len() < 5 {
                                            break;
                                        }
                                        let len = u32::from_be_bytes(buf[1..5].try_into().unwrap()) as usize;
                                        if buf.len() < 5 + len {
                                            break;
                                        }
                                        let text = String::from_utf8_lossy(&buf[5..5 + len]).to_string();
                                        buf.drain(..5 + len);
                                        let _ = tx.send(ClientEvent::Clipboard(text));
                                    }
                                    device_msg::ACK_CLIPBOARD => {
                                        if buf.len() < 9 {
                                            break;
                                        }
                                        buf.drain(..9);
                                    }
                                    device_msg::UHID_OUTPUT => {
                                        if buf.len() < 5 {
                                            break;
                                        }
                                        let data_len = u16::from_be_bytes(buf[3..5].try_into().unwrap()) as usize;
                                        if buf.len() < 5 + data_len {
                                            break;
                                        }
                                        buf.drain(..5 + data_len);
                                    }
                                    _ => {
                                        buf.clear();
                                        break;
                                    }
                                }
                            }
                        }
                    }
                }
            }));
        }

        Ok(Self {
            device_name,
            audio_enabled,
            control_tx,
            events_tx,
            tasks,
        })
    }

    pub fn send(&self, data: Vec<u8>) {
        let _ = self.control_tx.send(data);
    }

    pub fn close(&mut self) {
        for handle in self.tasks.drain(..) {
            handle.abort();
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
                match stream.read_exact(&mut dummy).await {
                    Ok(_) => return Ok(stream),
                    Err(e) => last_err = e.to_string(),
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

    #[test]
    fn test_stream_parser_split_chunks() {
        let mut parser = ScrcpyStreamParser::new(0x6832_3634, true);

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

        let mut frames = Vec::new();
        frames.extend(parser.push(&all[..5]));
        frames.extend(parser.push(&all[5..19]));
        frames.extend(parser.push(&all[19..]));

        assert_eq!(frames.len(), 3);
        match &frames[0] {
            ParsedStreamFrame::Session(m) => {
                assert_eq!(m.width, 1920);
                assert_eq!(m.height, 1080);
                assert!(m.is_client_resize);
            }
            _ => panic!("expected session meta"),
        }
        match &frames[1] {
            ParsedStreamFrame::Packet(p) => {
                assert!(p.is_config);
                assert!(!p.is_key_frame);
                assert_eq!(p.data, cfg_payload);
            }
            _ => panic!("expected config packet"),
        }
        match &frames[2] {
            ParsedStreamFrame::Packet(p) => {
                assert!(!p.is_config);
                assert!(p.is_key_frame);
                assert_eq!(p.pts, 123_456);
                assert_eq!(p.data, key_payload);
            }
            _ => panic!("expected keyframe packet"),
        }
    }

    #[test]
    fn test_control_encoders_lengths() {
        assert_eq!(encode_keycode(0, 4, 0, 0).len(), 14);
        assert_eq!(encode_text("ğüşiöç").len(), 5 + "ğüşiöç".len());
        let touch = encode_touch(0, -1, 960.0, 540.0, 1920.0, 1080.0, 1.0, 1, 1);
        assert_eq!(touch.len(), 32);
        assert_eq!(i64::from_be_bytes(touch[2..10].try_into().unwrap()), -1);
        assert_eq!(u16::from_be_bytes(touch[22..24].try_into().unwrap()), 0xffff);
        assert_eq!(encode_scroll(500.0, 500.0, 1920.0, 1080.0, 0.0, -2.0, 0).len(), 21);
        assert_eq!(encode_back_or_screen_on(0).len(), 2);
        assert_eq!(encode_set_clipboard(1, true, "hello").len(), 19);
        assert_eq!(encode_set_display_power(false).len(), 2);
        let resize = encode_resize_display(1923, 1085);
        assert_eq!(resize.len(), 5);
        assert_eq!(u16::from_be_bytes(resize[1..3].try_into().unwrap()) % 8, 0);
        assert_eq!(u16::from_be_bytes(resize[3..5].try_into().unwrap()) % 8, 0);
        assert_eq!(encode_scan_file("/sdcard/Download/a.pdf").len(), 5 + 22);
    }
}
