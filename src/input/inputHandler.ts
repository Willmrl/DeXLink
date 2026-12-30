import {
  AKEY_ACTION,
  AMOTION_ACTION,
  AMOTION_BUTTON,
  CODE_TO_ANDROID_KEY,
  computeMetaState,
} from './keymap';

export type ControlSender = (payload: Record<string, unknown>) => void;

const POINTER_ID_MOUSE = '-1';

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
  if (relX < 0 || relX > 1 || relY < 0 || relY > 1) {
    return {
      x: Math.max(0, Math.min(screenW - 1, Math.round(relX * screenW))),
      y: Math.max(0, Math.min(screenH - 1, Math.round(relY * screenH))),
    };
  }
  return {
    x: Math.round(relX * screenW),
    y: Math.round(relY * screenH),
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
): () => void {
  let isPressed = false;
  let lastMoveTs = 0;

  const onMouseDown = (e: MouseEvent) => {
    if (isInputBlocked()) return;
    e.preventDefault();
    canvas.focus();
    const { width: screenW, height: screenH } = getResolution();
    const coords = mapMouseCoords(e, canvas, screenW, screenH);
    if (!coords) return;
    isPressed = true;
    send({
      type: 'touch',
      action: AMOTION_ACTION.DOWN,
      pointerId: POINTER_ID_MOUSE,
      x: coords.x,
      y: coords.y,
      screenW,
      screenH,
      pressure: 1,
      actionButton: mouseActionButton(e.button),
      buttons: mouseButtonMask(e.buttons),
    });
  };

  const onMouseUp = (e: MouseEvent) => {
    if (isInputBlocked()) return;
    e.preventDefault();
    const { width: screenW, height: screenH } = getResolution();
    const coords = mapMouseCoords(e, canvas, screenW, screenH);
    if (!coords) return;
    isPressed = e.buttons !== 0;
    send({
      type: 'touch',
      action: AMOTION_ACTION.UP,
      pointerId: POINTER_ID_MOUSE,
      x: coords.x,
      y: coords.y,
      screenW,
      screenH,
      pressure: 0,
      actionButton: mouseActionButton(e.button),
      buttons: mouseButtonMask(e.buttons),
    });
  };

  const onMouseMove = (e: MouseEvent) => {
    if (isInputBlocked()) return;
    const now = performance.now();
    if (now - lastMoveTs < 8) return; // cap at ~125Hz for smooth USB throughput
    lastMoveTs = now;
    const { width: screenW, height: screenH } = getResolution();
    const coords = mapMouseCoords(e, canvas, screenW, screenH);
    if (!coords) return;
    send({
      type: 'touch',
      action: isPressed || e.buttons !== 0 ? AMOTION_ACTION.MOVE : AMOTION_ACTION.HOVER_MOVE,
      pointerId: POINTER_ID_MOUSE,
      x: coords.x,
      y: coords.y,
      screenW,
      screenH,
      pressure: isPressed || e.buttons !== 0 ? 1 : 0,
      actionButton: 0,
      buttons: mouseButtonMask(e.buttons),
    });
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
      onToggleFullscreen();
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
    if (isInputBlocked()) return;
    if (e.code === 'F11') return;
    const hasShortcutMod = e.ctrlKey || e.altKey || e.metaKey;
    if (!hasShortcutMod && e.key.length === 1 && e.code !== 'Space') {
      return;
    }
    const keycode = CODE_TO_ANDROID_KEY[e.code];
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

  canvas.addEventListener('mousedown', onMouseDown);
  window.addEventListener('mouseup', onMouseUp);
  canvas.addEventListener('mousemove', onMouseMove);
  canvas.addEventListener('wheel', onWheel, { passive: false });
  canvas.addEventListener('contextmenu', onContextMenu);
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);

  return () => {
    canvas.removeEventListener('mousedown', onMouseDown);
    window.removeEventListener('mouseup', onMouseUp);
    canvas.removeEventListener('mousemove', onMouseMove);
    canvas.removeEventListener('wheel', onWheel);
    canvas.removeEventListener('contextmenu', onContextMenu);
    window.removeEventListener('keydown', onKeyDown);
    window.removeEventListener('keyup', onKeyUp);
  };
}
