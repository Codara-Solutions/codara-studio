import { randomBytes } from "node:crypto";
import http from "node:http";
import type { Duplex } from "node:stream";
import type { ClientChannel } from "ssh2";
import WebSocket from "ws";
import type { Device, DeviceElement, DeviceFrame, DeviceKey, DevicePoint, DeviceSession } from "@shared/devices";
import { getConnection, getConnectionStatus, shQuote, type ExecOptions, type ExecResult } from "../remote/connections";
import { listHosts } from "../remote/ssh-hosts";
import { HELPER_SCRIPT, installScript } from "./ios-helper";
import { messageReader } from "./scrcpy";
import { DeviceError, inTurn, type DeviceBackend } from "./service";

// iPhone simulators on a Mac reached over SSH. The helper there listens on
// the Mac's loopback only and wants a token; this side reaches it through the
// SSH connection itself, so this computer opens no port at all.

const LIST = "command -v xcrun >/dev/null && xcrun simctl list devices available -j 2>/dev/null";
const INSTALL_MS = 300_000;
const BOOT_MS = 180_000;
const ANSWER_MS = 10_000;
// The helper ends after a minute without one.
const HEARTBEAT_MS = 15_000;
const TOUCH = 0x03;
const BUTTON = 0x04;
const KEY = 0x06;
const ORIENTATION = 0x07;
const ANSWER = 0x84;
const USAGE_V = 0x19;
const USAGES: Record<DeviceKey, number> = { enter: 0x28, backspace: 0x2a, right: 0x4f, left: 0x50, down: 0x51, up: 0x52 };
const USAGE_COMMAND = 0xe3;
const USAGE_SHIFT = 0xe1;

// Where the US keyboard has its symbols: from usage 0x1e on, without and with shift.
const US_PLAIN = "1234567890\0\0\0\0\0-=[]\\\0;'`,./";
const US_SHIFTED = "!@#$%^&*()\0\0\0\0\0_+{}|\0:\"~<>?";

/** The keys for a short typed text. Null when it needs a paste: a character without a key, or a symbol when the keyboard is not the US one. */
export function typedKeys(text: string, us = false): { usage: number; shift: boolean }[] | null {
  if (!(us ? /^[ -~]{1,40}$/ : /^[a-z0-9 ]{1,40}$/i).test(text)) return null;
  return [...text].map((letter) => {
    if (letter === " ") return { usage: 0x2c, shift: false };
    if (/[a-z]/i.test(letter)) return { usage: 0x04 + letter.toLowerCase().charCodeAt(0) - 97, shift: letter < "a" };
    const plain = US_PLAIN.indexOf(letter);
    return { usage: 0x1e + (plain < 0 ? US_SHIFTED.indexOf(letter) : plain), shift: plain < 0 };
  });
}
const START_CODE = Buffer.from([0, 0, 0, 1]);

/** What of an SSH connection this needs, so a test can stand in for a Mac. */
export interface Mac {
  exec(command: string, options?: ExecOptions): Promise<ExecResult>;
  ensure(options?: { quiet?: boolean }): Promise<{ exec(command: string, done: (error: Error | undefined, channel: ClientChannel) => void): unknown }>;
  forwardOut(host: string, port: number, from: { address: string; port: number }): Promise<Duplex>;
}

/** serve-sim's stream: [length][tag][payload], tag 1 the avcC parameter sets, 2 a key frame, 3 any other. */
export function avccReader(onFrame: (frame: DeviceFrame) => void): (chunk: Buffer) => void {
  let parameters: Buffer = Buffer.alloc(0);
  return messageReader((buffered) => {
    if (buffered.length < 5) return 0;
    const end = 4 + buffered.readUInt32BE(0);
    if (buffered.length < end) return 0;
    const tag = buffered[4];
    const payload = buffered.subarray(5, end);
    if (tag === 1) parameters = parameterSets(payload);
    else if (tag === 2 || tag === 3) {
      const units: Buffer[] = tag === 2 ? [parameters] : [];
      for (let at = 0; at + 4 <= payload.length;) {
        const next = at + 4 + payload.readUInt32BE(at);
        units.push(START_CODE, payload.subarray(at + 4, next));
        at = next;
      }
      onFrame({ data: Buffer.concat(units), key: tag === 2 });
    }
    return end;
  });
}

