#!/usr/bin/env node
"use strict";

// The edges of the chat engine: what the renderer may send
// (chat-engine/ipc-input.ts), the channels it goes through (ipc.ts), what is
// kept on disk (store.ts), and what an agent is started with (launch.ts).
//
//   node scripts/test-chat-engine-input.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { build } = require("esbuild");
const { createFakeDriver } = require("./chat-engine-fake-driver.cjs");

const ROOT = path.resolve(__dirname, "..");
const OUT = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "codara-chat-input-"));
process.on("exit", () => fs.rmSync(OUT, { recursive: true, force: true }));
const pass = (name) => console.log(`PASS ${name}`);
const source = (...parts) => path.join(ROOT, "src", "main", ...parts);

async function bundle(name, contents, stubs = {}) {
  const outfile = path.join(OUT, `${name}.cjs`);
  await build({
    stdin: { contents, resolveDir: ROOT }, bundle: true, platform: "node", format: "cjs", target: "node20", outfile,
    logLevel: "silent", alias: { "@shared": path.join(ROOT, "src", "shared") },
    plugins: [{ name: "stubs", setup(on) {
      on.onResolve({ filter: /.*/ }, (args) => (Object.hasOwn(stubs, args.path) ? { path: args.path, namespace: "stub" } : undefined));
      on.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({ contents: stubs[args.path], loader: "js" }));
    } }],
  });
  return require(outfile);
}

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

async function input() {
  const parse = await bundle("input", `export * from ${JSON.stringify(source("chat-engine", "ipc-input.ts"))};`);
  const open = (more) => parse.parseOpenRequest({ runtime: "codex", cwd: ROOT, paneId: "p", ...more });
  assert.deepEqual(open({ evil: 1, settings: { model: "m", evil: 2 }, nativeSessionId: "0198-ab" }),
    { runtime: "codex", cwd: ROOT, paneId: "p", nativeSessionId: "0198-ab", settings: { model: "m" } });
  assert.equal(open({ paneId: null }).paneId, null);
  for (const bad of [{ runtime: "bash" }, { runtime: "__proto__" }, { cwd: "relative" }, { cwd: "ssh://host" }, { cwd: `${ROOT}\0` }, { cwd: 3 },
    { paneId: "" }, { paneId: "x".repeat(600) }, { nativeSessionId: "--dangerous" }, { nativeSessionId: "" }, { nativeSessionId: 4 },
    { settings: [] }, { settings: { fastMode: "yes" } }, { accountProfileId: {} }]) {
    assert.throws(() => open(bad), parse.ChatInputError, JSON.stringify(bad));
  }
  assert.throws(() => parse.parseOpenRequest(null), parse.ChatInputError);
  const continues = "past-11111111-2222-3333-4444-555555555555";
  assert.equal(open({ continues }).continues, continues);
  // It names a file.
  assert.equal(open({ continues: "past-../../secret" }).continues, undefined);
  assert.equal(parse.parseRuntime("codex"), "codex");
  for (const bad of ["bash", undefined, {}]) assert.throws(() => parse.parseRuntime(bad), parse.ChatInputError);

  const image = (more) => ({ name: "a.png", mime: "image/png", bytes: PNG, ...more });
  const message = parse.parseInput({ text: "hi", images: [image({ extra: 1 })], files: [path.join(ROOT, "a")], skill: { name: "s", x: 1 },
    appContext: [{ key: "k", text: "forged" }] });
  assert.deepEqual(message, { text: "hi", images: [image()], files: [path.join(ROOT, "a")], skill: { name: "s" } });
  const big = new Uint8Array(12 * 1024 * 1024);
  big.set(PNG);
  for (const bad of [{ text: " " }, { text: 1 }, { text: "x".repeat(1_000_001) }, { text: "a\0" }, { text: "", files: ["rel"] },
    { text: "", files: Array(101).fill(ROOT) }, { text: "", images: [image({ mime: "image/svg+xml" })] },
    { text: "", images: [image({ mime: "constructor" })] }, { text: "", images: [image({ bytes: [1] })] },
    { text: "", images: [image({ mime: "image/jpeg" })] }, { text: "", images: [image({ bytes: new Uint8Array([...big, 0]) })] },
    { text: "", images: Array(5).fill(image({ bytes: big })) }, { text: "", images: Array(21).fill(image()) }]) {
    assert.throws(() => parse.parseInput(bad), parse.ChatInputError);
  }
  assert.equal(parse.parseInput({ text: "", images: Array(4).fill(image({ bytes: big })) }).images.length, 4);

  assert.deepEqual(parse.parseInput({ text: "" }, true), { text: "" });
  assert.deepEqual(parse.parseIds(["a", "b"]), ["a", "b"]);
  for (const bad of ["a", [""], [1], Array(201).fill("a")]) assert.throws(() => parse.parseIds(bad), parse.ChatInputError);

  assert.deepEqual(parse.parseResponse({ type: "question", answers: { q: ["a"] }, declined: true, x: 1 }), { type: "question", answers: { q: ["a"] }, declined: true });
  assert.deepEqual(parse.parseResponse({ type: "elicitation", action: "accept", content: { a: 1 } }), { type: "elicitation", action: "accept", content: { a: 1 } });
  const loop = {};
  loop.self = loop;
  for (const bad of [{}, { type: "approval" }, { type: "question", answers: { q: "a" } }, { type: "question", answers: { q: [1] } },
    { type: "elicitation", action: "maybe" }, { type: "elicitation", action: "accept", content: loop },
    { type: "elicitation", action: "accept", content: "x".repeat(300_000) }]) {
    assert.throws(() => parse.parseResponse(bad), parse.ChatInputError);
  }
  pass("renderer input is rebuilt from known fields, with types, sizes, paths and pictures checked");
}

