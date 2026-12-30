import {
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
  Tablet,
  Unplug,
  Usb,
  Wifi,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { dexlinkApi } from './api/bridge';
import { SessionView } from './components/SessionView';
import type {
  AdbStatus,
  ConnectionMode,
  DeviceInfo,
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
  const match = device.screenSize.match(/^(\d+)x(\d+)$/);
  if (match) {
    const minDim = Math.min(Number(match[1]), Number(match[2]));
    return minDim >= 1400;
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

export function App() {
  const [theme, setTheme] = useState<Theme>(getInitialTheme);
  const [adbStatus, setAdbStatus] = useState<AdbStatus | null>(null);
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [connectionMode, setConnectionMode] = useState<ConnectionMode>('usb');
  const [selectedSerial, setSelectedSerial] = useState<string>('');

  // Output & stream parameters
  const [sessionMode, setSessionMode] = useState<SessionMode>('dex');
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
  const [mdnsServices, setMdnsServices] = useState<MdnsService[]>([]);
  const [mdnsScanning, setMdnsScanning] = useState(false);
  const [wirelessTab, setWirelessTab] = useState<'connect' | 'pair'>('connect');
  const [wifiAddress, setWifiAddress] = useState('');
  const [pairAddress, setPairAddress] = useState('');
  const [pairCode, setPairCode] = useState('');
  const [wirelessBusy, setWirelessBusy] = useState(false);

  // Session & feedback state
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
    void dexlinkApi.getAdbStatus().then(setAdbStatus);
    void dexlinkApi.getDevices().then((list) => {
      setDevices(list);
      if (list.length > 0) setSelectedSerial(list[0].serial);
    });

    const offDevices = dexlinkApi.onDevicesChanged((list) => {
      setDevices(list);
      setSelectedSerial((prev) => {
        if (list.some((d) => d.serial === prev)) return prev;
        return list[0]?.serial ?? '';
      });
    });

    const offEnded = dexlinkApi.onSessionEnded(({ reason }) => {
      setSession(null);
      setConnecting(false);
      if (reason) showToast(reason);
    });

    const offClip = dexlinkApi.onClipboardToast((snippet) => {
      showToast(`Pano aktarıldı: "${snippet.slice(0, 28)}${snippet.length > 28 ? '…' : ''}"`);
    });

    return () => {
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
    () => devices.filter((d) => d.connectionType === 'wifi'),
    [devices],
  );
  const visibleDevices = connectionMode === 'usb' ? usbDevices : wifiDevices;

  const activeDevice = useMemo(
    () =>
      visibleDevices.find((d) => d.serial === selectedSerial) ??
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
    setMdnsScanning(true);
    try {
      const found = await dexlinkApi.discoverMdnsServices();
      setMdnsServices(found);
    } finally {
      setMdnsScanning(false);
    }
  }, []);

  useEffect(() => {
    if (connectionMode === 'wifi') {
      void refreshMdns();
    }
  }, [connectionMode, refreshMdns]);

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
    if (!activeDevice || activeDevice.state !== 'device') return;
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
    };

    try {
      const conn = await dexlinkApi.startSession(config);
      setSession(conn);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Bağlantı başlatılamadı');
    } finally {
      setConnecting(false);
    }
  };

  const handleDisconnect = async () => {
    await dexlinkApi.stopSession();
    setSession(null);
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
      showToast(res.message);
      if (res.success && res.address) {
        const list = await dexlinkApi.getDevices();
        setDevices(list);
        setConnectionMode('wifi');
        setSelectedSerial(res.address);
      }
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

  if (session && activeDevice) {
    return (
      <div className="app-shell session-active">
        <SessionView
          session={session}
          serial={activeDevice.serial}
          initialScreenOff={turnScreenOff}
          onDisconnect={() => void handleDisconnect()}
          onToast={showToast}
        />
        {toast && <div className="toast">{toast}</div>}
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
              <Usb size={13} />
              <span>Kablolu</span>
              {usbDevices.length > 0 && <span className="count-dot" />}
            </button>
            <button
              role="tab"
              aria-selected={connectionMode === 'wifi'}
              className={connectionMode === 'wifi' ? 'active' : ''}
              onClick={() => setConnectionMode('wifi')}
            >
              <Wifi size={13} />
              <span>Kablosuz</span>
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
                  <p>Bilgisayarı tabletin Kablosuz DeX menüsünde görünür yapar.</p>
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
                  <div className="hw-screen">
                    <span className={`hw-led ${activeDevice.state === 'device' ? 'ok' : 'warn'}`} />
                    {isTablet ? <Tablet size={20} strokeWidth={1.5} /> : <Smartphone size={20} strokeWidth={1.5} />}
                  </div>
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
                    {activeDevice.oneUiVersion ? `One UI ${activeDevice.oneUiVersion}` : activeDevice.manufacturer}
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
                  {sessionMode === 'dex' ? 'DeX Masaüstü' : 'Ekran Yansıtma'}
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
                      {sessionMode === 'dex' ? "DeX'i başlat" : 'Ekranı başlat'}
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
                    {wirelessBusy ? 'Aktarılıyor' : 'Kablosuza geçir'}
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
              <div className="empty-top">
                <div>
                  <h1>Cihaz bekleniyor</h1>
                  <p>Samsung telefon veya tabletinizi USB kablosu ile bağlayın.</p>
                </div>
                <button
                  className="icon-tool"
                  title="Cihazları yenile"
                  onClick={() => void handleRefresh()}
                >
                  <RefreshCw size={15} />
                </button>
              </div>

              <ol className="guide-steps">
                <li>
                  <span className="step-idx">1</span>
                  <p>
                    Ayarlar içinden <strong>Yapım numarası</strong>na 7 kez dokunup geliştirici
                    seçeneklerini açın.
                  </p>
                </li>
                <li>
                  <span className="step-idx">2</span>
                  <p>
                    <strong>USB hata ayıklama</strong> anahtarını etkinleştirin.
                  </p>
                </li>
                <li>
                  <span className="step-idx">3</span>
                  <p>
                    Kabloyu takıp ekrandaki izni onaylayın.
                  </p>
                </li>
              </ol>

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
                  <p>DeXLink özellikleriyle kablosuz bağlanmak için bir yöntem seçin.</p>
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
                    <Wifi size={13} />
                    {wirelessBusy ? 'Aktarılıyor' : 'Kablosuza geçir'}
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
                  className={wirelessTab === 'connect' ? 'active' : ''}
                  onClick={() => setWirelessTab('connect')}
                >
                  IP ile bağlan
                </button>
                <button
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
                    placeholder="192.168.1.45:5555"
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
                    placeholder="IP:Port"
                    value={pairAddress}
                    onChange={(e) => setPairAddress(e.target.value)}
                  />
                  <input
                    className="field-input code tabular"
                    type="text"
                    placeholder="6 haneli kod"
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
          <div className="inspector-section">
            <div className="control-row">
              <span className="control-label">Çıkış modu</span>
              <div className="seg-track">
                <button
                  className={sessionMode === 'dex' ? 'active' : ''}
                  onClick={() => setSessionMode('dex')}
                >
                  DeX Masaüstü
                </button>
                <button
                  className={sessionMode === 'mirror' ? 'active' : ''}
                  onClick={() => setSessionMode('mirror')}
                >
                  Yansıtma
                </button>
              </div>
            </div>

            <div className="control-row">
              <span className="control-label">Hızlı profil</span>
              <div className="seg-track">
                {PROFILES.map((p) => (
                  <button
                    key={p.id}
                    className={activeProfileId === p.id ? 'active' : ''}
                    onClick={() => applyProfile(p)}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="inspector-section">
            <div className="control-row">
              <span className="control-label">Çözünürlük</span>
              <div className="seg-track tabular">
                {RESOLUTIONS.map((r) => (
                  <button
                    key={r.id}
                    className={resolutionId === r.id ? 'active' : ''}
                    title={`${r.width}×${r.height}`}
                    onClick={() => {
                      setResolutionId(r.id);
                      setActiveProfileId('');
                    }}
                  >
                    {r.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="control-row">
              <span className="control-label">Kare hızı (FPS)</span>
              <div className="seg-track tabular">
                {FPS_OPTIONS.map((v) => (
                  <button
                    key={v}
                    className={maxFps === v ? 'active' : ''}
                    onClick={() => {
                      setMaxFps(v);
                      setActiveProfileId('');
                    }}
                  >
                    {v}
                  </button>
                ))}
              </div>
            </div>

            <div className="control-row">
              <span className="control-label">Ölçek (DPI)</span>
              <div className="seg-track tabular">
                {DPI_OPTIONS.map((v) => (
                  <button
                    key={v}
                    className={dpi === v ? 'active' : ''}
                    onClick={() => {
                      setDpi(v);
                      setActiveProfileId('');
                    }}
                  >
                    {v}
                  </button>
                ))}
              </div>
            </div>

            <div className="control-row">
              <span className="control-label">Bitrate (Mbps)</span>
              <div className="seg-track tabular">
                {BITRATE_OPTIONS.map((v) => (
                  <button
                    key={v}
                    className={bitRateMbps === v ? 'active' : ''}
                    onClick={() => {
                      setBitRateMbps(v);
                      setActiveProfileId('');
                    }}
                  >
                    {v}
                  </button>
                ))}
              </div>
            </div>

            <div className="control-row">
              <span className="control-label">Codec</span>
              <div className="seg-track tabular">
                {(['h264', 'h265'] as const).map((c) => (
                  <button
                    key={c}
                    className={codec === c ? 'active' : ''}
                    onClick={() => setCodec(c)}
                  >
                    {c.toUpperCase()}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="inspector-section switches">
            <label className="switch-row">
              <span>Bilgisayara ses aktar</span>
              <input
                type="checkbox"
                checked={audio}
                onChange={(e) => setAudio(e.target.checked)}
              />
              <span className="switch-track" aria-hidden="true" />
            </label>

            <label className="switch-row">
              <span>Telefon ekranını kapat</span>
              <input
                type="checkbox"
                checked={turnScreenOff}
                onChange={(e) => setTurnScreenOff(e.target.checked)}
              />
              <span className="switch-track" aria-hidden="true" />
            </label>

            <label className="switch-row">
              <span>Pencereye göre boyutlandır</span>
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
                {adbStatus?.found ? `ADB ${adbStatus.version ?? ''}` : 'ADB yok'}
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

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}

export default App;
