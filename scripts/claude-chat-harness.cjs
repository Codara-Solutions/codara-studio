"use strict";

// Builds the Claude chat driver and opens chats with it, for its replay suite,
// its recorder and its smoke script. Not a suite itself.

const path = require("node:path");
const { pathToFileURL } = require("node:url");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");

async function buildDriver(folder) {
  const outfile = path.join(folder, "claude-driver.cjs");
  const sdk = pathToFileURL(path.join(ROOT, "node_modules", "@anthropic-ai", "claude-agent-sdk", "sdk.mjs")).href;
  await esbuild.build({
    stdin: {
      contents: `
        export * from "./src/main/chat-engine/claude/index";
        export * from "./src/main/chat-engine/claude/timeline";
        export * from "./src/main/chat-engine/claude/transcript";
        export * from "./src/main/chat-engine/claude/requests";
        export * from "./src/main/chat-engine/claude/settings";
        export * from "./src/main/chat-engine/claude/tools";
        export * from "./src/main/chat-engine/claude/mcp";
        export * from "./src/main/chat-engine/claude/process";
        export * as rules from "./src/main/chat-engine/approval";
        export { DeliveryUncertainError } from "./src/main/chat-engine/driver";
        export { applyChatEvent } from "./src/shared/chat-engine";`,
      resolveDir: ROOT, loader: "ts",
    },
    outfile, bundle: true, platform: "node", format: "cjs", logLevel: "silent",
    plugins: [{ name: "chat-driver", setup(build) {
      build.onResolve({ filter: /^@anthropic-ai\/claude-agent-sdk$/ }, () => ({ path: sdk, external: true }));
      build.onResolve({ filter: /^@shared\// }, (args) => ({ path: path.join(ROOT, "src", "shared", `${args.path.slice(8)}.ts`) }));
    } }],
  });
  return require(outfile);
}

/** One open chat as the engine would hold it, plus ways to wait for it. */
async function openChat(built, driver, { env, cwd, binary = "claude", launchArgs = [], nativeSessionId, settings, signal }) {
  const chat = {
    events: [], logs: [], exits: [], turns: [],
    view: { items: [], requests: [], queue: [], models: [], usage: {}, settings: {}, turnId: null, nativeSessionId: null, seq: 0 },
  };
  let waiting = [];
  const check = () => { waiting = waiting.filter((entry) => !entry()); };
  chat.until = (what, done, ms = 20_000) => new Promise((resolve, reject) => {
    const test = () => {
      const value = done(chat.view);
      if (value) { clearTimeout(timer); resolve(value); }
      return Boolean(value);
    };
    const timer = setTimeout(() => {
      waiting = waiting.filter((entry) => entry !== test);
      const tail = chat.view.items.slice(-4).map((item) => JSON.stringify(item).slice(0, 300)).join("\n");
      reject(new Error(`timed out waiting for ${what}; the last items:\n${tail}\nlogs: ${chat.logs.join("; ")}`));
    }, ms);
    if (!test()) waiting.push(test);
  });
  chat.session = await driver.open({
    request: { runtime: "claude", cwd, paneId: null, nativeSessionId, settings }, binary, env, launchArgs, signal,
    emit(event) {
      chat.events.push(event);
      chat.view = built.applyChatEvent(chat.view, { id: "test", seq: chat.view.seq + 1, event });
      if (event.type === "turn-ended") chat.turns.push(event.status);
      check();
    },
    exited(info) { chat.exits.push(info); check(); },
    log(message) { chat.logs.push(message); },
  });
  chat.request = (type) => chat.until(`a ${type} request`, (view) => view.requests.find((request) => request.type === type));
  chat.answer = async (request, response) => {
    await chat.session.respond(request.id, response);
    chat.view = { ...chat.view, requests: chat.view.requests.filter((entry) => entry.id !== request.id) };
  };
  /** Sends, then waits for the turn to end. Returns how it ended. */
  chat.say = async (text, extra = {}, during) => {
    const before = chat.turns.length;
    await chat.session.send({ text, ...extra }, extra.clientId ?? require("node:crypto").randomUUID());
    await during?.();
    await chat.until("the turn to end", () => chat.turns.length > before);
    return chat.turns[before];
  };
  chat.find = (type, test = () => true) => chat.view.items.find((item) => item.type === type && test(item));
  return chat;
}

module.exports = { ROOT, buildDriver, openChat };
