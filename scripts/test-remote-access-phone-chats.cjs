#!/usr/bin/env node
"use strict";

// Every chat on a paired phone (src/main/remote-access/phone-chats.ts): the
// real service, RPC session, chat engine and Studio's list of its chats, with
// a scripted agent, fake streams, and the window's answers written by hand.
// "Let other computers in" is never on here.
//
//   node scripts/test-remote-access-phone-chats.cjs [name filter]

const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { createWorld, loadStudio } = require("./chat-studio-harness.cjs");
const { waitUntil } = require("./wait-until.cjs");

const real = (name) => JSON.stringify(join(__dirname, "../src/main", name));
const STUBS = {
  storage: `export * from ${real("storage.ts")};
    export const loadState = async () => ({ workspaces: globalThis.__PHONE.workspaces });
    export const onStateSaved = (listener) => { globalThis.__PHONE.saved = listener; return () => {}; };`,
  "terminal-bridge": `export * from ${real("terminal-bridge.ts")};
    export const cachedStudioTerminalInventory = () => globalThis.__PHONE.tabs;
    export const requestTerminalOp = (op, params) => globalThis.__PHONE.window(op, params);`,
  "binary-resolver": `export * from ${real("binary-resolver.ts")};
    export const resolveBinary = async (command) => (command === "codex" ? "/bin/codex" : null);`,
  "chat-engine/ipc": `export * from ${real("chat-engine/ipc.ts")};
    export const chatRegistry = async () => globalThis.__PHONE.registry;
    export const openSessionChat = (request) => globalThis.__PHONE.open(request);`,
  "chat-engine/launch-trust": `export * from ${real("chat-engine/launch-trust.ts")};
    export const trustFolder = async (cwd) => { globalThis.__PHONE.trusted.push(cwd); };`,
};
const EXPORTS = `
  export * as rpc from "./remote-access/rpc";
  export { RemoteAccessService, CHAT_CALL_BURST } from "./remote-access/index";
  export { PhoneChats } from "./remote-access/phone-chats";
  export { createRemoteImageUpload } from "./remote-access/image-upload";
  export { phoneSessions } from "./remote-access/phone-sessions";
  export { phoneLimits, chosenAccount } from "./remote-access/phone-limits";
  export { orientationOf, seeThrough, turn } from "./remote-access/phone-picture";
  export { phonePage, phoneMcpApp } from "./chat-visuals/phone-page";
  export { followSettled, rememberSettled, settledPanes } from "./settled-agents";
  export { StudioChatsBackend } from "./computers/studio-chats";
  export { openSecretIds } from "./secret-request/open";
  export { applyChatEvent } from "@shared/chat-engine";
`;

const FRAME = 1024 * 1024;
const PNG = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(300_000, 7)]);
const said = (id, text, more = {}) => ({ type: "item", item: { id, turnId: null, at: 1_000, type: "assistant", text, streaming: false, ...more } });
const approval = (id, title) => ({ type: "request", request: {
  id, turnId: null, at: 2_000, type: "approval", kind: "command", title, options: [{ id: "yes", label: "Allow", role: "allow" }],
} });

const tests = [];
const test = (name, run) => tests.push([name, run]);
let mod;
let worlds = 0;

