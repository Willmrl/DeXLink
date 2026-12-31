import {
  Monitor, Gamepad2, PanelsTopLeft, ChevronDown, CircleHelp, Volume2, Maximize, SlidersHorizontal,
  Battery,
  BatteryCharging,
  Cast,
  Link2,
  Minus,
  Moon,
  Play,
  RefreshCw,
  RotateCcw,
  Settings,
  Smartphone,
  Square,
  Sun,
  Unplug,
  Usb,
  Wifi,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { dexlinkApi } from './api/bridge';
import { SessionView } from './components/SessionView';
import type {
  AdbStatus,
  ConnectionMode,
  DeviceInfo,
  GameDisplaySource,
  GameInputMode,
  MdnsService,
  SessionConfig,
  SessionConnectionInfo,
  SessionMode,
} from './types';

type Theme = 'light' | 'dark';

const RESOLUTIONS = [
  { id: '720p', label: '720p', width: 1280, height: 720 },
  { id: '1080p', label: '1080p', width: 1920, height: 1080 },
  { id: '1440p', label: '2K', width: 2560, height: 1440 },
  { id: '2160p', label: '4K', width: 3840, height: 2160 },
] as const;

const FPS_OPTIONS = [30, 60, 90, 120] as const;
const DPI_OPTIONS = [160, 200, 240, 320] as const;
const BITRATE_OPTIONS = [8, 16, 24, 32] as const;

interface QuickProfile {
  id: string;
  label: string;
  resolutionId: string;
  fps: number;
  bitRateMbps: number;
  dpi: number;
}

const PROFILES: QuickProfile[] = [
  { id: 'fhd', label: 'Full HD', resolutionId: '1080p', fps: 60, bitRateMbps: 16, dpi: 200 },
  { id: 'qhd', label: '2K', resolutionId: '1440p', fps: 60, bitRateMbps: 24, dpi: 240 },
  { id: 'smooth', label: '120 FPS', resolutionId: '1080p', fps: 120, bitRateMbps: 24, dpi: 200 },
];

function isTabletDevice(device: DeviceInfo): boolean {
  const m = device.model.toLowerCase();
  const p = device.product.toLowerCase();
  if (m.includes('sm-x') || m.includes('sm-t') || m.includes('tab') || p.includes('gts')) {
    return true;
  }
  if (/sm-[safmnzg]/.test(m)) return false;
  const match = device.screenSize.match(/^(\d+)x(\d+)$/);
  if (match) {
    const minDim = Math.min(Number(match[1]), Number(match[2]));
    return minDim >= 1400 && Math.max(Number(match[1]), Number(match[2])) / minDim <= 1.8;
  }
  return false;
}

function getInitialTheme(): Theme {
  try {
    const saved = window.localStorage.getItem('dexlink-theme');
    if (saved === 'dark' || saved === 'light') return saved;
  } catch {
    // ignore storage failures
  }
  return 'light';
}

interface SettingProps {
  label: string;
  value: string | number;
  options: readonly (number | {value: string; text: string})[];
  unit?: string;
  onChange: (value: string) => void;
}

function Setting({label, value, options, unit, onChange}: SettingProps) {
  return (
    <label className="setting">
      {label}
      <select value={value} onChange={e => onChange(e.target.value)}>
        {options.map(item => typeof item === 'number'
          ? <option key={item} value={item}>{item} {unit}</option>
          : <option key={item.value} value={item.value}>{item.text}</option>)}
      </select>
      <ChevronDown size={14} aria-hidden="true" />
    </label>
  );
}

export function App() {
  const [theme, setTheme] = useState<Theme>(getInitialTheme);
  const [adbStatus, setAdbStatus] = useState<AdbStatus | null>(null);
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [connectionMode, setConnectionMode] = useState<ConnectionMode>('usb');
  const [selectedSerial, setSelectedSerial] = useState<string>('');

  // Output & stream parameters
  const [sessionMode, setSessionMode] = useState<SessionMode>('dex');
  const [gameDisplay, setGameDisplay] = useState<GameDisplaySource>('mirror');
  const [gameInputMode, setGameInputMode] = useState<GameInputMode>('uhid');
  const [activeProfileId, setActiveProfileId] = useState<string>('fhd');
  const [resolutionId, setResolutionId] = useState<string>('1080p');
  const [maxFps, setMaxFps] = useState<number>(60);
  const [dpi, setDpi] = useState<number>(200);
  const [bitRateMbps, setBitRateMbps] = useState<number>(16);
  const [codec, setCodec] = useState<'h264' | 'h265'>('h264');
  const [audio, setAudio] = useState<boolean>(true);
  const [turnScreenOff, setTurnScreenOff] = useState<boolean>(false);
  const [flexDisplay, setFlexDisplay] = useState<boolean>(false);

  // Wireless state
  const scanning = useRef(false);
  const [mdnsServices, setMdnsServices] = useState<MdnsService[]>([]);
  const [mdnsScanning, setMdnsScanning] = useState(false);
  const [wirelessTab, setWirelessTab] = useState<'connect' | 'pair'>('connect');
  const [wifiAddress, setWifiAddress] = useState('');
  const [pairAddress, setPairAddress] = useState('');
  const [pairCode, setPairCode] = useState('');
  const [wirelessBusy, setWirelessBusy] = useState(false);

  // Session & feedback state
  const sessionUrl = useRef<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [session, setSession] = useState<SessionConnectionInfo | null>(null);
  const [tweaksBusy, setTweaksBusy] = useState(false);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    try {
      window.localStorage.setItem('dexlink-theme', theme);
    } catch {
      // ignore
    }
  }, [theme]);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 3200);
    return () => clearTimeout(t);
  }, [toast]);

  useEffect(() => {
    let stale = false;
    const initial = window.setTimeout(() => {
      void dexlinkApi.getAdbStatus().then(setAdbStatus);
      void dexlinkApi.getDevices().then((list) => {
        if (stale) return;
        setDevices(list);
        setSelectedSerial((prev) => prev || list[0]?.serial || '');
      });
    }, 0);

    const offDevices = dexlinkApi.onDevicesChanged((list) => {
      stale = true;
      setDevices(list);
      setSelectedSerial((prev) => {
        if (list.some((d) => d.serial === prev)) return prev;
        return list[0]?.serial ?? '';
      });
    });

    const offEnded = dexlinkApi.onSessionEnded(({ reason, wsUrl }) => {
      if (sessionUrl.current !== wsUrl) return;
      sessionUrl.current = null;
      setSession(null);
      setConnecting(false);
      if (reason) showToast(reason);
    });

    const offClip = dexlinkApi.onClipboardToast((snippet) => {
      showToast(`Pano aktarıldı: "${snippet.slice(0, 28)}${snippet.length > 28 ? '…' : ''}"`);
    });

    return () => {
      stale = true;
      clearTimeout(initial);
      offDevices();
      offEnded();
      offClip();
    };
  }, [showToast]);

  const usbDevices = useMemo(
    () => devices.filter((d) => d.connectionType === 'usb'),
    [devices],
  );
  const wifiDevices = useMemo(
    () => devices.filter((d) => d.connectionType === 'wifi' && d.state !== 'offline'),
    [devices],
  );
  const visibleDevices = connectionMode === 'usb' ? usbDevices : wifiDevices;

  const activeDevice = useMemo(
    () =>
      visibleDevices.find((d) => d.serial === selectedSerial) ??
      visibleDevices.find((d) => d.state === 'device') ??
      visibleDevices[0] ??
      null,
    [visibleDevices, selectedSerial],
  );

  const onlineUsbDevice = useMemo(
    () => usbDevices.find((d) => d.state === 'device') ?? null,
    [usbDevices],
  );

  const activeResolution = useMemo(
    () => RESOLUTIONS.find((r) => r.id === resolutionId) ?? RESOLUTIONS[1],
    [resolutionId],
  );

  const refreshMdns = useCallback(async () => {
    if (scanning.current) return;
    scanning.current = true;
    setMdnsScanning(true);
    try {
      const found = await dexlinkApi.discoverMdnsServices();
      setMdnsServices(found);
    } catch (err) {
      setError(String(err));
    } finally {
      scanning.current = false;
      setMdnsScanning(false);
    }
  }, []);

  useEffect(() => {
    if (connectionMode !== 'wifi' || wifiDevices.length || session || wirelessBusy) return;
    void refreshMdns();
    const timer = window.setInterval(() => void refreshMdns(), 5000);
    return () => window.clearInterval(timer);
  }, [connectionMode, wifiDevices.length, session, wirelessBusy, refreshMdns]);

  const applyProfile = (profile: QuickProfile) => {
    setActiveProfileId(profile.id);
    setResolutionId(profile.resolutionId);
    setMaxFps(profile.fps);
    setBitRateMbps(profile.bitRateMbps);
    setDpi(profile.dpi);
  };

  const handleRefresh = async () => {
    const list = await dexlinkApi.getDevices();
    setDevices(list);
    if (list.length > 0 && !list.some((d) => d.serial === selectedSerial)) {
      setSelectedSerial(list[0].serial);
    }
    showToast(list.length > 0 ? `${list.length} cihaz bulundu` : 'Bağlı cihaz yok');
  };

  const handleStart = async () => {
    if (connecting || !activeDevice || activeDevice.state !== 'device') return;
    setError(null);
    setConnecting(true);

    const parsedMajor = Number.parseInt(activeDevice.androidVersion, 10);
    const config: SessionConfig = {
      serial: activeDevice.serial,
      mode: sessionMode,
      width: activeResolution.width,
      height: activeResolution.height,
      dpi,
      maxFps,
      bitRate: bitRateMbps * 1_000_000,
      codec,
      audio,
      turnScreenOff,
      flexDisplay,
      androidMajor: Number.isFinite(parsedMajor) ? parsedMajor : undefined,
      gameDisplay: sessionMode === 'game' ? gameDisplay : undefined,
      gameInputMode: sessionMode === 'game' ? gameInputMode : undefined,
    };

    try {
      const conn = await dexlinkApi.startSession(config);
      sessionUrl.current = conn.wsUrl;
      setSession(conn);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setConnecting(false);
    }
  };

  const handleDisconnect = async () => {
    if (!sessionUrl.current) return;
    sessionUrl.current = null;
    try {
      await dexlinkApi.stopSession();
    } catch (err) {
      showToast(String(err));
    } finally {
      setSession(null);
    }
  };

  const handleApplyTweaks = async () => {
    if (!activeDevice || activeDevice.state !== 'device') return;
    setTweaksBusy(true);
    try {
      const res = await dexlinkApi.applyDexTweaks(activeDevice.serial);
      showToast(res.message);
    } catch (err) {
      showToast(`Hata: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setTweaksBusy(false);
    }
  };

  const handleRevertTweaks = async () => {
    if (!activeDevice || activeDevice.state !== 'device') return;
    setTweaksBusy(true);
    try {
      const res = await dexlinkApi.revertDexTweaks(activeDevice.serial);
      showToast(res.message);
    } catch (err) {
      showToast(`Hata: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setTweaksBusy(false);
    }
  };

  const handleEnableWirelessFromUsb = async (serial: string) => {
    setWirelessBusy(true);
    setError(null);
    try {
      const res = await dexlinkApi.enableWirelessFromUsb(serial);
      if (res.success && res.address) {
        const list = await dexlinkApi.getDevices();
        setDevices(list);
        setConnectionMode('wifi');
        setSelectedSerial(res.address);
        if (list.some((d) => d.serial === res.address && d.state === 'device')) {
          showToast(res.message);
        } else {
          setError('Wi-Fi bağlantısı kesildi. Kabloyu çıkarmadan tekrar deneyin.');
        }
      } else {
        setError(res.message);
        showToast(res.message);
      }
    } catch (err) {
      setError(String(err));
      showToast(String(err));
    } finally {
      setWirelessBusy(false);
    }
  };

  const handleConnectWireless = async (overrideAddr?: string) => {
    const addr = (overrideAddr ?? wifiAddress).trim();
    setWirelessBusy(true);
    setError(null);
    try {
      const res = await dexlinkApi.connectWireless(addr);
      showToast(res.message);
      if (res.success) {
        const list = await dexlinkApi.getDevices();
        setDevices(list);
        if (res.address) setSelectedSerial(res.address);
      }
    } finally {
      setWirelessBusy(false);
    }
  };

  const handlePairWireless = async () => {
    setWirelessBusy(true);
    setError(null);
    try {
      const res = await dexlinkApi.pairWireless(pairAddress, pairCode);
      showToast(res.message);
      if (res.success) {
        setPairCode('');
        setWirelessTab('connect');
        void refreshMdns();
      }
    } finally {
      setWirelessBusy(false);
    }
  };

  const handleDisconnectWireless = async (serial: string) => {
    setWirelessBusy(true);
    try {
      const res = await dexlinkApi.disconnectWireless(serial);
      showToast(res.message);
      const list = await dexlinkApi.getDevices();
      setDevices(list);
    } finally {
      setWirelessBusy(false);
    }
  };

  const handleLaunchMiracast = async () => {
    const res = await dexlinkApi.launchWindowsMiracast();
    showToast(res.message);
  };

  if (session) {
    return (
      <div className="app-shell session-active">
        <SessionView
          session={session}
          serial={session.serial}
          initialScreenOff={turnScreenOff}
          onDisconnect={() => void handleDisconnect()}
          onToast={showToast}
        />
        {toast && <div className="toast" role="status">{toast}</div>}
      </div>
    );
  }

  const readyToStart = Boolean(activeDevice && activeDevice.state === 'device' && !connecting);
  const deviceOnline = Boolean(activeDevice && activeDevice.state === 'device');
  const isTablet = activeDevice ? isTabletDevice(activeDevice) : false;

  return (
    <div className="app-shell">
      {/* Slim top utility bar */}
      <header className="topbar" data-tauri-drag-region>
        <div className="topbar-left" data-tauri-drag-region>
          <svg width="30" height="30" viewBox="0 0 32 32" aria-hidden="true">
            <rect width="32" height="32" rx="9" fill="var(--signal)" />
            <path d="M12 22H6V8H25V17M16 25V14H26V25Z" stroke="white" strokeWidth="2.2" strokeLinejoin="round" fill="none"/>
          </svg>
          <span className="wordmark">DeXLink</span>
        </div>

        <div className="topbar-center">
          <div className="conn-switch" role="tablist" aria-label="Bağlantı modu">
            <button
              role="tab"
              aria-selected={connectionMode === 'usb'}
              className={connectionMode === 'usb' ? 'active' : ''}
              onClick={() => setConnectionMode('usb')}
            >
              <Usb size={16} />
              <span>USB</span>
              {usbDevices.length > 0 && <span className="count-dot" />}
            </button>
            <button
              role="tab"
              aria-selected={connectionMode === 'wifi'}
              className={connectionMode === 'wifi' ? 'active' : ''}
              onClick={() => setConnectionMode('wifi')}
            >
              <Wifi size={16} />
              <span>Wi-Fi</span>
              {wifiDevices.length > 0 && <span className="count-dot" />}
            </button>
          </div>
        </div>

        <div className="topbar-right">
          <button
            className="win-btn theme-btn"
            aria-label={theme === 'light' ? 'Koyu temaya geç' : 'Açık temaya geç'}
            title={theme === 'light' ? 'Koyu tema' : 'Açık tema'}
            onClick={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}
          >
            {theme === 'light' ? <Moon size={14} /> : <Sun size={14} />}
          </button>
          <button
            className="win-btn"
            aria-label="Küçült"
            onClick={() => void dexlinkApi.windowMinimize()}
          >
            <Minus size={14} />
          </button>
          <button
            className="win-btn"
            aria-label="Büyüt"
            onClick={() => void dexlinkApi.windowMaximize()}
          >
            <Square size={11} />
          </button>
          <button
            className="win-btn close"
            aria-label="Kapat"
            onClick={() => void dexlinkApi.windowClose()}
          >
            <X size={14} />
          </button>
        </div>
      </header>

      {/* 2-Column Asymmetric Desk Workbench */}
      <div className="workbench">
        <main className="stage">
          {visibleDevices.length > 1 && (
            <div className="device-strip" role="tablist" aria-label="Bağlı cihazlar">
              {visibleDevices.map((dev) => {
                const selected = activeDevice?.serial === dev.serial;
                return (
                  <button
                    key={dev.serial}
                    role="tab"
                    aria-selected={selected}
                    className={`device-chip ${selected ? 'active' : ''}`}
                    onClick={() => setSelectedSerial(dev.serial)}
                  >
                    <span className={`led ${dev.state === 'device' ? 'ok' : 'warn'}`} />
                    <span>{dev.model}</span>
                  </button>
                );
              })}
            </div>
          )}

          {connectionMode === 'wifi' && (
            <section className="miracast-strip">
              <div className="miracast-copy">
                <Cast size={17} className="miracast-glyph" />
                <div>
                  <h3>Kablosuz DeX alıcısı</h3>
                  <p>Bu bilgisayarı Kablosuz DeX menüsünde gösterin.</p>
                </div>
              </div>
              <div className="miracast-actions">
                <button
                  className="icon-tool"
                  title="Windows yansıtma ayarları"
                  onClick={() => void dexlinkApi.openProjectionSettings()}
                >
                  <Settings size={15} />
                </button>
                <button
                  className="btn-secondary"
                  onClick={() => void handleLaunchMiracast()}
                >
                  Görünür yap
                </button>
              </div>
            </section>
          )}

          {activeDevice ? (
            <section className="device-stage">
              <div className="device-hero-row">
                <div className={`hw-silhouette ${isTablet ? 'tablet' : 'phone'}`}>
                  <div className="hw-screen" aria-hidden="true" />
                </div>

                <div className="device-heading">
                  <div className="device-status-line">
                    <span className={`led ${activeDevice.state === 'device' ? 'ok' : 'warn'}`} />
                    <span>
                      {activeDevice.state === 'device'
                        ? connectionMode === 'wifi'
                          ? 'Wi-Fi üzerinden bağlı'
                          : 'USB üzerinden bağlı'
                        : activeDevice.state === 'unauthorized'
                          ? 'İzin bekleniyor'
                          : activeDevice.state}
                    </span>
                  </div>
                  <h1>{activeDevice.model}</h1>
                  {activeDevice.state === 'unauthorized' && (
                    <p className="device-hint">
                      Cihaz ekranındaki USB hata ayıklama onayına izin verin.
                    </p>
                  )}
                </div>

                <button
                  className="icon-tool"
                  title="Cihazları yenile"
                  onClick={() => void handleRefresh()}
                >
                  <RefreshCw size={15} />
                </button>
              </div>

              <div className="spec-grid">
                <div className="spec-cell">
                  <span className="spec-label">Sistem</span>
                  <span className="spec-val tabular">
                    Android {activeDevice.androidVersion || '—'}
                  </span>
                </div>
                <div className="spec-cell">
                  <span className="spec-label">Arayüz</span>
                  <span className="spec-val tabular">
                    {activeDevice.oneUiVersion ? `One UI ${activeDevice.oneUiVersion}` : activeDevice.manufacturer || '—'}
                  </span>
                </div>
                <div className="spec-cell">
                  <span className="spec-label">Ekran</span>
                  <span className="spec-val tabular">{activeDevice.screenSize || '—'}</span>
                </div>
                <div className="spec-cell">
                  <span className="spec-label">Pil</span>
                  <span className="spec-val tabular spec-battery">
                    {activeDevice.batteryLevel !== null ? (
                      <>
                        {activeDevice.isCharging ? (
                          <BatteryCharging size={14} />
                        ) : (
                          <Battery size={14} />
                        )}
                        %{activeDevice.batteryLevel}
                      </>
                    ) : (
                      '—'
                    )}
                  </span>
                </div>
              </div>

              <div className="output-summary">
                <span>Çıkış</span>
                <strong className="tabular">
                  {sessionMode === 'dex'
                    ? 'DeX Masaüstü'
                    : sessionMode === 'game'
                      ? `Oyun (${gameInputMode === 'uhid' ? 'HID' : 'Tuş Eşleme'})`
                      : 'Ekran Yansıtma'}
                </strong>
                <span className="summary-sep">/</span>
                <strong className="tabular">
                  {activeResolution.width}×{activeResolution.height}
                </strong>
                <span className="summary-sep">/</span>
                <strong className="tabular">{maxFps} FPS</strong>
              </div>

              {error && <div className="error-line">{error}</div>}

              <div className="stage-actions">
                <button
                  className="btn-primary"
                  disabled={!readyToStart}
                  onClick={() => void handleStart()}
                >
                  {connecting ? (
                    <>
                      <span className="btn-spinner" />
                      Bağlanıyor
                    </>
                  ) : (
                    <>
                      <Play size={15} fill="currentColor" />
                      {sessionMode === 'dex'
                        ? "DeX'i başlat"
                        : sessionMode === 'game'
                          ? 'Oyunu başlat'
                          : 'Yansıtmayı başlat'}
                    </>
                  )}
                </button>

                {connectionMode === 'usb' && deviceOnline && (
                  <button
                    className="btn-secondary"
                    disabled={wirelessBusy}
                    onClick={() => void handleEnableWirelessFromUsb(activeDevice.serial)}
                  >
                    <Wifi size={14} />
                    {wirelessBusy ? 'Wi-Fi doğrulanıyor…' : 'Kablosuza geçir'}
                  </button>
                )}

                {connectionMode === 'wifi' && (
                  <button
                    className="btn-secondary"
                    disabled={wirelessBusy}
                    onClick={() => void handleDisconnectWireless(activeDevice.serial)}
                  >
                    <Unplug size={14} />
                    Bağlantıyı kes
                  </button>
                )}
              </div>
            </section>
          ) : connectionMode === 'usb' ? (
            <section className="empty-stage">
              <img className="connection-art" src="/connection.svg" alt="" />
              <h1>Cihazınızı bağlayın</h1>
              <p>Telefonunuzu veya tabletinizi USB kablosuyla bu bilgisayara bağlayın.</p>
              <button className="btn-primary" onClick={() => void handleRefresh()}>
                <RefreshCw size={16} /> Cihazları tara
              </button>
              <details className="guide">
                <summary><CircleHelp size={16} /> İlk bağlantı için yardım <ChevronDown size={15} /></summary>
                <ol className="guide-steps">
                  <li>Ayarlar’da <strong>Yapım numarası</strong> seçeneğine 7 kez dokunun.</li>
                  <li>Geliştirici seçeneklerinde <strong>USB hata ayıklama</strong> özelliğini açın.</li>
                  <li>Kabloyu takın ve cihazınızdaki izin isteğini onaylayın.</li>
                </ol>
              </details>
              {adbStatus && !adbStatus.found && (
                <div className="error-line">
                  ADB bulunamadı. Android platform-tools kurulu olmalıdır.
                </div>
              )}
            </section>
          ) : (
            <section className="wireless-stage">
              <div className="empty-top">
                <div>
                  <h1>Wi-Fi bağlantısı</h1>
                  <p>Cihazınızı ve bilgisayarınızı aynı ağa bağlayın.</p>
                </div>
                <button
                  className="icon-tool"
                  title="Ağı tara"
                  onClick={() => void refreshMdns()}
                >
                  <RefreshCw size={15} className={mdnsScanning ? 'spin' : ''} />
                </button>
              </div>

              {onlineUsbDevice && (
                <div className="handoff-row">
                  <span>
                    <strong>{onlineUsbDevice.model}</strong> şu an USB ile bağlı.
                  </span>
                  <button
                    className="btn-primary compact"
                    disabled={wirelessBusy}
                    onClick={() => void handleEnableWirelessFromUsb(onlineUsbDevice.serial)}
                  >
                    <Wifi size={16} />
                    {wirelessBusy ? 'Wi-Fi doğrulanıyor…' : 'Kablosuza geçir'}
                  </button>
                </div>
              )}

              {mdnsServices.length > 0 && (
                <div className="mdns-group">
                  <span className="group-label">Ağda bulunan cihazlar</span>
                  {mdnsServices.map((svc) => (
                    <div key={`${svc.name}-${svc.address}`} className="mdns-item">
                      <div>
                        <div className="mdns-title">{svc.name}</div>
                        <div className="mdns-meta tabular">
                          {svc.address} ({svc.isPairing ? 'Eşleştirme' : 'Bağlantı'})
                        </div>
                      </div>
                      {svc.isPairing ? (
                        <button
                          className="btn-secondary compact"
                          onClick={() => {
                            setPairAddress(svc.address);
                            setWirelessTab('pair');
                          }}
                        >
                          Eşleştir
                        </button>
                      ) : (
                        <button
                          className="btn-primary compact"
                          disabled={wirelessBusy}
                          onClick={() => void handleConnectWireless(svc.address)}
                        >
                          <Link2 size={13} />
                          Bağlan
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}

              <div className="tab-line">
                <button
                  aria-pressed={wirelessTab === 'connect'}
                  className={wirelessTab === 'connect' ? 'active' : ''}
                  onClick={() => setWirelessTab('connect')}
                >
                  IP ile bağlan
                </button>
                <button
                  aria-pressed={wirelessTab === 'pair'}
                  className={wirelessTab === 'pair' ? 'active' : ''}
                  onClick={() => setWirelessTab('pair')}
                >
                  Kod ile eşleştir
                </button>
              </div>

              {wirelessTab === 'connect' ? (
                <div className="input-row">
                  <input
                    className="field-input tabular"
                    type="text"
                    aria-label="Bağlantı adresi" placeholder="192.168.1.45:5555"
                    value={wifiAddress}
                    onChange={(e) => setWifiAddress(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void handleConnectWireless();
                    }}
                  />
                  <button
                    className="btn-primary compact"
                    disabled={wirelessBusy || !wifiAddress.trim()}
                    onClick={() => void handleConnectWireless()}
                  >
                    Bağlan
                  </button>
                </div>
              ) : (
                <div className="input-row">
                  <input
                    className="field-input tabular"
                    type="text"
                    aria-label="Eşleştirme adresi" placeholder="IP:Port"
                    value={pairAddress}
                    onChange={(e) => setPairAddress(e.target.value)}
                  />
                  <input
                    className="field-input code tabular"
                    type="text"
                    aria-label="Eşleştirme kodu" placeholder="6 haneli kod"
                    value={pairCode}
                    onChange={(e) => setPairCode(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void handlePairWireless();
                    }}
                  />
                  <button
                    className="btn-primary compact"
                    disabled={wirelessBusy || !pairAddress.trim() || !pairCode.trim()}
                    onClick={() => void handlePairWireless()}
                  >
                    Eşleştir
                  </button>
                </div>
              )}

              {error && <div className="error-line">{error}</div>}
            </section>
          )}
        </main>

        {/* Right Inspector Rail — always visible, clean hardware control strip */}
        <aside className="inspector">
          <h2><SlidersHorizontal size={18}/> Oturum ayarları</h2>
          <div className="inspector-section">
            <div className="control-row">
              <span className="control-label">Görüntü modu</span>
              <div className="seg-track modes">
                <button
                  aria-pressed={sessionMode === 'dex'}
                  className={sessionMode === 'dex' ? 'active' : ''}
                  onClick={() => setSessionMode('dex')}
                >
                  <Monitor size={22} strokeWidth={1.7} /> DeX
                </button>
                <button
                  aria-pressed={sessionMode === 'mirror'}
                  className={sessionMode === 'mirror' ? 'active' : ''}
                  onClick={() => setSessionMode('mirror')}
                >
                  <PanelsTopLeft size={22} strokeWidth={1.7} /> Yansıtma
                </button>
                <button
                  aria-pressed={sessionMode === 'game'}
                  className={sessionMode === 'game' ? 'active' : ''}
                  onClick={() => setSessionMode('game')}
                >
                  <Gamepad2 size={22} strokeWidth={1.7} /> Oyun
                </button>
              </div>
            </div>

            {sessionMode === 'game' && (
              <>
                <div className="control-row">
                  <span className="control-label">Oyun ekranı</span>
                  <div className="seg-track">
                    <button
                      aria-pressed={gameDisplay === 'mirror'}
                      className={gameDisplay === 'mirror' ? 'active' : ''}
                      onClick={() => setGameDisplay('mirror')}
                    >
                      Ana Ekran
                    </button>
                    <button
                      aria-pressed={gameDisplay === 'dex'}
                      className={gameDisplay === 'dex' ? 'active' : ''}
                      onClick={() => setGameDisplay('dex')}
                    >
                      DeX Ekranı
                    </button>
                  </div>
                </div>

                <div className="control-row">
                  <span className="control-label">Kontrol motoru</span>
                  <div className="seg-track">
                    <button
                      aria-pressed={gameInputMode === 'uhid'}
                      className={gameInputMode === 'uhid' ? 'active' : ''}
                      onClick={() => setGameInputMode('uhid')}
                    >
                      Gerçek HID
                    </button>
                    <button
                      aria-pressed={gameInputMode === 'keymap'}
                      className={gameInputMode === 'keymap' ? 'active' : ''}
                      onClick={() => setGameInputMode('keymap')}
                    >
                      Tuş Eşleme
                    </button>
                  </div>
                </div>
              </>
            )}

            <div className="control-row">
              <span className="control-label">Hızlı profil</span>
              <div className="seg-track">
                {PROFILES.map((p) => (
                  <button
                    key={p.id}
                    aria-pressed={activeProfileId === p.id}
                    className={activeProfileId === p.id ? 'active' : ''}
                    onClick={() => applyProfile(p)}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="inspector-section video-settings">
            <Setting label="Çözünürlük" value={resolutionId}
              options={RESOLUTIONS.map(r => ({ value: r.id, text: r.width + ' × ' + r.height }))}
              onChange={v => { setResolutionId(v); setActiveProfileId(''); }} />
            <Setting label="Kare hızı" value={maxFps} options={FPS_OPTIONS} unit="FPS"
              onChange={v => { setMaxFps(Number(v)); setActiveProfileId(''); }} />
            <Setting label="Ekran yoğunluğu" value={dpi} options={DPI_OPTIONS} unit="DPI"
              onChange={v => { setDpi(Number(v)); setActiveProfileId(''); }} />
            <Setting label="Bit hızı" value={bitRateMbps} options={BITRATE_OPTIONS} unit="Mbps"
              onChange={v => { setBitRateMbps(Number(v)); setActiveProfileId(''); }} />
            <Setting label="Video kodlayıcı" value={codec}
              options={[{value:'h264', text:'H.264'}, {value:'h265', text:'H.265'}]}
              onChange={v => setCodec(v === 'h265' ? 'h265' : 'h264')} />
          </div>

          <div className="inspector-section switches">
            <label className="switch-row">
              <Volume2 size={16} /><span>Bilgisayara ses aktar</span>
              <input
                type="checkbox"
                checked={audio}
                onChange={(e) => setAudio(e.target.checked)}
              />
              <span className="switch-track" aria-hidden="true" />
            </label>

            <label className="switch-row">
              <Smartphone size={16} /><span>Cihaz ekranını kapat</span>
              <input
                type="checkbox"
                checked={turnScreenOff}
                onChange={(e) => setTurnScreenOff(e.target.checked)}
              />
              <span className="switch-track" aria-hidden="true" />
            </label>

            <label className="switch-row">
              <Maximize size={16} /><span>Pencereye göre boyutlandır</span>
              <input
                type="checkbox"
                checked={flexDisplay}
                onChange={(e) => setFlexDisplay(e.target.checked)}
              />
              <span className="switch-track" aria-hidden="true" />
            </label>
          </div>

          <div className="inspector-footer">
            <div className="opt-header">
              <span>DeX optimizasyonu</span>
              <span className="adb-ver tabular">
                {adbStatus?.found ? `ADB ${adbStatus.version ?? ''}` : adbStatus ? 'ADB yok' : ''}
              </span>
            </div>
            <div className="opt-buttons">
              <button
                className="btn-secondary compact"
                disabled={!deviceOnline || tweaksBusy}
                onClick={() => void handleApplyTweaks()}
              >
                {tweaksBusy ? 'İşleniyor' : 'Uygula'}
              </button>
              <button
                className="btn-secondary compact"
                disabled={!deviceOnline || tweaksBusy}
                onClick={() => void handleRevertTweaks()}
              >
                <RotateCcw size={13} />
                Geri al
              </button>
            </div>
          </div>
        </aside>
      </div>

      {toast && <div className="toast" role="status">{toast}</div>}
    </div>
  );
}

export default App;