function parameterSets(avcc: Buffer): Buffer {
  const units: Buffer[] = [];
  let at = 5;
  for (const mask of [0x1f, 0xff]) {
    for (let count = avcc[at++] & mask; count > 0; count -= 1) {
      const next = at + 2 + avcc.readUInt16BE(at);
      units.push(START_CODE, avcc.subarray(at + 2, next));
      at = next;
    }
  }
  return Buffer.concat(units);
}

interface Snapshot {
  screen: { width: number; height: number };
  nodes: { role?: string; label?: string; value?: string; center: DevicePoint }[];
}

/** Elements come in points, in the app's own orientation; the picture stays upright, with a turned app on its side. */
export function readSnapshot({ screen, nodes }: Snapshot): DeviceElement[] {
  return nodes.filter((node) => node.label || node.value).map((node) => {
    const x = node.center.x / screen.width;
    const y = node.center.y / screen.height;
    const at = screen.width > screen.height ? { x: y, y: 1 - x } : { x, y };
    return { role: node.role ?? "", label: node.label ?? "", ...(node.value ? { value: node.value } : {}), ...at };
  });
}

async function startHelper(mac: Mac, udid: string, token: string, tools?: string): Promise<{ channel: ClientChannel; port: number; booted: boolean }> {
  const installed = await mac.exec(installScript(tools), { timeoutMs: INSTALL_MS });
  const [node, root] = installed.stdout.trim().split("\n").slice(-2);
  if (installed.code !== 0 || !root) throw new DeviceError(`The Mac could not be prepared. ${installed.stderr.trim().slice(-400)}`);
  const client = await mac.ensure();
  const channel = await new Promise<ClientChannel>((resolve, reject) =>
    client.exec(`exec ${shQuote(node)} --input-type=module -e ${shQuote(HELPER_SCRIPT)}`, (error, opened) => error ? reject(error) : resolve(opened)));
  channel.write(`${JSON.stringify({ udid, token, root })}\n`);
  channel.on("error", () => undefined);
  const heartbeat = setInterval(() => { if (channel.writable) channel.write("\n"); }, HEARTBEAT_MS);
  channel.once("close", () => clearInterval(heartbeat));
  let problem = "";
  channel.stderr.on("data", (chunk: Buffer) => { problem = (problem + chunk).slice(-400); });
  const started = await new Promise<{ port: number; booted: boolean; error?: string }>((resolve, reject) => {
    const fail = (why: string): void => { clearTimeout(timer); reject(new DeviceError(`The simulator did not start. ${why}`.trim())); };
    const timer = setTimeout(() => fail("It took too long."), BOOT_MS);
    let output = "";
    channel.on("data", (chunk: Buffer) => {
      output += chunk;
      const line = output.split("\n").slice(0, -1).find((candidate) => candidate.startsWith('{"port"'));
      if (!line) return;
      clearTimeout(timer);
      resolve(JSON.parse(line) as { port: number; booted: boolean; error?: string });
    });
    channel.once("close", () => fail(problem));
  }).catch((error: unknown) => {
    channel.end();
    throw error;
  });
  if (!started.error) return { channel, ...started };
  channel.end();
  throw new DeviceError(`The simulator did not start. ${started.error}`);
}