/** Studio with one running chat, one that rests, and a worktree. */
async function studio(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "codara-phone-chats-"));
  const prefix = `w${++worlds}`;
  const { registry, fake } = createWorld(mod, options);
  const listeners = new Set();
  const state = globalThis.__PHONE = {
    registry, told: [], hasWindow: true, trusted: [], asked: [], children: [], rested: [], pages: {}, open: (request) => registry.open(request),
    workspaces: [
      { id: "ws", name: "App", cwd: "/work/app", color: "#ff8800", icon: "cart", groupId: "web" },
      { id: "tree", name: "App fix", cwd: "/work/tree", copyBranch: { branch: "fix", repoCwd: "/work/app" } },
      { id: "lab", name: "Lab", cwd: "/work/lab", copyBranch: { branch: "lab", repoCwd: "/work/app/tools/lab" } },
      { id: "far", name: "Server", cwd: "ssh://host/srv" },
    ],
    tabs: [
      { paneId: `${prefix}-run`, tabId: "t1", workspaceId: "ws", title: "Running", chat: true },
      { paneId: `${prefix}-rest`, tabId: "t2", workspaceId: "tree", title: "Yesterday", chat: true, resting: { runtime: "codex", sessionId: "s-1" } },
      { paneId: `${prefix}-shell`, tabId: "t3", workspaceId: "ws", title: "zsh", profile: "shell" },
    ],
    async window(op, params) {
      state.asked.push([op, params]);
      if (op === "list") return state.tabs;
      if (op === "wakeAgent") {
        await registry.open({ runtime: "codex", cwd: "/work/tree", paneId: params.paneId, workspaceId: "tree", nativeSessionId: "s-1" });
        return { refused: null };
      }
      if (op === "closePane") {
        state.tabs = state.tabs.filter(({ paneId }) => paneId !== params.paneId);
        const chat = registry.peekPane(params.paneId);
        if (chat) await registry.close(chat.id, { force: true });
        return { closed: true };
      }
      throw new Error(`unexpected ${op}`);
    },
  };
  const backend = new mod.StudioChatsBackend();
  const phones = new mod.PhoneChats({
    backend: backend.backend, ready: () => backend.ready(), workspaces: () => backend.shown(),
    branch: async (cwd) => ({ "/work/app": "main", "/work/lab": "lab-2" })[cwd] ?? null, mergedInto: (id) => (id === "lab" ? "main" : undefined),
    organization: async () => ({ groups: [{ id: "web", name: "Websites", collapsed: true }], railOrder: ["web", "tree"] }),
    agents: async (runtimes) => runtimes.map((runtime) => ({
      runtime, favourites: ["m-2"], permissionModes: [{ id: "ask", label: "Ask" }], defaults: { model: "m-2" }, commands: [{ name: `${runtime}-help`, kind: "command" }],
      models: Array.from({ length: 3_000 }, (_, index) => ({ id: `m-${index}`, label: `Model ${index}`, efforts: [] })).reverse(),
    })),
    worktree: async (workspaceId) => {
      state.asked.push(["worktree", workspaceId]);
      state.workspaces = [...state.workspaces, { id: "made", name: "Made", cwd: "/work/made", copyBranch: { branch: "made", repoCwd: "/work/app" } }];
      state.saved({ workspaces: state.workspaces });
      return { ok: true, value: "made" };
    },
    close: (key, force) => backend.closeTab(key, force),
    asked: () => state.open ?? {},
    settled: mod.settledPanes,
    settle: mod.followSettled({
      events: (listener) => { state.stopSettled = mod.panes.onChatEvent(listener); }, paneOf: (id) => mod.panes.openChats().find((chat) => chat.id === id)?.paneId ?? null,
      tell: async (...change) => { state.told.push(change); return state.hasWindow; },
    }),
    sessions: {
      chat: mod.phoneSessions.chat,
      children: async () => state.children,
      saved: async (id) => ({ ok: true, value: { ...registry.peek(chatId).snapshot(), id: `saved:${id}`, state: "closed", items: state.rested } }),
      wake: (id) => registry.open({ runtime: "codex", cwd: "/work/app", paneId: id, workspaceId: "ws" }),
    },
    page: async (id) => state.pages[id] ?? null,
    shrink: async (url, full) => (url.startsWith("data:") ? `${full ? "full" : "small"} ${url}` : null),
    limits: async () => [],
    load: async () => ({ cpu: 12, memory: 41 }),
    tabOf: (key) => state.tabs?.find(({ paneId }) => paneId === key) ?? null,
    files: async (cwd) => { state.asked.push(["files", cwd]); return ["src/app.ts", "docs/my notes.md"].map((name) => ({ path: `${cwd}/${name}` })); },
    secret: async (...answer) => { state.asked.push(["secret", ...answer]); return answer[1] === "bad" ? { ok: false, error: "Only a value on one line can be saved here." } : { ok: true, value: undefined }; },
    useAccount: async (id) => {
      if (id === "broken") throw new Error("EACCES: open '/home/me/accounts.json'");
      state.asked.push(["account", id]);
      return id === "gone" ? { ok: false, error: "This account is no longer in Studio." } : { ok: true, value: { id } };
    },
    app: {
      callTool: async (...call) => {
        state.asked.push(call);
        await state.running;
        return call[4] ? { kind: "result", result: { content: [] } } : { kind: "ask", title: "Delete" };
      },
      readResource: async () => ({ contents: ["x".repeat(1024 * 1024)] }),
      setContext: async () => { throw new Error("Model context is too large."); },
    },
    events: (listener) => {
      listeners.add(listener);
      const stop = mod.panes.onChatEvent(listener);
      return () => { listeners.delete(listener); stop(); };
    },
  });
  const logged = [];
  const service = new mod.RemoteAccessService({
    remoteDir: join(dir, "remote"), deviceName: "Test", appVersion: "test", listWorkspaces: async () => [],
    phoneChats: phones,
    engineChats: mod.createRemoteEngineChats({
      chats: mod.panes.openChats, placement: (paneId) => (paneId === `${prefix}-run` ? { workspaceId: "ws", tabId: "t1" } : null),
      started: (id) => backend.backend.chat(id) ?? mod.phoneSessions.chat(id),
    }),
    beginImageUpload: (request) => mod.createRemoteImageUpload(join(dir, "pictures"), request),
    createTerminal: async () => { throw new Error("not used"); },
    log: (line) => logged.push(line),
  });
  const opened = await registry.open({ runtime: "codex", cwd: "/work/app", paneId: `${prefix}-run`, workspaceId: "ws" });
  assert.ok(opened.ok, opened.error);
  const agent = fake.last;
  const chatId = opened.value.id;

  let keys = 0;
  async function phone(key = ++keys) {
    const on = { data: [], close: [], error: [], drain: [] };
    const decoder = new mod.rpc.FrameDecoder();
    const stream = {
      remotePublicKey: Buffer.alloc(32, key), frames: [], stuck: false,
      write(data) { stream.frames.push(...decoder.push(data)); return !stream.stuck; },
      end() { for (const run of on.close) run(); },
      destroy() { for (const run of on.close) run(); },
      on(event, run) { on[event].push(run); },
      drain() { stream.stuck = false; for (const run of on.drain) run(); },
    };
    service.onAuthorizedStream(stream);
    let ids = 0;
    const ask = async (method, params = {}) => {
      const id = ++ids;
      for (const run of on.data) run(mod.rpc.encodeFrame({ id, method, params }));
      return waitUntil(() => stream.frames.find((frame) => frame.id === id), `the answer to ${method}`);
    };
    const call = async (method, params) => {
      const answer = await ask(method, params);
      assert.ok(answer.ok, `${method}: ${answer.error?.message}`);
      return answer.result;
    };
    const events = () => stream.frames.filter(({ event }) => event === "chats.event").map(({ payload }) => payload.envelope);
    await call("hello", { protocol: mod.rpc.RPC_PROTOCOL_VERSION, device: { publicKey: "claimed", name: "Phone", role: "phone", version: "1" } });
    return { stream, ask, call, events };
  }
  return {
    state, registry, fake, agent, chatId, phone, service, phones, listeners, logged, prefix,
    current: () => registry.peek(chatId).current,
    async end() {
      state.stopSettled();
      mod.rememberSettled([]);
      for (const chat of mod.panes.openChats()) await registry.close(chat.id, { force: true });
      await service.setEnabled(false).catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("the overview has every chat, also one that rests, and what a new one can start with", async (it) => {
  const { call } = await it.phone();
  it.agent.emit(said("a1", "Sub steps", { parentId: "x" }));
  it.agent.emit(said("a2", `Fixed\n  the ${"long ".repeat(100)}tail`, { at: 5_000 }));
  const seen = await call("chats.overview");
  assert.deepEqual(seen.workspaces, [{ id: "ws", name: "App", branch: "main", color: "#ff8800", icon: "cart", groupId: "web" }, { id: "tree", name: "App fix", branch: "fix", parentId: "ws" },
    { id: "lab", name: "Lab", branch: "lab-2", parentId: "ws", mergedInto: "main" }]);
  assert.deepEqual(seen.groups, [{ id: "web", name: "Websites", collapsed: true }]);
  assert.deepEqual(seen.railOrder, ["web", "tree"]);
  const [running, resting] = seen.chats;
  assert.deepEqual([running.key, running.workspaceId, running.state, running.at], [`${it.prefix}-run`, "ws", "idle", 5_000]);
  assert.match(running.detail, /^Fixed the long/);
  assert.equal(running.detail.length <= 140, true);
  assert.deepEqual(resting, { key: `${it.prefix}-rest`, workspaceId: "tree", runtime: "codex", title: "Yesterday", state: "resting", requests: 0,
    mention: { name: "Codex: Yesterday", link: `codara://tab/tree/t2/${it.prefix}-rest` } });
  assert.equal(seen.chats.length, 2);
  const [agent] = seen.agents;
  assert.deepEqual([agent.runtime, agent.favourites, agent.defaults, seen.agents.length], ["codex", ["m-2"], { model: "m-2" }, 1]);
  assert.ok(agent.models.length < 3_000 && agent.models.some(({ id }) => id === "m-2"), "a long list keeps the favourites");
  it.agent.emit(approval("r1", "npm publish"));
  const [asking] = (await call("chats.overview")).chats;
  assert.deepEqual([asking.requests, asking.detail], [1, "npm publish"]);
});

test("the phone sees how busy the computer is", async (it) => {
  const { call } = await it.phone();
  assert.deepEqual(await call("chats.load"), { cpu: 12, memory: 41 });
});

test("an agent that an agent started is read at rest without starting it, and woken for a message", async (it) => {
  const { call, events } = await it.phone();
  const key = "as-00000000-0000-4000-8000-000000000001";
  it.state.children = [{ id: key, runtime: "codex", title: "Look it up", status: "working", activity: "npm\n test", startedAt: 5, promptAt: 5, canStop: true, answer: "long" }];
  assert.deepEqual((await call("chats.children", { chatId: it.chatId })).children,
    [{ id: key, runtime: "codex", title: "Look it up", status: "working", detail: "npm test", startedAt: 5 }]);
  const resting = await call("chats.open", { key });
  assert.equal(resting.chatId, `saved:${key}`);
  assert.equal((await call("chats.follow", resting)).snapshot.state, "closed");
  it.state.rested = Array.from({ length: 70 }, (_, index) => ({ id: `s${index}`, turnId: null, at: index, type: "assistant", text: `${index}`, streaming: false }));
  const { snapshot } = await call("chats.follow", resting);
  assert.equal(snapshot.earlier, true);
  const older = await call("chats.earlier", { ...resting, itemId: snapshot.items[0].id });
  assert.deepEqual([older.items.length + snapshot.items.length, older.items[0].id, older.earlier], [70, "s0", false]);
  assert.equal((await call("chats.children", resting)).children.length, 1);
  assert.equal(it.fake.running(), 1, "reading it started nothing");

  const { chatId } = await call("chats.open", { key, wake: true });
  assert.equal(it.fake.running(), 2);
  assert.equal((await call("chats.open", { key })).chatId, chatId);
  assert.equal((await call("chats.follow", resting)).snapshot.id, chatId, "it runs by now, so it is followed live");
  await call("chats.post", { chatId, clientId: "c-1", text: "Go on" });
  it.fake.last.turn("t1");
  await waitUntil(() => events().some(({ id, event }) => id === chatId && event.type === "turn-started"), "its events");
  await call("chats.stop", { chatId });
  assert.equal(it.fake.last.named("stop").length, 1);
  assert.ok(!(await call("chats.overview")).chats.some((chat) => chat.key === key), "it stays with the chat that started it");
});

test("a page comes in parts that fit, and a changed one has another version", async (it) => {
  const { call, ask } = await it.phone();
  const page = `<p>${"\u0001é😀".repeat(300_000)}</p>`;
  it.state.pages.v1 = page;
  let text = "";
  const versions = new Set();
  for (let size = 1; text.length < size;) {
    const part = await call("chats.visual", { visualId: "v1", theme: {}, at: text.length });
    ({ size } = part);
    versions.add(part.version);
    text += part.text;
  }
  assert.ok(text === page && versions.size === 1);
  it.state.pages.v1 = "<p>new</p>";
  assert.ok(!versions.has((await call("chats.visual", { visualId: "v1", theme: {} })).version));
  assert.match((await ask("chats.visual", { visualId: "gone", theme: {} })).error.message, /no longer saved/);
});

test("a picture of a message comes small or whole, also of an agent at rest, and only from its own chat", async (it) => {
  const { call, ask } = await it.phone();
  const url = `data:image/png;base64,${"A".repeat(900_000)}`;
  const message = (id, images) => ({ id, turnId: null, at: 1, type: "user", text: "Look", delivery: "sent", images });
  it.agent.emit({ type: "item", item: message("u1", [{ id: "p1", name: "a.png", mime: "image/png", url }, { id: "p2", name: "b.png", mime: "image/png" }]) });
  const about = { chatId: it.chatId, itemId: "u1", imageId: "p1" };
  const { snapshot } = await call("chats.follow", { chatId: it.chatId });
  assert.deepEqual(snapshot.items.find(({ id }) => id === "u1").images[0], { id: "p1", name: "a.png", mime: "image/png" });
  let text = "";
  for (let size = 1; text.length < size;) {
    const part = await call("chats.picture", { ...about, full: true, at: text.length });
    ({ size } = part);
    text += part.text;
  }
  assert.ok(text === `full ${url}`);
  assert.match((await call("chats.picture", about)).text, /^small data:/);
  assert.match((await ask("chats.picture", { ...about, imageId: "p2" })).error.message, /not kept/);
  assert.match((await ask("chats.picture", { ...about, itemId: "elsewhere" })).error.message, /not kept/);

  const key = "as-00000000-0000-4000-8000-000000000003";
  it.state.rested = [message("s1", [{ id: "p1", name: "c.png", mime: "image/png", url: "data:image/png;base64,BB" }])];
  const resting = await call("chats.open", { key });
  assert.equal((await call("chats.picture", { ...resting, itemId: "s1", imageId: "p1" })).text, "small data:image/png;base64,BB");
  assert.equal(it.fake.running(), 1, "looking at it started nothing");
});

test("a finished chat that asked something waits for the user on the phone too", async (it) => {
  const { call } = await it.phone();
  const key = `${it.prefix}-run`;
  const shown = async () => (await call("chats.overview")).chats.find((chat) => chat.key === key);
  const before = await shown();
  assert.equal(before.state, "idle");
  it.state.open = { [key]: "Paint the gate green?" };
  assert.deepEqual(await shown(), { ...before, state: "waiting", detail: "Paint the gate green?" });
  it.state.open = {};
  assert.deepEqual(await shown(), before);
});

test("the phone settles a chat and takes it back", async (it) => {
  const { call, ask } = await it.phone();
  const key = `${it.prefix}-run`;
  const settled = async () => (await call("chats.overview")).settled;
  mod.rememberSettled(["closed-long-ago"]);
  assert.deepEqual(await settled(), [], "one that is no longer a chat is left out");
  assert.deepEqual(await call("chats.settle", { key, settled: true }), {});
  assert.deepEqual(await settled(), [key]);
  await call("chats.settle", { key, settled: false });
  assert.deepEqual(await settled(), []);
  assert.ok((await ask("chats.settle", { key: "someone-else", settled: true })).error);
  assert.ok((await ask("chats.settle", { key })).error);
  it.state.hasWindow = false;
  assert.match((await ask("chats.settle", { key, settled: true })).error.message, /window/);
  assert.deepEqual(await settled(), []);
});

test("new work brings a settled chat back while no window looks", async (it) => {
  const { call } = await it.phone();
  const key = `${it.prefix}-run`;
  const settled = mod.settledPanes;
  for (const news of [{ type: "turn-started", turnId: "t1", at: 9_000 }, approval("r1", "npm publish"), { type: "turn-ended", turnId: "t1", status: "done" }, { type: "patch", patch: { state: "failed" } }]) {
    await call("chats.settle", { key, settled: true });
    it.agent.emit(said("a1", "Still on the same turn"));
    assert.deepEqual(settled(), [key], "more words are not news");
    it.agent.emit(news);
    assert.deepEqual(settled(), [], news.type);
    assert.deepEqual(it.state.told.at(-1), [key, true], "the window decides for itself");
    mod.rememberSettled([key]);
    assert.deepEqual(settled(), [], "the same list from the window changes nothing");
  }
  mod.rememberSettled([]);
  mod.rememberSettled([key]);
  assert.deepEqual(settled(), [key], "settled anew on the computer");
});

test("the phone changes which account new chats use", async (it) => {
  const { call, ask } = await it.phone();
  assert.deepEqual(await call("chats.useAccount", { accountId: "a-2" }), {});
  assert.deepEqual(it.state.asked.at(-1), ["account", "a-2"]);
  assert.match((await ask("chats.useAccount", { accountId: "gone" })).error.message, /no longer in Studio/);
  assert.doesNotMatch((await ask("chats.useAccount", { accountId: "broken" })).error.message, /home/);
  assert.ok((await ask("chats.useAccount", {})).error);

  const account = (id, more) => ({ id, provider: "anthropic", label: id, isDefault: false, connected: true, expired: false, canRefresh: true, expiresAt: null, cliProfileId: `cli-${id}`, ...more });
  const all = [
    account("good"), account("cora-only", { cliProfileId: undefined }), account("expired", { expired: true, canRefresh: false }),
    account("system", { builtIn: true, coraHalf: "none", connected: false, terminal: { connected: true } }),
    account("out", { builtIn: true, coraHalf: "none", connected: false, terminal: { connected: false } }),
  ];
  assert.deepEqual([...all.map(({ id }) => id), "gone"].filter((id) => mod.chosenAccount(all, id).ok), ["good", "system"]);
  assert.match(mod.chosenAccount(all, "cora-only").error, /Share it with Claude Code/);
  const usage = all.map(({ id }) => ({ profileId: id, provider: "anthropic", label: id, isDefault: false, windows: [], checkedAt: "", status: id === "system" || id === "out" ? "not_connected" : "ok" }));
  const shown = mod.phoneLimits({ checkedAt: "", providers: [], profiles: usage }, all, { state: "unknown" }, 10);
  assert.deepEqual(shown.map(({ id, blocked }) => [id, !blocked]), [["good", true], ["cora-only", false], ["expired", false], ["system", true]]);
});

test("a photo is turned upright and a see-through picture is noticed", () => {
  // a b c      d a
  // d e f  ->  e b   (6: turn it a quarter to the right)
  //            f c
  const pixels = (text) => Buffer.from([...text].flatMap((letter) => [letter.charCodeAt(0), 0, 0, 255]));
  const turned = (orientation) => {
    const { bitmap, width, height } = mod.turn(pixels("abcdef"), { width: 3, height: 2 }, orientation);
    return `${width}x${height} ${[...bitmap].filter((_, index) => index % 4 === 0).map((code) => String.fromCharCode(code)).join("")}`;
  };
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8].map(turned),
    ["3x2 abcdef", "3x2 cbafed", "3x2 fedcba", "3x2 defabc", "2x3 adbecf", "2x3 daebfc", "2x3 fcebda", "2x3 cfbead"]);
  const exif = (value) => Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0, 34, ...Buffer.from("Exif\0\0MM\0*", "latin1"), 0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, value, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual([exif(6), exif(1), exif(6).subarray(0, 20), Buffer.from("none")].map(mod.orientationOf), [6, 1, 1, 1]);
  assert.deepEqual([mod.seeThrough(pixels("ab")), mod.seeThrough(Buffer.from([1, 1, 1, 255, 1, 1, 1, 0]))], [false, true]);
});

