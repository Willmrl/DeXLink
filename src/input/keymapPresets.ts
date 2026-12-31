import type { KeymapProfile, KeymapZone } from '../types';

const STORAGE_KEY = 'dexlink-keymaps-v1';
const SENS_STORAGE_KEY = 'dexlink-game-sens-v1';

export function getDefaultProfiles(): Record<KeymapProfile['id'], KeymapProfile> {
  return {
    fps: {
      id: 'fps',
      name: 'FPS',
      joystick: { x: 0.16, y: 0.72, radius: 0.11 },
      lookZone: { x: 0.68, y: 0.45, radius: 0.22 },
      buttons: [
        { id: 'fire', code: 'LMB', label: 'Ateş', x: 0.86, y: 0.74 },
        { id: 'ads', code: 'RMB', label: 'Nişan', x: 0.91, y: 0.46 },
        { id: 'jump', code: 'Space', label: 'Zıpla', x: 0.92, y: 0.62 },
        { id: 'crouch', code: 'KeyC', label: 'Eğil', x: 0.84, y: 0.86 },
        { id: 'reload', code: 'KeyR', label: 'Şarjör', x: 0.76, y: 0.84 },
        { id: 'interact', code: 'KeyF', label: 'Kullan', x: 0.66, y: 0.56 },
        { id: 'slot1', code: 'Digit1', label: '1', x: 0.44, y: 0.88 },
        { id: 'slot2', code: 'Digit2', label: '2', x: 0.56, y: 0.88 },
        { id: 'bag', code: 'Tab', label: 'Çanta', x: 0.07, y: 0.78 },
      ],
    },
    moba: {
      id: 'moba',
      name: 'MOBA',
      joystick: { x: 0.16, y: 0.74, radius: 0.11 },
      lookZone: null,
      buttons: [
        { id: 'attack', code: 'LMB', label: 'Saldırı', x: 0.88, y: 0.78 },
        { id: 'q', code: 'KeyQ', label: 'Q', x: 0.74, y: 0.82 },
        { id: 'e', code: 'KeyE', label: 'E', x: 0.78, y: 0.64 },
        { id: 'r', code: 'KeyR', label: 'Ulti', x: 0.88, y: 0.56 },
        { id: 'sp', code: 'Space', label: 'Özel', x: 0.65, y: 0.86 },
        { id: 'f', code: 'KeyF', label: 'F', x: 0.64, y: 0.72 },
      ],
    },
    custom: {
      id: 'custom',
      name: 'Özel',
      joystick: { x: 0.16, y: 0.72, radius: 0.11 },
      lookZone: { x: 0.68, y: 0.45, radius: 0.22 },
      buttons: [
        { id: 'fire', code: 'LMB', label: 'LMB', x: 0.86, y: 0.74 },
        { id: 'ads', code: 'RMB', label: 'RMB', x: 0.91, y: 0.46 },
        { id: 'jump', code: 'Space', label: 'Boşluk', x: 0.92, y: 0.62 },
        { id: 'r', code: 'KeyR', label: 'R', x: 0.76, y: 0.84 },
      ],
    },
  };
}

function validProfile(value: KeymapProfile | undefined, id: KeymapProfile['id']): value is KeymapProfile {
  const unit = (n: number) => Number.isFinite(n) && n >= 0 && n <= 1;
  const zone = (z: KeymapZone) => z && unit(z.x) && unit(z.y) && unit(z.radius) && z.radius > 0;
  return value?.id === id && typeof value.name === 'string' &&
    zone(value.joystick) && (value.lookZone === null || zone(value.lookZone)) &&
    Array.isArray(value.buttons) && value.buttons.every((b) =>
      b && typeof b.id === 'string' && typeof b.code === 'string' && unit(b.x) && unit(b.y));
}

export function loadKeymapProfiles(): Record<KeymapProfile['id'], KeymapProfile> {
  const defaults = getDefaultProfiles();
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<Record<KeymapProfile['id'], KeymapProfile>>;
    return {
      fps: validProfile(parsed.fps, 'fps') ? parsed.fps : defaults.fps,
      moba: validProfile(parsed.moba, 'moba') ? parsed.moba : defaults.moba,
      custom: validProfile(parsed.custom, 'custom') ? parsed.custom : defaults.custom,
    };
  } catch {
    return defaults;
  }
}

export function saveKeymapProfiles(profiles: Record<KeymapProfile['id'], KeymapProfile>): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(profiles));
  } catch {
    // ignore storage failures
  }
}

export function loadSensitivity(): number {
  try {
    const raw = window.localStorage.getItem(SENS_STORAGE_KEY);
    const num = raw ? Number.parseFloat(raw) : 1.0;
    if (Number.isFinite(num)) return Math.max(0.2, Math.min(3.0, num));
  } catch {
    // ignore
  }
  return 1.0;
}

export function saveSensitivity(value: number): void {
  try {
    window.localStorage.setItem(SENS_STORAGE_KEY, String(Math.max(0.2, Math.min(3.0, value))));
  } catch {
    // ignore
  }
}
