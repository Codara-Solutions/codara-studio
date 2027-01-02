import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomInt } from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Device, DeviceElement, DeviceSession } from "@shared/devices";
import { codaraHome } from "../codara-home";
import { sanitizeAppImageChildEnv } from "../env-sanitize";
import {
  KEY_HOME, KEYS, keyMessage, keysMessage, messageReader, pasteMessage,
  SCRCPY_SHA256, SCRCPY_URL, SCRCPY_VERSION, touchMessage, videoReader,
} from "./scrcpy";
import { DeviceError, inTurn, type DeviceBackend } from "./service";

// Android emulators on this computer. The emulator and adb come from the
// user's Android SDK; scrcpy-server, run on the device, gives the picture and
// takes input. Its sockets are reached through the adb server's own protocol,
// so nothing new listens on this computer.

const BOOT_MS = 180_000;
const SERVER_START_MS = 15_000;
const PASTE_MS = 250;
const ADB_ANSWER_MS = 5_000;
const AVD_NAME = "getprop ro.boot.qemu.avd_name; getprop ro.kernel.qemu.avd_name";
const ON_DEVICE = `/data/local/tmp/codara-scrcpy-${SCRCPY_VERSION}.jar`;
// The emulator ends with Codara, however Codara ends: a crash closes the pipe too.
const TIED_TO_STDIN = 'exec 3<&0; "$@" </dev/null 3<&- & p=$!; { cat <&3 >/dev/null; kill $p; } 2>/dev/null & wait $p';
// The adb server outlives Codara. Started from here it would keep every file
// Codara has open, its agent port and terminals among them.
export const WITHOUT_OPEN_FILES = 'for f in /dev/fd/*; do n=${f##*/}; [ "$n" -gt 2 ] && eval "exec $n>&-"; done 2>/dev/null; exec "$@"';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function findSdk(): string | null {
  const home = homedir();
  const places = [
    process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT,
    join(home, "Android", "Sdk"), join(home, "Library", "Android", "sdk"),
  ];
  return places.find((place) => place && existsSync(join(place, "platform-tools", "adb"))) || null;
}

function run(file: string, args: string[], timeout = 15_000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { encoding: "buffer", timeout, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new DeviceError(stderr.toString().trim().slice(0, 400) || error.message));
      else resolve(stdout);
    });
  });
}

/**
 * A socket to a service of the device ("localabstract:name"), through the adb
 * server, past a greeting of so many bytes. One that stays silent is dropped.
 */
