import {
  ArrowLeft,
  Camera,
  FolderOpen,
  Home,
  Layers,
  Maximize2,
  Minimize2,
  Moon,
  PowerOff,
  RotateCw,
  Sun,
  Upload,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { SessionConnectionInfo } from '../types';
import { dexlinkApi } from '../api/bridge';
import { OpusAudioPlayer } from '../decoder/audioDecoder';
import { HardwareVideoDecoder, type StreamStats } from '../decoder/videoDecoder';
import { attachInputHandlers } from '../input/inputHandler';
import { FileDrawer } from './FileDrawer';

const WS_CHANNEL_VIDEO = 0x01;
const WS_CHANNEL_AUDIO = 0x02;

interface SessionViewProps {
  session: SessionConnectionInfo;
  serial: string;
  initialScreenOff: boolean;
  onDisconnect: () => void;
  onToast: (msg: string) => void;
}

export function SessionView({
  session,
  serial,
  initialScreenOff,
  onDisconnect,
  onToast,
}: SessionViewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const fileDrawerOpenRef = useRef(false);

  const [stats, setStats] = useState<StreamStats>({
    fps: 0,
    mbps: 0,
    width: session.width,
    height: session.height,
  });
  const [waitingFrame, setWaitingFrame] = useState(true);
  const [muted, setMuted] = useState(false);
  const [audioAvailable, setAudioAvailable] = useState(session.audio);
  const [screenOff, setScreenOff] = useState(initialScreenOff);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const [toolbarExpanded, setToolbarExpanded] = useState(false);

  const audioPlayerRef = useRef<OpusAudioPlayer | null>(null);
  fileDrawerOpenRef.current = drawerOpen;

  const toggleFullscreen = async () => {
    const fsState = await dexlinkApi.toggleFullscreen();
    setIsFullscreen(fsState);
  };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const videoDecoder = new HardwareVideoDecoder(canvas, session.codec, {
      onStats: (s) => {
        setStats(s);
        if (s.fps > 0) setWaitingFrame(false);
      },
      onResize: (w, h) => {
        setStats((prev) => ({ ...prev, width: w, height: h }));
      },
    });
    videoDecoder.setSessionSize(session.width, session.height);

    const audioPlayer = new OpusAudioPlayer();
    audioPlayerRef.current = audioPlayer;

    const ws = new WebSocket(`${session.wsUrl}?token=${encodeURIComponent(session.token)}`);
    ws.binaryType = 'arraybuffer';
    wsRef.current = ws;

    const sendControl = (payload: Record<string, unknown>) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(payload));
      }
    };

    ws.onmessage = (event) => {
      if (typeof event.data === 'string') {
        try {
          const msg = JSON.parse(event.data) as {
            type: string;
            width?: number;
            height?: number;
          };
          if (msg.type === 'video-session' && msg.width && msg.height) {
            videoDecoder.setSessionSize(msg.width, msg.height);
            setWaitingFrame(false);
          } else if (msg.type === 'audio-disabled') {
            setAudioAvailable(false);
          }
        } catch {
          // ignore
        }
        return;
      }

      const buf = event.data as ArrayBuffer;
      if (buf.byteLength < 10) return;
      const view = new DataView(buf);
      const channel = view.getUint8(0);
      const flags = view.getUint8(1);
      const isConfig = (flags & 1) !== 0;
      const isKeyFrame = (flags & 2) !== 0;
      const pts = view.getBigUint64(2, false);
      const payload = new Uint8Array(buf, 10);

      if (channel === WS_CHANNEL_VIDEO) {
        if (!isConfig && isKeyFrame) setWaitingFrame(false);
        videoDecoder.pushPacket(isConfig, isKeyFrame, pts, payload);
      } else if (channel === WS_CHANNEL_AUDIO) {
        audioPlayer.pushPacket(isConfig, pts, payload);
      }
    };

    const detachInput = attachInputHandlers(
      canvas,
      () => videoDecoder.getResolution(),
      sendControl,
      () => fileDrawerOpenRef.current,
      () => void toggleFullscreen(),
    );

    // Flex display dynamic resize observer for true desktop-like DeX windowing
    let resizeTimer: number | null = null;
    let lastSentW = Math.round(session.width / 8) * 8;
    let lastSentH = Math.round(session.height / 8) * 8;

    let observer: ResizeObserver | null = null;
    if (session.mode === 'dex' && session.flexDisplay && containerRef.current) {
      let initialized = false;
      observer = new ResizeObserver((entries) => {
        // Skip the initial mount measurement so the user's chosen resolution stays intact
        if (!initialized) {
          initialized = true;
          return;
        }
        const entry = entries[0];
        if (!entry) return;
        const dpr = window.devicePixelRatio || 1;
        const w = Math.max(
          640,
          Math.min(3840, Math.round((entry.contentRect.width * dpr) / 8) * 8),
        );
        const h = Math.max(
          400,
          Math.min(2160, Math.round((entry.contentRect.height * dpr) / 8) * 8),
        );
        if (Math.abs(w - lastSentW) < 24 && Math.abs(h - lastSentH) < 24) return;
        if (resizeTimer !== null) clearTimeout(resizeTimer);
        resizeTimer = window.setTimeout(() => {
          lastSentW = w;
          lastSentH = h;
          sendControl({ type: 'resize', width: w, height: h });
        }, 280);
      });
      observer.observe(containerRef.current);
    }

    const offDrop = dexlinkApi.onFileDrop((evt) => {
      if (evt.type === 'enter') {
        setDraggingFiles(true);
      } else if (evt.type === 'leave') {
        setDraggingFiles(false);
      } else if (evt.type === 'drop') {
        setDraggingFiles(false);
        if (evt.paths.length > 0) {
          onToast(`${evt.paths.length} dosya telefona gönderiliyor...`);
          void dexlinkApi
            .pushFiles(serial, evt.paths, '/sdcard/Download')
            .then(() => {
              onToast(`${evt.paths.length} dosya İndirilenler klasörüne gönderildi`);
            })
            .catch((err) => {
              onToast(`Aktarım hatası: ${err instanceof Error ? err.message : String(err)}`);
            });
        }
      }
    });

    canvas.focus();

    return () => {
      offDrop();
      if (resizeTimer !== null) clearTimeout(resizeTimer);
      observer?.disconnect();
      detachInput();
      ws.close();
      wsRef.current = null;
      audioPlayer.dispose();
      audioPlayerRef.current = null;
      videoDecoder.dispose();
    };
  }, [session, serial, onToast]);

  const handleToggleMute = () => {
    const next = !muted;
    setMuted(next);
    audioPlayerRef.current?.setMuted(next);
  };

  const handleToggleScreenOff = async () => {
    const next = !screenOff;
    setScreenOff(next);
    await dexlinkApi.setDisplayPower(!next);
    onToast(next ? 'Telefon ekranı kapatıldı' : 'Telefon ekranı açıldı');
  };

  const handleScreenshot = async () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    try {
      const dataUrl = canvas.toDataURL('image/png');
      await dexlinkApi.saveScreenshot(dataUrl);
      onToast('Ekran görüntüsü kaydedildi');
    } catch {
      onToast('Ekran görüntüsü alınamadı');
    }
  };

  return (
    <div
      ref={containerRef}
      className="session-root"
      onDragOver={(e) => e.preventDefault()}
    >
      <canvas ref={canvasRef} className="dex-canvas" tabIndex={0} />

      {waitingFrame && (
        <div className="session-loading">
          <div className="loader-ring" />
          <p>{session.mode === 'dex' ? 'Samsung DeX başlatılıyor...' : 'Ekran bağlantısı kuruluyor...'}</p>
        </div>
      )}

      {/* Subtle hover-expandable floating pill */}
      <div
        className={`floating-toolbar-wrap ${toolbarExpanded || drawerOpen ? 'expanded' : ''}`}
        onMouseEnter={() => setToolbarExpanded(true)}
        onMouseLeave={() => setToolbarExpanded(false)}
      >
        <div className="floating-pill-handle">
          <span className="status-dot live" />
          <span className="pill-stats">
            {stats.fps} FPS · {stats.width}×{stats.height}
          </span>
        </div>

        <div className="floating-toolbar">
          <div className="tb-group">
            <button
              className="tb-btn"
              title="Geri"
              onClick={() => void dexlinkApi.sendNavKey('back')}
            >
              <ArrowLeft size={16} />
            </button>
            <button
              className="tb-btn"
              title="Ana Ekran"
              onClick={() => void dexlinkApi.sendNavKey('home')}
            >
              <Home size={16} />
            </button>
            <button
              className="tb-btn"
              title="Son Uygulamalar"
              onClick={() => void dexlinkApi.sendNavKey('recents')}
            >
              <Layers size={16} />
            </button>
            {session.mode === 'mirror' && (
              <button
                className="tb-btn"
                title="Ekranı Döndür"
                onClick={() => void dexlinkApi.sendNavKey('rotate')}
              >
                <RotateCw size={16} />
              </button>
            )}
          </div>

          <div className="tb-divider" />

          <div className="tb-group">
            <button
              className={`tb-btn ${screenOff ? 'active' : ''}`}
              title={screenOff ? 'Telefon ekranını aç' : 'Telefon ekranını kapat (AMOLED koruma)'}
              onClick={() => void handleToggleScreenOff()}
            >
              {screenOff ? <Sun size={16} /> : <Moon size={16} />}
            </button>
            {audioAvailable && (
              <button
                className={`tb-btn ${muted ? 'active' : ''}`}
                title={muted ? 'Sesi aç' : 'Sesi kapat'}
                onClick={handleToggleMute}
              >
                {muted ? <VolumeX size={16} /> : <Volume2 size={16} />}
              </button>
            )}
            <button
              className="tb-btn"
              title="Ekran görüntüsü al"
              onClick={() => void handleScreenshot()}
            >
              <Camera size={16} />
            </button>
            <button
              className={`tb-btn ${drawerOpen ? 'active' : ''}`}
              title="Dosya Gezgini"
              onClick={() => setDrawerOpen((v) => !v)}
            >
              <FolderOpen size={16} />
            </button>
            <button
              className="tb-btn"
              title="Tam Ekran (F11)"
              onClick={() => void toggleFullscreen()}
            >
              {isFullscreen ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
            </button>
          </div>

          <div className="tb-divider" />

          <div className="tb-stats" title="Canlı akış bilgisi">
            {stats.fps} FPS · {stats.mbps} Mbps
          </div>

          <button
            className="tb-btn danger"
            title="Bağlantıyı Kes"
            onClick={onDisconnect}
          >
            <PowerOff size={16} />
          </button>
        </div>
      </div>

      {draggingFiles && (
        <div className="drop-overlay">
          <div className="drop-box">
            <Upload size={40} />
            <h3>Dosyayı telefona göndermek için bırakın</h3>
            <p>Hedef: /sdcard/Download</p>
          </div>
        </div>
      )}

      <FileDrawer
        open={drawerOpen}
        serial={serial}
        onClose={() => setDrawerOpen(false)}
        onToast={onToast}
      />
    </div>
  );
}
