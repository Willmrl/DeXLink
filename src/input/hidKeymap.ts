// USB HID Usage Tables (Keyboard/Keypad Page 0x07) + 6KRO state tracker

const CODE_TO_HID_MOD: Record<string, number> = {
  ControlLeft: 1 << 0,
  ShiftLeft: 1 << 1,
  AltLeft: 1 << 2,
  MetaLeft: 1 << 3,
  ControlRight: 1 << 4,
  ShiftRight: 1 << 5,
  AltRight: 1 << 6,
  MetaRight: 1 << 7,
};

const CODE_TO_HID_USAGE: Record<string, number> = {
  KeyA: 0x04, KeyB: 0x05, KeyC: 0x06, KeyD: 0x07, KeyE: 0x08, KeyF: 0x09, KeyG: 0x0a,
  KeyH: 0x0b, KeyI: 0x0c, KeyJ: 0x0d, KeyK: 0x0e, KeyL: 0x0f, KeyM: 0x10, KeyN: 0x11,
  KeyO: 0x12, KeyP: 0x13, KeyQ: 0x14, KeyR: 0x15, KeyS: 0x16, KeyT: 0x17, KeyU: 0x18,
  KeyV: 0x19, KeyW: 0x1a, KeyX: 0x1b, KeyY: 0x1c, KeyZ: 0x1d,

  Digit1: 0x1e, Digit2: 0x1f, Digit3: 0x20, Digit4: 0x21, Digit5: 0x22,
  Digit6: 0x23, Digit7: 0x24, Digit8: 0x25, Digit9: 0x26, Digit0: 0x27,

  Enter: 0x28,
  Escape: 0x29,
  Backspace: 0x2a,
  Tab: 0x2b,
  Space: 0x2c,
  Minus: 0x2d,
  Equal: 0x2e,
  BracketLeft: 0x2f,
  BracketRight: 0x30,
  Backslash: 0x31,
  Semicolon: 0x33,
  Quote: 0x34,
  Backquote: 0x35,
  Comma: 0x36,
  Period: 0x37,
  Slash: 0x38,
  CapsLock: 0x39,

  F1: 0x3a, F2: 0x3b, F3: 0x3c, F4: 0x3d, F5: 0x3e, F6: 0x3f,
  F7: 0x40, F8: 0x41, F9: 0x42, F10: 0x43, F11: 0x44, F12: 0x45,

  PrintScreen: 0x46,
  ScrollLock: 0x47,
  Pause: 0x48,
  Insert: 0x49,
  Home: 0x4a,
  PageUp: 0x4b,
  Delete: 0x4c,
  End: 0x4d,
  PageDown: 0x4e,
  ArrowRight: 0x4f,
  ArrowLeft: 0x50,
  ArrowDown: 0x51,
  ArrowUp: 0x52,

  NumLock: 0x53,
  NumpadDivide: 0x54,
  NumpadMultiply: 0x55,
  NumpadSubtract: 0x56,
  NumpadAdd: 0x57,
  NumpadEnter: 0x58,
  Numpad1: 0x59, Numpad2: 0x5a, Numpad3: 0x5b, Numpad4: 0x5c, Numpad5: 0x5d,
  Numpad6: 0x5e, Numpad7: 0x5f, Numpad8: 0x60, Numpad9: 0x61, Numpad0: 0x62,
  NumpadDecimal: 0x63,
};

export interface HidKeyboardReport {
  mods: number;
  keys: number[];
}

export class HidKeyboardState {
  private mods = 0;
  private pressed: number[] = [];

  keyDown(code: string): boolean {
    const mod = CODE_TO_HID_MOD[code];
    if (mod !== undefined) {
      if ((this.mods & mod) !== 0) return false;
      this.mods |= mod;
      return true;
    }
    const usage = CODE_TO_HID_USAGE[code];
    if (usage === undefined) return false;
    if (this.pressed.includes(usage)) return false;
    if (this.pressed.length >= 6) return false;
    this.pressed.push(usage);
    return true;
  }

  keyUp(code: string): boolean {
    const mod = CODE_TO_HID_MOD[code];
    if (mod !== undefined) {
      if ((this.mods & mod) === 0) return false;
      this.mods &= ~mod;
      return true;
    }
    const usage = CODE_TO_HID_USAGE[code];
    if (usage === undefined) return false;
    const idx = this.pressed.indexOf(usage);
    if (idx === -1) return false;
    this.pressed.splice(idx, 1);
    return true;
  }

  reset(): boolean {
    if (this.mods === 0 && this.pressed.length === 0) return false;
    this.mods = 0;
    this.pressed = [];
    return true;
  }

  report(): HidKeyboardReport {
    return {
      mods: this.mods,
      keys: [...this.pressed, 0, 0, 0, 0, 0, 0].slice(0, 6),
    };
  }
}

export function formatBindingLabel(code: string): string {
  if (code === 'LMB') return 'LMB';
  if (code === 'RMB') return 'RMB';
  if (code === 'MMB') return 'MMB';
  if (code === 'Space') return 'Boşluk';
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  if (code.startsWith('Arrow')) return code.slice(5);
  return code;
}