test("the policy of a page for the phone comes before anything the page brings", async () => {
  const about = { id: "v1", title: "T", at: 1 };
  const made = (visual, more) => mod.phonePage({ ...about, ...visual }, { theme: { appearance: "light" }, content: null, state: null, network: true, ...more });
  const page = made({ kind: "html" }, { content: "<script>mine()</script>", network: false });
  const policy = page.indexOf('<meta http-equiv="Content-Security-Policy"');
  assert.ok(policy > 0 && policy < page.indexOf("<script"));
  assert.ok(!/https:/.test(page.slice(policy, page.indexOf(">", policy))), "no network when the user turned it off");
  const chart = made({ kind: "card", card: { type: "chart", chart: "pie", x: ['a"><script>bad()'], series: [{ name: "N", values: [1] }] } });
  assert.ok(chart.includes('chart="bar"') && !chart.includes("<script>bad()"));
  const gallery = made({ kind: "card", card: { type: "gallery", images: [{ path: "/a.png", caption: "<b>{{x}}" }] } }, { images: ["data:image/png;base64,AA"] });
  assert.ok(gallery.includes("data:image/png;base64,AA") && gallery.includes("&lt;b>{{x}}"));
  assert.equal(made({ kind: "mcp-app", server: "s", tool: "t", resourceUri: "u" }), null);
});

