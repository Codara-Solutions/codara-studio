"use strict";

// The real chat engine, its Studio adapter, the terminal notifier and the
// session inbox in one bundle, with only the terminal layer, Electron and the
// process list replaced. The suites drive a scripted agent
// (chat-engine-fake-driver.cjs) and read what the rest of Studio sees.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { build } = require("esbuild");
const { createFakeDriver } = require("./chat-engine-fake-driver.cjs");

const ROOT = path.resolve(__dirname, "..");
const MAIN = path.join(ROOT, "src/main");

const STUBS = {
  electron: `exports.BrowserWindow = { getFocusedWindow: () => null, getAllWindows: () => [] };
    exports.app = { getPath: () => "/nowhere", isPackaged: false, on() {} };
    exports.ipcMain = { on() {}, handle() {} };`,
  "pty-manager": `const T = globalThis.__CS;
    exports.hasSession = (id) => T.terminals.has(id);
    exports.exists = exports.hasSession;
    exports.nativeClaudeProfileId = () => undefined;
    exports.nativeCodexProfileId = () => undefined;
    exports.nativeGrokProfileId = () => undefined;
    exports.sessionAgentFlagsReachCli = () => true;
    exports.sessionStartupCommand = () => undefined;
    exports.tap = (id, handler) => { T.taps.set(id, handler); return () => T.taps.delete(id); };
    exports.onExit = (id, handler) => { T.exits.set(id, handler); return () => T.exits.delete(id); };
    exports.readTailChunks = () => [];
    exports.sessionPid = (id) => T.terminals.get(id) ?? null;
    exports.sessionCwd = () => null;
    exports.sessionDimensions = () => null;
    exports.waitForSpawn = () => Promise.resolve(true);
    exports.write = (id, data) => T.writes.push({ id, data });
    exports.inject = exports.write;
    exports.resourceSnapshot = () => ({ sessions: [] });`,
  "agent-session-registry": `export * from ${JSON.stringify(path.join(MAIN, "agent-session-registry.ts"))};
    const T = globalThis.__CS;
    export const latestSessionStart = (id) => T.sessions.get(id) ?? null;
    export const recordSessionStart = (record) => { T.records.push(record); T.sessions.set(record.paneId, record); };
    export const lastExplicitSwitch = () => null;
    export const saveSessionCronHolds = () => {};
    export const savedSessionCronHolds = () => null;`,
  "owned-process-tree": `export * from ${JSON.stringify(path.join(MAIN, "owned-process-tree.ts"))};
    const T = globalThis.__CS;
    export const descendantsStartedAfter = async () => [];
    export const descendantProcessesWithCommands = async () => null;
    export const processesUnder = async () => T.processes;`,
  "agent-turn-ledger": "export const noteAgentTurn = () => {}; export const lastAgentTurnAt = () => null;",
  "orchestration/usage-activity-refresh": "export const nudgeUsageRefresh = (...args) => (globalThis.__CS.usage ??= []).push(args);",
  notify: `export * from ${JSON.stringify(path.join(MAIN, "notify/index.ts"))};
    import { createPolicyState, decide, rearm as again } from "./policy";
    const T = globalThis.__CS, state = createPolicyState();
    export const paneSourceKey = (id) => "pane:" + id;
    export const rearm = (key) => again(state, key);
    export const emitTerminalAgentState = (payload) => T.states.push(payload);
    export const publish = (event) => {
      if (decide(event, { watching: T.watching, dnd: false }, state).deliver) T.alerts.push(event);
    };`,
};

const stubbing = (stubs) => ({
  name: "chat-studio-stubs",
  setup(builder) {
    builder.onResolve({ filter: /.*/ }, (args) => {
      if (args.path === "electron") return { path: "electron", namespace: "stub" };
      if (args.path.startsWith("@shared/")) return { path: path.join(ROOT, "src/shared", args.path.slice(8) + ".ts") };
      if (!args.path.startsWith(".") || args.namespace === "stub") return undefined;
      const file = path.relative(MAIN, path.resolve(args.resolveDir, args.path)).split(path.sep).join("/").replace(/\/index$/, "");
      return Object.hasOwn(stubs, file) ? { path: file, namespace: "stub" } : undefined;
    });
    builder.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({
      contents: stubs[args.path], loader: "js", resolveDir: args.path === "notify" ? path.join(MAIN, "notify") : MAIN,
    }));
  },
});

