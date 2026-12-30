// Android KeyEvent keycodes and meta state flags

export const AKEY_ACTION = {
  DOWN: 0,
  UP: 1,
} as const;

export const AMETA = {
  ALT_ON: 0x02,
  ALT_LEFT_ON: 0x10,
  SHIFT_ON: 0x01,
  SHIFT_LEFT_ON: 0x40,
  CTRL_ON: 0x1000,
  CTRL_LEFT_ON: 0x2000,
  META_ON: 0x10000,
  META_LEFT_ON: 0x20000,
} as const;

export const AMOTION_ACTION = {
  DOWN: 0,
  UP: 1,
  MOVE: 2,
  HOVER_MOVE: 7,
} as const;

export const AMOTION_BUTTON = {
  PRIMARY: 1 << 0,
  SECONDARY: 1 << 1,
  TERTIARY: 1 << 2,
  BACK: 1 << 3,
  FORWARD: 1 << 4,
} as const;

// Maps KeyboardEvent.code -> Android KeyEvent.KEYCODE_*
export const CODE_TO_ANDROID_KEY: Record<string, number> = {
  // Letters
  KeyA: 29, KeyB: 30, KeyC: 31, KeyD: 32, KeyE: 33, KeyF: 34, KeyG: 35,
  KeyH: 36, KeyI: 37, KeyJ: 38, KeyK: 39, KeyL: 40, KeyM: 41, KeyN: 42,
  KeyO: 43, KeyP: 44, KeyQ: 45, KeyR: 46, KeyS: 47, KeyT: 48, KeyU: 49,
  KeyV: 50, KeyW: 51, KeyX: 52, KeyY: 53, KeyZ: 54,

  // Digits
  Digit0: 7, Digit1: 8, Digit2: 9, Digit3: 10, Digit4: 11,
  Digit5: 12, Digit6: 13, Digit7: 14, Digit8: 15, Digit9: 16,

  // Navigation & Editing
  Enter: 66,
  NumpadEnter: 160,
  Escape: 4, // KEYCODE_BACK
  Backspace: 67,
  Tab: 61,
  Space: 62,
  Delete: 112,
  Insert: 124,
  Home: 122, // MOVE_HOME
  End: 123, // MOVE_END
  PageUp: 92,
  PageDown: 93,
  ArrowUp: 19,
  ArrowDown: 20,
  ArrowLeft: 21,
  ArrowRight: 22,

  // Punctuation
  Comma: 55,
  Period: 56,
  Minus: 69,
  Equal: 70,
  BracketLeft: 71,
  BracketRight: 72,
  Backslash: 73,
  Semicolon: 74,
  Quote: 75,
  Slash: 76,
  Backquote: 68,

  // Modifiers
  ShiftLeft: 59,
  ShiftRight: 60,
  ControlLeft: 113,
  ControlRight: 114,
  AltLeft: 57,
  AltRight: 58,
  MetaLeft: 3, // HOME on DeX / Windows key
  MetaRight: 3,
  CapsLock: 115,

  // Function keys
  F1: 131, F2: 132, F3: 133, F4: 134, F5: 135, F6: 136,
  F7: 137, F8: 138, F9: 139, F10: 140, F11: 141, F12: 142,

  // Numpad
  Numpad0: 144, Numpad1: 145, Numpad2: 146, Numpad3: 147, Numpad4: 148,
  Numpad5: 149, Numpad6: 150, Numpad7: 151, Numpad8: 152, Numpad9: 153,
  NumpadDivide: 154, NumpadMultiply: 155, NumpadSubtract: 156,
  NumpadAdd: 157, NumpadDecimal: 158,
};

export function computeMetaState(e: KeyboardEvent): number {
  let meta = 0;
  if (e.shiftKey) meta |= AMETA.SHIFT_ON | AMETA.SHIFT_LEFT_ON;
  if (e.ctrlKey) meta |= AMETA.CTRL_ON | AMETA.CTRL_LEFT_ON;
  if (e.altKey) meta |= AMETA.ALT_ON | AMETA.ALT_LEFT_ON;
  if (e.metaKey) meta |= AMETA.META_ON | AMETA.META_LEFT_ON;
  return meta;
}
