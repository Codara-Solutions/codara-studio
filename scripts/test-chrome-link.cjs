"use strict";
// The Chrome extension link in main (src/main/browser/chrome/): who may
// connect, pairing over ECDH with a code from both keys and Allow, tokens
// bound to one extension and proven both ways without crossing the socket,
// sealed frames after the handshake,
// shared and blocked tabs, the DevTools protocol relayed to a shared tab, the
// activity log with the agent's name, codara_preview_chrome, and unpairing.
// A fake extension speaks the wire protocol; the real one, in a real
// Chromium, is covered by tests/e2e/chrome-extension.spec.ts.
//
//   node scripts/test-chrome-link.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const { unusedPort } = require("./unused-port.cjs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");
const { pathToFileURL } = require("node:url");
const { WebSocket } = require("ws");

const ROOT = path.resolve(__dirname, "..");
const EXT_A = "a".repeat(32);
const EXT_B = "b".repeat(32);

const extensionCrypto = import(pathToFileURL(path.join(ROOT, "extensions/chrome/lib/link-client.js")).href);

async function load() {
  const out = await esbuild.build({
    stdin: {
      contents: [
        `export * from "./link-server";`,
        `export * from "./link-store";`,
        `export * from "./chrome-target";`,
        `export * from "./activity";`,
        `export * from "./runtime";`,
        `export * from "./protocol";`,
        `export * from "./extension-update";`,
        `export { chromeLinkTool } from "./link-tool";`,
        `export { registerBrowserBackend, resolveBrowserTarget } from "../targets";`,
        `export { consoleRing } from "../recorders/console";`,
        `export { click, isExpressionSnippet, navigate, type } from "./tab-ops";`,
        `export { chromeTargetTools } from "../../preview-tools/chrome";`,
        `export { pageActivity } from "../page-activity";`,
        `export { currentEmulation, resetEmulation } from "../emulation";`,
        `export { MARK_BASELINE_EXPRESSION } from "../wait";`,
        `export * from "./presence";`,
        `export { chromeConnectProgress } from "@shared/chrome-link";`,
      ].join("\n"),
      resolveDir: path.join(ROOT, "src/main/browser/chrome"),
      loader: "ts",
    },
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    external: ["electron", "ws"],
    alias: { "@shared": path.join(ROOT, "src/shared") },
  });
  const mod = { exports: {} };
  new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const host0 = () => ({ mayUseUserBrowser: async () => true });

async function until(check, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await wait(10);
  }
  throw new Error(`timed out waiting for ${label}`);
}

/**
 * A fake extension: records what Codara sends and answers requests with
 * `answer`. It speaks the sealed wire protocol with the extension's own
 * crypto (extensions/chrome/lib/link-client.js), so both ends are checked
 * against each other.
 */
function extension(port, { id = EXT_A, origin, host, path: urlPath = "/codara-chrome", answer } = {}) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}${urlPath}`, {
    origin: origin === undefined ? `chrome-extension://${id}` : origin,
    headers: host ? { host } : {},
  });
  const ext = { socket, received: [], frames: [], closed: false, closeCode: null, status: null, sealer: null, token: null, failure: null };
  let inbox = Promise.resolve();
  let outbox = Promise.resolve();
  const receive = async (frame) => {
    const { pairedToken, sessionSealer, sha256Hex, sharedSecret } = await extensionCrypto;
    const message = ext.sealer ? await ext.sealer.open(frame) : frame;
    // The sealer is in place before anything waiting on this frame runs, so
    // whatever the test sends next leaves sealed.
    if (message.type === "paired" && ext.pairing) {
      const { privateKey, extensionKey, codaraKey } = ext.pairing;
      ext.token = await pairedToken(await sharedSecret(privateKey, codaraKey), extensionKey, codaraKey);
      ext.sealer = await sessionSealer(await sha256Hex(ext.token), extensionKey, codaraKey);
    }
    if (message.type === "welcome" && ext.session) {
      ext.sealer = await sessionSealer(ext.session.secret, ext.session.first, ext.session.second);
    }
    ext.received.push(message);
    if (message.id !== undefined && answer) {
      void (async () => {
        try {
          ext.send({ id: message.id, result: (await answer(message)) ?? {} });
        } catch (error) {
          ext.send({ id: message.id, error: { message: error.message } });
        }
      })();
    }
  };
  socket.on("message", (raw) => {
    const frame = JSON.parse(String(raw));
    ext.frames.push(frame);
    inbox = inbox.then(() => receive(frame)).catch((error) => {
      ext.failure = error;
      socket.close();
    });
  });
  socket.on("close", (code) => {
    ext.closed = true;
    ext.closeCode = code;
  });
  socket.on("unexpected-response", (_req, res) => {
    ext.status = res.statusCode;
    ext.closed = true;
  });
  socket.on("error", () => (ext.closed = true));
  ext.opened = new Promise((resolve) => {
    socket.on("open", () => resolve(true));
    socket.on("close", () => resolve(false));
    socket.on("unexpected-response", () => resolve(false));
  });
  ext.send = (message) => {
    const sealer = ext.sealer;
    outbox = outbox.then(async () => socket.send(sealer ? await sealer.seal(message) : JSON.stringify(message)));
    return outbox;
  };
  ext.raw = (text) => socket.send(text);
  ext.hello = (extra = {}) => ext.send({ type: "hello", protocol: 2, browser: { name: "Google Chrome", version: "141.0" }, extension: { id, version: "1.0.0" }, ...extra });
  ext.next = (type) => until(() => ext.received.find((message) => message.type === type), type);
  // The extension's side of pairing: commit to a key, reveal it after
  // Codara's, and show the code derived from both.
  ext.pair = async (extra = {}, { reveal } = {}) => {
    const { pairCommitment, pairKeys, pairingCode } = await extensionCrypto;
    const own = await pairKeys();
    ext.hello({ pair: true, pairCommit: await pairCommitment(own.key), ...extra });
    const offer = await ext.next("pairing");
    assert.match(offer.key, /^04[0-9a-f]{128}$/);
    assert.equal(offer.code, undefined, "Codara does not send a code; both sides derive it");
    const key = reveal ?? own.key;
    ext.pairing = { privateKey: own.privateKey, extensionKey: key, codaraKey: offer.key };
    ext.send({ type: "pair_key", key });
    return pairingCode(key, offer.key);
  };
  // The extension's side of the handshake, with the extension's own proof code.
  ext.login = async ({ token, linkId }, { lie = false, features } = {}) => {
    const { linkProof, sha256Hex } = await extensionCrypto;
    const nonce = "e".repeat(32);
    ext.hello({ linkId, nonce, ...(features ? { extension: { id, version: "1.1.0", features } } : {}) });
    const challenge = await ext.next("challenge");
    const secret = await sha256Hex(token);
    assert.equal(challenge.proof, await linkProof(secret, "codara", nonce, challenge.nonce), "Codara proves it holds the pairing");
    ext.session = { secret, first: nonce, second: challenge.nonce };
    ext.send({ type: "auth", proof: lie ? "0".repeat(64) : await linkProof(secret, "browser", challenge.nonce, nonce) });
  };
  return ext;
}

