// Runs the real Codex chat driver in a throwaway CODEX_HOME, against the user's
// codex binary with a local model ("live"), or against a recording ("replay").
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");
const { startModel } = require("./model.cjs");

const root = path.resolve(__dirname, "../../..");
const PEER = path.join(__dirname, "peer.cjs");
const DEADLINE_MS = 30_000;

function loadDriver(dir) {
  const outfile = path.join(dir, "driver.cjs");
  esbuild.buildSync({
    stdin: { contents: `
      export { codexDriver } from "./src/main/chat-engine/codex/index";
      export * as items from "./src/main/chat-engine/codex/items";
      export * as limits from "./src/main/chat-engine/codex/limits";
      export * as requests from "./src/main/chat-engine/codex/requests";
      export * as settings from "./src/main/chat-engine/codex/settings";
      export { DeliveryUncertainError } from "./src/main/chat-engine/driver";
      export { applyChatEvent, NO_CHAT_CAPABILITIES } from "./src/shared/chat-engine";
    `, resolveDir: root, loader: "ts" },
    outfile, bundle: true, platform: "node", format: "cjs", target: "node20", alias: { "@shared": path.join(root, "src/shared") }, logLevel: "silent",
  });
  return require(outfile);
}

// Sent often, and read by nothing in the driver.
const DULL = new Set(["thread/status/changed", "thread/readState/changed", "thread/started"]);

function trim(line) {
  const step = JSON.parse(line);
  const frame = step.in;
  if (!frame) return [line];
  if (DULL.has(frame.method) || frame.method?.startsWith("remoteControl/")) return [];
  if (frame.result?.config) frame.result.config = { model_reasoning_summary: frame.result.config.model_reasoning_summary };
  const data = frame.result?.data;
  if (Array.isArray(data) && data[0]?.supportedReasoningEfforts) frame.result.data = data.filter(model => ["gpt-5.5", "gpt-6.1-sol"].includes(model.model));
  if (Array.isArray(data) && data[0]?.skills) data[0].skills.length = 1;
  return [JSON.stringify(step)];
}

/** Nothing in a recording may tell whose computer it came from. */
function sanitize(text, { cwd, home, dir }, ids) {
  return text.replaceAll(cwd, "{{CWD}}").replaceAll(home, "{{HOME}}").replaceAll(dir, "{{LAB}}").replaceAll(root, "{{REPO}}")
    .replace(/"userAgent":"[^"]*"/g, '"userAgent":"codex"')
    .replaceAll(os.userInfo().username, "user").replaceAll(os.hostname(), "host")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, id => {
      if (!ids.has(id)) ids.set(id, `00000000-0000-7000-8000-${String(ids.size + 1).padStart(12, "0")}`);
      return ids.get(id);
    })
    .split("\n").filter(Boolean).flatMap(trim).join("\n") + "\n";
}

