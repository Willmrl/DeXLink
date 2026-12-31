import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import type {
  AdbStatus,
  DeviceInfo,
  DexTweaksResult,
  MdnsService,
  RemoteFileEntry,
  SessionConfig,
  SessionConnectionInfo,
  WirelessActionResult,
} from '../types';

export interface FileDropEvent {
  type: 'enter' | 'over' | 'drop' | 'leave';
  paths: string[];
}

export const dexlinkApi = {
  getAdbStatus: (): Promise<AdbStatus> => invoke('get_adb_status'),
  getDevices: (): Promise<DeviceInfo[]> => invoke('get_devices'),
  onDevicesChanged: (cb: (devices: DeviceInfo[]) => void): (() => void) => {
    let unlisten: UnlistenFn | null = null;
    let active = true;
    void listen<DeviceInfo[]>('adb:devices-changed', (event) => {
      if (active) cb(event.payload);
    }).then((fn) => {
      if (active) unlisten = fn;
      else fn();
    });
    return () => {
      active = false;
      unlisten?.();
    };
  },
  startSession: (config: SessionConfig): Promise<SessionConnectionInfo> =>
    invoke('start_session', { config }),
  stopSession: (): Promise<void> => invoke('stop_session'),
  onSessionEnded: (cb: (info: { reason: string; wsUrl: string }) => void): (() => void) => {
    let unlisten: UnlistenFn | null = null;
    let active = true;
    void listen<{ reason: string; wsUrl: string }>('session:ended', (event) => {
      if (active) cb(event.payload);
    }).then((fn) => {
      if (active) unlisten = fn;
      else fn();
    });
    return () => {
      active = false;
      unlisten?.();
    };
  },
  onClipboardToast: (cb: (text: string) => void): (() => void) => {
    let unlisten: UnlistenFn | null = null;
    let active = true;
    void listen<string>('clipboard:synced', (event) => {
      if (active) cb(event.payload);
    }).then((fn) => {
      if (active) unlisten = fn;
      else fn();
    });
    return () => {
      active = false;
      unlisten?.();
    };
  },
  onFileDrop: (cb: (event: FileDropEvent) => void): (() => void) => {
    let unlisten: UnlistenFn | null = null;
    let active = true;
    void getCurrentWebview()
      .onDragDropEvent((e) => {
        if (!active) return;
        if (e.payload.type === 'enter') {
          cb({ type: 'enter', paths: e.payload.paths });
        } else if (e.payload.type === 'over') {
          cb({ type: 'over', paths: [] });
        } else if (e.payload.type === 'drop') {
          cb({ type: 'drop', paths: e.payload.paths });
        } else {
          cb({ type: 'leave', paths: [] });
        }
      })
      .then((fn) => {
        if (active) unlisten = fn;
        else fn();
      });
    return () => {
      active = false;
      unlisten?.();
    };
  },
  applyDexTweaks: (serial: string): Promise<DexTweaksResult> =>
    invoke('apply_dex_tweaks', { serial }),
  revertDexTweaks: (serial: string): Promise<DexTweaksResult> =>
    invoke('revert_dex_tweaks', { serial }),
  discoverMdnsServices: (): Promise<MdnsService[]> => invoke('discover_mdns_services'),
  pairWireless: (address: string, code: string): Promise<WirelessActionResult> =>
    invoke('pair_wireless', { address, code }),
  connectWireless: (address: string): Promise<WirelessActionResult> =>
    invoke('connect_wireless', { address }),
  disconnectWireless: (address: string): Promise<WirelessActionResult> =>
    invoke('disconnect_wireless', { address }),
  enableWirelessFromUsb: (serial: string): Promise<WirelessActionResult> =>
    invoke('enable_wireless_from_usb', { serial }),
  launchWindowsMiracast: (): Promise<WirelessActionResult> => invoke('launch_windows_miracast'),
  openProjectionSettings: (): Promise<void> => invoke('open_projection_settings'),
  setDisplayPower: (on: boolean): Promise<void> => invoke('set_display_power', { on }),
  resizeDisplay: (width: number, height: number): Promise<void> =>
    invoke('resize_display', { width, height }),
  sendNavKey: (key: 'back' | 'home' | 'recents' | 'rotate'): Promise<void> =>
    invoke('send_nav_key', { key }),
  syncClipboardToPhone: (paste = false): Promise<void> =>
    invoke('sync_clipboard_to_phone', { paste }),
  listFiles: (serial: string, remotePath: string): Promise<RemoteFileEntry[]> =>
    invoke('list_files', { serial, remotePath }),
  pushFiles: (serial: string, localPaths: string[], remoteDir?: string): Promise<string[]> =>
    invoke('push_files', { serial, localPaths, remoteDir }),
  pickAndPushFiles: (serial: string, remoteDir?: string): Promise<string[]> =>
    invoke('pick_and_push_files', { serial, remoteDir }),
  pullFile: (serial: string, remotePath: string, fileName: string): Promise<string | null> =>
    invoke('pull_file', { serial, remotePath, fileName }),
  saveScreenshot: (dataUrl: string): Promise<string> => invoke('save_screenshot', { dataUrl }),
  windowMinimize: (): Promise<void> => invoke('window_minimize'),
  windowMaximize: (): Promise<void> => invoke('window_maximize'),
  windowClose: (): Promise<void> => invoke('window_close'),
  toggleFullscreen: (): Promise<boolean> => invoke('toggle_fullscreen'),
};