test("an agent's session that has a tab wakes like every other tab", async (it) => {
  const { call } = await it.phone();
  const key = "as-00000000-0000-4000-8000-000000000002";
  it.state.tabs = it.state.tabs.map((tab) => (tab.paneId === `${it.prefix}-rest` ? { ...tab, paneId: key } : tab));
  const { chatId } = await call("chats.open", { key });
  assert.ok(!chatId.startsWith("saved:"));
  assert.equal(it.fake.running(), 2);
});

test("a tool of an MCP App runs only once the phone says the user approved it", async (it) => {
  const { call, ask } = await it.phone();
  const about = { chatId: it.chatId, visualId: "v1" };
  const tool = { ...about, tool: "delete", args: { id: 1 } };
  it.registry.peek(it.chatId).showVisual({ id: "v1", title: "Files", at: 1, kind: "mcp-app", server: "files", tool: "list", resourceUri: "ui://files", toolItemId: "t" });
  assert.deepEqual(await call("chats.app", { ...tool, approved: "yes" }), { value: { kind: "ask", title: "Delete" } });
  assert.equal((await call("chats.app", { ...tool, approved: true, once: "o1" })).value.kind, "result");
  let finish;
  it.state.running = new Promise((resolve) => { finish = resolve; });
  const before = it.state.asked.length;
  const slow = call("chats.app", { ...tool, approved: true, once: "slow" });
  await waitUntil(() => it.state.asked.length === before + 1, "the slow tool to start");
  const runs = before + 1;
  const again = [call("chats.app", { ...tool, approved: true, once: "slow" }), call("chats.app", { ...tool, approved: true, once: "o1" })];
  finish();
  await Promise.all([slow, ...again]);
  assert.equal(it.state.asked.length, runs, "a repeat after a lost answer ran the tool again");
  assert.ok((await ask("chats.app", { ...tool, approved: true })).error, "an approved call needs an id");
  assert.match((await ask("chats.app", { ...tool, visualId: "elsewhere" })).error.message, /not in this chat/);
  assert.ok((await ask("chats.app", { ...about, tool: 5 })).error, "it must not clear the app's note");
  assert.ok((await ask("chats.app", { ...about, context: [] })).error);
  assert.equal(it.state.asked.length, runs);
  assert.deepEqual(it.state.asked.at(-1), [it.chatId, "v1", "delete", { id: 1 }, true]);
  assert.match((await ask("chats.app", { ...about, uri: "ui://big" })).error.message, /too large/);
  assert.match((await ask("chats.app", { ...about, context: {} })).error.message, /Model context/);

  const app = JSON.parse(mod.phoneMcpApp("files", JSON.stringify({ html: "<!doctype html><script>mine()</script>", csp: { connectDomains: ["https://a.example"] }, arguments: { a: 1 } }), {}, false, "1"));
  assert.ok(app.html.indexOf("Content-Security-Policy") < app.html.indexOf("<script"));
  assert.ok(app.html.includes("connect-src 'none'") && app.arguments.a === 1);
});

