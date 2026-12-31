export interface DeviceInfo {
  serial: string;
  state: 'device' | 'unauthorized' | 'offline' | string;
  model: string;
  manufacturer: string;
  product: string;
  androidVersion: string;
  oneUiVersion: string;
  screenSize: string;
  batteryLevel: number | null;
  isCharging: boolean;
  isSamsung: boolean;
  connectionType: 'usb' | 'wifi';
}

export type SessionMode = 'dex' | 'mirror' | 'game';
export type GameDisplaySource = 'mirror' | 'dex';
export type GameInputMode = 'uhid' | 'keymap';

export interface SessionConfig {
  serial: string;
  mode: SessionMode;
  width: number;
  height: number;
  dpi: number;
  maxFps: number;
  bitRate: number;
  codec: 'h264' | 'h265';
  audio: boolean;
  turnScreenOff: boolean;
  flexDisplay: boolean;
  androidMajor?: number;
  gameDisplay?: GameDisplaySource;
  gameInputMode?: GameInputMode;
}

export interface SessionConnectionInfo {
  serial: string;
  wsUrl: string;
  token: string;
  mode: SessionMode;
  width: number;
  height: number;
  codec: 'h264' | 'h265';
  audio: boolean;
  flexDisplay: boolean;
  deviceName: string;
  gameMode: boolean;
  gameInputMode: GameInputMode;
  lowLatency: boolean;
}

export interface KeymapZone {
  x: number;
  y: number;
  radius: number;
}

export interface KeymapButton {
  id: string;
  code: string; // KeyboardEvent.code or 'LMB' | 'RMB' | 'MMB'
  label: string;
  x: number;
  y: number;
}

export interface KeymapProfile {
  id: 'fps' | 'moba' | 'custom';
  name: string;
  joystick: KeymapZone;
  lookZone: KeymapZone | null;
  buttons: KeymapButton[];
}

export interface RemoteFileEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  modified: string;
}

export interface AdbStatus {
  found: boolean;
  path: string | null;
  version: string | null;
}

export type ConnectionMode = 'usb' | 'wifi';

export interface DexTweaksResult {
  success: boolean;
  message: string;
  applied: string[];
}

export interface MdnsService {
  name: string;
  serviceType: string;
  address: string;
  isPairing: boolean;
}

export interface WirelessActionResult {
  success: boolean;
  message: string;
  address: string | null;
}