/** mode: "live", "record" or "replay". */
async function createLab({ name, mode, model: modelName, config = "", binary }) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codara-codex-chat-")));
  const cwd = path.join(dir, "work");
  const home = path.join(dir, "home");
  fs.mkdirSync(cwd);
  fs.mkdirSync(home);
  const live = mode !== "replay";
  const model = live ? await startModel() : { requests: [], queue: [], route: null, close() {} };
  fs.writeFileSync(path.join(home, "config.toml"), `
model = "${modelName}"
model_provider = "lab"
check_for_update_on_startup = false
[model_providers.lab]
name = "lab"
base_url = "http://127.0.0.1:${model.port}/v1"
wire_api = "responses"
requires_openai_auth = false
request_max_retries = 0
stream_max_retries = 1
[projects."${cwd}"]
trust_level = "trusted"
${config}`);
  const env = { PATH: process.env.PATH, HOME: home, CODEX_HOME: home, TERM: "xterm-256color", LANG: "en_US.UTF-8", TMPDIR: dir };
  const failure = path.join(dir, "failure");
  const driver = loadDriver(dir);
  const chats = [];
  const recordings = [];

  const lab = {
    ...driver, name, mode, live, dir, cwd, home, env, model, binary,
    async open(request = {}, extra = {}) {
      const fixture = path.join(__dirname, `${name}-${chats.length + 1}.ndjson`);
      const raw = path.join(dir, `${chats.length + 1}.raw`);
      if (mode === "record") recordings.push([raw, fixture]);
      const chat = {
        events: [], exits: [], logs: [], session: null,
        snapshot: { items: [], requests: [], queue: [], usage: {}, settings: {}, models: [], capabilities: driver.NO_CHAT_CAPABILITIES, turnId: null, seq: 0 },
      };
      const waiters = new Set();
      const before = childPids();
      const context = {
        request: { runtime: "codex", cwd, paneId: null, ...request },
        binary: mode === "live" ? binary : PEER,
        env: { ...env, CODEX_CHAT_FAILURE: failure, ...(mode === "record" ? { CODEX_CHAT_RECORD: raw, CODEX_CHAT_BINARY: binary } : mode === "replay" ? { CODEX_CHAT_REPLAY: fixture } : {}) },
        launchArgs: [],
        emit(event) {
          chat.events.push(event);
          chat.snapshot = driver.applyChatEvent(chat.snapshot, { seq: chat.events.length, event });
          for (const check of waiters) check();
        },
        exited(info) {
          chat.exits.push(info);
          for (const check of waiters) check();
        },
        log: message => chat.logs.push(message),
        ...extra,
      };
      chats.push(chat);
      chat.until = (find, what = find.toString()) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(check);
          const why = fs.existsSync(failure) ? fs.readFileSync(failure, "utf8") : JSON.stringify(chat.snapshot.items.slice(-4)).slice(0, 2_000);
          reject(new Error(`${name}: timed out waiting for ${what}\n${why}`));
        }, DEADLINE_MS);
        const check = () => {
          const found = find(chat.snapshot, chat);
          if (!found) return;
          clearTimeout(timer);
          waiters.delete(check);
          resolve(found);
        };
        waiters.add(check);
        check();
      });
      chat.session = await driver.codexDriver.open(context).catch(error => {
        throw fs.existsSync(failure) ? new Error(fs.readFileSync(failure, "utf8")) : error;
      });
      chat.pid = childPids().find(pid => !before.includes(pid));
      let sent = 0;
      chat.start = async (input, id = `client-${chats.length}-${++sent}`) => {
        await chat.session.send(typeof input === "string" ? { text: input } : input, id);
        return id;
      };
      chat.ended = count => chat.until((_, { events }) => events.filter(event => event.type === "turn-ended")[count - 1], `turn ${count} to end`);
      chat.turns = () => chat.events.filter(event => event.type === "turn-ended").length;
      /** Sends, waits for the turn to end and returns what it left behind. */
      chat.turn = async input => {
        const count = chat.turns();
        await chat.start(input);
        const { turnId, status } = await chat.ended(count + 1);
        return { status, items: chat.snapshot.items.filter(item => item.turnId === turnId) };
      };
      chat.request = type => chat.until(({ requests }) => requests.find(request => request.type === type), `a ${type} request`);
      chat.kill = () => {
        if (!live) return;
        process.kill(chat.pid, "SIGKILL");
        if (mode === "record") fs.appendFileSync(raw, '{"killed":true}\n');
      };
      return chat;
    },
    async dispose({ keep = false } = {}) {
      for (const chat of chats) if (chat.session) await chat.session.close().catch(() => undefined);
      model.close();
      // The terminal UI leaves a daemon of its own running in the lab's home.
      if (live) for (const pid of processes().filter(entry => entry.command.includes(dir)).map(entry => entry.pid)) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
      const failed = fs.existsSync(failure) ? fs.readFileSync(failure, "utf8") : "";
      const ids = new Map();
      if (keep) for (const [raw, fixture] of recordings) fs.writeFileSync(fixture, sanitize(fs.readFileSync(raw, "utf8"), lab, ids));
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
      assert.equal(failed, "", failed);
    },
  };
  return lab;
}

function processes() {
  return execFileSync("ps", ["-axwwo", "pid=,ppid=,command="], { encoding: "utf8" }).split("\n").flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)/.exec(line);
    return match ? [{ pid: Number(match[1]), parent: Number(match[2]), command: match[3] }] : [];
  });
}

const childPids = () => processes().filter(entry => entry.parent === process.pid && entry.command.includes("app-server")).map(entry => entry.pid);

module.exports = { createLab, processes, root };