test("every connected subscription says what it used", async () => {
  const general = (id, label, usedPercent, more) => ({ id, label, usedPercent, remainingPercent: 100 - usedPercent, scope: { kind: "general" }, ...more });
  const profile = (profileId, more) => ({ profileId, provider: "anthropic", label: profileId, isDefault: false, status: "ok", windows: [], checkedAt: "", ...more });
  const list = mod.phoneLimits({ checkedAt: "", providers: [], profiles: [
    profile("work", { isDefault: true, windows: [general("a", "5-hour", 38, { resetsAt: "2027-01-01T10:00:00Z" }), general("b", "7-day", 130), { ...general("c", "Code review 7-day", 1), scope: { kind: "code_review" } }] }),
    profile("old", { status: "expired" }), profile("none", { status: "not_connected" }),
  ] }, [], { state: "signed-in", email: "me", quotas: [{ group: "Gemini models", window: "five-hour", remaining: 0.25, resetAt: 50 }, { group: "Gemini models", window: "weekly", remaining: 0.5, resetAt: 5 }] }, 10);
  assert.deepEqual(list.map(({ id, active, limits }) => [id, active, ...limits.map(({ label, usedPercent }) => `${label} ${usedPercent}`)]),
    [["work", true, "5-hour 38", "Week 100"], ["old", false], ["antigravity", true, "Gemini 5-hour 75"]]);
  assert.equal(list[0].limits[0].resetsAt, Date.parse("2027-01-01T10:00:00Z"));
  assert.ok(list[1].problem);
  const old = mod.phoneLimits({ checkedAt: "", providers: [], profiles: [profile("work", { staleReason: "Claude is busy.", checkedAt: "2027-01-01T10:00:00Z" })] }, [], { state: "unknown" }, 10);
  assert.match(old[0].problem, /Read at .*busy/);
  assert.throws(() => mod.phoneLimits({ checkedAt: "", profiles: [], providers: [{ status: "error" }] }, [], { state: "unknown" }, 10));
});

test("a chat that rests is opened once, and both can be closed", async (it) => {
  const { call, ask } = await it.phone();
  const { chatId } = await call("chats.open", { key: `${it.prefix}-rest` });
  assert.equal((await call("chats.open", { key: `${it.prefix}-rest` })).chatId, chatId);
  assert.equal(it.fake.running(), 2);
  it.agent.turn("t1");
  const busy = await ask("chats.close", { key: `${it.prefix}-run` });
  assert.match(busy.error.message, /still working/);
  it.agent.end("t1");
  await call("chats.close", { key: `${it.prefix}-rest` });
  it.state.tabs.push({ paneId: "p-old", tabId: "t9", workspaceId: "ws", chat: true, resting: { runtime: "codex", sessionId: "s-2" } });
  await call("chats.close", { key: "p-old" });
  assert.deepEqual((await call("chats.overview")).chats.map(({ key }) => key), [`${it.prefix}-run`]);
});

