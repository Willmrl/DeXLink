// Zero-allocation reusable binary control packet encoders matching `src-tauri/src/stream_ws.rs`.

const BIN_CTRL_UHID_MOUSE = 0x10;
const BIN_CTRL_UHID_KEY = 0x11;
const BIN_CTRL_TOUCH = 0x12;

const mouseBuf = new Uint8Array(8);
const mouseView = new DataView(mouseBuf.buffer);

const keyBuf = new Uint8Array(8);

const touchBuf = new Uint8Array(19);
const touchView = new DataView(touchBuf.buffer);

export type BinaryControlSender = (data: Uint8Array) => void;

/**
 * 8-byte binary UHID mouse report:
 * [0x10][buttons:u8][dx:i16BE][dy:i16BE][wheel:i8][hwheel:i8]
 */
export function packUhidMouse(
  buttons: number,
  dx: number,
  dy: number,
  wheel = 0,
  hwheel = 0,
): Uint8Array {
  mouseBuf[0] = BIN_CTRL_UHID_MOUSE;
  mouseBuf[1] = buttons & 0x1f;
  mouseView.setInt16(2, Math.max(-32768, Math.min(32767, dx | 0)), false);
  mouseView.setInt16(4, Math.max(-32768, Math.min(32767, dy | 0)), false);
  mouseView.setInt8(6, Math.max(-127, Math.min(127, wheel | 0)));
  mouseView.setInt8(7, Math.max(-127, Math.min(127, hwheel | 0)));
  return mouseBuf;
}

/**
 * 8-byte binary UHID keyboard report:
 * [0x11][mods:u8][k0..k5:u8*6]
 */
export function packUhidKeyboard(mods: number, keys: number[]): Uint8Array {
  keyBuf[0] = BIN_CTRL_UHID_KEY;
  keyBuf[1] = mods & 0xff;
  keyBuf[2] = keys[0] ?? 0;
  keyBuf[3] = keys[1] ?? 0;
  keyBuf[4] = keys[2] ?? 0;
  keyBuf[5] = keys[3] ?? 0;
  keyBuf[6] = keys[4] ?? 0;
  keyBuf[7] = keys[5] ?? 0;
  return keyBuf;
}

/**
 * 19-byte binary touch event:
 * [0x12][action:u8][ptr:i32BE][x:u16BE][y:u16BE][sw:u16BE][sh:u16BE][p:u8][ab:u16BE][b:u16BE]
 */
export function packTouchEvent(
  action: number,
  pointerId: number,
  x: number,
  y: number,
  screenW: number,
  screenH: number,
  pressure: number,
  actionButton: number,
  buttons: number,
): Uint8Array {
  touchBuf[0] = BIN_CTRL_TOUCH;
  touchBuf[1] = action & 0xff;
  touchView.setInt32(2, pointerId | 0, false);
  touchView.setUint16(6, Math.max(0, Math.min(0xffff, Math.round(x))), false);
  touchView.setUint16(8, Math.max(0, Math.min(0xffff, Math.round(y))), false);
  touchView.setUint16(10, Math.max(1, Math.min(0xffff, Math.round(screenW))), false);
  touchView.setUint16(12, Math.max(1, Math.min(0xffff, Math.round(screenH))), false);
  touchBuf[14] = Math.max(0, Math.min(255, Math.round(pressure * 255)));
  touchView.setUint16(15, actionButton & 0xffff, false);
  touchView.setUint16(17, buttons & 0xffff, false);
  return touchBuf;
}
