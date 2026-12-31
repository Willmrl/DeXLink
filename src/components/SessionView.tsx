import {
  ArrowLeft,
  Camera,
  Crosshair,
  FolderOpen,
  Gamepad2,
  Home,
  Keyboard,
  Layers,
  Maximize2,
  Minimize2,
  Moon,
  MousePointer2,
  PowerOff,
  RotateCw,
  Sun,
  Upload,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { dexlinkApi } from '../api/bridge';
import { OpusAudioPlayer } from '../decoder/audioDecoder';
import { HardwareVideoDecoder, type StreamStats } from '../decoder/videoDecoder';
import { attachGameInputHandlers, type GameInputHandle } from '../input/gameInputHandler';
import { attachInputHandlers } from '../input/inputHandler';
import {
  getDefaultProfiles,
  loadKeymapProfiles,
  loadSensitivity,
  saveKeymapProfiles,
  saveSensitivity,
} from '../input/keymapPresets';
import type { GameInputMode, KeymapProfile, SessionConnectionInfo } from '../types';
import { FileDrawer } from './FileDrawer';
import { KeymapOverlay } from './KeymapOverlay';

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
  const disconnectRef = useRef(onDisconnect);
  disconnectRef.current = onDisconnect;
  const gameHandleRef = useRef<GameInputHandle | null>(null);
  const fileDrawerOpenRef = useRef(false);

  const [stats, setStats] = useState<StreamStats>({
    fps: 0,
    mbps: 0,
    decodeMs: 0,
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

  // Game Mode state
  const [gameInputMode, setGameInputMode] = useState<GameInputMode>(session.gameInputMode || 'uhid');
  const [pointerLocked, setPointerLocked] = useState(false);
  const [editorOpen, setEditorOpen] = useState(false);
  const [sensitivity, setSensitivity] = useState<number>(loadSensitivity);
  const [profiles, setProfiles] = useState<Record<KeymapProfile['id'], KeymapProfile>>(loadKeymapProfiles);
  const [activeProfileId, setActiveProfileId] = useState<KeymapProfile['id']>('fps');

  const gameInputModeRef = useRef<GameInputMode>(gameInputMode);
  const editorOpenRef = useRef<boolean>(editorOpen);
  const sensitivityRef = useRef<number>(sensitivity);
  const profilesRef = useRef(profiles);
  profilesRef.current = profiles;
  const activeProfileRef = useRef<KeymapProfile>(profiles[activeProfileId]);

  gameInputModeRef.current = gameInputMode;
  editorOpenRef.current = editorOpen;
  sensitivityRef.current = sensitivity;
  activeProfileRef.current = profiles[activeProfileId];

  const audioPlayerRef = useRef<OpusAudioPlayer | null>(null);
  fileDrawerOpenRef.current = drawerOpen;

  const toggleFullscreen = async () => {
    const fsState = await dexlinkApi.toggleFullscreen();
    setIsFullscreen(fsState);
  };

  useEffect(() => {
    if (editorOpen || drawerOpen) gameHandleRef.current?.releaseAll();
  }, [editorOpen, drawerOpen]);

  useEffect(() => {
    const timer = window.setTimeout(() => saveKeymapProfiles(profiles), 180);
    return () => clearTimeout(timer);
  }, [profiles]);

  useEffect(() => () => saveKeymapProfiles(profilesRef.current), []);

  const connect = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    let lastRecovery = -Infinity;
    const firstFrameTimer = window.setTimeout(() => {
      onToast('Video başlatılamadı. Cihaz ve codec ayarlarını kontrol edin.');
      disconnectRef.current();
    }, 15000);

    const videoDecoder = new HardwareVideoDecoder(canvas, session.codec, {
      lowLatency: session.lowLatency,
      onStats: setStats,
      onFirstFrame: () => {
        window.clearTimeout(firstFrameTimer);
        setWaitingFrame(false);
      },
      onRecovery: () => {
        const now = performance.now();
        if (now - lastRecovery < 1000) return;
        lastRecovery = now;
        sendControl({ type: 'reset_video' });
      },
      onResize: (w, h) => {
        setStats((prev) => ({ ...prev, width: w, height: h }));
      },
    });
    videoDecoder.setSessionSize(session.width, session.height);

    const audioPlayer = new OpusAudioPlayer(session.lowLatency);
    audioPlayerRef.current = audioPlayer;

    const ws = new WebSocket(`${session.wsUrl}?token=${encodeURIComponent(session.token)}`);
    ws.binaryType = 'arraybuffer';
    ws.onclose = () => {
      onToast('Akış bağlantısı kesildi');
      disconnectRef.current();
    };

    const sendControl = (payload: Record<string, unknown>) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(payload));
      }
    };

    const sendBinary = (data: Uint8Array) => {
      if (ws.readyState === WebSocket.OPEN) {
        // Only motion is replaceable. Never discard button or key transitions.
        if (ws.bufferedAmount > 64 * 1024 &&
            ((data[0] === 0x12 && (data[1] === 2 || data[1] === 7)) ||
             (data[0] === 0x10 && (data[2] || data[3] || data[4] || data[5])))) return;
        ws.send(data);
      }
    };

    let detachInput: () => void = () => {};

    const attachInputs = () => {
      if (session.gameMode) {
        const handle = attachGameInputHandlers({
          canvas,
          getResolution: () => videoDecoder.getResolution(),
          send: sendControl,
          sendBinary,
          getInputMode: () => gameInputModeRef.current,
          getProfile: () => activeProfileRef.current,
          getSensitivity: () => sensitivityRef.current,
          isEditorOpen: () => editorOpenRef.current || fileDrawerOpenRef.current,
          onPointerLockChange: setPointerLocked,
          onToggleEditor: () => {
            if (gameInputModeRef.current !== 'keymap') return;
            setEditorOpen((v) => !v);
          },
          onToggleFullscreen: () => void toggleFullscreen(),
        });
        gameHandleRef.current = handle;
        detachInput = () => {
          handle.detach();
          gameHandleRef.current = null;
        };
      } else {
        detachInput = attachInputHandlers(
          canvas,
          () => videoDecoder.getResolution(),
          sendControl,
          () => fileDrawerOpenRef.current,
          () => void toggleFullscreen(),
          sendBinary,
        );
      }
    };

    ws.onopen = attachInputs;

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
          } else if (msg.type === 'audio-disabled') {
            audioPlayer.dispose();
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
        videoDecoder.pushPacket(isConfig, isKeyFrame, pts, payload);
      } else if (channel === WS_CHANNEL_AUDIO) {
        audioPlayer.pushPacket(isConfig, pts, payload);
      }
    };

    // Flex display dynamic resize observer (physical pixels, skip initial mount)
    let resizeTimer: number | null = null;
    let lastSentW = Math.round(session.width / 8) * 8;
    let lastSentH = Math.round(session.height / 8) * 8;

    let observer: ResizeObserver | null = null;
    if (session.mode === 'dex' && session.flexDisplay && containerRef.current) {
      let initialized = false;
      observer = new ResizeObserver((entries) => {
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
        if (resizeTimer !== null) clearTimeout(resizeTimer);
        if (Math.abs(w - lastSentW) < 24 && Math.abs(h - lastSentH) < 24) return;
        resizeTimer = window.setTimeout(() => {
          lastSentW = w;
          lastSentH = h;
          sendControl({ type: 'resize', width: w, height: h });
        }, 280);
      });
      observer.observe(containerRef.current);
    }

    const offDrop = session.gameMode ? null : dexlinkApi.onFileDrop((evt) => {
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
      clearTimeout(firstFrameTimer);
      ws.onopen = ws.onmessage = ws.onclose = null;
      offDrop?.();
      if (resizeTimer !== null) clearTimeout(resizeTimer);
      observer?.disconnect();
      detachInput();
      ws.close();
      audioPlayer.dispose();
      audioPlayerRef.current = null;
      videoDecoder.dispose();
    };
  };

  useEffect(() => {
    // React StrictMode remounts effects synchronously. Open only one socket per session.
    let cleanup: (() => void) | undefined;
    const timer = window.setTimeout(() => { cleanup = connect(); }, 0);
    return () => {
      window.clearTimeout(timer);
      cleanup?.();
    };
  }, [session, serial, onToast]);

  const handleSwitchGameMode = (next: GameInputMode) => {
    setGameInputMode(next);
    if (next !== 'keymap') setEditorOpen(false);
    gameHandleRef.current?.switchMode(next);
    onToast(next === 'uhid' ? 'Gerçek HID (UHID) modu aktif' : 'Dokunmatik tuş eşleme aktif');
  };

  const handleUpdateSensitivity = (val: number) => {
    setSensitivity(val);
    saveSensitivity(val);
  };

  const handleUpdateProfile = (next: KeymapProfile) => {
    setProfiles((prev) => ({ ...prev, [next.id]: next }));
  };

  const handleResetProfile = () => {
    const defaults = getDefaultProfiles();
    handleUpdateProfile(defaults[activeProfileId]);
    onToast(`${defaults[activeProfileId].name} profili sıfırlandı`);
  };

  const handleToggleMute = () => {
    const next = !muted;
    setMuted(next);
    audioPlayerRef.current?.setMuted(next);
  };

  const handleToggleScreenOff = async () => {
    const next = !screenOff;
    setScreenOff(next);
    try {
      await dexlinkApi.setDisplayPower(!next);
    } catch (err) {
      setScreenOff(!next);
      onToast(String(err));
      return;
    }
    onToast(next ? 'Telefon ekranı kapatıldı' : 'Telefon ekranı açıldı');
  };

  const handleScreenshot = async () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        canvas.toBlob((blob) => {
          if (!blob) return reject(new Error('PNG oluşturulamadı'));
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(blob);
        }, 'image/png');
      });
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
          <p>
            {session.gameMode
              ? 'Oyun modu başlatılıyor...'
              : session.mode === 'dex'
                ? 'Samsung DeX başlatılıyor...'
                : 'Ekran bağlantısı kuruluyor...'}
          </p>
        </div>
      )}

      {/* Keymap Overlay (HUD hints + F9 interactive editor) */}
      {session.gameMode && gameInputMode === 'keymap' && !waitingFrame && (
        <KeymapOverlay
          videoWidth={stats.width}
          videoHeight={stats.height}
          profile={profiles[activeProfileId]}
          allProfiles={profiles}
          editing={editorOpen}
          sensitivity={sensitivity}
          onChangeSensitivity={handleUpdateSensitivity}
          onSelectProfile={setActiveProfileId}
          onUpdateProfile={handleUpdateProfile}
          onResetProfile={handleResetProfile}
          onCloseEditor={() => setEditorOpen(false)}
        />
      )}

      {/* Subtle Pointer Lock hint while unlocked in Game Mode */}
      {session.gameMode && !waitingFrame && !pointerLocked && !editorOpen && (
        <div className="game-lock-hint">
          <Crosshair size={13} />
          <span>
            İmleci kilitlemek için ekrana tıklayın · <strong>F8 / Alt</strong>
            {gameInputMode === 'keymap' && (
              <>
                {' '}· Tuşları düzenle <strong>F9</strong>
              </>
            )}
          </span>
        </div>
      )}

      {/* Hover-expandable floating toolbar */}
      <div
        className={`floating-toolbar-wrap ${toolbarExpanded || drawerOpen || editorOpen ? 'expanded' : ''}`}
        onMouseEnter={() => setToolbarExpanded(true)}
        onMouseLeave={() => setToolbarExpanded(false)}
      >
        <div className="floating-pill-handle">
          <span className="status-dot live" />
          <span className="pill-stats">
            {session.gameMode ? `${gameInputMode === 'uhid' ? 'HID' : 'KEYMAP'} · ` : ''}
            {stats.fps} FPS
            {stats.decodeMs > 0 ? ` · ${stats.decodeMs} ms` : ''} · {stats.width}×{stats.height}
          </span>
        </div>

        <div className="floating-toolbar">
          {session.gameMode && (
            <>
              <div className="tb-group">
                <button
                  className={`tb-pill ${gameInputMode === 'uhid' ? 'active' : ''}`}
                  title="Gerçek USB HID fare & klavye (Minecraft, Roblox, bulut oyunları)"
                  onClick={() => handleSwitchGameMode('uhid')}
                >
                  <MousePointer2 size={13} />
                  <span>HID</span>
                </button>
                <button
                  className={`tb-pill ${gameInputMode === 'keymap' ? 'active' : ''}`}
                  title="Dokunmatik tuş eşleme (PUBG, Brawl Stars, CODM)"
                  onClick={() => handleSwitchGameMode('keymap')}
                >
                  <Gamepad2 size={13} />
                  <span>Tuş Eşleme</span>
                </button>
                {gameInputMode === 'keymap' && (
                  <button
                    className={`tb-btn ${editorOpen ? 'active' : ''}`}
                    title="Tuş düzenleyici (F9)"
                    onClick={() => setEditorOpen((v) => !v)}
                  >
                    <Keyboard size={15} />
                  </button>
                )}
              </div>
              <div className="tb-divider" />
              <div className="tb-sens" title="Fare hassasiyeti">
                <span>{sensitivity.toFixed(1)}x</span>
                <input
                  type="range"
                  min="0.2"
                  max="3"
                  step="0.1"
                  value={sensitivity}
                  onChange={(e) => handleUpdateSensitivity(Number.parseFloat(e.target.value))}
                />
              </div>
              <div className="tb-divider" />
            </>
          )}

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
            {stats.fps} FPS{stats.decodeMs > 0 ? ` · ${stats.decodeMs} ms` : ''} · {stats.mbps} Mbps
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