test("a start asked again joins the same chat, which can be stopped before it has a tab", async (it) => {
  const { call } = await it.phone();
  const start = (once) => call("chats.start", { once, workspaceId: "ws", runtime: "codex", settings: { model: "m-2" } });
  const [first, second] = await Promise.all([start("o-1"), start("o-1")]);
  assert.deepEqual([second, await start("o-1"), it.fake.running()], [first, first, 2]);
  assert.equal(it.fake.last.context.request.settings.model, "m-2");
  it.fake.last.turn("t1");
  await call("chats.stop", { chatId: first.chatId });
  assert.equal(it.fake.last.named("stop").length, 1);
  assert.notEqual((await start("o-2")).key, first.key);
});

test("a folder that is not trusted asks first, and its worktree is made once", async (it) => {
  const { ask, call } = await it.phone();
  it.state.open = async (request) => (it.state.trusted.includes(request.cwd) ? it.registry.open(request)
    : { ok: false, error: "Trust this folder first.", needsTrust: true });
  const params = { once: "o-1", workspaceId: "ws", runtime: "codex", newWorktree: true };
  assert.deepEqual((await ask("chats.start", params)).error, { code: "needs-trust", message: "Trust this folder first." });
  await call("chats.trust", { workspaceId: "ws" });
  const { chatId } = await call("chats.start", params);
  assert.equal(it.registry.peek(chatId).current.cwd, "/work/made");
  assert.equal(it.state.asked.filter(([op]) => op === "worktree").length, 1);
});

test("a phone removed while its worktree is made starts nothing", async (it) => {
  const { ask, stream } = await it.phone();
  const { worktree } = it.phones.deps;
  let made;
  it.phones.deps.worktree = async (from) => {
    await new Promise((resolve) => { made = resolve; });
    return worktree(from);
  };
  const start = { once: "o-1", workspaceId: "ws", runtime: "codex", newWorktree: true };
  void ask("chats.start", start).catch(() => undefined);
  void ask("chats.start", start).catch(() => undefined);
  await waitUntil(() => made, "the worktree");
  await it.service.revokeDevice(stream.remotePublicKey.toString("base64"));
  // The same key may be paired again meanwhile.
  await it.phone(1);
  made();
  await waitUntil(() => it.state.asked.some(([op]) => op === "worktree"), "the worktree to be there");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(it.fake.running(), 1);
});

test("a worktree the user removed does not keep the next one from being trusted", async (it) => {
  const { ask, call } = await it.phone();
  it.state.open = async (request) => (it.state.trusted.includes(request.cwd) ? it.registry.open(request)
    : { ok: false, error: "Trust this folder first.", needsTrust: true });
  const start = (once) => ask("chats.start", { once, workspaceId: "ws", runtime: "codex", newWorktree: true });
  assert.equal((await start("o-1")).error.code, "needs-trust");
  it.phones.deps.worktree = async () => {
    it.state.saved({ workspaces: it.state.workspaces.map((each) => (each.id === "made" ? { ...each, id: "next", cwd: "/work/next" } : each)) });
    return { ok: true, value: "next" };
  };
  assert.equal((await start("o-2")).error.code, "needs-trust");
  await call("chats.trust", { workspaceId: "ws" });
  assert.equal((await start("o-2")).ok, true);
});

test("a chat that rests is listed also while main has no copy of the panes", async (it) => {
  const { call } = await it.phone();
  const { window, tabs } = it.state;
  it.state.window = async (op, params) => (op === "list" ? tabs : window(op, params));
  it.state.tabs = null;
  assert.equal((await call("chats.overview")).chats.length, 2);
});

test("a followed chat arrives live and ends up the same; unfollow and a lost connection end it", async (it) => {
  const one = await it.phone();
  const other = await it.phone();
  assert.equal(it.listeners.size, 0, "nothing is followed yet");
  let { snapshot } = await one.call("chats.follow", { chatId: it.chatId });
  it.agent.turn("t1");
  it.agent.emit(said("a1", "Hel", { streaming: true }));
  it.agent.emit({ type: "delta", itemId: "a1", text: "lo" });
  it.agent.end("t1");
  await waitUntil(() => one.events().some(({ event }) => event.type === "turn-ended"), "the turn to end");
  for (const envelope of one.events()) {
    assert.equal(envelope.seq, snapshot.seq + 1, "no gap");
    snapshot = mod.applyChatEvent(snapshot, envelope);
  }
  const text = (items) => items.find(({ id }) => id === "a1").text;
  assert.deepEqual([text(snapshot.items), other.events().length], [text(it.current().items), 0]);

  await one.call("chats.unfollow", { chatId: it.chatId });
  assert.equal(it.listeners.size, 0);
  const before = one.events().length;
  it.agent.emit(said("a2", "unseen"));
  await other.call("chats.follow", { chatId: it.chatId });
  other.stream.destroy();
  it.agent.emit(said("a3", "unseen"));
  assert.deepEqual([one.events().length, other.events().length, it.listeners.size], [before, 0, 0]);
});

test("text longer than a phone gets grows live to the same cut", async (it) => {
  const { call, events } = await it.phone();
  it.agent.emit(said("a1", "x".repeat(15_990), { streaming: true }));
  let { snapshot } = await call("chats.follow", { chatId: it.chatId });
  for (const text of ["y".repeat(20), "z".repeat(20)]) {
    const { length } = events();
    it.agent.emit({ type: "delta", itemId: "a1", text });
    await waitUntil(() => events().length > length, "the text");
  }
  for (const envelope of events()) snapshot = mod.applyChatEvent(snapshot, envelope);
  const again = await call("chats.follow", { chatId: it.chatId });
  assert.equal(snapshot.items[0].text, again.snapshot.items[0].text);
  assert.equal(snapshot.items[0].text.length, 16_000);
});

test("an approval too large for a phone leaves a gap, and is never shortened", async (it) => {
  const { call, events } = await it.phone();
  const { snapshot } = await call("chats.follow", { chatId: it.chatId });
  it.agent.emit(approval("r1", "y".repeat(300_000)));
  await waitUntil(() => events().length, "a sign of the gap");
  assert.ok(events().every(({ event }) => event.type !== "request"));
  assert.ok(events().some(({ seq }) => seq > snapshot.seq && seq !== snapshot.seq + 1));
  const again = await call("chats.follow", { chatId: it.chatId });
  assert.deepEqual([again.snapshot.requests, again.pendingOnComputer], [[], 1]);
});

