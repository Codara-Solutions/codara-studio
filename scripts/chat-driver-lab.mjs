// Shared by the chat driver suites and scripts/smoke-chat-drivers.mjs: loads
// the TypeScript drivers and keeps the snapshot a chat would show.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { build } = createRequire(import.meta.url)("esbuild");

export const lab = realpathSync(mkdtempSync(path.join(tmpdir(), "codara-chat-drivers-")));
process.on("exit", () => rmSync(lab, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

const outfile = path.join(lab, "drivers.mjs");
await build({
  stdin: {
    contents: [
      `export { grokDriver } from "./src/main/chat-engine/grok";`,
      `export { antigravityDriver } from "./src/main/chat-engine/antigravity";`,
      `export { ompDriver } from "./src/main/chat-engine/omp";`,
      `export { piDriver } from "./src/main/chat-engine/pi";`,
      `export { DeliveryUncertainError } from "./src/main/chat-engine/driver";`,
      `export { SshMachine } from "./src/main/remote/agent-machine";`,
      `export { MachineTranscripts } from "./src/main/chat-engine/claude/machine-transcripts";`,
      `export { questionForm } from "./src/main/chat-engine/acp/forms";`,
      `export { fileChange, patchChange } from "./src/main/chat-engine/acp/diff";`,
      `export { applyChatEvent, NO_CHAT_CAPABILITIES } from "@shared/chat-engine";`,
    ].join("\n"),
    resolveDir: root, loader: "ts",
  },
  outfile, bundle: true, format: "esm", platform: "node", alias: { "@shared": path.join(root, "src/shared") }, logLevel: "error",
});
export const drivers = await import(pathToFileURL(outfile).href);

export const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function until(check, what, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await pause(10);
  }
}

let folders = 0;
export function folder(name = "home") {
  const dir = path.join(lab, `${name}-${folders++}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** One chat opened through a driver, with the state Studio would hold. */
export class Chat {
  static opened = [];
  /** After a failure, so no agent outlives the script. */
  static async closeAll() { await Promise.all(Chat.opened.map((chat) => chat.session?.close().catch(() => undefined))); }

  events = [];
  exits = [];
  logs = [];
  snapshot = { items: [], requests: [], models: [], settings: {}, usage: {}, queue: [], turnId: null, seq: 0, capabilities: drivers.NO_CHAT_CAPABILITIES };

  static async open(driver, { binary, cwd, env, nativeSessionId, settings, signal, launchArgs = [], mcpServer, machine }) {
    const chat = new Chat();
    Chat.opened.push(chat);
    chat.cwd = cwd;
    chat.session = await driver.open({
      request: { runtime: driver.runtime, cwd, paneId: null, nativeSessionId, settings }, binary, env, launchArgs, signal, ...(machine ? { machine } : {}), ...(mcpServer ? { mcpServer } : {}),
      emit: (event) => {
        chat.events.push(event);
        chat.snapshot = drivers.applyChatEvent(chat.snapshot, { id: "chat", seq: chat.events.length, event });
      },
      exited: (info) => chat.exits.push(info), log: (message) => chat.logs.push(message),
    });
    return chat;
  }

  get items() { return this.snapshot.items; }
  of(type) { return this.items.filter((item) => item.type === type); }
  ends() { return this.events.filter((event) => event.type === "turn-ended").map((event) => event.status); }
  async send(text, more = {}) {
    const before = this.ends().length;
    const clientId = `c${this.events.length}`;
    await this.session.send({ text, ...more }, clientId);
    return { clientId, ended: () => until(() => this.ends()[before], `the end of "${text}"`, 30_000) };
  }
  async run(text, more) { return (await this.send(text, more)).ended(); }
  request(type) { return until(() => this.snapshot.requests.find((request) => request.type === type), `a ${type} request`); }
}
