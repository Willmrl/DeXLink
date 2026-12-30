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

export type SessionMode = 'dex' | 'mirror';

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
}

export interface SessionConnectionInfo {
  wsUrl: string;
  token: string;
  mode: SessionMode;
  width: number;
  height: number;
  codec: 'h264' | 'h265';
  audio: boolean;
  flexDisplay: boolean;
  deviceName: string;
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