async function store() {
  const { ChatFileStore } = await bundle("store", `export * from ${JSON.stringify(source("chat-engine", "store.ts"))};`);
  const root = path.join(OUT, "store");
  const position = { after: "a", turnId: null, offset: 0, at: 1 };
  const message = (id, more = {}) => ({ id, clientId: `c-${id}`, at: 1, input: { text: id, ...more } });
  const pictured = message("one", { images: [{ name: "p", mime: "image/png", bytes: PNG }], files: ["/f"], appContext: [{ key: "k", text: "t" }] });
  const chat = { queue: [pictured, message("two")], uncertain: [message("three")], visuals: { v: position } };
  let files = new ChatFileStore(root);
  const session = "../../escape";
  await files.save("codex", session, chat);
  const [folder] = fs.readdirSync(root);
  const dir = path.join(root, folder);
  const pictures = () => fs.readdirSync(dir).filter((name) => name.endsWith(".img"));
  const [first] = pictures();
  if (process.platform !== "win32") {
    for (const file of [root, dir]) assert.equal(fs.statSync(file).mode & 0o777, 0o700);
    for (const name of fs.readdirSync(dir)) assert.equal(fs.statSync(path.join(dir, name)).mode & 0o777, 0o600);
  }
  files = new ChatFileStore(root);
  const loaded = await files.load("codex", session);
  assert.deepEqual([...loaded.queue[0].input.images[0].bytes], [...PNG]);
  assert.deepEqual(loaded.queue[0].input.files, ["/f"]);
  assert.equal(loaded.queue[0].input.appContext, undefined);
  assert.deepEqual([loaded.queue[1], loaded.uncertain, loaded.visuals], [message("two"), [message("three")], { v: position }]);
  assert.deepEqual((await files.load("claude", session)).queue, [], "another agent's session of the same name");
  await files.save("codex", session, loaded);
  assert.deepEqual(pictures(), [first], "a picture is written once");
  // The last of several saves wins, and a picture nobody names goes.
  await Promise.all([files.save("codex", session, chat), files.save("codex", session, { ...loaded, queue: [message("two")] })]);
  assert.deepEqual(pictures(), []);
  assert.deepEqual((await files.load("codex", session)).queue.map((entry) => entry.id), ["two"]);
  for (const text of ["{", "[]", '{"version":9}', '{"version":1,"sessionId":"../../escape","queue":[1,{"id":"x"}],"visuals":{"v":3}}']) {
    fs.writeFileSync(path.join(dir, "chat.json"), text);
    assert.deepEqual(await files.load("codex", session), { queue: [], uncertain: [], visuals: {} });
  }
  await files.save("codex", session, { queue: [], uncertain: [], visuals: {} });
  assert.deepEqual(fs.readdirSync(root), [], "nothing to keep leaves no folder");
  await files.save("codex", session, chat);
  await files.forget("codex", session);
  assert.deepEqual(fs.readdirSync(root), []);

  const small = new ChatFileStore(root, { sessions: 2, uncertain: 1, visuals: 1, recordBytes: 1e6 });
  for (const [index, name] of ["a", "b", "c"].entries()) {
    await new ChatFileStore(root).save("codex", name, { ...chat, queue: [] });
    const newest = fs.readdirSync(root).map((entry) => path.join(root, entry, "chat.json")).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
    fs.utimesSync(newest, 1_000 + index, 1_000 + index);
  }
  await small.save("codex", "d", { ...chat, visuals: { v: position, w: position } });
  assert.equal(fs.readdirSync(root).length, 2);
  assert.deepEqual(Object.keys((await small.load("codex", "d")).visuals), ["w"]);
  pass("the store is private, atomic, bounded, survives damage, and forgets a deleted session");
}