export async function adbSocket(
  serial: string, service: string,
  { greeting = 0, port = Number(process.env.ANDROID_ADB_SERVER_PORT) || 5037, timeout = ADB_ANSWER_MS } = {},
): Promise<Socket> {
  const socket = connect(port, "127.0.0.1");
  socket.on("error", () => undefined);
  const timer = setTimeout(() => socket.destroy(new DeviceError("adb does not answer.")), timeout);
  const read = async (size: number): Promise<Buffer> => {
    for (;;) {
      const bytes = socket.read(size) as Buffer | null;
      if (bytes) return bytes;
      if (socket.destroyed || socket.readableEnded) throw socket.errored ?? new Error("adb closed the connection");
      await new Promise<void>((resolve) => {
        const done = (): void => {
          for (const event of ["readable", "end", "close"]) socket.off(event, done);
          resolve();
        };
        for (const event of ["readable", "end", "close"]) socket.on(event, done);
      });
    }
  };
  try {
    for (const request of [`host:transport:${serial}`, service]) {
      socket.write(Buffer.byteLength(request).toString(16).padStart(4, "0") + request);
      if ((await read(4)).toString() !== "OKAY") throw new Error(`adb refused ${request}`);
    }
    if (greeting) await read(greeting);
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

let fetching: Promise<string> | null = null;

/** Devices opened together share one download. */
function scrcpyServer(): Promise<string> {
  return (fetching ??= fetchScrcpyServer().finally(() => { fetching = null; }));
}

async function fetchScrcpyServer(): Promise<string> {
  const file = join(codaraHome(), "device-tools", `scrcpy-server-v${SCRCPY_VERSION}`);
  const matches = (data: Buffer): boolean => createHash("sha256").update(data).digest("hex") === SCRCPY_SHA256;
  const saved = await fs.readFile(file).catch(() => null);
  if (saved && matches(saved)) return file;
  const response = await fetch(SCRCPY_URL, { signal: AbortSignal.timeout(60_000) });
  const data = Buffer.from(await response.arrayBuffer());
  if (!response.ok || !matches(data)) throw new DeviceError("scrcpy-server could not be downloaded, or is not the expected file.");
  await fs.mkdir(join(codaraHome(), "device-tools"), { recursive: true });
  const part = `${file}.${process.pid}`;
  await fs.writeFile(part, data);
  await fs.rename(part, file);
  return file;
}

/** Ports of emulators still booting, which may not have taken theirs yet. */
const reserved = new Set<number>();

async function reserveEmulatorPort(): Promise<number> {
  const free = (port: number): Promise<boolean> => new Promise((resolve) => {
    const server = createServer().once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
  for (let port = 5554; port <= 5680; port += 2) {
    if (reserved.has(port)) continue;
    reserved.add(port);
    if (await free(port) && await free(port + 1)) return port;
    reserved.delete(port);
  }
  throw new DeviceError("No free port for another emulator.");
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unescape = (text: string): string => text.replace(/&(?:#(\d+)|(\w+));/g, (all, code: string, name: string) =>
  code ? String.fromCodePoint(Number(code)) : ENTITIES[name] ?? all);

/** What uiautomator's dump shows that can be read or used. */
export function readElements(xml: string, width: number, height: number): DeviceElement[] {
  const elements: DeviceElement[] = [];
  for (const [node] of xml.matchAll(/<node [^>]*>/g)) {
    const field = (name: string): string => unescape(new RegExp(` ${name}="([^"]*)"`).exec(node)?.[1] ?? "");
    const bounds = /bounds="\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]"/.exec(node)?.slice(1).map(Number);
    const role = field("class").split(".").pop() ?? "";
    const text = field("text");
    const editable = role.endsWith("EditText");
    const label = field("content-desc") || (editable ? field("hint") : text);
    const value = editable ? text : field("checkable") === "true" ? (field("checked") === "true" ? "on" : "off") : "";
    if (!bounds || !(label || value || editable)) continue;
    const at = { x: (bounds[0] + bounds[2]) / 2 / width, y: (bounds[1] + bounds[3]) / 2 / height };
    if (at.x < 0 || at.x > 1 || at.y < 0 || at.y > 1) continue;
    elements.push({ role, label, ...(value ? { value } : {}), ...at });
  }
  return elements;
}

/** One scrcpy-server on the device, with its one socket past the greeting byte. */
async function startScrcpy(adb: string, serial: string, kind: "video" | "control"): Promise<{ socket: Socket; stop: () => void }> {
  const id = randomInt(1, 0x7fffffff).toString(16).padStart(8, "0");
  const child = spawn(adb, ["-s", serial, "shell", `CLASSPATH=${ON_DEVICE}`, "app_process", "/", "com.genymobile.scrcpy.Server", SCRCPY_VERSION,
    `scid=${id}`, "log_level=warn", "tunnel_forward=true", "audio=false", `video=${kind === "video"}`, `control=${kind === "control"}`,
    "cleanup=false", "send_device_meta=false", "clipboard_autosync=false"], { stdio: ["ignore", "ignore", "pipe"] });
  let problem = "";
  child.stderr.on("data", (chunk: Buffer) => { problem = (problem + chunk).slice(-400); });
  child.on("error", (error) => { problem = error.message; });
  const until = Date.now() + SERVER_START_MS;
  while (Date.now() < until && child.exitCode === null) {
    const socket = await adbSocket(serial, `localabstract:scrcpy_${id}`, { greeting: 1 }).catch(() => null);
    if (socket) return { socket, stop: () => { socket.destroy(); child.kill(); } };
    await sleep(100);
  }
  child.kill();
  throw new DeviceError(`The screen of the emulator could not be reached. ${problem}`.trim());
}

async function attach(adb: string, serial: string, device: Device, emulator: ChildProcess | null): Promise<DeviceSession> {
  const shell = (command: string, timeout?: number): Promise<Buffer> => run(adb, ["-s", serial, "exec-out", command], timeout);
  await run(adb, ["-s", serial, "push", await scrcpyServer(), ON_DEVICE], 60_000);
  const control = await startScrcpy(adb, serial, "control");
  const gone = new Set<() => void>();
  let closed = false;
  let pasted: (() => void) | null = null;
  // The only message asked for is the 9-byte answer to a paste.
  control.socket.on("data", messageReader((buffered) => {
    if (buffered.length < 9) return 0;
    pasted?.();
    return 9;
  }));
  control.socket.on("close", () => { if (!closed) for (const listener of gone) listener(); });
  const send = (message: Buffer): Promise<void> => new Promise((resolve, reject) => {
    control.socket.write(message, (error) => error ? reject(new DeviceError("The emulator is gone.")) : resolve());
  });
  const displaySize = async (): Promise<[number, number]> => {
    const size = / cur=(\d+)x(\d+)/.exec((await shell("dumpsys window displays")).toString());
    if (!size) throw new DeviceError("The emulator did not say how large its screen is.");
    return [Number(size[1]), Number(size[2])];
  };
  let size = Promise.resolve<[number, number]>([1, 1]);
  return {
    device: { ...device, running: true },
    startedHere: emulator !== null,
    async watch(onFrame, onEnd) {
      const video = await startScrcpy(adb, serial, "video");
      video.socket.on("data", videoReader(onFrame));
      video.socket.on("close", () => onEnd?.());
      return video.stop;
    },
    async touch(phase, at) {
      // An app can turn the screen by itself between two touches.
      if (phase === "down") size = displaySize();
      await send(touchMessage(phase, at.x, at.y, ...await size));
    },
    type: inTurn(async (text: string) => {
      const typed = keysMessage(text);
      if (typed) return send(typed);
      const answered = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new DeviceError("The emulator did not take the text.")), 5_000);
        pasted = () => { clearTimeout(timer); resolve(); };
      });
      await Promise.all([send(pasteMessage(text)), answered]);
      // The app reads the clipboard a moment later, and a next text would be there already.
      await sleep(PASTE_MS);
    }),
    enter: () => send(keyMessage(KEYS.enter)),
    press: (key) => send(keyMessage(KEYS[key])),
    home: () => send(keyMessage(KEY_HOME)),
    async rotate() {
      // Turning the phone itself: scrcpy's own rotation is undone at once by
      // a phone that follows its (upright) sensor.
      const tilt = / = (-?[\d.]+):(-?[\d.]+)/.exec((await run(adb, ["-s", serial, "emu", "sensor", "get", "acceleration"])).toString());
      const sideways = tilt !== null && Math.abs(Number(tilt[1])) > Math.abs(Number(tilt[2]));
      for (let turns = sideways ? 3 : 1; turns > 0; turns--) await run(adb, ["-s", serial, "emu", "rotate"]);
    },
    turned: () => false,
    async screenshot() {
      return { data: await shell("screencap -p"), mimeType: "image/png" };
    },
    async elements() {
      const xml = (await shell("uiautomator dump /dev/tty", 20_000)).toString();
      if (!xml.includes("<hierarchy")) throw new DeviceError("The elements cannot be read while the screen keeps moving.");
      return readElements(xml, ...await displaySize());
    },
    onGone: (listener) => void gone.add(listener),
    async close() {
      closed = true;
      control.stop();
      if (emulator) await stopEmulator(emulator);
    },
    shutDown: async () => void await run(adb, ["-s", serial, "emu", "kill"]),
  };
}

async function stopEmulator(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 10_000);
    child.once("exit", () => { clearTimeout(timer); resolve(); });
    child.stdin?.end();
  });
}