test("a phone that falls behind gets no more events until it can take them", async (it) => {
  const { call, events, stream } = await it.phone();
  await call("chats.follow", { chatId: it.chatId });
  stream.stuck = true;
  for (let index = 0; index < 200; index++) it.agent.emit(said(`a${index}`, "x".repeat(15_000)));
  const { length } = events();
  assert.ok(length > 0 && length < 120, `${length} events`);
  stream.drain();
  assert.equal(events().length, length + 1);
  assert.ok(events().at(-1).seq > events().at(-2).seq + 1, "it sees the gap");
  const { snapshot } = await call("chats.follow", { chatId: it.chatId });
  assert.deepEqual([snapshot.items.at(-1).id, snapshot.earlier], ["a199", true]);
  const older = await call("chats.earlier", { chatId: it.chatId, itemId: snapshot.items[0].id });
  assert.equal(Number(older.items.at(-1).id.slice(1)), Number(snapshot.items[0].id.slice(1)) - 1);
  it.agent.emit(said("last", "live again"));
  assert.equal(events().at(-1).event.item.id, "last");
});

test("a snapshot fits a frame however much its chat holds", async (it) => {
  const { call, stream, events } = await it.phone();
  const nasty = "\u0001".repeat(300);
  for (let index = 0; index < 100; index++) it.agent.emit(said(`a${index}`, "é\u0001".repeat(9_000)));
  it.agent.emit(approval("r1", "y".repeat(150_000)));
  it.agent.emit({ type: "patch", patch: {
    models: Array.from({ length: 5_000 }, (_, index) => ({ id: `m-${index}`, label: nasty, efforts: [] })),
    commands: Array.from({ length: 5_000 }, (_, index) => ({ name: `c-${index}`, kind: "skill", description: nasty })),
  } });
  const { snapshot, pendingOnComputer } = await call("chats.follow", { chatId: it.chatId });
  assert.deepEqual([snapshot.earlier, pendingOnComputer, snapshot.requests.length], [true, 0, 1]);
  const huge = (id, item) => it.agent.emit({ type: "item", item: { id, turnId: null, at: 1_000, ...item } });
  const text = "\u0001".repeat(9_000);
  const { length } = events();
  huge("b1", { type: "todo", steps: Array.from({ length: 300 }, () => ({ text, status: "done" })) });
  huge("b2", { type: "user", text: "look", files: Array.from({ length: 900 }, () => text), delivery: "sent" });
  huge("b3", { type: "tool", kind: "edit", title: text, status: "done", output: text, changes: Array.from({ length: 30 }, () => ({ path: text, kind: "edit", diff: text })) });
  assert.deepEqual(events().slice(length).map(({ event }) => [event.item?.id, event.item?.clipped]), [["b1", true], ["b2", true], ["b3", true]]);
  assert.equal((await call("chats.follow", { chatId: it.chatId })).snapshot.items.at(-1).id, "b3");
  assert.ok(stream.frames.every((frame) => Buffer.byteLength(JSON.stringify(frame)) <= FRAME));
});

test("a message arrives once with its picture, waits its turn, and comes back once", async (it) => {
  const { call, ask } = await it.phone();
  const { uploadId } = await call("files.imageUpload.begin", { workspaceId: "ws", name: "shot.png", mimeType: "image/png", size: PNG.length });
  for (let offset = 0; offset < PNG.length; offset += 150_000) {
    await call("files.imageUpload.chunk", { uploadId, offset, data: PNG.subarray(offset, offset + 150_000).toString("base64") });
  }
  const { imageId } = await call("files.imageUpload.finish", { uploadId });
  const post = { chatId: it.chatId, clientId: "c-1", text: "What is this?", imageIds: [imageId] };
  assert.deepEqual(await call("chats.post", post), { delivery: "accepted" });
  assert.deepEqual(await call("chats.post", post), { delivery: "accepted" });
  const sends = it.agent.named("send");
  assert.equal(sends.length, 1);
  assert.ok(Buffer.from(sends[0].args[0].images[0].bytes).equals(PNG));
  assert.equal((await ask("chats.post", { ...post, clientId: "c-2", imageIds: ["other"] })).error.code, "invalid-params");
  const stranger = await it.phone();
  assert.equal((await stranger.ask("chats.post", { ...post, clientId: "c-3" })).error.code, "invalid-params", "a picture is its phone's own");

  it.agent.turn("t1");
  assert.deepEqual(await call("chats.post", { ...post, clientId: "c-4", text: "Later" }), { delivery: "queued" });
  const [queued] = it.current().queue;
  const shown = (await call("chats.follow", { chatId: it.chatId })).snapshot.queue;
  assert.deepEqual(shown.map(({ text, imageCount, images }) => ({ text, imageCount, images })), [{ text: "Later", imageCount: 1, images: undefined }]);
  const back = { chatId: it.chatId, queuedId: queued.id, once: "u-1" };
  assert.deepEqual(await call("chats.unqueue", back), { text: "Later", imageCount: 1 });
  assert.deepEqual(await call("chats.unqueue", back), { text: "Later", imageCount: 1 });
  assert.equal((await ask("chats.unqueue", { ...back, once: "u-2" })).ok, false);
});

test("the phone finds files and commands, and a named file goes with the message", async (it) => {
  const { call, ask } = await it.phone();
  const found = async (query, where = { chatId: it.chatId }) => (await call("chats.files", { ...where, query })).files.map(({ path }) => path);
  assert.deepEqual(await found("app"), ["src/app.ts"]);
  assert.deepEqual(await found("src"), ["src/", "src/app.ts"]);
  assert.equal(it.state.asked.filter(([op]) => op === "files").length, 1, "one walk for all the letters");
  assert.deepEqual(await found("notes", { workspaceId: "tree" }), ["docs/my notes.md"]);
  assert.deepEqual(it.state.asked.at(-1), ["files", "/work/tree"]);
  assert.ok((await ask("chats.files", { workspaceId: "nowhere", query: "" })).error);

  await call("chats.post", { chatId: it.chatId, clientId: "c-1", text: 'Read @src/app.ts and @"docs/my notes.md"' });
  assert.deepEqual(it.agent.named("send")[0].args[0].files, ["/work/app/src/app.ts", "/work/app/docs/my notes.md"]);

  const commands = async (workspaceId, runtime = "codex") => (await call("chats.commands", { workspaceId, runtime })).commands.map(({ name }) => name);
  assert.deepEqual(await commands("ws"), ["codex-help"]);
  it.agent.emit({ type: "patch", patch: { commands: [{ name: "review", kind: "skill" }, { name: "deploy", kind: "skill", scope: "project" }] } });
  assert.deepEqual(await commands("ws"), ["review", "deploy"]);
  assert.deepEqual(await commands("tree"), ["review", "deploy"], "a worktree has those of its repository");
  assert.deepEqual(await commands("far"), ["codex-help"]);
  assert.ok((await call("chats.overview")).agents.every((agent) => !("commands" in agent)));
});