/** `more`: what else a suite takes from the bundle, and replaces in it. Its native modules stay in this checkout. */
async function loadStudio(more = { exports: "", stubs: {} }) {
  const parent = more.exports ? path.join(ROOT, "node_modules", ".cache") : fs.realpathSync(os.tmpdir());
  fs.mkdirSync(parent, { recursive: true });
  const out = fs.mkdtempSync(path.join(parent, "codara-chat-studio-"));
  process.on("exit", () => fs.rmSync(out, { recursive: true, force: true }));
  globalThis.__CS = {
    terminals: new Map(), taps: new Map(), exits: new Map(), sessions: new Map(), records: [], states: [], alerts: [], writes: [],
    processes: [], watching: false,
  };
  const outfile = path.join(out, "studio.cjs");
  await build({
    stdin: { contents: `
      export { ChatRegistry } from "./chat-engine/registry";
      export { emptyStoredChat } from "./chat-engine/store";
      export { LimitWaits } from "./chat-engine/limit-waits";
      export { AutoCompact } from "./chat-engine/auto-compact";
      export * from "@shared/chat-limit";
      export { limitFromText } from "./chat-engine/limit-text";
      export { StudioChats } from "./chat-engine/studio-events";
      export * as panes from "./chat-engine/studio-panes";
      export * as notifier from "./terminal-agent-notify";
      export * as board from "./agent-board";
      export { AgentSessions, sessionResult } from "./agent-sessions";
      export { SessionChats } from "./agent-session-chats";
      export { inboxPanes } from "./session-inbox-live";
      export { SessionInbox } from "./session-inbox";
      export { CallerPaneResolver } from "./caller-pane";
      export { createRemoteEngineChats } from "./remote-access/engine-chats";
      export { wakeInboxRecipient } from "./pane-agent";
      export { collectLiveWork } from "./quit-guard";
      export { callerAgentSession } from "@shared/agent-terminal-owner";
      ${more.exports}
    `, resolveDir: MAIN, loader: "ts" },
    bundle: true, platform: "node", format: "cjs", outfile, logLevel: "silent", plugins: [stubbing({ ...STUBS, ...more.stubs })],
    external: ["node-pty", "ssh2", "cpu-features", "sodium-native", "@hyperswarm/secret-stream", "ws"],
  });
  return { mod: require(outfile), T: globalThis.__CS };
}

/** Wires a registry the way registry-service.ts does. */
function createWorld(mod, options = {}) {
  const fake = createFakeDriver({ auto: ["open", "close", "configure", "send", "steer", "stop", "respond"], ...options });
  const waits = options.waits && new mod.LimitWaits({
    chat: (pane) => registry.peekPane(pane), send: (chat, text) => studio.send(chat, text, "studio"),
    login: async () => "account", wake: async () => {}, changed() {}, log() {}, automatic: () => false, ...options.waits,
  });
  const compacts = options.compacts && new mod.AutoCompact({
    enabled: () => true, resume: (chat) => studio.send(chat, mod.COMPACTED_TEXT, "studio"), log() {}, ...options.compacts,
  });
  const studio = new mod.StudioChats(options.findTranscript ?? (async () => null), waits ? {
    userWrote: ({ paneId }) => waits.cancel(paneId), continuing: (now) => waits.soon(now),
  } : undefined);
  mod.panes.providePaneChats(studio);
  const saved = new Map();
  const registry = new mod.ChatRegistry({
    store: {
      load: async () => mod.emptyStoredChat(), save: async (_runtime, id, chat) => { saved.set(id, chat); }, forget: async () => {},
    },
    loadDriver: async () => fake.driver,
    prepare: async () => ({ binary: "/bin/agent", env: {}, launchArgs: [], accountProfileId: options.account ?? "account", release() {} }),
    awaiting: options.awaiting,
    opened: (chat) => studio.opened(chat),
    continuesAt: (chat) => waits?.until(chat) ?? null,
    publish: (envelope) => mod.panes.tellEach([(told) => studio.event(told), mod.panes.announceChatEvent, ({ id, event }) => {
      const chat = registry.peek(id);
      if (chat) waits?.event(chat, event);
      if (chat) compacts?.event(chat, event);
    }], envelope, () => {}),
    log() {},
    listVisuals: async () => [],
  });
  return { fake, studio, registry, waits, compacts };
}

module.exports = { createWorld, loadStudio };