async function boot(sdk: string, adb: string, name: string, drawing: string[] = []): Promise<{ serial: string; child: ChildProcess }> {
  const port = await reserveEmulatorPort();
  try {
    return await bootOn(port, sdk, adb, name, drawing);
  } finally {
    reserved.delete(port);
  }
}

async function bootOn(port: number, sdk: string, adb: string, name: string, drawing: string[]): Promise<{ serial: string; child: ChildProcess }> {
  const serial = `emulator-${port}`;
  const command = [join(sdk, "emulator", "emulator"), "-avd", name, "-port", String(port), "-no-window", "-no-audio", "-no-boot-anim", "-no-snapshot-save", ...drawing];
  const env = { ...process.env, ANDROID_HOME: sdk };
  sanitizeAppImageChildEnv(env);
  const child = spawn("/bin/sh", ["-c", TIED_TO_STDIN, "sh", ...command], { env, stdio: ["pipe", "pipe", "pipe"] });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk: Buffer) => { output = (output + chunk).slice(-4_000); });
  child.on("error", (error) => { output += error.message; });
  const until = Date.now() + BOOT_MS;
  // Without a graphics card on this display it says so and then hangs.
  const cannotDraw = (): boolean => output.includes("Could not start renderer");
  while (Date.now() < until && child.exitCode === null && child.pid && !cannotDraw()) {
    const answer = await run(adb, ["-s", serial, "shell", `getprop sys.boot_completed; ${AVD_NAME}`], 5_000).catch(() => null);
    const [booted, ...names] = answer?.toString().split("\n").map((line) => line.trim()) ?? [];
    if (booted === "1") {
      // Some old system images do not say their name.
      if (names.every((running) => !running || running === name)) return { serial, child };
      // Another program's emulator took the port first.
      output += `\nERROR: ${serial} is another emulator. Open it again.`;
      break;
    }
    await sleep(500);
  }
  await stopEmulator(child);
  if (cannotDraw() && !drawing.length) return boot(sdk, adb, name, ["-gpu", "swiftshader_indirect"]);
  const reason = output.split("\n").filter((line) => /ERROR|FATAL|ENOENT/.test(line)).slice(-2).join(" ");
  throw new DeviceError(`The emulator "${name}" did not start. ${reason}`.trim());
}