test("a secret is answered from the phone and is in nothing the phone gets", async (it) => {
  const { call, ask, stream } = await it.phone();
  const card = { type: "secret", name: "API_KEY", reason: "To send the mail.", file: "/work/app/.env", shown: ".env", outside: false };
  const show = (more) => it.registry.peek(it.chatId).showVisual({ id: "s1", title: "Secret: API_KEY", at: 1, kind: "card", card: { ...card, ...more } });
  mod.openSecretIds.add("s1");
  show();
  const shown = async () => (await call("chats.follow", { chatId: it.chatId })).snapshot.items.at(-1);
  assert.deepEqual((await shown()).secret, { id: "s1", name: "API_KEY", reason: "To send the mail.", file: ".env", outside: false });
  const listed = async () => (await call("chats.overview")).chats.find(({ key }) => key === `${it.prefix}-run`);
  assert.deepEqual([(await listed()).state, (await listed()).detail], ["waiting", "API_KEY is needed"]);
  const answer = { chatId: it.chatId, secretId: "s1" };
  assert.match((await ask("chats.secret", { ...answer, value: "bad" })).error.message, /one line/);
  assert.ok((await ask("chats.secret", answer)).error, "no value is not a skip");
  assert.ok((await ask("chats.secret", { ...answer, secretId: "s2", value: "x" })).error, "of another chat");
  assert.deepEqual(await call("chats.secret", { ...answer, value: "hunter2" }), {});
  assert.deepEqual(it.state.asked.at(-1), ["secret", "s1", "hunter2"]);
  mod.openSecretIds.delete("s1");
  show({ outcome: "saved" });
  assert.equal((await listed()).state, "idle");
  const done = await shown();
  assert.deepEqual(await call("chats.secret", { ...answer, value: "hunter2" }), {}, "asked again after a lost answer");
  assert.equal(it.state.asked.filter(([op]) => op === "secret").length, 2);
  assert.deepEqual([done.secret, done.text], [undefined, "API_KEY was saved on your computer."]);
  assert.ok(!JSON.stringify([stream.frames, it.logged]).includes("hunter2"));
});

test("a chat is set up and compacted, and what is wrong is refused in words", async (it) => {
  it.fake.auto.add("compact");
  const { call, ask } = await it.phone();
  await call("chats.configure", { chatId: it.chatId, settings: { model: "m-2", effort: "high", permissionMode: "ask" } });
  assert.equal(it.current().settings.model, "m-2");
  await call("chats.compact", { chatId: it.chatId });
  assert.equal(it.agent.named("compact").length, 1);
  for (const [method, params] of [
    ["chats.start", { workspaceId: "ws", runtime: "codex" }], ["chats.start", { once: "o", workspaceId: "ws", runtime: "bash" }],
    ["chats.post", { chatId: it.chatId, text: "no id" }], ["chats.post", { chatId: it.chatId, clientId: "c", text: " " }],
    ["chats.post", { chatId: it.chatId, clientId: "c", text: "x", skill: { name: "none", path: "/etc/passwd" } }],
    ["chats.configure", { chatId: it.chatId, settings: 5 }], ["chats.unqueue", { chatId: it.chatId, queuedId: "q" }], ["chats.follow", {}],
  ]) assert.equal((await ask(method, params)).error?.code, "invalid-params", `${method} ${JSON.stringify(params)}`);
  assert.match((await ask("chats.follow", { chatId: "gone" })).error.message, /no longer open/);
  it.state.open = async () => { throw new Error("ENOENT /home/someone/secret"); };
  const failed = await ask("chats.start", { once: "o-9", workspaceId: "ws", runtime: "codex" });
  assert.deepEqual([failed.error.code, /secret/.test(failed.error.message + it.logged.join())], ["internal", false]);
});

test("each phone has its own budget, and a removed one gets nothing more", async (it) => {
  const phone = await it.phone();
  const other = await it.phone();
  await phone.call("chats.follow", { chatId: it.chatId });
  const answers = await Promise.all(Array.from({ length: 31 }, () => phone.ask("chats.unfollow", { chatId: "x" })));
  assert.ok(answers.every(({ ok }) => ok));
  let refused;
  for (let index = 0; index < 5_000 && !refused; index++) {
    const answer = await phone.ask("chats.unfollow", { chatId: "x" });
    if (!answer.ok) refused = answer.error.code;
  }
  assert.equal(refused, "rate-limited");
  assert.ok((await other.ask("chats.overview")).ok);
  await it.service.revokeDevice(phone.stream.remotePublicKey.toString("base64"));
  const { length } = phone.stream.frames;
  it.agent.emit(said("a1", "after"));
  assert.deepEqual([phone.stream.frames.length, phone.events().length, it.listeners.size], [length, 0, 0]);
});

test("a phone of an older version reads and writes as before", async (it) => {
  const { call } = await it.phone();
  assert.deepEqual((await call("chats.list")).chats.map(({ chatId }) => chatId), [it.chatId]);
  assert.deepEqual(await call("chats.send", { chatId: it.chatId, message: "hello", clientMessageId: "m-1" }), { delivery: "accepted" });
  assert.equal((await call("chats.read", { chatId: it.chatId })).chat.items.at(-1).text, "hello");
});

async function main() {
  ({ mod } = await loadStudio({ exports: EXPORTS, stubs: STUBS }));
  for (const [name, run] of tests.filter(([name]) => name.includes(process.argv[2] ?? ""))) {
    const world = await studio();
    try {
      await run(world);
    } finally {
      await world.end();
    }
    console.log(`ok - ${name}`);
  }
}

main().then(() => process.exit(0), (error) => {
  console.error(error);
  process.exit(1);
});
