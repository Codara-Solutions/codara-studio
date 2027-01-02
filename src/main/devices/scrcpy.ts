import type { DeviceFrame, DeviceKey, TouchPhase } from "@shared/devices";

// The wire format of scrcpy-server (Apache-2.0), which Codara runs on an
// Android device for its picture and input. It changes between versions, so
// the version, its checksum and this file move together.

export const SCRCPY_VERSION = "5.2";
export const SCRCPY_URL = `https://github.com/Genymobile/scrcpy/releases/download/v${SCRCPY_VERSION}/scrcpy-server-v${SCRCPY_VERSION}`;
export const SCRCPY_SHA256 = "24c077cb675b72adfa759e9d46a561585201a999fba172e196de85c71aae7e56";

export const KEY_HOME = 3;
export const KEYS: Record<DeviceKey, number> = { enter: 66, backspace: 67, up: 19, down: 20, left: 21, right: 22 };
const ACTION = { down: 0, up: 1, move: 2 } as const;
const FINGER = -2n;

/** Press and release. */
export function keyMessage(code: number): Buffer {
  const message = Buffer.alloc(28);
  for (const [offset, action] of [[0, 0], [14, 1]]) {
    message.writeUInt8(action, offset + 1);
    message.writeInt32BE(code, offset + 2);
  }
  return message;
}

export function touchMessage(phase: TouchPhase, x: number, y: number, width: number, height: number): Buffer {
  const message = Buffer.alloc(32);
  message.writeUInt8(2, 0);
  message.writeUInt8(ACTION[phase], 1);
  message.writeBigInt64BE(FINGER, 2);
  message.writeInt32BE(Math.min(width - 1, Math.round(x * width)), 10);
  message.writeInt32BE(Math.min(height - 1, Math.round(y * height)), 14);
  message.writeUInt16BE(width, 18);
  message.writeUInt16BE(height, 20);
  message.writeUInt16BE(phase === "up" ? 0 : 0xffff, 22);
  return message;
}

/** Types it on the device's own key map, which has plain ASCII only. Null when the text needs a paste. */
export function keysMessage(text: string): Buffer | null {
  if (!/^[ -~]{1,300}$/.test(text)) return null;
  const message = Buffer.alloc(5 + text.length);
  message.writeUInt8(1, 0);
  message.writeUInt32BE(text.length, 1);
  message.write(text, 5, "latin1");
  return message;
}

/** Sets the clipboard and presses paste; the device answers once it did. */
export function pasteMessage(text: string): Buffer {
  const bytes = Buffer.from(text, "utf8");
  const head = Buffer.alloc(14);
  head.writeUInt8(9, 0);
  head.writeBigInt64BE(1n, 1);
  head.writeUInt8(1, 9);
  head.writeUInt32BE(bytes.length, 10);
  return Buffer.concat([head, bytes]);
}

/** Splits a byte stream into messages: `next` returns how many bytes it took, 0 to wait for more. */
export function messageReader(next: (buffered: Buffer) => number): (chunk: Buffer) => void {
  let buffered: Buffer = Buffer.alloc(0);
  return (chunk) => {
    buffered = buffered.length ? Buffer.concat([buffered, chunk]) : chunk;
    for (let taken = next(buffered); taken > 0; taken = next(buffered)) buffered = buffered.subarray(taken);
  };
}

/** Reads the video socket: a codec id, then session packets (a new size) and frames. */
export function videoReader(onFrame: (frame: DeviceFrame) => void): (chunk: Buffer) => void {
  let started = false;
  let parameters: Buffer = Buffer.alloc(0);
  return messageReader((buffered) => {
    if (!started) {
      if (buffered.length < 4) return 0;
      started = true;
      return 4;
    }
    if (buffered.length < 12) return 0;
    const flags = buffered[0];
    if (flags & 0x80) return 12;
    const end = 12 + buffered.readUInt32BE(8);
    if (buffered.length < end) return 0;
    const data = buffered.subarray(12, end);
    if (flags & 0x40) parameters = Buffer.from(data);
    else {
      const key = (flags & 0x20) !== 0;
      onFrame({ data: key ? Buffer.concat([parameters, data]) : Buffer.from(data), key });
    }
    return end;
  });
}
