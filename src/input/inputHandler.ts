import { packTouchEvent, type BinaryControlSender } from './binaryControl';
import {
  AKEY_ACTION,
  AMOTION_ACTION,
  AMOTION_BUTTON,
  CODE_TO_ANDROID_KEY,
  computeMetaState,
} from './keymap';

export type ControlSender = (payload: Record<string, unknown>) => void;

const POINTER_ID_MOUSE = -1;

function mouseButtonMask(buttons: number): number {
  let mask = 0;
  if (buttons & 1) mask |= AMOTION_BUTTON.PRIMARY;
  if (buttons & 2) mask |= AMOTION_BUTTON.SECONDARY;
  if (buttons & 4) mask |= AMOTION_BUTTON.TERTIARY;
  if (buttons & 8) mask |= AMOTION_BUTTON.BACK;
  if (buttons & 16) mask |= AMOTION_BUTTON.FORWARD;
  return mask;
}

function mouseActionButton(button: number): number {
  switch (button) {
    case 0: return AMOTION_BUTTON.PRIMARY;
    case 1: return AMOTION_BUTTON.TERTIARY;
    case 2: return AMOTION_BUTTON.SECONDARY;
    case 3: return AMOTION_BUTTON.BACK;
    case 4: return AMOTION_BUTTON.FORWARD;
    default: return 0;
  }
}

/**
 * Computes the rendered image rectangle inside a canvas styled with `object-fit: contain`.
 */
function getContentRect(canvas: HTMLCanvasElement, screenW: number, screenH: number) {
  const rect = canvas.getBoundingClientRect();
  if (screenW <= 0 || screenH <= 0 || rect.width <= 0 || rect.height <= 0) {
    return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
  }
  const canvasRatio = rect.width / rect.height;
  const videoRatio = screenW / screenH;
  if (canvasRatio > videoRatio) {
    const height = rect.height;
    const width = height * videoRatio;
    const left = rect.left + (rect.width - width) / 2;
    return { left, top: rect.top, width, height };
  } else {
    const width = rect.width;
    const height = width / videoRatio;
    const top = rect.top + (rect.height - height) / 2;
    return { left: rect.left, top, width, height };
  }
}

function mapMouseCoords(
  e: MouseEvent | WheelEvent,
  canvas: HTMLCanvasElement,
  screenW: number,
  screenH: number,
): { x: number; y: number } | null {
  if (screenW <= 0 || screenH <= 0) return null;
  const cr = getContentRect(canvas, screenW, screenH);
  if (cr.width <= 0 || cr.height <= 0) return null;
  const relX = (e.clientX - cr.left) / cr.width;
  const relY = (e.clientY - cr.top) / cr.height;
  return {
    x: Math.max(0, Math.min(screenW - 1, Math.round(relX * screenW))),
    y: Math.max(0, Math.min(screenH - 1, Math.round(relY * screenH))),
  };
}

/**
 * Attaches low-latency mouse, wheel, and Turkish-friendly keyboard forwarding to a canvas.
 */
