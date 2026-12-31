import type { GameInputMode, KeymapProfile } from '../types';
import {
  packTouchEvent,
  packUhidKeyboard,
  packUhidMouse,
  type BinaryControlSender,
} from './binaryControl';
import { HidKeyboardState } from './hidKeymap';
import type { ControlSender } from './inputHandler';
import { AMOTION_ACTION } from './keymap';

const JOYSTICK_POINTER_ID = 100;
const LOOK_POINTER_ID = 101;
const BASE_BTN_POINTER_ID = 102;

function hidButtonBit(button: number): number {
  switch (button) {
    case 0: return 1 << 0; // Left
    case 1: return 1 << 2; // Middle
    case 2: return 1 << 1; // Right
    case 3: return 1 << 3; // Back
    case 4: return 1 << 4; // Forward
    default: return 0;
  }
}

function mouseCodeFromButton(button: number): string | null {
  switch (button) {
    case 0: return 'LMB';
    case 1: return 'MMB';
    case 2: return 'RMB';
    default: return null;
  }
}

export interface GameInputOptions {
  canvas: HTMLCanvasElement;
  getResolution: () => { width: number; height: number };
  send: ControlSender;
  sendBinary?: BinaryControlSender;
  getInputMode: () => GameInputMode;
  getProfile: () => KeymapProfile;
  getSensitivity: () => number;
  isEditorOpen: () => boolean;
  onPointerLockChange: (locked: boolean) => void;
  onToggleEditor: () => void;
  onToggleFullscreen: () => void;
}

export interface GameInputHandle {
  detach: () => void;
  switchMode: (mode: GameInputMode) => void;
  togglePointerLock: () => void;
  releaseAll: () => void;
}

/**
 * Low-latency Game Mode input engine supporting:
 * 1. Real USB HID (UHID) keyboard + mouse with Pointer Lock (360° free look, 6KRO)
 * 2. Multi-touch Keymapper (WASD joystick + re-anchoring mouse look + simultaneous buttons)
 */
