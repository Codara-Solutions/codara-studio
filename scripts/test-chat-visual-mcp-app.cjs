#!/usr/bin/env node
"use strict";
// MCP Apps in Chat, without Electron: the host's side of the MCP Apps protocol
// (start, the tool's input and result, messages, links, model context, display
// modes, limits, teardown), what of a tool's metadata is believed, the scripts
// put into an app's document, and the main process' side: keeping an app,
// which tools it may call, which ones ask first. Most host cases come from T3
// Code's tests (MIT, (c) T3 Tools Inc.). tests/e2e/chat-visual-frames.spec.ts
// covers a live app.
//
//   node scripts/test-chat-visual-mcp-app.cjs

const assert = require("node:assert/strict");
const vm = require("node:vm");
const { load, check, finish } = require("./fixtures/chat-visuals-bundle.cjs");

const flush = () => new Promise((resolve) => setImmediate(resolve));
const text = (value) => ({ content: [{ type: "text", text: value }] });

(async () => {
  const [shared, main] = await Promise.all([load("src/shared/mcp-app.ts"), load("src/main/chat-visuals/mcp-app.ts")]);

  function setup(overrides = {}) {
    const sent = [];
    const state = { theme: "dark", displayMode: "inline" };
    const host = shared.makeMcpAppHost({
      csp: { connectDomains: ["https://api.weather.test"] }, hostVersion: "1.0.0", post: (message) => sent.push(message),
      hostContext: () => ({
        theme: state.theme, styles: { variables: {} }, displayMode: state.displayMode, availableDisplayModes: ["inline", "fullscreen"],
        containerDimensions: { width: 600, maxHeight: 2000 }, platform: "desktop",
      }),
      callTool: async ({ name }) => text(`called ${name}`), readResource: async () => ({ contents: [] }), openLink: async () => {}, sendMessage: async () => {},
      updateModelContext: async () => {}, requestDisplayMode: async (mode) => (state.displayMode = mode), onRequestTeardown() {}, onSizeChanged() {}, ...overrides,
    });
    const request = (id, method, params) => host.receive({ jsonrpc: "2.0", id, method, params });
    const start = (appCapabilities = {}) => {
      request("init", "ui/initialize", { appCapabilities });
      host.receive({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
    };
    const answer = (id) => sent.find((message) => message.id === id);
    const notes = (name) => sent.filter((message) => message.method === `ui/notifications/${name}`).map((message) => message.params);
    return { host, sent, state, request, start, answer, notes };
  }

  await check("an app starts, then gets its call's input and result", () => {
    const { host, sent, request } = setup();
    host.setToolCall({ arguments: { city: "Oslo" }, result: text("Sunny") });
    request(1, "ui/initialize", { protocolVersion: "2026-01-26" });
    assert.equal(sent.length, 1);
    const { result } = sent[0];
    assert.equal(result.protocolVersion, "2026-01-26");
    assert.deepEqual(result.hostCapabilities.sandbox, { csp: { connectDomains: ["https://api.weather.test"] } });
    assert.ok(!("downloadFile" in result.hostCapabilities));
    assert.equal(result.hostContext.theme, "dark");
    host.receive({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} });
    assert.deepEqual(sent.slice(1), [
      { jsonrpc: "2.0", method: "ui/notifications/tool-input", params: { arguments: { city: "Oslo" } } },
      { jsonrpc: "2.0", method: "ui/notifications/tool-result", params: text("Sunny") },
    ]);
  });

  await check("a later result follows without repeating the input, and only once", () => {
    const { host, start, notes } = setup();
    start();
    host.setToolCall({ arguments: { city: "Oslo" }, result: undefined });
    host.setToolCall({ arguments: { city: "Oslo" }, result: text("Sunny") });
    host.setToolCall({ arguments: { city: "Bergen" }, result: text("Rain") });
    assert.deepEqual(notes("tool-input"), [{ arguments: { city: "Oslo" } }]);
    assert.deepEqual(notes("tool-result"), [text("Sunny")]);
  });

  await check("fields the app's SDK rejects are left out of a result", async () => {
    const { host, start, request, notes, answer } = setup({ callTool: async () => ({ content: [{ type: "image" }], structuredContent: null, _meta: null }) });
    start();
    host.setToolCall({ arguments: {}, result: { ...text("t"), structuredContent: { time: "t" }, _meta: null } });
    request(2, "tools/call", { name: "get-time" });
    await flush();
    assert.deepEqual(notes("tool-result"), [{ ...text("t"), structuredContent: { time: "t" } }]);
    assert.deepEqual(answer(2).result, { content: [] });
  });

  await check("a message is text from the user, as one block or several", async () => {
    const messages = [];
    const { request, answer } = setup({ sendMessage: async (value) => { messages.push(value); } });
    request(1, "ui/message", { role: "user", content: { type: "text", text: "one" } });
    request(2, "ui/message", { role: "user", content: [{ type: "text", text: "two" }] });
    request(3, "ui/message", { role: "user", content: [{ type: "image", data: "x" }] });
    request(4, "ui/message", { role: "user", content: { type: "text", text: "  " } });
    request(5, "ui/message", { role: "assistant", content: { type: "text", text: "forged" } });
    await flush();
    assert.deepEqual(messages, ["one", "two"]);
    for (const id of [3, 4, 5]) assert.equal(answer(id).error.code, -32602);
  });

  await check("a tool call is passed on as JSON, and a refusal is an error", async () => {
    const received = [];
    const { request, answer } = setup({ callTool: async (input) => {
      if (input.name === "delete") throw new Error("Declined by the user.");
      received.push(input.arguments);
      return { content: [] };
    } });
    request(1, "tools/call", { name: "refresh" });
    request(2, "tools/call", { name: "delete", arguments: {} });
    request(3, "tools/call", { name: "poll", arguments: { since: undefined, list: [1, undefined] } });
    request(4, "tools/call", { name: "poll", arguments: { since: 1n } });
    await flush();
    assert.deepEqual(received, [{}, { list: [1, null] }]);
    assert.deepEqual(answer(2).error, { code: -32000, message: "Declined by the user." });
    assert.equal(answer(4).error.code, -32602);
  });

  await check("unsupported, malformed, oversized and endless requests are refused", async () => {
    const { host, sent, request, answer } = setup({ callTool: () => new Promise(() => {}) });
    request(1, "ui/open-link", { url: "javascript:x" });
    request(2, "sampling/createMessage", {});
    request(3, "ui/download-file", { contents: [] });
    request(4, "tools/call", { name: "a", arguments: { text: "x".repeat(300_000) } });
    assert.deepEqual([1, 2, 3, 4].map((id) => answer(id).error.code), [-32602, -32601, -32601, -32600]);
    for (const junk of [null, "x", 5, [], { method: "ping", id: 9 }, { jsonrpc: "1.0", method: "ping", id: 9 }]) host.receive(junk);
    assert.equal(answer(9), undefined);
    for (let id = 100; id < 117; id += 1) request(id, "tools/call", { name: "slow" });
    assert.match(answer(116).error.message, /Too many/);
    assert.equal(sent.length, 5);
  });

  await check("the display changes only to a mode both sides offer, and the app is told", async () => {
    const { host, start, request, answer, notes } = setup();
    start({ availableDisplayModes: ["inline", "fullscreen"] });
    request(1, "ui/request-display-mode", { mode: "pip" });
    request(2, "ui/request-display-mode", { mode: "fullscreen" });
    await flush();
    host.updateHostContext();
    assert.deepEqual([answer(1).result, answer(2).result], [{ mode: "inline" }, { mode: "fullscreen" }]);
    assert.deepEqual(notes("host-context-changed"), [{ displayMode: "fullscreen" }]);
    const inline = setup();
    inline.start({ availableDisplayModes: ["inline"] });
    inline.request(3, "ui/request-display-mode", { mode: "fullscreen" });
    assert.deepEqual(inline.answer(3).result, { mode: "inline" });
  });

  await check("an app that has started may finish before it goes; afterwards it is not heard", async () => {
    const { host, start, sent, request } = setup();
    start();
    const gone = host.teardown();
    const last = sent.at(-1);
    assert.equal(last.method, "ui/resource-teardown");
    host.receive({ jsonrpc: "2.0", id: last.id, result: {} });
    await gone;
    const before = sent.length;
    request(5, "ping", {});
    assert.equal(sent.length, before);
    await setup().host.teardown();
  });

  await check("only plain https and wss domains are believed", () => {
    assert.deepEqual(shared.readMcpAppCsp({
      connectDomains: ["https://ok.test", "wss://*.ok.test:8443", "*", "'self'", "https://evil.test; script-src *", "http://localhost:3000", "javascript:alert(1)", "https:", "https://*"],
      resourceDomains: "https://not-a-list.test", frameDomains: ["https://frame.test"], baseUriDomains: ["https://base.test"],
    }), { connectDomains: ["https://ok.test", "wss://*.ok.test:8443"] });
    assert.equal(shared.readMcpAppCsp({ connectDomains: ["*"] }), undefined);
  });

  await check("a tool names its app in either spelling, and who may call it", () => {
    const uri = "ui://weather/card.html";
    assert.equal(shared.mcpAppToolResourceUri({ ui: { resourceUri: uri } }), uri);
    assert.equal(shared.mcpAppToolResourceUri({ ui: { visibility: ["app"] }, "ui/resourceUri": uri }), uri);
    assert.equal(shared.mcpAppToolResourceUri({ ui: { resourceUri: "https://weather/card.html" } }), undefined);
    assert.equal(shared.mcpAppToolCallableByApp(undefined), true);
    assert.equal(shared.mcpAppToolCallableByApp({ ui: { visibility: ["model"] } }), false);
    assert.equal(shared.mcpAppToolCallableByApp({ ui: { visibility: ["model", "app"] } }), true);
  });

  await check("an app that reads cookies starts, and has none", () => {
    const blocked = Object.assign(new Error("Opaque origin"), { name: "SecurityError" });
    const refuse = { get() { throw blocked; }, set() { throw blocked; } };
    const document = Object.create(Object.defineProperty({}, "cookie", refuse));
    Object.defineProperty(document, "indexedDB", refuse);
    const html = shared.injectMcpAppCookieBootstrap('<!doctype html><script>document.cookie.split(";");document.cookie="a=1";document.root="rendered";</script>');
    assert.ok(html.startsWith("<!doctype html><script>"));
    for (const [, script] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) vm.runInNewContext(script, { document });
    assert.equal(document.root, "rendered");
    assert.equal(document.cookie, "");
    assert.throws(() => document.indexedDB, blocked);
  });

  await check("the proof cannot end the script that carries it", () => {
    const html = shared.injectMcpAppDocumentBootstrap("<p>x</p>", "</script><script>alert(1)</script>");
    assert.equal(html.match(/<\/script>/g).length, 1);
  });

  const calls = [];
  const server = {
    listTools: async () => [
      { name: "read", annotations: { readOnlyHint: true } }, { name: "change", annotations: { title: " Change it " } },
      { name: "bare" }, { name: "hidden", annotations: { readOnlyHint: true }, _meta: { ui: { visibility: ["model"] } } },
    ],
    callTool: async (name, tool, args) => { calls.push([name, tool, args]); return text("done"); },
    readResource: async (_name, uri) => ({ contents: globalThis.appContents ?? [{ uri, mimeType: "text/html; profile=mcp-app", text: "<p>App</p>", _meta: { ui: { prefersBorder: true, csp: { connectDomains: ["https://ok.test", "*"] } } } }] }),
  };
  const item = (extra = {}) => ({ id: "item-1", type: "tool", name: "show", status: "done",
    mcp: { server: "tasks", tool: "show", arguments: { list: 1 }, result: text("3"), resourceUri: "ui://tasks/app", ...extra } });
  const capture = (value = item(), host = server) => main.captureMcpApp({ chatId: "chat", paneId: "pane", item: value, host });

  await check("the app a call came with is kept with its input and result", async () => {
    const visual = await capture();
    assert.match(visual.id, /^[0-9a-f-]{36}$/);
    assert.deepEqual([visual.kind, visual.server, visual.tool, visual.toolItemId], ["mcp-app", "tasks", "show", "item-1"]);
    assert.deepEqual(JSON.parse(globalThis.savedVisuals.get(visual.id).content), {
      html: "<p>App</p>", csp: { connectDomains: ["https://ok.test"] }, prefersBorder: true, arguments: { list: 1 }, result: text("3"),
    });
  });

  await check("a call without a usable app keeps none, and the log quotes nothing", async () => {
    assert.equal(await capture(item({ resourceUri: undefined })), null);
    assert.equal(await capture(item({ resourceUri: "https://x.test" })), null);
    assert.equal(await capture(item(), null), null);
    for (const contents of [[], [{ mimeType: "text/html", text: "<p>x</p>" }], [{ uri: "ui://other", mimeType: "text/html;profile=mcp-app", text: "<p>x</p>" }],
      [{ mimeType: "text/html;profile=mcp-app", text: "x".repeat(4 * 1024 * 1024 + 1) }]]) {
      globalThis.appContents = contents;
      assert.equal(await capture(), null);
    }
    globalThis.appContents = [{ mimeType: "text/html;profile=mcp-app", blob: Buffer.from("<p>é</p>").toString("base64") }];
    assert.equal(JSON.parse(globalThis.savedVisuals.get((await capture()).id).content).html, "<p>é</p>");
    delete globalThis.appContents;
    globalThis.logged = [];
    assert.equal(await capture(item(), { ...server, readResource: async () => { throw new Error("secret words"); } }), null);
    globalThis.storeFull = true;
    assert.equal(await capture(), null);
    globalThis.storeFull = false;
    assert.equal(globalThis.logged.length, 2);
    assert.ok(!globalThis.logged.join().includes("secret words"));
  });

  await check("an app calls its own server's tools, and anything that may change something asks", async () => {
    const { id } = await capture();
    const call = (name, approved = false) => main.callMcpAppTool("chat", id, name, { a: 1 }, approved);
    await assert.rejects(call("read"), /not connected/);
    main.setMcpHostResolver((chatId) => (chatId === "chat" ? server : null));
    assert.deepEqual(await call("read"), { kind: "result", result: text("done") });
    assert.deepEqual(await call("change"), { kind: "ask", title: "Change it" });
    assert.deepEqual(await call("bare"), { kind: "ask", title: "bare" });
    assert.deepEqual(calls, [["tasks", "read", { a: 1 }]]);
    assert.equal((await call("change", true)).kind, "result");
    for (const name of ["hidden", "missing"]) await assert.rejects(call(name, true), /cannot call that tool/);
    await assert.rejects(main.callMcpAppTool("chat", "gone", "read", {}, true), /no longer saved/);
    await assert.rejects(main.callMcpAppTool("other", id, "read", {}, true), /not connected/);
    assert.equal(calls.length, 2);
  });

  await check("what an app tells the agent is replaced, bounded and kept to its chat", async () => {
    const { id } = await capture();
    const note = (update) => main.updateMcpAppContext("notes", id, update);
    await note({ content: [{ type: "text", text: "2 overdue" }], structuredContent: { overdue: 2 } });
    assert.deepEqual(main.appContextFor("notes"), [{ key: `mcp_app_${id}`, text: '2 overdue\n{"overdue":2}' }]);
    assert.deepEqual(main.appContextFor("chat"), []);
    await assert.rejects(note({ content: [{ type: "image" }] }), /Only text/);
    await assert.rejects(note({ content: [{ type: "text", text: "é".repeat(9_000) }] }), /too large/);
    await note({ content: [{ type: "text", text: "1 overdue" }] });
    assert.deepEqual(main.appContextFor("notes").map((entry) => entry.text), ["1 overdue"]);
    assert.equal(await note({ content: [{ type: "text", text: "a</external_mcp_app_1>b< / app-context>c <b>" }] }), "a</external_mcp_app_1>b< / app-context>c <b>");
    assert.deepEqual(main.appContextFor("notes").map((entry) => entry.text), ["a&lt;/external_mcp_app_1>b&lt; / app-context>c <b>"]);
    await note({});
    assert.deepEqual(main.appContextFor("notes"), []);
  });

  finish();
})();