export function attachInputHandlers(
  canvas: HTMLCanvasElement,
  getResolution: () => { width: number; height: number },
  send: ControlSender,
  isInputBlocked: () => boolean,
  onToggleFullscreen: () => void,
  sendBinary?: BinaryControlSender,
): () => void {
  const pressedKeys = new Map<string, number>();
  let pressedButtons = 0;
  let lastX = 0;
  let lastY = 0;
  let lastMoveTs = 0;

  const emitTouch = (
    action: number,
    x: number,
    y: number,
    screenW: number,
    screenH: number,
    pressure: number,
    actionButton: number,
    buttons: number,
  ) => {
    lastX = x;
    lastY = y;
    if (sendBinary) {
      sendBinary(
        packTouchEvent(action, POINTER_ID_MOUSE, x, y, screenW, screenH, pressure, actionButton, buttons),
      );
    } else {
      send({
        type: 'touch',
        action,
        pointerId: String(POINTER_ID_MOUSE),
        x,
        y,
        screenW,
        screenH,
        pressure,
        actionButton,
        buttons,
      });
    }
  };

  const onMouseDown = (e: MouseEvent) => {
    if (isInputBlocked()) return;
    e.preventDefault();
    canvas.focus();
    const { width: screenW, height: screenH } = getResolution();
    const coords = mapMouseCoords(e, canvas, screenW, screenH);
    if (!coords) return;
    pressedButtons |= mouseActionButton(e.button);
    emitTouch(
      AMOTION_ACTION.DOWN,
      coords.x,
      coords.y,
      screenW,
      screenH,
      1,
      mouseActionButton(e.button),
      pressedButtons,
    );
  };

  const onMouseUp = (e: MouseEvent) => {
    const button = mouseActionButton(e.button);
    if (!(pressedButtons & button)) return;
    e.preventDefault();
    const { width: screenW, height: screenH } = getResolution();
    const coords = mapMouseCoords(e, canvas, screenW, screenH);
    if (!coords) return;
    pressedButtons &= ~button;
    emitTouch(
      AMOTION_ACTION.UP,
      coords.x,
      coords.y,
      screenW,
      screenH,
      0,
      mouseActionButton(e.button),
      pressedButtons,
    );
  };

  const onMouseMove = (e: MouseEvent) => {
    if (isInputBlocked()) return;
    const now = performance.now();
    if (now - lastMoveTs < 8) return; // cap at ~125Hz for smooth USB throughput
    lastMoveTs = now;
    const { width: screenW, height: screenH } = getResolution();
    const coords = mapMouseCoords(e, canvas, screenW, screenH);
    if (!coords) return;
    emitTouch(
      pressedButtons ? AMOTION_ACTION.MOVE : AMOTION_ACTION.HOVER_MOVE,
      coords.x,
      coords.y,
      screenW,
      screenH,
      pressedButtons ? 1 : 0,
      0,
      pressedButtons,
    );
  };

  const onWheel = (e: WheelEvent) => {
    if (isInputBlocked()) return;
    e.preventDefault();
    const { width: screenW, height: screenH } = getResolution();
    const coords = mapMouseCoords(e, canvas, screenW, screenH);
    if (!coords) return;
    const unit = e.deltaMode === 1 ? 1 : 1 / 40;
    const hScroll = Math.max(-16, Math.min(16, -e.deltaX * unit));
    const vScroll = Math.max(-16, Math.min(16, -e.deltaY * unit));
    send({
      type: 'scroll',
      x: coords.x,
      y: coords.y,
      screenW,
      screenH,
      hScroll,
      vScroll,
      buttons: mouseButtonMask(e.buttons),
    });
  };

  const onContextMenu = (e: MouseEvent) => e.preventDefault();

  const onKeyDown = (e: KeyboardEvent) => {
    if (isInputBlocked()) return;

    // F11 toggles desktop fullscreen cleanly
    if (e.code === 'F11') {
      e.preventDefault();
      if (!e.repeat) onToggleFullscreen();
      return;
    }

    // Ignore pure modifier keys when no non-modifier combo is needed
    if (e.key === 'Dead' || e.isComposing) return;

    // For normal printable characters (including Turkish ğ, ü, ş, ı, İ, ö, ç)
    // without Ctrl/Alt/Meta, send direct UTF-8 text injection so layout always matches!
    const hasShortcutMod = e.ctrlKey || e.altKey || e.metaKey;
    if (!hasShortcutMod && e.key.length === 1 && e.code !== 'Space') {
      e.preventDefault();
      send({ type: 'text', text: e.key });
      return;
    }

    const keycode = CODE_TO_ANDROID_KEY[e.code];
    if (keycode !== undefined) {
      e.preventDefault();
      pressedKeys.set(e.code, keycode);
      send({
        type: 'key',
        action: AKEY_ACTION.DOWN,
        keycode,
        repeat: e.repeat ? 1 : 0,
        metaState: computeMetaState(e),
      });
    }
  };

  const onKeyUp = (e: KeyboardEvent) => {
    const keycode = pressedKeys.get(e.code);
    pressedKeys.delete(e.code);
    if (keycode !== undefined) {
      e.preventDefault();
      send({
        type: 'key',
        action: AKEY_ACTION.UP,
        keycode,
        repeat: 0,
        metaState: computeMetaState(e),
      });
    }
  };

  const releaseAll = () => {
    for (const keycode of pressedKeys.values()) {
      send({ type: 'key', action: AKEY_ACTION.UP, keycode, repeat: 0, metaState: 0 });
    }
    pressedKeys.clear();
    const { width, height } = getResolution();
    while (pressedButtons) {
      const button = pressedButtons & -pressedButtons;
      pressedButtons &= ~button;
      emitTouch(AMOTION_ACTION.UP, lastX, lastY, width, height, 0, button, pressedButtons);
    }
  };

  window.addEventListener('blur', releaseAll);
  canvas.addEventListener('mousedown', onMouseDown);
  window.addEventListener('mouseup', onMouseUp);
  canvas.addEventListener('mousemove', onMouseMove);
  canvas.addEventListener('wheel', onWheel, { passive: false });
  canvas.addEventListener('contextmenu', onContextMenu);
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);

  return () => {
    releaseAll();
    window.removeEventListener('blur', releaseAll);
    canvas.removeEventListener('mousedown', onMouseDown);
    window.removeEventListener('mouseup', onMouseUp);
    canvas.removeEventListener('mousemove', onMouseMove);
    canvas.removeEventListener('wheel', onWheel);
    canvas.removeEventListener('contextmenu', onContextMenu);
    window.removeEventListener('keydown', onKeyDown);
    window.removeEventListener('keyup', onKeyUp);
  };
}