export function androidBackend(): DeviceBackend {
  const tools = (): { sdk: string; adb: string } => {
    if (process.platform === "win32") throw new DeviceError("Android emulators do not work in Codara on Windows yet.");
    const sdk = findSdk();
    if (!sdk) throw new DeviceError("No Android SDK on this computer. Android Studio installs one; ANDROID_HOME names another place.");
    return { sdk, adb: join(sdk, "platform-tools", "adb") };
  };
  /** Virtual device name to adb serial. Real phones are left out. */
  const running = async (adb: string): Promise<Map<string, string>> => {
    await run("/bin/bash", ["-c", WITHOUT_OPEN_FILES, "bash", adb, "start-server"]).catch(() => undefined);
    const serials = [...(await run(adb, ["devices"])).toString().matchAll(/^(emulator-\d+)\s+device$/gm)].map((match) => match[1]);
    const names = await Promise.all(serials.map(async (serial) =>
      (await run(adb, ["-s", serial, "shell", AVD_NAME]).catch(() => Buffer.alloc(0))).toString().trim().split(/\s+/)[0]));
    return new Map(names.map((name, index) => [name, serials[index]]));
  };
  const list = async (): Promise<Device[]> => {
    const { sdk, adb } = tools();
    const names = (await run(join(sdk, "emulator", "emulator"), ["-list-avds"])).toString().split(/\r?\n/).filter((line) => /^[\w.-]+$/.test(line));
    const up = await running(adb);
    return names.map((name) => ({ id: `android:${name}`, name, platform: "android", machine: null, running: up.has(name) }));
  };
  return {
    platform: "android",
    list: async () => ({ devices: await list() }),
    async open(id) {
      const { sdk, adb } = tools();
      const device = (await list()).find((candidate) => candidate.id === id);
      if (!device) throw new DeviceError(`No device "${id}". List the devices for their ids.`);
      const serial = (await running(adb)).get(device.name);
      if (serial) return attach(adb, serial, device, null);
      const booted = await boot(sdk, adb, device.name);
      try {
        return await attach(adb, booted.serial, device, booted.child);
      } catch (error) {
        await stopEmulator(booted.child);
        throw error;
      }
    },
  };
}