async function attach(mac: Mac, udid: string, device: Device, tools?: string, answerMs = ANSWER_MS): Promise<DeviceSession> {
  const token = randomBytes(32).toString("hex");
  const { channel, port, booted } = await startHelper(mac, udid, token, tools);
  const headers = { Authorization: `Bearer ${token}` };
  const connect = (): Promise<Duplex> => new Promise((resolve, reject) => {
    let late = false;
    const timer = setTimeout(() => { late = true; reject(new DeviceError("The simulator did not answer.")); }, answerMs);
    mac.forwardOut("127.0.0.1", port, { address: "127.0.0.1", port: 0 }).then((socket) => {
      if (late) socket.destroy();
      else resolve(socket);
    }, reject).finally(() => clearTimeout(timer));
  });
  const get = async (path: string, signal?: AbortSignal): Promise<http.IncomingMessage> => {
    const socket = await connect();
    return new Promise((resolve, reject) => {
      http.get({ path: `/helper/${udid}${path}`, headers, signal, createConnection: () => socket }, (response) => {
        if (response.statusCode === 200) resolve(response);
        else {
          response.destroy();
          reject(new DeviceError(`The simulator answered ${response.statusCode}.`));
        }
      }).on("error", reject);
    });
  };
  const read = async (path: string): Promise<Buffer> => {
    const chunks: Buffer[] = [];
    for await (const chunk of await get(path, AbortSignal.timeout(ANSWER_MS))) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
  };

  const gone = new Set<() => void>();
  let closed = false;
  const end = (): void => {
    if (!closed) for (const listener of gone) listener();
  };
  const ended = new Promise<void>((resolve) => channel.once("close", () => { end(); resolve(); }));
  const input = await connect().then((socket) => new Promise<WebSocket>((resolve, reject) => {
    const opened = new WebSocket(`ws://127.0.0.1:${port}/helper/${udid}/ws`, { headers, createConnection: () => socket as never });
    // ws's own handshakeTimeout does nothing with a createConnection.
    const timer = setTimeout(() => { reject(new DeviceError("The simulator did not answer.")); socket.destroy(); }, answerMs);
    opened.once("open", () => { clearTimeout(timer); resolve(opened); });
    opened.once("error", (error) => { clearTimeout(timer); reject(error); });
  })).catch((error: unknown) => {
    closed = true;
    channel.end();
    throw error;
  });
  const answers = new Map<number, (problem?: string) => void>();
  input.on("error", () => undefined);
  input.on("close", () => {
    for (const answer of answers.values()) answer("The simulator is gone.");
    end();
  });
  input.on("message", (data: Buffer) => {
    if (data[0] !== ANSWER) return;
    const { ack, ok, error } = JSON.parse(data.subarray(1).toString()) as { ack: number; ok: boolean; error?: string };
    answers.get(ack)?.(ok ? undefined : error ?? "The simulator refused the input.");
  });
  let sent = 0;
  const send = (tag: number, body: object): Promise<void> => new Promise((resolve, reject) => {
    const ack = ++sent;
    const answer = (problem?: string): void => {
      clearTimeout(timer);
      answers.delete(ack);
      if (problem) reject(new DeviceError(problem));
      else resolve();
    };
    const timer = setTimeout(answer, ANSWER_MS, "The simulator did not answer.");
    answers.set(ack, answer);
    input.send(Buffer.concat([Buffer.from([tag]), Buffer.from(JSON.stringify({ ...body, ack }))]), (error) => { if (error) answer(error.message); });
  });
  const key = (type: "down" | "up", usage: number): Promise<void> => send(KEY, { type, usage });
  const press = async (name: DeviceKey): Promise<void> => {
    await Promise.all([key("down", USAGES[name]), key("up", USAGES[name])]);
  };
  // Asked each time: the keyboard can be switched on the phone.
  const hasUsKeyboard = async (): Promise<boolean> => {
    const settings = `"$HOME/Library/Developer/CoreSimulator/Devices/${udid}/data/Library/Preferences/com.apple.keyboard.preferences.plist"`;
    const { stdout } = await mac.exec(`plutil -extract KeyboardsCurrentAndNext.0 raw -o - ${settings} 2>/dev/null`, { quiet: true });
    return /^en_US@.*\bhw=(Automatic|US)\s*$/.test(stdout);
  };
  let sideways = false;

  return {
    device: { ...device, running: true },
    startedHere: booted,
    async watch(onFrame, onEnd) {
      const stream = await get("/stream.avcc");
      stream.on("data", avccReader(onFrame));
      stream.on("error", () => undefined);
      stream.on("close", () => onEnd?.());
      return () => void stream.destroy();
    },
    touch: (phase, at) => send(TOUCH, { type: phase === "down" ? "begin" : phase === "up" ? "end" : "move", x: at.x, y: at.y }),
    type: inTurn(async (text: string, byKeys?: boolean) => {
      // Not pasted where it can be helped: iOS puts a space between a word and what is pasted after it.
      const keys = byKeys ? typedKeys(text) ?? (typedKeys(text, true) && await hasUsKeyboard() ? typedKeys(text, true) : null) : null;
      if (keys) {
        await Promise.all(keys.flatMap(({ usage, shift }) => [
          ...(shift ? [key("down", USAGE_SHIFT)] : []), key("down", usage), key("up", usage), ...(shift ? [key("up", USAGE_SHIFT)] : []),
        ]));
        return;
      }
      const copied = await mac.exec(`LANG=en_US.UTF-8 xcrun simctl pbcopy ${udid}`, { stdin: text });
      if (copied.code !== 0) throw new DeviceError("The simulator did not take the text.");
      await key("down", USAGE_COMMAND);
      await key("down", USAGE_V);
      await key("up", USAGE_V);
      await key("up", USAGE_COMMAND);
    }),
    enter: () => press("enter"),
    press,
    home: () => send(BUTTON, { button: "home" }),
    async rotate() {
      sideways = !sideways;
      // The one message serve-sim does not answer.
      input.send(Buffer.concat([Buffer.from([ORIENTATION]), Buffer.from(JSON.stringify({ orientation: sideways ? "landscape_left" : "portrait" }))]));
    },
    turned: () => sideways,
    screenshot: async () => ({ data: await read("/screenshot"), mimeType: "image/jpeg" }),
    elements: async () => readSnapshot(JSON.parse((await read("/ax/snapshot")).toString()) as Snapshot),
    onGone: (listener) => void gone.add(listener),
    async close() {
      if (closed) return;
      closed = true;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 30_000);
        void ended.then(() => { clearTimeout(timer); resolve(); });
        input.terminate();
        channel.end();
      });
    },
    shutDown: async () => void await mac.exec(`xcrun simctl shutdown ${udid}`),
  };
}