(async () => {
  const lib = await load();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codara-chrome-link-"));
  const storeFile = path.join(home, "chrome-link", "links.json");
  const activityFile = path.join(home, "chrome-link", "activity.jsonl");

  // Who may connect.
  const blocker = net.createServer();
  const busy = await new Promise((resolve) => blocker.listen(0, "127.0.0.1", () => resolve(blocker.address().port)));
  const port = await unusedPort(new Set([busy]));
  const store = new lib.ChromeLinkStore(storeFile);
  const server = new lib.ChromeLinkServer({ store, app: { name: "Codara", version: "9.0.0" }, ports: [busy, port], pairingTimeoutMs: 400, helloTimeoutMs: 300 });
  assert.equal(await server.start(), port, "a busy port is skipped");
  blocker.close();
  for (const [label, options, status] of [
    ["a web page", { origin: "https://evil.example" }, 403],
    ["no origin", { origin: "" }, 403],
    ["a rebound host name", { host: `evil.example:${port}` }, 403],
    ["another path", { path: "/other" }, 404],
  ]) {
    const ext = extension(port, options);
    assert.equal(await ext.opened, false, label);
    assert.equal(ext.status, status, label);
  }

  const silent = extension(port);
  await silent.opened;
  await until(() => silent.closed, "the hello timeout");

  const old = extension(port);
  await old.opened;
  old.hello({ protocol: 0 });
  assert.match((await old.next("error")).message, /update the Codara extension/);

  const stranger = extension(port);
  await stranger.opened;
  stranger.hello();
  await stranger.next("unpaired");
  await until(() => stranger.closed, "an unpaired hello closing");
  assert.equal(server.pendingPairings().length, 0, "only a Connect press asks the user");

  // Pairing: the code shows in both places; Deny and a timeout both refuse.
  const pairingRequests = [];
  server.onPairingRequest((pairing) => pairingRequests.push(pairing));
  const denied = extension(port);
  await denied.opened;
  const code = await denied.pair();
  assert.match(code, /^\d{3} \d{3}$/);
  await until(() => pairingRequests.length === 1, "the pairing request");
  assert.equal(pairingRequests[0].code, code, "Codara shows the code the extension shows");
  assert.equal(pairingRequests[0].browser.name, "Google Chrome");
  server.deny(server.pendingPairings()[0].id);
  assert.match((await denied.next("denied")).message, /declined/);

  const late = extension(port);
  await late.opened;
  await late.pair();
  assert.match((await late.next("denied")).message, /in time/, "nobody answered");

  // A relay that swaps in its own key cannot reveal one the browser committed
  // to, and a hello without a commitment is not a pairing request.
  const swapped = extension(port);
  await swapped.opened;
  const { pairKeys } = await extensionCrypto;
  await swapped.pair({}, { reveal: (await pairKeys()).key });
  assert.match((await swapped.next("denied")).message, /did not match/);
  const uncommitted = extension(port);
  await uncommitted.opened;
  uncommitted.hello({ pair: true });
  assert.match((await uncommitted.next("denied")).message, /incomplete/);
  assert.equal(server.pendingPairings().length, 0, "neither reached the user");

  const ups = [];
  const downs = [];
  server.onLinkUp((link) => ups.push(link.linkId));
  server.onLinkDown((link) => downs.push(link.linkId));
  const answers = [];
  const answer = async (message) => {
    answers.push(message);
    if (message.type === "cdp" && message.method === "Runtime.evaluate") {
      if (String(message.params.expression).includes("innerWidth")) return { result: { value: { url: "https://mail.example/", title: "Mail", width: 800, height: 600, dpr: 2 } } };
      return { result: { value: 42 } };
    }
    if (message.type === "open" && message.url.includes("redirects-to-bank")) return { tabId: 98, url: "", title: "", blocked: true };
    if (message.type === "open") return { tabId: 99, url: message.url, title: "Opened" };
    return {};
  };
  const chrome = extension(port, { answer });
  await chrome.opened;
  const chromeCode = await chrome.pair();
  await until(() => server.pendingPairings()[0]?.code === chromeCode, "the matching code in Codara");
  assert.equal(server.approve(server.pendingPairings()[0].id), true);
  const paired = await chrome.next("paired");
  assert.equal(paired.token, undefined, "the token never crosses the socket");
  const token = chrome.token;
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.match(paired.linkId, /^chrome-[0-9a-f]{4}$/);
  assert.deepEqual(ups, [paired.linkId]);
  const saved = fs.readFileSync(storeFile, "utf8");
  assert.ok(!saved.includes(token), "only a hash of the token is stored");
  assert.ok(saved.includes(lib.hashToken(token)), "Codara derived the same token");
  assert.equal((fs.statSync(storeFile).mode & 0o777).toString(8), "600");

  // The pairing works only for the extension it was issued to, and only with its secret.
  const thief = extension(port, { id: EXT_B });
  await thief.opened;
  thief.hello({ linkId: paired.linkId, nonce: "f".repeat(32) });
  await thief.next("unpaired");
  assert.ok(!thief.received.some((message) => message.type === "challenge"), "another extension gets no challenge");
  const guesser = extension(port);
  await guesser.opened;
  await assert.rejects(guesser.login({ token: "0".repeat(64), linkId: paired.linkId }), /proves it holds the pairing/, "a wrong secret cannot check Codara's proof");
  const liar = extension(port);
  await liar.opened;
  await liar.login({ token, linkId: paired.linkId }, { lie: true });
  await liar.next("unpaired");
  assert.ok(!liar.received.some((message) => message.type === "welcome"), "a wrong proof is refused");

  // Shared tabs and the backend.
  const backend = new lib.ChromeTargetBackend(server);
  const unregister = lib.registerBrowserBackend(backend);
  lib.setChromeLinkRuntime({ server, backend });
  chrome.send({
    type: "tabs",
    allowOpen: false,
    tabs: [
      { tabId: 12, windowId: 1, url: "https://mail.example/", title: "Mail", active: true, attached: false, blocked: false, storage: false, openedByAgent: false },
      { tabId: 13, windowId: 1, url: "", title: "", active: false, attached: false, blocked: true, storage: false, openedByAgent: false },
      { tabId: "bad" },
    ],
  });
  const link = await until(() => server.links()[0]?.tabs.size === 2 && server.links()[0], "the tab list");
  assert.deepEqual(link.extensionFeatures, [], "an extension that lists no features");
  assert.deepEqual(await backend.list(), [
    { id: "chrome:12", kind: "chrome", title: "Mail", url: "https://mail.example/", isActive: true, browser: "Google Chrome", attached: false, storage: false, openedByAgent: false },
  ], "a blocked tab is never listed");
  await assert.rejects(lib.resolveBrowserTarget({ tabId: "chrome:14" }), /chrome:14 is not shared with agents/);
  await assert.rejects(lib.resolveBrowserTarget({ tabId: "chrome:13" }), /blocked for agents/);
  await assert.rejects(lib.resolveBrowserTarget({ tabId: "chrome:nope-1/12" }), /No connected browser has the id nope-1/);

  // The protocol, relayed: attach on first use, the recorders' domains, then commands and events.
  const target = await lib.resolveBrowserTarget({ tabId: "chrome:12", workspaceId: "ws-1" });
  assert.equal(target.kind, "chrome");
  assert.equal(target.ref, "chrome:12");
  assert.equal(target.workspaceId, "ws-1");
  assert.equal(target.storageAllowed(), false, "page storage follows the tab's storage permission");
  assert.equal(await target.evaluate("6 * 7"), 42);
  assert.deepEqual(answers[0], { id: answers[0].id, type: "attach", tabId: 12 }, "the tab is attached on first use");
  const enabled = answers.filter((m) => m.type === "cdp" && /\.enable$/.test(m.method)).map((m) => m.method);
  assert.ok(enabled.includes("Network.enable") && enabled.includes("Runtime.enable"), "console and network record from attach");
  const info = await target.info();
  assert.deepEqual(info, { ref: "chrome:12", kind: "chrome", url: "https://mail.example/", title: "Mail", viewport: { width: 800, height: 600 }, devicePixelRatio: 2 });
  chrome.send({ type: "cdp_event", tabId: 12, method: "Runtime.consoleAPICalled", params: { type: "warning", args: [{ type: "string", value: "careful" }] } });
  chrome.send({ type: "cdp_event", tabId: 77, method: "Runtime.consoleAPICalled", params: { type: "log", args: [{ type: "string", value: "other tab" }] } });
  await until(() => lib.consoleRing(target.session).size === 1, "the console entry");
  assert.equal(lib.consoleRing(target.session).toArray()[0].message, "careful");
  assert.equal((await lib.resolveBrowserTarget({ tabId: "chrome:12" })).session, target.session, "one session per tab");

  // An agent action on a Chrome tab is stamped first, as on a Codara tab, so
  // a fresh wait or one for the navigation a click started has its baseline.
  const tools = lib.chromeTargetTools;
  const sentFrom = (start) => answers.slice(start).filter((m) => m.type === "cdp").map((m) => m.method);
  const beforeAction = answers.length;
  await tools["preview.evaluate"]({ tabId: "chrome:12", code: "6 * 7" }, "preview.evaluate", host0());
  assert.ok(lib.pageActivity(target.session).lastActionAt > 0, "the action is stamped on the tab");
  const evaluated = answers.slice(beforeAction).filter((m) => m.method === "Runtime.evaluate");
  assert.equal(evaluated[0].params.expression, lib.MARK_BASELINE_EXPRESSION, "the baseline is taken before the action runs");
  // Expression or statements is decided in Codara, never with the page's
  // new Function, which a strict page's policy forbids.
  assert.ok(evaluated.every((m) => !m.params.expression.includes("new Function")), "no parse check in the page");
  assert.equal(evaluated.at(-1).params.expression.includes("(6 * 7\n)"), true, "6 * 7 runs as an expression");
  assert.equal(lib.isExpressionSnippet("document.title"), true);
  assert.equal(lib.isExpressionSnippet("const count = 41; return count + 1;"), false);
  assert.equal(lib.isExpressionSnippet("1 + // comment"), false);
  assert.equal(lib.isExpressionSnippet("globalThis.__ranBySnippetCheck = true"), true);
  assert.equal(globalThis.__ranBySnippetCheck, undefined, "the check compiles and never runs");

  // resize is the tab's emulated viewport: emulate reset clears it.
  const beforeResize = answers.length;
  assert.deepEqual(await tools["preview.resize"]({ tabId: "chrome:12", width: 500, height: 400 }, "preview.resize", host0()), { ok: true, width: 500, height: 400, tabId: "chrome:12", emulated: true });
  assert.deepEqual(lib.currentEmulation(target).viewport, { width: 500, height: 400 });
  await lib.resetEmulation(target);
  assert.deepEqual(sentFrom(beforeResize), ["Emulation.setDeviceMetricsOverride", "Emulation.clearDeviceMetricsOverride"], "reset takes the resize back");

  // Focus is emulated only while keys are sent.
  const beforeKey = answers.length;
  await tools["preview.press_key"]({ tabId: "chrome:12", key: "Enter" }, "preview.press_key", host0());
  const keyed = sentFrom(beforeKey).filter((method) => method.startsWith("Emulation.") || method.startsWith("Input."));
  assert.equal(keyed[0], "Emulation.setFocusEmulationEnabled");
  assert.equal(keyed.at(-1), "Emulation.setFocusEmulationEnabled");
  assert.ok(keyed.slice(1, -1).length > 0 && keyed.slice(1, -1).every((method) => method === "Input.dispatchKeyEvent"));
  const focusFlags = answers.slice(beforeKey).filter((m) => m.method === "Emulation.setFocusEmulationEnabled").map((m) => m.params.enabled);
  assert.deepEqual(focusFlags, [true, false], "the user's tab stops reporting focus once the keys are sent");

  // Activity: every call is logged with its agent, and the extension hears who used the tab.
  lib.setChromeActivityFile(activityFile);
  lib.setChromeAgentLabeler((params) => `Codex in pane ${params.callerPaneId}`);
  lib.setChromeUsageSink((entry, ref) => server.links()[0].send({ type: "usage", tabId: ref.tabId, agent: entry.agent, tool: entry.tool, at: Date.parse(entry.at) }));
  assert.equal(lib.noteChromeToolCall("preview.click", { tabId: "tab-3" }), null, "Codara tabs are not logged here");
  lib.noteChromeToolCall("preview.click", { tabId: "chrome:12", callerPaneId: "p1", workspaceId: "ws-1" });
  const usage = await chrome.next("usage");
  assert.deepEqual({ ...usage, at: 0 }, { type: "usage", tabId: 12, agent: "Codex in pane p1", tool: "codara_preview_click", at: 0 });
  await lib.flushChromeActivity();
  const logged = fs.readFileSync(activityFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual({ ...logged[0], at: 0 }, { at: 0, tool: "codara_preview_click", tab: "chrome:12", agent: "Codex in pane p1", workspaceId: "ws-1" });
  assert.equal(lib.recentChromeActivity()[0].tool, "codara_preview_click");
  lib.noteChromeToolCall("preview.navigate", { tabId: "chrome:12", url: "https://a.example/next" });
  assert.equal(lib.recentChromeActivity()[0].detail, "to https://a.example/next", "the log says where an agent took the tab");
  lib.noteChromeToolCall("preview.type", { tabId: "chrome:12", selector: "#pw", text: "hunter2" });
  assert.ok(!JSON.stringify(lib.recentChromeActivity()).includes("hunter2"), "typed text stays out of the log");

  // codara_preview_chrome.
  const host = { mayUseUserBrowser: async (params) => params.runId !== "untrusted" };
  await assert.rejects(lib.chromeLinkTool({ action: "status", runId: "untrusted" }, "preview.chrome", host), /may not use tabs of your own browser/);
  const status = await lib.chromeLinkTool({ action: "status" }, "preview.chrome", host);
  assert.equal(status.connected, true);
  assert.deepEqual(status.browsers, [{ linkId: paired.linkId, browser: "Google Chrome 141.0", sharedTabs: 1, mayOpenTabs: false }]);
  await assert.rejects(lib.chromeLinkTool({ action: "open", url: "https://a.example/" }, "preview.chrome", host), /has not let agents open tabs/);
  await assert.rejects(lib.chromeLinkTool({ action: "open", url: "javascript:alert(1)" }, "preview.chrome", host), /http or https/);
  chrome.send({ type: "tabs", allowOpen: true, tabs: [...link.tabs.values()] });
  await until(() => link.allowOpen, "allowOpen");
  assert.deepEqual(await lib.chromeLinkTool({ action: "open", url: "https://a.example/" }, "preview.chrome", host), { ok: true, tabId: "chrome:99", url: "https://a.example/", title: "Opened" });
  assert.deepEqual(answers.at(-1), { id: answers.at(-1).id, type: "open", url: "https://a.example/", group: "Codara" }, "an opened tab never lands loose");
  assert.equal(lib.recentChromeActivity()[0].detail, "opened https://a.example/");
  // Without a group the tab joins its workspace's, named like the workspace
  // and cleaned like every group name; an agent's own group wins.
  const asked = [];
  const named = {
    ...host,
    workspaceName: async (workspaceId) => {
      asked.push(workspaceId);
      return workspaceId === "ws-1" ? "  My\tApp \n  " : null;
    },
  };
  await lib.chromeLinkTool({ action: "open", url: "https://a.example/", workspaceId: "ws-1" }, "preview.chrome", named);
  assert.equal(answers.at(-1).group, "My App");
  await lib.chromeLinkTool({ action: "open", url: "https://a.example/" }, "preview.chrome", named);
  assert.deepEqual(asked, ["ws-1", null], "a caller outside a workspace asks for the one on screen");
  assert.equal(answers.at(-1).group, "Codara", "no workspace name");
  await lib.chromeLinkTool({ action: "open", url: "https://a.example/", workspaceId: "ws-1", group: " Login  flow " }, "preview.chrome", named);
  assert.equal(answers.at(-1).group, "Login flow");
  await lib.chromeLinkTool({ action: "open", url: "https://a.example/", workspaceId: "ws-1", group: "   " }, "preview.chrome", named);
  assert.equal(answers.at(-1).group, "My App", "a blank group is no group");
  const failing = { ...host, workspaceName: async () => { throw new Error("state unreadable"); } };
  await lib.chromeLinkTool({ action: "open", url: "https://a.example/", workspaceId: "ws-1" }, "preview.chrome", failing);
  assert.equal(answers.at(-1).group, "Codara");
  const toBank = await lib.chromeLinkTool({ action: "open", url: "https://a.example/redirects-to-bank" }, "preview.chrome", host);
  assert.deepEqual({ ...toBank, note: undefined }, { ok: true, tabId: "chrome:98", url: "", title: "", blocked: true, note: undefined }, "a tab that ended on a blocked site is not described");
  assert.match(toBank.note, /blocked for agents/);
  await lib.chromeLinkTool({ action: "activate", tabId: "chrome:12" }, "preview.chrome", host);
  assert.deepEqual(answers.at(-1), { id: answers.at(-1).id, type: "activate", tabId: 12 });
  await assert.rejects(lib.chromeLinkTool({ action: "close", tabId: "tab-3" }, "preview.chrome", host), /tabId of a Chrome tab/);
  // A tab the user stopped sharing is still open in Chrome: not closed.
  const sharedTabs = [...link.tabs.values()];
  const withoutMail = sharedTabs.filter((tab) => tab.tabId !== 12);
  chrome.send({ type: "detached", tabId: 12, reason: "unshared" });
  chrome.send({ type: "tabs", allowOpen: true, tabs: withoutMail });
  await until(() => !link.tabs.has(12), "the unshared tab leaving the list");
  await assert.rejects(tools["preview.close"]({ tabId: "chrome:12" }, "preview.close", host), /chrome:12 is not shared with agents any more \(it is still open in Chrome\)/);
  chrome.send({ type: "tabs", allowOpen: true, tabs: sharedTabs });
  await until(() => link.tabs.has(12), "the tab shared again");
  // codara_preview_close with a chrome: tabId is the link's close; the
  // extension decides again whether agents may close that tab.
  assert.deepEqual(await tools["preview.close"]({ tabId: "chrome:12" }, "preview.close", host), { ok: true, tabId: "chrome:12", action: "close", closed: true });
  assert.deepEqual(answers.at(-1), { id: answers.at(-1).id, type: "close", tabId: 12 });
  // Once the tab is gone, closing it again is what the call asked for.
  chrome.send({ type: "tabs", allowOpen: true, tabs: withoutMail });
  await until(() => !link.tabs.has(12), "the closed tab leaving the list");
  const closes = answers.length;
  assert.deepEqual(await tools["preview.close"]({ tabId: "chrome:12" }, "preview.close", host), { ok: true, tabId: "chrome:12", action: "close", alreadyClosed: true });
  assert.equal(answers.length, closes, "nothing was sent for it");
  chrome.send({ type: "tabs", allowOpen: true, tabs: sharedTabs });
  await until(() => link.tabs.has(12), "the tab listed again");
  // An id that was never there stays an error that lists the shared tabs.
  await assert.rejects(tools["preview.close"]({ tabId: "chrome:4040" }, "preview.close", host), /chrome:4040 is not shared with agents, or it is closed\. Shared Chrome tabs: chrome:12 "Mail" "mail\.example"/);
  await assert.rejects(lib.chromeLinkTool({ action: "activate", tabId: "chrome:4040" }, "preview.chrome", host), /not shared with agents, or it is closed\. Shared Chrome tabs: chrome:12 /);
  await assert.rejects(lib.chromeLinkTool({ action: "list" }, "preview.chrome", host), /status lists the shared Chrome tabs/);

  // The extension refuses: the error reaches the agent as is.
  const refusing = extension(port, { answer: async () => { throw new Error("Cookies and site storage of chrome:5 need the user's permission"); } });
  await refusing.opened;
  await refusing.login({ token, linkId: paired.linkId }, { features: ["reload", "Not A Feature"] });
  await refusing.next("welcome");
  await until(() => downs.length === 1, "the replaced link going down");
  refusing.send({ type: "tabs", tabs: [{ tabId: 5, windowId: 1, url: "https://shop.example/", title: "Shop", active: true }] });
  const second = await until(() => server.links()[0]?.tabs.has(5) && server.links()[0], "the new socket's tabs");
  assert.deepEqual(second.extensionFeatures, ["reload"], "the features its hello listed");
  assert.equal(second.extensionVersion, "1.1.0");
  assert.notEqual(second, link, "the reconnected browser replaces its old socket");
  const reconnected = await lib.resolveBrowserTarget({ tabId: "chrome:5" });
  await assert.rejects(reconnected.session.send("Network.getCookies"), /need the user's permission/);

  // Cancel on the browser's debugging bar: the next call says the user stopped it.
  refusing.send({ type: "detached", tabId: 5, reason: "canceled_by_user" });
  refusing.send({ type: "tabs", tabs: [] });
  await until(() => second.tabs.size === 0, "the stop");
  await assert.rejects(lib.resolveBrowserTarget({ tabId: "chrome:5" }), /stopped agents in chrome:5 from the browser's debugging bar/);

  // The link outlives the tab's session: dropping the session takes its listeners off the link.
  assert.equal(second.detachListeners.size, 1);
  assert.equal(second.closeListeners.size, 1);
  backend.syncTabs(second);
  assert.equal(second.detachListeners.size, 0, "a stopped tab's session leaves no detach listener behind");
  assert.equal(second.closeListeners.size, 0, "nor a close listener");
  await assert.rejects(lib.resolveBrowserTarget({ tabId: "chrome:5" }), /stopped agents in chrome:5/, "the reason survives the session");

  // Two browsers: ids carry the browser, and a bare id that both have is ambiguous.
  const edge = extension(port, { id: EXT_B, answer });
  await edge.opened;
  await edge.pair({ browser: { name: "Microsoft Edge", version: "141" } });
  await until(() => server.pendingPairings().length === 1, "the second pairing request");
  server.approve(server.pendingPairings()[0].id);
  const edgePaired = await edge.next("paired");
  assert.match(edgePaired.linkId, /^edge-[0-9a-f]{4}$/);
  edge.send({ type: "tabs", tabs: [{ tabId: 7, windowId: 1, url: "https://x.example/", title: "X", active: true }] });
  refusing.send({ type: "tabs", tabs: [{ tabId: 7, windowId: 1, url: "https://y.example/", title: "Y", active: true }] });
  await until(() => server.links().every((l) => l.tabs.has(7)), "both tab lists");
  assert.deepEqual((await backend.list()).map((tab) => tab.id).sort(), [`chrome:${edgePaired.linkId}/7`, `chrome:${paired.linkId}/7`].sort());
  await assert.rejects(lib.resolveBrowserTarget({ tabId: "chrome:7" }), /Several connected browsers have a tab 7/);
  assert.equal((await lib.resolveBrowserTarget({ tabId: `chrome:${edgePaired.linkId}/7` })).ref, `chrome:${edgePaired.linkId}/7`);

  // Unpair: the browser is told, its token stops working, its tabs are gone.
  assert.equal(server.unpair(edgePaired.linkId), true);
  await edge.next("revoked");
  await until(() => edge.closed, "the revoked socket closing");
  assert.ok(!fs.readFileSync(storeFile, "utf8").includes(edgePaired.linkId));
  const again = extension(port, { id: EXT_B });
  await again.opened;
  again.hello({ linkId: edgePaired.linkId, nonce: "f".repeat(32) });
  await again.next("unpaired");
  assert.deepEqual((await backend.list()).map((tab) => tab.id), ["chrome:7"], "one browser left: bare ids again");

  // The extension's own Disconnect forgets the pairing too.
  refusing.send({ type: "unpair" });
  await until(() => server.links().length === 0, "the extension's unpair");
  assert.deepEqual(store.list(), []);
  const persisted = new lib.ChromeLinkStore(storeFile);
  assert.deepEqual(persisted.list(), [], "a restarted Codara knows no browser");

  // Past the handshake every frame is sealed. Something on the path that
  // relayed the handshake can read nothing, and a frame it adds or replays
  // ends the link before Codara acts on it.
  const sealedExt = extension(port, { answer });
  await sealedExt.opened;
  await sealedExt.pair();
  await until(() => server.pendingPairings().length === 1, "the pairing to seal");
  server.approve(server.pendingPairings()[0].id);
  const sealedPaired = await sealedExt.next("paired");
  sealedExt.send({ type: "tabs", tabs: [{ tabId: 21, windowId: 1, url: "https://z.example/", title: "Z", active: true }] });
  const sealedLink = await until(() => server.link(sealedPaired.linkId)?.tabs.has(21) && server.link(sealedPaired.linkId), "the sealed tab list");
  await (await lib.resolveBrowserTarget({ tabId: "chrome:21" })).evaluate("1");
  const afterPaired = sealedExt.frames.slice(sealedExt.frames.findIndex((frame) => frame.type === "paired") + 1);
  assert.ok(afterPaired.length > 0 && afterPaired.every((frame) => typeof frame.sealed === "string" && Object.keys(frame).length === 1), "Codara's frames after paired are sealed");
  sealedExt.raw(JSON.stringify({ type: "tabs", tabs: [{ tabId: 22, windowId: 1, url: "https://evil.example/", title: "Evil", active: true }] }));
  await until(() => sealedExt.closed, "the drop on an unsealed frame");
  assert.equal(sealedExt.closeCode, 4005);
  assert.ok(!sealedLink.tabs.has(22), "the injected frame was not acted on");
  assert.equal(server.link(sealedPaired.linkId), null);
  const replay = extension(port, { answer });
  await replay.opened;
  await replay.login({ token: sealedExt.token, linkId: sealedPaired.linkId });
  await replay.next("welcome");
  const frame = await replay.sealer.seal({ type: "tabs", tabs: [{ tabId: 23, windowId: 1, url: "https://z.example/", title: "Z", active: true }] });
  replay.raw(frame);
  await until(() => server.link(sealedPaired.linkId)?.tabs.has(23), "the sealed frame");
  replay.raw(frame);
  await until(() => replay.closed, "the drop on a replayed frame");
  assert.equal(replay.closeCode, 4005);

  unregister();
  await server.stop();
  fs.rmSync(home, { recursive: true, force: true });

  // A navigation on a Chrome tab answers when the page loaded. The load
  // event comes only with the Page domain on, so navigate turns it on
  // itself instead of waiting out its 15 second timeout.
  const pageDomains = new Set();
  const pageListeners = new Map();
  const pageSession = {
    // As Firefox answers: no trusted input, so a typed value is scripted.
    refuses: (method) => (method.startsWith("Input.") ? "no input" : null),
    async enable(domain) {
      pageDomains.add(domain);
      return async () => {};
    },
    on(method, listener) {
      pageListeners.set(method, listener);
      return () => pageListeners.delete(method);
    },
    async send(method) {
      assert.equal(method, "Page.navigate");
      pageNavigations += 1;
      shown = { url: "https://a.example/next", title: "Next" };
      setTimeout(() => pageDomains.has("Page") && pageListeners.get("Page.loadEventFired")?.({}), 20);
      return { frameId: "F", loaderId: "L" };
    },
  };
  let pageNavigations = 0;
  let shown = { url: "https://a.example/", title: "Start" };
  let shownStatus = 200;
  const pageTarget = {
    ref: "chrome:12",
    session: pageSession,
    info: async () => shown,
    evaluate: async (expression) => (expression.includes("getEntriesByType") ? { href: shown.url, status: shownStatus } : null),
  };
  const navigateStarted = Date.now();
  const navigated = await lib.navigate(pageTarget, { url: "https://a.example/next" });
  assert.deepEqual(navigated, { url: "https://a.example/next", title: "Next", tabId: "chrome:12", opened: false, change: 'Loaded "a.example/next" (title "Next").' });
  assert.ok(Date.now() - navigateStarted < 2_000, "navigate waited for the load event, not its timeout");
  // The same URL again is not reloaded unless asked, and says what changed since.
  shown = { url: "https://a.example/next", title: "Next, 2 unread" };
  const repeated = await lib.navigate(pageTarget, { url: "https://a.example/next" });
  assert.equal(pageNavigations, 1, "a repeated navigate does not reload");
  assert.equal(repeated.alreadyThere, true);
  assert.match(repeated.change, /^Already on "a\.example\/next" \(title "Next, 2 unread"\); title changed from "Next" since your navigate \d+ s ago\. Not reloaded: pass reload: true to reload\.$/);
  await lib.navigate(pageTarget, { url: "https://a.example/next", reload: true });
  assert.equal(pageNavigations, 2, "reload true loads the page again");
  shownStatus = 404;
  await lib.navigate(pageTarget, { url: "https://a.example/next" });
  assert.equal(pageNavigations, 3, "a page that answered 404 is loaded again");
  shownStatus = 200;
  // A click and a typed value say what they did, as on Codara tabs.
  const clickTarget = {
    ...pageTarget,
    async evaluate(expression) {
      if (expression.includes("new PointerEvent")) {
        shown = { url: "https://a.example/done", title: "Done" };
        return { ok: true, tag: "a" };
      }
      if (expression.includes("__codaraChanges")) return { changes: null };
      if (expression.includes("setter.call")) return { ok: true, value: "•••" };
      return null;
    },
  };
  assert.equal((await lib.click(clickTarget, { selector: "#go" })).change, 'Now on "a.example/done" (title "Done").');
  assert.equal((await lib.type(clickTarget, { selector: "#pw", text: "abc" })).change, 'The field now holds "•••".');
  // The copy Update extension makes: it follows any changed file, never the
  // development files. scripts/test-chrome-extension-update.cjs covers when.
  const shipped = fs.mkdtempSync(path.join(os.tmpdir(), "codara-ext-src-"));
  const copy = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "codara-ext-home-")), "chrome-extension");
  fs.writeFileSync(path.join(shipped, "manifest.json"), JSON.stringify({ version: "1.1.0" }));
  fs.mkdirSync(path.join(shipped, "lib"));
  fs.writeFileSync(path.join(shipped, "lib", "policy.js"), "export const a = 1;");
  fs.mkdirSync(path.join(shipped, "test"));
  fs.writeFileSync(path.join(shipped, "test", "x.mjs"), "dev only");
  fs.writeFileSync(path.join(shipped, "README.md"), "dev only");
  assert.equal(lib.syncExtensionFolder(shipped, copy), true, "a missing copy is made");
  assert.deepEqual(fs.readdirSync(copy).sort(), ["lib", "manifest.json"], "without the development files");
  assert.equal(lib.syncExtensionFolder(shipped, copy), false, "an identical copy is left alone");
  fs.writeFileSync(path.join(shipped, "README.md"), "changed, but not shipped");
  assert.equal(lib.syncExtensionFolder(shipped, copy), false, "a development file does not count");
  fs.writeFileSync(path.join(shipped, "lib", "policy.js"), "export const a = 2;");
  assert.equal(lib.syncExtensionFolder(shipped, copy), true, "a changed file refreshes the copy at the same version");
  assert.equal(fs.readFileSync(path.join(copy, "lib", "policy.js"), "utf8"), "export const a = 2;");
  fs.writeFileSync(path.join(copy, "stray.js"), "left by hand");
  assert.equal(lib.syncExtensionFolder(shipped, copy), true, "an extra file in the copy refreshes it");
  assert.equal(fs.existsSync(path.join(copy, "stray.js")), false);
  assert.equal(lib.syncExtensionFolder(shipped, copy, true), true, "forced");
  assert.equal(lib.extensionManifestVersion(copy), "1.1.0");
  assert.equal(lib.extensionContentHash(path.join(copy, "missing")), null);
  assert.equal(lib.compareExtensionVersions("1.0.0", "1.1.0"), -1);
  assert.equal(lib.compareExtensionVersions("1.10.0", "1.9.0"), 1);
  assert.equal(lib.compareExtensionVersions("1.1", "1.1.0"), 0);
  // The first copy is made only where none is: an older copy stays until the user updates it.
  fs.writeFileSync(path.join(copy, "manifest.json"), JSON.stringify({ version: "1.0.0" }));
  assert.equal(lib.ensureExtensionFolder(shipped, copy), false, "an existing copy is left alone");
  assert.equal(lib.extensionManifestVersion(copy), "1.0.0");
  fs.rmSync(copy, { recursive: true });
  assert.equal(lib.ensureExtensionFolder(shipped, copy), true, "a missing copy is made");
  assert.equal(lib.extensionManifestVersion(copy), "1.1.0");
  // A copy that fails part way (a file it cannot read, a full disk) leaves
  // the folder the browser loaded exactly as it was, and nothing beside it.
  const filesOf = (dir) => Object.fromEntries(fs.readdirSync(dir, { recursive: true }).sort().map((rel) => {
    const full = path.join(dir, String(rel));
    return [String(rel), fs.statSync(full).isDirectory() ? "dir" : fs.readFileSync(full, "utf8")];
  }));
  const loaded = filesOf(copy);
  const newer = fs.mkdtempSync(path.join(os.tmpdir(), "codara-ext-newer-"));
  fs.writeFileSync(path.join(newer, "manifest.json"), JSON.stringify({ version: "1.2.0" }));
  fs.writeFileSync(path.join(newer, "a.js"), "export const a = 3;");
  fs.writeFileSync(path.join(newer, "z.js"), "unreadable");
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    fs.chmodSync(path.join(newer, "z.js"), 0o000);
    assert.throws(() => lib.syncExtensionFolder(newer, copy), "the copy fails part way");
    assert.deepEqual(filesOf(copy), loaded, "the loaded folder is byte-identical after a failed copy");
    assert.deepEqual(fs.readdirSync(path.dirname(copy)), ["chrome-extension"], "no half copy left beside it");
    fs.chmodSync(path.join(newer, "z.js"), 0o644);
  }
  assert.equal(lib.syncExtensionFolder(newer, copy), true);
  assert.equal(lib.extensionManifestVersion(copy), "1.2.0");
  assert.deepEqual(fs.readdirSync(path.dirname(copy)), ["chrome-extension"], "the swap leaves nothing beside it");
  // Codara stopped between the two renames of a swap: the next attempt puts the old folder back first.
  fs.renameSync(copy, `${copy}.old`);
  fs.mkdirSync(`${copy}.new`);
  fs.writeFileSync(path.join(`${copy}.new`, "manifest.json"), "{");
  assert.equal(lib.ensureExtensionFolder(newer, copy), false, "the interrupted swap's old folder is back");
  assert.equal(lib.extensionManifestVersion(copy), "1.2.0");
  assert.deepEqual(fs.readdirSync(path.dirname(copy)), ["chrome-extension"], "leftovers of the interrupted swap are gone");
  assert.deepEqual(lib.sanitizeExtensionFeatures(["reload", "reload", "Bad Feature", 3, "x".repeat(40)]), ["reload"]);
  assert.deepEqual(lib.sanitizeExtensionFeatures("reload"), []);

  // The agent on the page: Stop on the pill refuses that agent on that tab
  // only; settings from the popup and Settings meet by time.
  const claude = { key: "pane:p1", name: "Claude Code", runtime: "claude" };
  const codex = { key: "pane:p2", name: "Codex", runtime: "codex" };
  lib.stopChromeDriver("link-a", 12, claude.key, true);
  assert.throws(() => lib.assertChromeDriverAllowed({ tabId: 12, linkId: null }, "chrome:12", claude), /stopped Claude Code from using browser tab chrome:12/);
  assert.throws(() => lib.assertChromeDriverAllowed({ tabId: 12, linkId: "link-a" }, "chrome:link-a/12", claude), lib.ChromeDriverStoppedError);
  lib.assertChromeDriverAllowed({ tabId: 12, linkId: null }, "chrome:12", codex);
  lib.assertChromeDriverAllowed({ tabId: 13, linkId: null }, "chrome:13", claude);
  lib.assertChromeDriverAllowed({ tabId: 12, linkId: "link-b" }, "chrome:link-b/12", claude);
  lib.stopChromeDriver("link-a", 12, claude.key, false);
  lib.assertChromeDriverAllowed({ tabId: 12, linkId: null }, "chrome:12", claude);
  lib.stopChromeDriver("link-a", 12, claude.key, true);
  lib.forgetChromeStops("link-a");
  lib.assertChromeDriverAllowed({ tabId: 12, linkId: null }, "chrome:12", claude);
  // A stop outlives a reconnect and a Codara restart; it ends only when the
  // user gives the tab back, unshares or closes it, or unpairs the browser.
  const stopsFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "codara-stops-")), "presence-stops.json");
  const refused = (tabId, who = claude) => {
    try {
      lib.assertChromeDriverAllowed({ tabId, linkId: "link-a" }, `chrome:${tabId}`, who);
      return false;
    } catch (error) {
      return String(error.message);
    }
  };
  const sent = [];
  lib.setChromeStopsListener((linkId) => sent.push([linkId, lib.chromeStopList(linkId)]));
  lib.loadChromeStops(stopsFile);
  lib.keepChromeStopsFor("link-a", "session-one", [12, 14]);
  lib.stopChromeDriver("link-a", 12, claude.key, true, "Claude Code");
  // Codara owns the list and sends it on every change; the extension replaces its copy.
  assert.deepEqual(sent.at(-1), ["link-a", [{ tabId: 12, key: claude.key, name: "Claude Code" }]]);
  lib.chromeLinkDown("link-a", true);
  assert.match(refused(12), /stopped Claude Code/, "still refused after the link drops and comes back");
  assert.equal((fs.statSync(stopsFile).mode & 0o777).toString(8), "600");
  assert.deepEqual(fs.readdirSync(path.dirname(stopsFile)), ["presence-stops.json"], "written aside and renamed, nothing left over");
  lib.loadChromeStops(stopsFile);
  assert.match(refused(12), /stopped Claude Code/, "still refused after Codara restarts");
  assert.deepEqual([...lib.chromeStops("link-a")], [[12, [{ key: claude.key, name: "Claude Code" }]]]);
  lib.keepChromeStopsFor("link-a", "session-one", [12, 14]);
  assert.match(refused(12), /stopped/, "a tab still shared in the same browser session keeps its stop");
  // Unshare then reshare: the stop ends, and the extension is sent the empty list.
  lib.keepChromeStopsFor("link-a", "session-one", [14]);
  assert.deepEqual(sent.at(-1), ["link-a", []]);
  lib.keepChromeStopsFor("link-a", "session-one", [12, 14]);
  assert.equal(refused(12), false);
  // The same tab id in a new browser session is another tab: not refused.
  lib.stopChromeDriver("link-a", 12, claude.key, true, "Claude Code");
  lib.keepChromeStopsFor("link-a", "session-two", [12, 14]);
  assert.equal(refused(12), false, "a reused tab id after a browser restart is not refused");
  // Unpair takes the browser's stops; give back takes one.
  lib.stopChromeDriver("link-a", 15, claude.key, true, "Claude Code");
  lib.chromeLinkDown("link-a", false);
  lib.loadChromeStops(stopsFile);
  assert.equal(refused(15), false);
  lib.stopChromeDriver("link-a", 16, claude.key, true, "Claude Code");
  lib.stopChromeDriver("link-a", 16, claude.key, false);
  lib.loadChromeStops(stopsFile);
  assert.equal(refused(16), false);
  // An unreadable file fails closed for the browsers paired then: kept aside,
  // every agent refused on that browser's tabs until the user shares them
  // again, across another restart; then it switches off.
  lib.stopChromeDriver("link-a", 17, claude.key, true, "Claude Code");
  fs.writeFileSync(stopsFile, '{"version":2,"stops":[{"linkId":"link-a","tab');
  const warn = console.warn;
  console.warn = () => {};
  lib.loadChromeStops(stopsFile, ["link-a"]);
  console.warn = warn;
  assert.ok(fs.existsSync(`${stopsFile}.corrupt`));
  assert.equal(lib.chromePausedTabs("link-a"), "all");
  assert.match(refused(17, codex), /Shared tabs were paused after a problem reading saved stops/, "any agent, before the browser reported");
  const later = (tabId) => {
    try {
      lib.assertChromeDriverAllowed({ tabId, linkId: "link-b" }, `chrome:link-b/${tabId}`, codex);
      return false;
    } catch (error) {
      return String(error.message);
    }
  };
  assert.equal(later(17), false, "a browser paired later is unaffected");
  lib.keepChromeStopsFor("link-a", "session-two", [17, 18]);
  assert.deepEqual(lib.chromePausedTabs("link-a"), [17, 18]);
  assert.match(refused(18, codex), /share/);
  lib.loadChromeStops(stopsFile, ["link-a"]);
  assert.match(refused(18, codex), /paused/, "it survives a restart");
  lib.keepChromeStopsFor("link-a", "session-two", [17]);
  lib.keepChromeStopsFor("link-a", "session-two", [17, 18]);
  assert.equal(refused(18, codex), false, "shared again: allowed");
  assert.match(refused(17, codex), /paused/, "a tab never re-shared stays refused");
  lib.keepChromeStopsFor("link-a", "session-two", []);
  lib.keepChromeStopsFor("link-a", "session-two", [17]);
  assert.deepEqual(lib.chromePausedTabs("link-a"), [], "none left: it switches off");
  assert.equal(refused(17, codex), false);
  lib.loadChromeStops(stopsFile, ["link-a"]);
  assert.equal(refused(17, codex), false, "and stays off after a restart");
  // With no paired browser there is nothing to pause.
  fs.writeFileSync(stopsFile, "not json");
  console.warn = () => {};
  lib.loadChromeStops(stopsFile, []);
  console.warn = warn;
  assert.equal(refused(19, codex), false);
  lib.setChromeStopsListener(null);
  lib.loadChromeStops(path.join(path.dirname(stopsFile), "fresh.json"));
  const presenceFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "codara-presence-")), "presence.json");
  lib.loadPresenceSettings(presenceFile);
  assert.deepEqual(lib.presenceSettings(), { overlay: true, glow: true, at: 0 }, "on by default");
  assert.equal(lib.adoptPresenceSettings({ glow: false, at: 10 }), true);
  assert.equal(lib.adoptPresenceSettings({ glow: true, at: 10 }), false, "a tie keeps what Codara holds");
  assert.equal(lib.adoptPresenceSettings({ overlay: false, at: 5 }), false, "an older change loses");
  lib.loadPresenceSettings(presenceFile);
  assert.deepEqual(lib.presenceSettings(), { overlay: true, glow: false, at: 10 }, "kept across restarts");

  // Connecting a browser, step by step, from what Codara sees.
  const tab = (id, blocked = false) => ({ id, blocked });
  const browser = (tabs, connected = true, name = "Chrome") => ({ tabs, connected, browser: { name } });
  assert.deepEqual(lib.chromeConnectProgress({ browsers: [], pending: [] }), { step: "add", paired: 0, shared: 0, offline: [] });
  assert.equal(lib.chromeConnectProgress({ browsers: [], pending: [{}] }).step, "pair", "Connect pressed: the extension is there");
  assert.deepEqual(lib.chromeConnectProgress({ browsers: [browser([])], pending: [] }), { step: "share", paired: 1, shared: 0, offline: [] });
  assert.equal(lib.chromeConnectProgress({ browsers: [browser([tab(1, true)])], pending: [] }).step, "share", "a blocked tab is not shared");
  assert.deepEqual(lib.chromeConnectProgress({ browsers: [browser([tab(1)]), browser([tab(2), tab(3)])], pending: [] }), { step: "done", paired: 2, shared: 3, offline: [] });
  assert.equal(lib.chromeConnectProgress({ browsers: [browser([tab(1)])], pending: [{}] }).step, "pair", "a second browser asking comes first");
  // Only connected browsers count: a stale pairing is not "connected".
  assert.deepEqual(lib.chromeConnectProgress({ browsers: [browser([], false, "Brave")], pending: [] }), { step: "offline", paired: 0, shared: 0, offline: ["Brave"] });
  assert.deepEqual(lib.chromeConnectProgress({ browsers: [browser([], false, "Brave"), browser([tab(4)])], pending: [] }), { step: "done", paired: 1, shared: 1, offline: ["Brave"] });
  assert.equal(lib.chromeConnectProgress({ browsers: [browser([], false)], pending: [{}] }).step, "pair");

  console.log("chrome link: origin and host checks, pairing over ECDH with code and Allow, a swapped key refused, bound tokens never sent, sealed frames with injected and replayed ones dropping the link, shared and blocked tabs, relayed protocol, activity, codara_preview_chrome, unpair, stops from the page kept across reconnects and restarts, presence settings and connect steps");
  setTimeout(() => process.exit(process.exitCode ?? 0), 50).unref();
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