export function attachGameInputHandlers(opts: GameInputOptions): GameInputHandle {
  const { canvas, getResolution, send, sendBinary } = opts;

  let currentMode: GameInputMode = opts.getInputMode();
  let uhidInitialized = false;

  // UHID state
  const hidKb = new HidKeyboardState();
  let hidMouseButtons = 0;
  let residualX = 0;
  let residualY = 0;

  // Touch keymapper state
  const wasdDown = new Set<string>();
  let joystickActive = false;
  let lookActive = false;
  let lookCurX = 0;
  let lookCurY = 0;
  let lookIdleTimer: number | null = null;
  const activeButtons = new Map<string, { pointerId: number; x: number; y: number }>();

  const emitMouse = (buttons: number, dx: number, dy: number, wheel = 0, hwheel = 0) => {
    if (sendBinary) {
      sendBinary(packUhidMouse(buttons, dx, dy, wheel, hwheel));
    } else {
      send({ type: 'uhid_mouse', buttons, dx, dy, wheel, hwheel });
    }
  };

  const emitKeyboard = (mods: number, keys: number[]) => {
    if (sendBinary) {
      sendBinary(packUhidKeyboard(mods, keys));
    } else {
      send({ type: 'uhid_keyboard', mods, keys });
    }
  };

  const sendTouch = (
    action: number,
    pointerId: number,
    x: number,
    y: number,
    pressure: number,
  ) => {
    const { width: screenW, height: screenH } = getResolution();
    if (screenW <= 0 || screenH <= 0) return;
    const cx = Math.max(0, Math.min(screenW - 1, Math.round(x)));
    const cy = Math.max(0, Math.min(screenH - 1, Math.round(y)));
    if (sendBinary) {
      sendBinary(packTouchEvent(action, pointerId, cx, cy, screenW, screenH, pressure, 0, 0));
    } else {
      send({
        type: 'touch',
        action,
        pointerId: String(pointerId),
        x: cx,
        y: cy,
        screenW,
        screenH,
        pressure,
        actionButton: 0,
        buttons: 0,
      });
    }
  };

  const ensureUhid = (enable: boolean) => {
    if (enable && !uhidInitialized) {
      send({ type: 'uhid_init' });
      uhidInitialized = true;
    } else if (!enable && uhidInitialized) {
      if (hidKb.reset()) {
        emitKeyboard(0, [0, 0, 0, 0, 0, 0]);
      }
      if (hidMouseButtons !== 0) {
        hidMouseButtons = 0;
        emitMouse(0, 0, 0, 0, 0);
      }
      send({ type: 'uhid_destroy' });
      uhidInitialized = false;
    }
  };

  const releaseLook = () => {
    if (lookIdleTimer !== null) {
      clearTimeout(lookIdleTimer);
      lookIdleTimer = null;
    }
    if (lookActive) {
      sendTouch(AMOTION_ACTION.UP, LOOK_POINTER_ID, lookCurX, lookCurY, 0);
      lookActive = false;
    }
  };

  const releaseAll = () => {
    residualX = residualY = 0;
    if (hidKb.reset() && uhidInitialized) {
      emitKeyboard(0, [0, 0, 0, 0, 0, 0]);
    }
    if (hidMouseButtons !== 0 && uhidInitialized) {
      hidMouseButtons = 0;
      emitMouse(0, 0, 0, 0, 0);
    }
    if (joystickActive) {
      const { width, height } = getResolution();
      const j = opts.getProfile().joystick;
      sendTouch(AMOTION_ACTION.UP, JOYSTICK_POINTER_ID, j.x * width, j.y * height, 0);
      joystickActive = false;
    }
    wasdDown.clear();
    releaseLook();
    for (const [, btn] of activeButtons) {
      sendTouch(AMOTION_ACTION.UP, btn.pointerId, btn.x, btn.y, 0);
    }
    activeButtons.clear();
  };

  const updateJoystick = () => {
    const { width, height } = getResolution();
    if (width <= 0 || height <= 0) return;
    const j = opts.getProfile().joystick;
    const cx = j.x * width;
    const cy = j.y * height;
    const r = j.radius * Math.min(width, height);

    let dx = 0;
    let dy = 0;
    if (wasdDown.has('KeyA') || wasdDown.has('ArrowLeft')) dx -= 1;
    if (wasdDown.has('KeyD') || wasdDown.has('ArrowRight')) dx += 1;
    if (wasdDown.has('KeyW') || wasdDown.has('ArrowUp')) dy -= 1;
    if (wasdDown.has('KeyS') || wasdDown.has('ArrowDown')) dy += 1;

    if (dx === 0 && dy === 0) {
      if (joystickActive) {
        sendTouch(AMOTION_ACTION.UP, JOYSTICK_POINTER_ID, cx, cy, 0);
        joystickActive = false;
      }
      return;
    }

    const len = Math.hypot(dx, dy);
    const tx = cx + (dx / len) * r;
    const ty = cy + (dy / len) * r;

    if (!joystickActive) {
      joystickActive = true;
      sendTouch(AMOTION_ACTION.DOWN, JOYSTICK_POINTER_ID, cx, cy, 1);
    }
    sendTouch(AMOTION_ACTION.MOVE, JOYSTICK_POINTER_ID, tx, ty, 1);
  };

  const isLocked = () => document.pointerLockElement === canvas;

  const togglePointerLock = () => {
    if (opts.isEditorOpen()) return;
    if (isLocked()) {
      document.exitPointerLock?.();
    } else {
      try {
        void canvas.requestPointerLock?.()?.catch(() => opts.onPointerLockChange(false));
      } catch {
        // ignore if WebView rejects lock request
      }
    }
  };

  const handleKeymapButton = (code: string, isDown: boolean): boolean => {
    const profile = opts.getProfile();
    const idx = profile.buttons.findIndex((b) => b.code === code);
    if (idx === -1) return false;
    const btn = profile.buttons[idx];
    const { width, height } = getResolution();
    if (width <= 0 || height <= 0) return true;

    const pointerId = BASE_BTN_POINTER_ID + idx;
    const x = btn.x * width;
    const y = btn.y * height;

    if (isDown) {
      if (!activeButtons.has(code)) {
        activeButtons.set(code, { pointerId, x, y });
        sendTouch(AMOTION_ACTION.DOWN, pointerId, x, y, 1);
      }
    } else {
      const existing = activeButtons.get(code);
      if (existing) {
        sendTouch(AMOTION_ACTION.UP, existing.pointerId, existing.x, existing.y, 0);
        activeButtons.delete(code);
      }
    }
    return true;
  };

  const isWasdKey = (code: string) =>
    code === 'KeyW' ||
    code === 'KeyA' ||
    code === 'KeyS' ||
    code === 'KeyD' ||
    code === 'ArrowUp' ||
    code === 'ArrowDown' ||
    code === 'ArrowLeft' ||
    code === 'ArrowRight';

  // ---------- Event Handlers ----------

  const onPointerLockChange = () => {
    const locked = isLocked();
    opts.onPointerLockChange(locked);
    if (!locked) {
      releaseAll();
    }
  };

  const onMouseDown = (e: MouseEvent) => {
    if (opts.isEditorOpen()) return;
    e.preventDefault();
    canvas.focus();

    // First click while unlocked acquires Pointer Lock cleanly for FPS games
    if (!isLocked()) {
      togglePointerLock();
      return;
    }

    if (currentMode === 'uhid') {
      ensureUhid(true);
      hidMouseButtons |= hidButtonBit(e.button);
      emitMouse(hidMouseButtons, 0, 0, 0, 0);
    } else {
      const mc = mouseCodeFromButton(e.button);
      if (mc) handleKeymapButton(mc, true);
    }
  };

  const onMouseUp = (e: MouseEvent) => {
    if (opts.isEditorOpen()) return;
    if (currentMode === 'uhid') {
      if (!(hidMouseButtons & hidButtonBit(e.button))) return;
      hidMouseButtons &= ~hidButtonBit(e.button);
      if (uhidInitialized) {
        emitMouse(hidMouseButtons, 0, 0, 0, 0);
      }
    } else {
      const mc = mouseCodeFromButton(e.button);
      if (mc) handleKeymapButton(mc, false);
    }
  };

  const onMouseMove = (e: MouseEvent) => {
    if (opts.isEditorOpen() || !isLocked()) return;
    const sens = opts.getSensitivity();

    if (currentMode === 'uhid') {
      ensureUhid(true);
      residualX += e.movementX * sens;
      residualY += e.movementY * sens;
      const dx = Math.round(residualX);
      const dy = Math.round(residualY);
      residualX -= dx;
      residualY -= dy;
      if (dx === 0 && dy === 0) return;
      emitMouse(hidMouseButtons, dx, dy, 0, 0);
      return;
    }

    // Touch Keymapper 360° camera look with automatic re-anchoring
    const lookZone = opts.getProfile().lookZone;
    if (!lookZone) return;
    const { width, height } = getResolution();
    if (width <= 0 || height <= 0) return;

    const anchorX = lookZone.x * width;
    const anchorY = lookZone.y * height;
    const maxRadius = Math.max(80, lookZone.radius * Math.min(width, height));

    const moveX = e.movementX * sens * 1.4;
    const moveY = e.movementY * sens * 1.4;
    if (moveX === 0 && moveY === 0) return;

    if (!lookActive) {
      lookActive = true;
      lookCurX = anchorX;
      lookCurY = anchorY;
      sendTouch(AMOTION_ACTION.DOWN, LOOK_POINTER_ID, lookCurX, lookCurY, 1);
    }

    let nextX = lookCurX + moveX;
    let nextY = lookCurY + moveY;

    const dist = Math.hypot(nextX - anchorX, nextY - anchorY);
    const outOfBounds = nextX < 24 || nextX > width - 24 || nextY < 24 || nextY > height - 24;

    if (dist > maxRadius || outOfBounds) {
      // Lift and re-anchor at look-zone center for continuous 360° turning
      sendTouch(AMOTION_ACTION.UP, LOOK_POINTER_ID, lookCurX, lookCurY, 0);
      lookCurX = anchorX;
      lookCurY = anchorY;
      sendTouch(AMOTION_ACTION.DOWN, LOOK_POINTER_ID, lookCurX, lookCurY, 1);
      nextX = anchorX + Math.max(-maxRadius * 0.4, Math.min(maxRadius * 0.4, moveX));
      nextY = anchorY + Math.max(-maxRadius * 0.4, Math.min(maxRadius * 0.4, moveY));
    }

    lookCurX = nextX;
    lookCurY = nextY;
    sendTouch(AMOTION_ACTION.MOVE, LOOK_POINTER_ID, lookCurX, lookCurY, 1);

    if (lookIdleTimer !== null) clearTimeout(lookIdleTimer);
    lookIdleTimer = window.setTimeout(releaseLook, 120);
  };

  const onWheel = (e: WheelEvent) => {
    if (opts.isEditorOpen() || currentMode !== 'uhid' || !isLocked()) return;
    e.preventDefault();
    ensureUhid(true);
    const wheel = e.deltaY === 0 ? 0 : e.deltaY > 0 ? -1 : 1;
    const hwheel = e.deltaX === 0 ? 0 : e.deltaX > 0 ? 1 : -1;
    emitMouse(hidMouseButtons, 0, 0, wheel, hwheel);
  };

  const onContextMenu = (e: MouseEvent) => e.preventDefault();

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.repeat && ['F8', 'F9', 'F11', 'AltLeft', 'AltRight'].includes(e.code)) {
      e.preventDefault();
      return;
    }
    // Editor toggle shortcut: F9
    if (e.code === 'F9' && currentMode === 'keymap') {
      e.preventDefault();
      if (isLocked()) document.exitPointerLock?.();
      releaseAll();
      opts.onToggleEditor();
      return;
    }

    // Fullscreen toggle: F11
    if (e.code === 'F11') {
      e.preventDefault();
      opts.onToggleFullscreen();
      return;
    }

    if (opts.isEditorOpen()) return;

    // Pointer Lock toggle: F8 or bare Alt key
    if (e.code === 'F8' || ((e.code === 'AltLeft' || e.code === 'AltRight') && !e.repeat)) {
      e.preventDefault();
      togglePointerLock();
      return;
    }

    if (e.repeat) return;

    if (currentMode === 'uhid') {
      e.preventDefault();
      ensureUhid(true);
      if (hidKb.keyDown(e.code)) {
        const rep = hidKb.report();
        emitKeyboard(rep.mods, rep.keys);
      }
      return;
    }

    // Touch Keymapper mode
    if (isWasdKey(e.code)) {
      e.preventDefault();
      wasdDown.add(e.code);
      updateJoystick();
      return;
    }
    if (handleKeymapButton(e.code, true)) {
      e.preventDefault();
    }
  };

  const onKeyUp = (e: KeyboardEvent) => {
    if (opts.isEditorOpen()) return;
    if (e.code === 'F8' || (e.code === 'F9' && currentMode === 'keymap') || e.code === 'F11') return;

    if (currentMode === 'uhid') {
      e.preventDefault();
      if (uhidInitialized && hidKb.keyUp(e.code)) {
        const rep = hidKb.report();
        emitKeyboard(rep.mods, rep.keys);
      }
      return;
    }

    if (isWasdKey(e.code)) {
      e.preventDefault();
      wasdDown.delete(e.code);
      updateJoystick();
      return;
    }
    if (handleKeymapButton(e.code, false)) {
      e.preventDefault();
    }
  };

  const onBlur = () => {
    releaseAll();
  };

  // Initialize UHID if starting in uhid mode
  if (currentMode === 'uhid') {
    ensureUhid(true);
  }

  document.addEventListener('pointerlockchange', onPointerLockChange);
  canvas.addEventListener('mousedown', onMouseDown);
  window.addEventListener('mouseup', onMouseUp);
  window.addEventListener('mousemove', onMouseMove);
  canvas.addEventListener('wheel', onWheel, { passive: false });
  canvas.addEventListener('contextmenu', onContextMenu);
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);
  window.addEventListener('blur', onBlur);

  return {
    switchMode(next: GameInputMode) {
      if (next === currentMode) return;
      releaseAll();
      currentMode = next;
      ensureUhid(next === 'uhid');
    },
    togglePointerLock,
    releaseAll,
    detach() {
      releaseAll();
      ensureUhid(false);
      if (isLocked()) {
        document.exitPointerLock?.();
      }
      document.removeEventListener('pointerlockchange', onPointerLockChange);
      canvas.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('mouseup', onMouseUp);
      window.removeEventListener('mousemove', onMouseMove);
      canvas.removeEventListener('wheel', onWheel);
      canvas.removeEventListener('contextmenu', onContextMenu);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    },
  };
}