async function ipc() {
  globalThis.__chat = { sent: [], logs: [], trusted: true };
  const fake = createFakeDriver({ auto: ["open", "close", "configure", "send", "stopBackground"] });
  globalThis.__chat.driver = fake.driver;
  const entry = await bundle("ipc", `
    export * from ${JSON.stringify(source("chat-engine", "ipc.ts"))};
    export { chatEngineApi } from ${JSON.stringify(path.join(ROOT, "src", "preload", "areas", "chat-engine.ts"))};`, {
    electron: `export const powerMonitor = { on() {} };
    export const ipcRenderer = {
      invoke: (channel, ...args) => globalThis.__chat.handlers[channel]({}, ...args),
      on: (channel, listener) => { globalThis.__chat.listener = listener; }, off: () => { globalThis.__chat.listener = null; } };`,
    "../file-log": "export const logMain = (_area, text) => { globalThis.__chat.logs.push(text); };",
    "../codara-home": `export const codaraHome = () => ${JSON.stringify(path.join(OUT, "home"))};`,
    "../main-window-trust": `export const getTrustedMainWindow = () => (globalThis.__chat.trusted
      ? { webContents: { isDestroyed: () => false, send: (channel, value) => { globalThis.__chat.sent.push(channel); globalThis.__chat.listener?.({}, structuredClone(value)); } } } : null);`,
    // What Studio does with these events is test-chat-studio.cjs.
    // It asks every CLI and account on this computer.
    "./agent-choice": "export const agentsToContinueWith = async () => ['codex'];",
    "./studio-events": "export class StudioChats { opened() {} event() {} cutOff() { return []; } }",
    "../terminal-agent-notify": "export const terminalPanePlacement = () => null;",
    "../preferences-store": "export const getPreferenceCached = () => undefined; export const onPreferenceChange = () => () => {};",
    "../agent-session-store": "export const agentSessions = () => ({ startedBy: () => [] });",
    "../agent-hibernation": "export const chatAwaits = (...args) => { globalThis.__chat.asked = args; return globalThis.__chat.awaits ?? null; };",
    "../agent-board-signal": "export const signalAgentBoardChanged = () => {};",
    "../terminal-bridge": "export const requestTerminalOp = async () => ({ refused: null });",
    "../orchestration/unified-account-registry": "export const onActiveAccountsChanged = () => () => {};",
    "../orchestration/native-claude-profile-runtime": "export const nativeClaudeProfileStore = { snapshot: async () => ({ defaultProfileId: 'personal' }) };",
    "../orchestration/native-codex-profile-runtime": "export const nativeCodexProfileStore = { snapshot: async () => ({ defaultProfileId: 'personal' }) };",
    "./studio-transcripts": "export const findChatTranscript = async () => null;",
    "./launch-trust": "export const trustFolder = async (cwd) => { globalThis.__chat.trustedFolder = cwd; };",
    "./launch": "export const prepareChatLaunch = async () => ({ binary: 'x', env: {}, launchArgs: [], release() {} });",
    "./engine-modules": `export const loadChatDriver = async () => globalThis.__chat.driver;
      export const loadVisualModules = async () => ({ apps: { setMcpHostResolver: (r) => { globalThis.__chat.resolver = r; }, appContextFor: () => [], captureMcpApp: async () => null },
        store: { provideShowVisual: (show) => { globalThis.__chat.show = show; }, listVisuals: async () => [] } });`,
  });
  const handlers = globalThis.__chat.handlers = {};
  entry.registerChatEngineIpc((channel, listener) => { handlers[channel] = listener; });
  const api = entry.chatEngineApi;
  await new Promise((done) => setImmediate(done));
  const request = { runtime: "codex", cwd: ROOT, paneId: "p", nativeSessionId: "s1" };
  assert.equal(await api.forPane("p"), null);
  assert.equal(entry.showVisual("p", {}), false);
  assert.deepEqual(entry.chatsMidTurn(), []);
  assert.match((await api.open({ ...request, cwd: "x" })).error, /Invalid folder/);
  assert.match((await api.trustFolder("x")).error, /Invalid folder/);
  assert.equal(globalThis.__chat.trustedFolder, undefined);
  assert.equal((await api.trustFolder(ROOT)).ok, true);
  assert.equal(globalThis.__chat.trustedFolder, ROOT);
  const events = [];
  const off = api.onEvent((envelope) => events.push(envelope));
  const chat = (await api.open(request)).value;
  assert.equal(chat.state, "idle");
  assert.equal((await api.forPane("p")).id, chat.id);
  assert.equal(entry.chatOwnsSession("codex", "s1"), true);
  assert.deepEqual((await api.send(chat.id, { text: "hi" }, { clientId: "c" })).value, { delivery: "accepted" });
  assert.ok(events.some(({ event }) => event.type === "item" && event.item.text === "hi"));
  fake.last.turn("t1");
  assert.deepEqual(entry.chatsMidTurn().map(({ paneId, runtime, state }) => [paneId, runtime, state]), [["p", "codex", "working"]]);
  assert.equal(globalThis.__chat.show("p", { id: "v", title: "", at: 1, kind: "html" }), true);
  assert.equal(globalThis.__chat.resolver(chat.id), null);
  assert.match((await api.send(chat.id, { text: "" })).error, /Write a message/);
  assert.match((await api.editQueued(chat.id, "q", { text: "x" })).error, /already sent/);
  assert.match((await api.reorderQueue(chat.id, ["q"])).error, /queue changed/);
  assert.match((await api.reorderQueue(chat.id, "q")).error, /Invalid list/);
  assert.equal((await api.stopBackground(chat.id, ["i"])).ok, true);
  assert.match((await api.respond(chat.id, "r", { type: "x" })).error, /Invalid answer/);
  assert.match((await api.close(chat.id)).error, /still working/);
  globalThis.__chat.trusted = false;
  const sent = globalThis.__chat.sent.length;
  fake.last.end("t1");
  globalThis.__chat.awaits = "A child still works.";
  assert.equal((await api.close(chat.id)).error, "A child still works.");
  assert.deepEqual(globalThis.__chat.asked, ["p", "codex", "s1"]);
  globalThis.__chat.awaits = null;
  assert.equal(globalThis.__chat.sent.length, sent, "no trusted window, no event");
  assert.equal((await api.close(chat.id)).ok, true);
  assert.equal(entry.chatOwnsSession("codex", "s1"), false);
  off();
  assert.equal(globalThis.__chat.listener, null);
  assert.ok(new Set(globalThis.__chat.sent).size === 1 && globalThis.__chat.sent[0] === "chatEngine:event");
  await entry.closeAllChats(1_000);
  assert.match((await api.open(request)).error, /closing/);
  pass("every channel validates, answers in words, and sends only to the trusted window");
}