interface Hosts {
  ids(): Promise<string[]>;
  connected(id: string): boolean;
  get(id: string): Promise<Mac>;
}

const studioHosts: Hosts = {
  ids: async () => (await listHosts()).map((host) => host.id),
  connected: (id) => getConnectionStatus(id).state === "connected",
  get: getConnection,
};

export const NOT_CONNECTED = "Machines not asked because they are not connected: ";

export function iosBackend(hosts: Hosts = studioHosts, tools?: string, answerMs?: number): DeviceBackend {
  const simulators = async (hostId: string): Promise<Device[]> => {
    const listed = await (await hosts.get(hostId)).exec(LIST, { quiet: true, timeoutMs: 60_000 });
    if (!listed.stdout.trimStart().startsWith("{")) return [];
    const { devices } = JSON.parse(listed.stdout) as { devices: Record<string, { udid: string; name: string; state: string }[]> };
    return Object.entries(devices).flatMap(([runtime, entries]) => {
      const version = /SimRuntime\.iOS-(.+)$/.exec(runtime)?.[1].replaceAll("-", ".");
      return version === undefined ? [] : entries.map((entry): Device =>
        ({ id: `ios:${hostId}:${entry.udid}`, name: `${entry.name} (iOS ${version})`, platform: "ios", machine: hostId, running: entry.state !== "Shutdown" }));
    });
  };
  return {
    platform: "ios",
    async list(machine) {
      const ids = await hosts.ids();
      if (machine && !ids.includes(machine)) throw new DeviceError(`No machine "${machine}". Machines: ${ids.join(", ") || "none"}.`);
      const asked = machine ? [machine] : ids.filter((id) => hosts.connected(id));
      const notes: string[] = [];
      const devices = (await Promise.all(asked.map((id) => simulators(id).catch((error: unknown) => {
        notes.push(`${id}: ${error instanceof Error ? error.message : String(error)}`);
        return [];
      })))).flat();
      const others = ids.filter((id) => !asked.includes(id));
      if (!machine && others.length) notes.push(`${NOT_CONNECTED}${others.join(", ")}.`);
      return { devices, notes };
    },
    async open(id) {
      const [, hostId, udid] = /^ios:(.+):([0-9A-F-]{36})$/i.exec(id) ?? [];
      const device = hostId && (await hosts.ids()).includes(hostId) ? (await simulators(hostId)).find((candidate) => candidate.id === id) : undefined;
      if (!device) throw new DeviceError(`No device "${id}". List the devices for their ids.`);
      return attach(await hosts.get(hostId), udid, device, tools, answerMs);
    },
  };
}