async function launch() {
  const calls = globalThis.__launch = { leases: [], released: [], order: [], missing: false, policy: "trusted", trusted: true, own: true };
  const lease = (name) => `globalThis.__launch.leases.push([${JSON.stringify(name)}, id, owner]); return () => globalThis.__launch.released.push(${JSON.stringify(name)});`;
  const runtime = (Name, env) => `
    export const resolveFrozenNative${Name}Profile = async (id) => ({ profileId: id ?? "default", managed: true, stateHome: "/homes/codex", env: ${env} });
    export const resolveNewNative${Name}Profile = async () => ({ profileId: "default", managed: true, env: ${env} });
    export const acquireNative${Name}ProfileLease = (id, owner) => { ${lease(Name)} };
    export const notifyNative${Name}ProfileLeaseReleased = () => { globalThis.__launch.released.push("${Name} told"); };`;
  const { prepareChatLaunch } = await bundle("launch", `export * from ${JSON.stringify(source("chat-engine", "launch.ts"))};`, {
    electron: `export const app = { isPackaged: false, getAppPath: () => ${JSON.stringify(ROOT)} };`,
    "../binary-resolver": "export const resolveBinary = async (name) => (globalThis.__launch.missing ? null : `/tools/${name}`);",
    "../mcp-installer": "export const antigravityChatServer = () => globalThis.__launch.server ?? null; export const CHAT_ENV = { SPARK_IN_CHAT: '1' };",
    "../agent-launch-integration": `
      export const integrationFilesReady = async () => {};
      export const claudeLaunchArgs = (input) => ["--settings", "s", JSON.stringify(input)];
      export const codexLaunchArgs = (input) => ["-c", "mcp", JSON.stringify(input)];
      export const plainAgentLaunchArgs = (runtime) => (runtime === "pi" || runtime === "omp" ? ["--extension", "studio.ts"] : ["--own"]);
      export const writePiIntegration = async () => { globalThis.__launch.order.push("pi files"); };
      export const writeOmpIntegration = async () => { globalThis.__launch.order.push("omp files"); };`,
    "./agent-launch-integration": "export const agentArgsDir = () => '/args';",
    "../claude-pretrust": `
      export const pretrustClaudeFolder = async (_cwd, { env }) => { globalThis.__launch.order.push("record " + env.CLAUDE_CONFIG_DIR); };
      export const isClaudeFolderTrusted = async (_cwd, env) => { globalThis.__launch.order.push("read " + env.CLAUDE_CONFIG_DIR); return globalThis.__launch.trusted; };
      export const claudeTrustKeyForCwd = async (cwd) => (globalThis.__launch.own ? cwd : null);
      export const claudeTrustRoot = async (cwd) => cwd;
      export const claudeProjectKey = (key) => key;
      export const isTooBroadToTrust = async () => false;`,
    "../codara-home": `export const codaraHome = () => ${JSON.stringify(path.join(OUT, "trust-home"))};`,
    "../orchestration/native-claude-profile-runtime": runtime("Claude", '{ CLAUDE_CONFIG_DIR: "/homes/claude" }'),
    "../orchestration/native-codex-profile-runtime": runtime("Codex", "{}"),
    "../orchestration/native-grok-profile-runtime": runtime("Grok", '{ GROK_HOME: "/homes/grok" }'),
    "../orchestration/project-policy": `
      export const workspaceProjectPolicyModeForTerminalCwd = async () => globalThis.__launch.policy;
      export const assertManualAgentLaunchAllowed = (mode) => { if (mode !== "trusted") throw new Error("untrusted pull request"); };`,
    "../preferences-store": "export const loadPreferences = async () => ({ piSessionProfileId: 'pi-pref' }); export const claudeSkipAccountPrompt = async () => true;",
    "../storage": "export const loadState = async () => ({ workspaces: [] });",
    "../remote/connections": "export const getConnection = async () => { throw new Error('unreachable'); };",
    "../pi-session-launch": `export const piLaunchLogin = async (id, _cwd, _args, extra) => {
      globalThis.__launch.pi = [id, extra];
      return { unset: ["XAI_API_KEY"], set: { PI_CODING_AGENT_DIR: "/tmp/login" }, args: ["--session-dir", "d"], release: async () => { globalThis.__launch.released.push("pi login"); } }; };`,
    "./hook-rpc": "export const getHookRpcEnvSafe = (pane) => ({ SPARK_HOOK_URL: 'u', SPARK_HOOK_TOKEN: 't', SPARK_PANE_ID: pane });",
    "./path-reconstruction": "export const injectEnrichedPath = () => {};",
    "./pane-helper": "export const paneHelperBinDir = () => '/helper'; export const withPaneHelperOnPath = () => {};",
    "./agent-socket-capabilities": "export const mintPaneSocketCapability = () => ({ environment: { SPARK_PANE_SOCKET: 's', SPARK_PANE_TOKEN: 'mine' }, revoke: () => globalThis.__launch.released.push('pane access') });",
  });
  process.env.HOME = process.env.USERPROFILE = path.join(OUT, "user");
  fs.mkdirSync(process.env.HOME);
  Object.assign(process.env, {
    CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "outer", TERM_PROGRAM: "WezTerm", SPARK_AGENT_TOKEN: "root", SPARK_PANE_ID: "outer",
    SPARK_PANE_TOKEN: "outer", OPENAI_API_KEY: "FAKE_KEY", ANTHROPIC_API_KEY: "FAKE_KEY", XAI_API_KEY: "FAKE_KEY",
  });
  const prepare = (more) => prepareChatLaunch({ runtime: "codex", cwd: ROOT, paneId: "pane", ...more }, "chat-1");

  const codex = await prepare({ accountProfileId: "work" });
  assert.equal(codex.binary, "/tools/codex");
  assert.equal(codex.accountProfileId, "work");
  assert.equal(codex.env.CODEX_HOME, "/homes/codex");
  assert.equal(codex.env.SPARK_PANE_ID, "pane");
  assert.equal(codex.env.SPARK_AGENT_PANE_ID, "pane");
  assert.equal(codex.env.SPARK_PANE_TOKEN, "mine");
  for (const key of ["CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "TERM_PROGRAM", "SPARK_AGENT_TOKEN", "OPENAI_API_KEY"]) assert.equal(codex.env[key], undefined, key);
  assert.ok(codex.env.PATH.startsWith(`/tools${path.delimiter}`));
  assert.deepEqual(JSON.parse(codex.launchArgs[2]), { userArgs: [], chat: true, trustCwd: ROOT });
  assert.equal(codex.env.SPARK_IN_CHAT, "1", "Studio's tools learn their agent answers in Chat");
  assert.deepEqual(calls.leases, [["Codex", "work", "chat:chat-1"]]);
  codex.release();
  codex.release();
  assert.deepEqual(calls.released.splice(0), ["pane access", "Codex", "Codex told"]);

  const claude = await prepare({ runtime: "claude" });
  assert.equal(claude.env.CLAUDE_CONFIG_DIR, "/homes/claude");
  assert.equal(claude.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(claude.env.CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG, "1");
  assert.deepEqual(calls.order.splice(0), ["record /homes/claude", "read /homes/claude"], "the folder is trusted in the account's own home");
  assert.deepEqual(JSON.parse(claude.launchArgs[2]), { userArgs: [], studioBinary: true });
  assert.equal((await prepare({ runtime: "grok" })).env.GROK_HOME, "/homes/grok");
  const settings = path.join(process.env.HOME, ".gemini", "antigravity-cli", "settings.json");
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  for (const content of [null, "{", "{}", JSON.stringify({ trustedWorkspaces: [path.dirname(ROOT)] })]) {
    if (content !== null) fs.writeFileSync(settings, content);
    await assert.rejects(prepare({ runtime: "antigravity" }), /Antigravity can read.*only if you trust/);
  }
  fs.writeFileSync(settings, JSON.stringify({ trustedWorkspaces: [ROOT] }));
  assert.equal((await prepare({ runtime: "antigravity" })).binary, "/tools/agy");
  assert.ok(!("mcpServer" in await prepare({ runtime: "antigravity" })), "its own settings name the server");
  calls.server = { name: "codara-studio", command: "node", args: [], env: {} };
  const agy = await prepare({ runtime: "antigravity" });
  assert.deepEqual([agy.mcpServer, agy.env.SPARK_PANE_TOKEN], [calls.server, "mine"]);
  assert.ok(!("mcpServer" in await prepare({ runtime: "omp" })), "the others take it from their flags");
  assert.deepEqual((await prepare({ runtime: "omp" })).launchArgs, ["--extension", "studio.ts"]);
  calls.released.length = 0;
  if (process.platform !== "win32") {
    const pi = await prepare({ runtime: "pi" });
    assert.deepEqual(calls.pi, ["pi-pref", ["--extension", "studio.ts"]]);
    assert.deepEqual(pi.launchArgs, ["--session-dir", "d", "--extension", "studio.ts"]);
    assert.equal(pi.env.PI_CODING_AGENT_DIR, "/tmp/login");
    assert.equal(pi.env.XAI_API_KEY, undefined);
    pi.release();
    assert.deepEqual(calls.released.splice(0), ["pane access", "pi login"]);
  }
  calls.released.length = 0;
  calls.trusted = false;
  await assert.rejects(prepare({ runtime: "claude" }), /Claude Code can read.*only if you trust/);
  assert.deepEqual(calls.released.splice(0), ["Claude", "Claude told"], "a refusal keeps no account");
  calls.own = false;
  await assert.rejects(prepare({ runtime: "omp" }), /Oh My Pi can read.*only if you trust/);
  assert.equal(JSON.parse((await prepare()).launchArgs[2]).trustCwd, null, "Codex is not told to trust a folder that is not the user's own");
  calls.own = true;
  const alone = await prepare({ paneId: null });
  assert.ok(!Object.keys(alone.env).some((key) => /^SPARK_PANE|^SPARK_AGENT_TOKEN/.test(key)), "another Studio's pane is not claimed");

  await assert.rejects(prepare({ cwd: "ssh://host/x", runtime: "antigravity" }), /this computer only/);
  await assert.rejects(prepare({ cwd: "ssh://host/x", runtime: "claude" }), /only if you trust/);
  await assert.rejects(prepare({ cwd: path.join(OUT, "gone") }), /no longer exists/);
  calls.missing = true;
  await assert.rejects(prepare(), /Cannot find Codex/);
  calls.policy = "untrusted-pull-request";
  await assert.rejects(prepare(), /untrusted/);
  pass("an agent gets its own binary, account, pane identity and Studio flags, and gives them back once");
}

let finished = false;
// A promise nobody settles would otherwise end the run quietly, as if it had passed.
process.on("exit", () => { if (!finished) process.exitCode ||= 1; });
(async () => {
  await input();
  await store();
  await ipc();
  await launch();
  finished = true;
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
