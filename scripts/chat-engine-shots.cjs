// CODARA_CHAT_SHOTS=/some/dir node scripts/chat-engine-shots.cjs [name filter]
// Pictures of every state of the structured Chat, in light and dark, narrow
// and wide, drawn by headless Chromium.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("@playwright/test");
const { bundle, openPage } = require("./chat-engine-harness.cjs");

const DIFF = "@@ -12,6 +12,8 @@ export function createRouter() {\n const routes = new Map();\n-  const cache = {};\n+  const cache = new Map();\n+  const pending = new Set();\n   return {\n     match(path) {\n       return routes.get(path);";

// Runs in the page.
function data() {
  const at = Date.now() - 95_000;
  let n = 0;
  const item = (type, rest) => ({ id: type + ++n, type, turnId: "t1", at: at + n * 1500, ...rest });
  const tool = (kind, title, detail, rest = {}) => {
    const base = item("tool", { kind, title, detail, status: "done", ...rest });
    return { ...base, endedAt: rest.status === "running" ? undefined : base.at + (rest.took ?? 900) };
  };
  const user = (text, rest) => item("user", { text, delivery: "accepted", ...rest });
  const say = (text, streaming = false) => item("assistant", { text, streaming });
  const think = (text, streaming = false) => item("reasoning", { text, streaming });
  return { at, item, tool, user, say, think };
}

const ANSWER = "The router kept a plain object as its cache, so two requests for the same path raced and one lost its session.\n\nI changed three things:\n\n1. `createRouter` now keeps a `Map`, with a set of pending paths.\n2. A second request **waits** for the first instead of starting its own.\n3. The session is written once, after both resolve.\n\n```ts\nconst route = await pending.get(path) ?? load(path);\nreturn session.attach(route);\n```\n\nAll 42 tests pass. The [router docs](https://example.com) still describe the old cache.";

const states = {
  empty: () => { window.engine.set({}); },
  starting: () => { window.engine.replies.open = () => new Promise(() => {}); },
  "starting-message": () => { window.engine.replies.open = () => new Promise(() => {}); window.after = "Find out why sessions are lost on reload"; },
  "failed-start": () => { window.engine.replies.open = async () => ({ ok: false, error: "Claude Code is not installed. Install it, then try again." }); },
  conversation: ({ make, DIFF, ANSWER }) => {
    const { user, say, think, tool } = make;
    window.engine.set({ items: [
      user("Sessions are sometimes lost when two tabs reload together. Can you find the cause and fix it?"),
      think("The session is attached in the router."), tool("read", "Read", "src/server/router.ts"), tool("read", "Read", "src/server/session.ts"), tool("search", "Search", "createRouter"),
      say("The cache is shared across requests."),
      tool("edit", "Edit", "src/server/router.ts", { changes: [{ path: "src/server/router.ts", kind: "update", diff: DIFF }] }),
      tool("command", "Run", "npm test", { output: "1 failing", exitCode: 1, status: "error" }), tool("command", "Run", "npm test", { output: "42 passing", exitCode: 0, took: 8200 }),
      say(ANSWER),
    ] });
  },
  unfolded: ({ make, DIFF, ANSWER }) => { states.conversation({ make, DIFF, ANSWER }); window.click = [/Worked for/, /Changed 1 file, ran 2/, /Run npm test Exit 1/, /Edit src\/server\/router/]; },
  streaming: ({ make }) => {
    const { user, say, think, tool } = make;
    window.engine.set({ state: "working", turnId: "t1", items: [
      user("Add rate limiting to the public API", { files: ["/work/atlas/src/app.ts"] }),
      think("Look at the middleware first."), tool("read", "Read", "src/app.ts"), tool("search", "Search", "middleware in src"),
      say("The API has one entry point, so a single middleware covers it. I will keep a token bucket for each key and"),
      tool("command", "Run", "npm run build && npm test -- --reporter dot", { status: "running", output: "building..." }),
      make.item("todo", { steps: [{ text: "Find the entry point", status: "done" }, { text: "Add the token bucket", status: "running" }, { text: "Cover it with tests", status: "pending" }] }),
    ] });
  },
  secret: ({ make, card = {} }) => {
    const secret = (id, rest) => make.item("visual", { visual: { id, title: "Secret", at: 1, kind: "card", card: { type: "secret", reason: "To send a test email.",
      file: "/work/atlas/.env.local", shown: ".env.local", outside: false, ...rest } } });
    window.engine.openSecrets = ["s2"];
    window.engine.set({ state: "working", turnId: "t1", items: [make.user("Send the receipt email when an order is paid"),
      make.say("The email is ready. To send a test one I need your key for the mail service."),
      secret("s1", { name: "PAYMENTS_TEST_KEY", outcome: "saved" }),
      secret("s2", { name: "MAIL_API_KEY", link: "https://example.com/keys", ...card })] });
  },
  "secret-outside": ({ make }) => states.secret({ make, card: { file: "/work/shared/mail.env", shown: "/work/shared/mail.env", outside: true } }),
  "secret-ended": ({ make }) => { states.secret({ make }); window.secretEnds = true; },
  waiting: ({ make }) => {
    const { user, say, tool } = make;
    window.engine.set({ items: [
      user("Fix the GPU meter and merge it when the checks pass"), tool("read", "Read", "src/main/system-metrics.ts"), tool("edit", "Edit", "src/main/system-metrics.ts"),
      tool("command", "npm test", "Run the tests", { output: "42 passing", exitCode: 0 }),
      tool("command", "gh pr checks 12 --watch", "Wait for the checks", { status: "running", background: true, taskId: "b1" }),
      tool("mcp", "codara_wait", "codara-studio", { mcp: { server: "codara-studio", tool: "codara_wait", arguments: { for: "GitHub's checks on #12", taskIds: ["b1"] } } }),
      say("The meter now follows the graphics card. I merge #12 as soon as GitHub's checks pass."),
    ] });
  },
  queue: ({ make }) => { states.streaming({ make }); window.engine.chat.queue = [{ id: "q1", text: "Also log the rejected requests", imageCount: 0, at: 0 }, { id: "q2", text: "Then update the changelog with a short note about the new limits", imageCount: 2, at: 0, images: [{ id: "a", name: "limits.png", mime: "image/svg+xml", url: "data:image/svg+xml," + encodeURIComponent("<svg xmlns='http://www.w3.org/2000/svg' width='9' height='9'><rect width='9' height='9' fill='steelblue'/></svg>") }, { id: "b", name: "recording.png", mime: "image/png" }] }]; },
  "queue-held": ({ make }) => {
    window.engine.set({ items: [make.user("Migrate the database"), make.tool("command", "Run", "npm run migrate", { status: "stopped" })], queueHeld: true, queue: [{ id: "q1", text: "Then seed the test accounts", imageCount: 0, at: 0 }] });
  },
  approval: ({ make }) => {
    window.engine.set({ state: "waiting", turnId: "t1", items: [make.user("Clean up the old build output"), make.tool("command", "Run", "rm -rf dist coverage", { status: "running" })],
      requests: [{ id: "r1", type: "approval", kind: "command", title: "Run this command?", detail: "rm -rf dist coverage && npm run build", reason: "The old output shadows the new chunks.", cwd: "/work/atlas",
        options: [{ id: "y", label: "Allow", role: "allow" }, { id: "a", label: "Always allow rm in this project", role: "allow-always" }, { id: "n", label: "Decline", role: "deny" }], at: 0 }] });
  },
  "approval-edit": ({ make, DIFF }) => {
    window.engine.set({ state: "waiting", turnId: "t1", items: [make.user("Fix the cache")],
      requests: [{ id: "r1", type: "approval", kind: "edit", title: "Change src/server/router.ts?", changes: [{ path: "src/server/router.ts", kind: "update", diff: DIFF }],
        options: [{ id: "y", label: "Allow", role: "allow" }, { id: "n", label: "Decline", role: "deny" }], at: 0 }, { id: "r2", type: "approval", kind: "command", title: "x", options: [], at: 0 }] });
  },
  "approval-mcp": ({ make }) => {
    const rows = Array.from({ length: 24 }, (_, i) => ({ id: i + 1, email: `user${i + 1}@example.com`, plan: i % 3 ? "free" : "team" }));
    window.engine.set({ state: "waiting", turnId: "t1", items: [make.user("Import the new accounts")],
      requests: [{ id: "r1", type: "approval", kind: "tool", title: 'Allow the crm MCP server to run tool "import_accounts"?', detail: "Server: crm\nTool: import_accounts\nArguments: " + JSON.stringify({ table: "accounts", replace: true, rows }, null, 2),
        reason: "Its server marks this tool as destructive.\nReplaces the rows of a table.", cwd: "/work/atlas",
        options: [{ id: "y", label: "Allow once", role: "allow" }, { id: "a", label: "Always allow import_accounts", role: "allow-always" }, { id: "n", label: "Decline", role: "deny" }], at: 0 }] });
  },
  "approval-lines": ({ make }) => {
    window.engine.set({ state: "waiting", turnId: "t1", items: [make.user("Clean up")],
      requests: [{ id: "r1", type: "approval", kind: "command", title: "Run this command?", detail: "echo ok # tidy the output[U+202E]\nrm -rf dist coverage\nnpm run build", reason: 'Other arguments: {"timeout":120000}', cwd: "/work/atlas",
        options: [{ id: "y", label: "Allow once", role: "allow" }, { id: "a", label: "Allow this command in this chat", role: "allow-always" }, { id: "n", label: "Deny", role: "deny" }], at: 0 }] });
  },
  "approval-edits": ({ make }) => {
    const edit = (a, b) => ({ path: "src/server/router.ts", kind: "update", added: 1, removed: 1, diff: `--- a/src/server/router.ts\n+++ b/src/server/router.ts\n@@ -1,1 +1,1 @@\n-${a}\n+${b}\n` });
    window.engine.set({ state: "waiting", turnId: "t1", items: [make.user("Fix the cache")],
      requests: [{ id: "r1", type: "approval", kind: "edit", title: "edit src/server/router.ts", cwd: "/work/atlas",
        changes: [edit("const cache = {};", "const cache = new Map();"), edit("return cache[path];", "return cache.get(path);"), edit("cache[path] = route;", "cache.set(path, route); audit({ path, route, at: Date.now(), by: session.user.id, reason: 'cache write' });")],
        options: [{ id: "y", label: "Allow once", role: "allow" }, { id: "a", label: "Allow edit in this chat", role: "allow-always" }, { id: "n", label: "Deny", role: "deny" }], at: 0 }] });
  },
  "approval-withheld": ({ make }) => {
    window.engine.set({ state: "waiting", turnId: "t1", items: [make.user("Rebuild the index")],
      requests: [{ id: "r1", type: "approval", kind: "edit", title: "Change this file?", changes: [{ path: "/work/atlas/data/index.json", kind: "update" }], cwd: "/work/atlas",
        reason: "Chat cannot show all of what this does, so you can only decline it here.\nWhat changes in /work/atlas/data/index.json is not known.",
        options: [{ id: "n", label: "Decline", role: "deny" }, { id: "s", label: "Decline and stop", role: "stop" }], at: 0 }] });
  },
  question: ({ make }) => {
    window.engine.set({ state: "waiting", turnId: "t1", items: [make.user("Add a database"), make.say("Two decisions first.")],
      requests: [{ id: "r1", type: "question", at: 0, questions: [
        { id: "db", header: "Database", text: "Which database should the service use?", multiple: false, allowOther: true, options: [{ id: "pg", label: "PostgreSQL", description: "Already used by the billing service" }, { id: "sqlite", label: "SQLite", description: "No server to run, one writer at a time" }, { id: "none", label: "Keep the JSON files" }] },
        { id: "env", header: "Environments", text: "Where?", multiple: true, allowOther: false, options: [{ id: "a", label: "Staging" }] }] }] });
  },
  "plan-review": ({ make }) => {
    window.engine.set({ state: "waiting", turnId: "t1", items: [make.user("Plan the move to workspaces")],
      requests: [{ id: "r1", type: "plan", at: 0, text: "# Move to npm workspaces\n\n1. Split `server` and `web` into packages.\n2. Share one lockfile and one TypeScript base config.\n3. Point CI at the new paths.\n\nNothing ships until both packages build alone.", options: [{ id: "auto", label: "Start, accept edits", role: "allow" }, { id: "ask", label: "Start, ask first", role: "allow" }, { id: "no", label: "Keep planning", role: "deny" }] }] });
  },
  elicitation: ({ make }) => {
    window.engine.set({ state: "waiting", turnId: "t1", items: [make.user("Open a ticket for this")],
      requests: [{ id: "r1", type: "elicitation", at: 0, server: "tracker", message: "Tell the tracker where this ticket belongs.", schema: { type: "object", required: ["title", "priority"], properties: {
        title: { type: "string", title: "Title", minLength: 3 }, priority: { type: "string", title: "Priority", enum: ["low", "high"], enumNames: ["Low", "High"] }, points: { type: "integer", title: "Estimate", description: "In half days", minimum: 1 }, notify: { type: "boolean", title: "Notify the team", default: true } } } }] });
  },
  "elicitation-url": ({ make }) => {
    window.engine.set({ state: "waiting", turnId: "t1", items: [make.user("Connect the tracker")], requests: [{ id: "r1", type: "elicitation", at: 0, server: "tracker", message: "Sign in to continue.", url: "https://tracker.example.com/oauth/start?client=abc" }] });
  },
  subagents: ({ make }) => {
    const a = make.tool("subagent", "Map the auth flow", "Read every caller of session.attach", { status: "running" });
    const b = make.tool("subagent", "Check the tests", "Find tests that cover reloads", { output: "Three tests cover reloads. None opens two tabs.", took: 12000 });
    const c = make.tool("subagent", "Measure the cost", undefined, { status: "error", output: "The benchmark did not start." });
    const d = make.tool("subagent", "Draft the fix", "Keep one map for each request", { status: "running" });
    const e = make.tool("subagent", "Update the docs", undefined, { status: "running" });
    window.engine.set({ state: "working", turnId: "t1", items: [make.user("Research this in parallel"), a, b, c, d, e,
      { ...make.tool("read", "Read", "src/server/session.ts"), parentId: a.id }, { ...make.tool("search", "Search", "session.attach", { status: "running" }), parentId: a.id }, { ...make.say("Looking at reload tests."), parentId: b.id }] });
    window.click = [/5 subagents/, /Check the tests/];
  },
  "agent-panel": ({ make }) => {
    const docs = make.tool("subagent", "Check the session docs", "Explore", { status: "running", background: true, agent: { runtime: "claude", model: "claude-opus-5-6", effort: "medium", task: "Read every page under docs/ that mentions sessions.\n\nSay which ones still describe the old cache, with the line." } });
    const inside = (item) => ({ ...item, parentId: docs.id });
    const links = inside(make.tool("subagent", "Check the links", "Explore", { agent: { runtime: "claude" }, output: "All 14 links work." }));
    window.engine.set({ items: [make.user("Have a helper check the docs while we go on"), docs,
      inside(make.think("Start with the architecture page.")), inside(make.tool("search", "Search", "session cache in docs")), inside(make.tool("read", "Read", "docs/architecture.md")),
      inside(make.say("The architecture page still names the **plain object** cache, in line 212.")), links, inside(make.tool("read", "Read", "docs/sessions.md", { status: "running" })), make.say("A helper reads the docs now. I will tell you what it finds.")] });
    window.engine.chat.capabilities.stopBackground = true;
    window.click = [/^Open Check the session docs/];
  },
  "agent-engine": ({ make }) => {
    window.engine.set({ state: "working", turnId: "t1", items: [make.user("Have a helper check the docs"), make.tool("subagent", "Check the session docs", "Explore", { status: "running", agent: { runtime: "claude", model: "claude-opus-5-6", effort: "medium" } })] });
    window.click = [/^Check the session docs/];
  },
  "agents-stopped": ({ make }) => {
    const stopped = (title, rest) => make.tool("subagent", title, undefined, { status: "stopped", background: true, took: 31_000, ...rest });
    window.engine.set({ items: [make.user("Add share links with 3 subagents"), stopped("Share link API"), stopped("Share link tests"), make.tool("subagent", "Share link docs", undefined, { took: 64_000 }), make.say("Three agents are on it.")] });
    window.click = [/^3 subagents/];
  },
  "agent-stopped": ({ make }) => {
    window.engine.set({ items: [make.user("Have a helper check the docs"), make.tool("subagent", "Check the session docs", "Explore", { status: "stopped", took: 31_000, agent: { runtime: "claude", task: "Read every page under docs/ that mentions sessions." } }), make.say("A helper reads the docs now.")] });
    window.click = [/^Open Check/];
  },
  "sessions-running": ({ make }) => { states.sessions({ make }); },
  "sessions-open": ({ make }) => { states.sessions({ make }); window.click = [/3 subagents/]; },
  sessions: ({ make }) => {
    const as = n => `as-00000000-0000-4000-8000-00000000000${n}`;
    const start = (n, runtime, brief) => make.tool("mcp", "codara_session_start", "codara-studio", { output: JSON.stringify({ id: as(n) }), mcp: { server: "codara-studio", tool: "codara_session_start", arguments: { runtime, brief } } });
    const place = n => ({ workspaceId: "w", tabId: "t" + n, paneId: "p" + n });
    const child = (n, runtime, model, title, rest) => ({ id: as(n), runtime, model, title, status: "working", startedAt: make.at + 4000, promptAt: make.at + 4000, canStop: rest?.status === undefined, place: place(n), ...rest });
    window.engine.children = [
      child(1, "codex", "gpt-5.5", "Review the session cache", { effort: "xhigh", activity: "Running npm test -- router" }),
      child(2, "grok", "grok-code-fast", "Look for the same race elsewhere", { activity: "Reading src/server/pool.ts" }),
      child(3, "antigravity", null, "Check the public docs", { activity: "Searching the web" }),
    ];
    window.engine.set({ items: [make.user("Ask Codex, Grok and Antigravity to check the router with you"),
      start(1, "codex", "Review the session cache"), start(2, "grok", "Look for the same race elsewhere"), start(3, "antigravity", "Check the public docs"),
      make.say("All three are on it. Their answers will come here.")] });
  },
  "sessions-needs-you": ({ make }) => {
    states.sessions({ make });
    Object.assign(window.engine.children[1], { status: "needs_you", detail: "Permission for rm -rf dist", activity: undefined, canStop: false });
  },
  "sessions-done": ({ make }) => {
    states.sessions({ make });
    const [codex] = window.engine.children;
    window.engine.children = [{ ...codex, status: "finished", activity: undefined, canStop: false, endedAt: make.at + 71_000, answer: "The cache is safe now. One gap is left:\n\n- `session.attach` still writes **twice** when both tabs time out together.\n\nI would guard it with the pending set you added." }];
    window.engine.chat.items = [make.user("Ask Codex to review the router change"), window.engine.chat.items[1], make.say("Codex agrees with the change and found one more gap.")];
    window.click = [/Worked for/, /^Review the session cache/];
  },
  "list-none": ({ make }) => { states.conversation({ make, DIFF: "", ANSWER: "Done." }); window.list = true; },
  "list-running": ({ make }) => {
    states.sessions({ make });
    for (const child of window.engine.children) Object.assign(child, { place: undefined, panel: true, promptAt: Date.now() - 95_000 });
    window.engine.children[1].status = "needs_you";
    Object.assign(window.engine.children[1], { detail: "Permission for npm test", canStop: false });
    const own = make.tool("subagent", "Check the session docs", undefined, { status: "running", background: true, took: 1000, agent: { runtime: "claude", model: "claude-opus-5-6", effort: "medium" } });
    window.engine.chat.items.push(own, { ...make.tool("read", "agent-session-search.md"), parentId: own.id });
    window.engine.children[2] = { ...window.engine.children[2], status: "finished", canStop: false, endedAt: Date.now() - 4 * 60_000 };
    window.list = true;
  },
  "list-finished": ({ make }) => {
    states.sessions({ make });
    const rest = [["finished", 3], ["failed", 26], ["closed", 190]];
    window.engine.children.forEach((child, at) => Object.assign(child, { place: undefined, panel: true, canStop: false, status: rest[at][0], endedAt: Date.now() - rest[at][1] * 60_000 }));
    window.engine.chat.items.push(make.tool("subagent", "Check the session docs", undefined, { status: "stopped", took: 1000, agent: { runtime: "claude", model: "claude-haiku-4-5" } }));
    window.list = true;
    window.click = [/^Finished/];
  },
  "terminal-none": () => { window.terminalRows = []; window.list = true; },
  "terminal-running": () => {
    const row = { runtime: "codex", summary: "", panel: true, canStop: true, startedAt: Date.now() - 95_000 };
    window.terminalRows = [{ ...row, id: "as-1", title: "Review the session cache", model: "gpt-5.5", effort: "high", status: "working" },
      { ...row, id: "native-2", runtime: "claude", title: "Check the session docs", model: "claude-haiku-4-5", status: "working", panel: undefined, canStop: undefined },
      { ...row, id: "as-3", title: "Look for the same race", status: "finished", endedAt: Date.now() - 240_000 }];
    window.list = true;
  },
  "terminal-finished": () => {
    const row = { runtime: "codex", summary: "", panel: true };
    window.terminalRows = [{ ...row, id: "as-1", title: "Review the session cache", model: "gpt-5.5", status: "finished", endedAt: Date.now() - 200_000 },
      { ...row, id: "as-2", runtime: "grok", title: "Look for the same race elsewhere", model: "grok-code-fast", status: "failed", endedAt: Date.now() - 1_600_000 },
      { ...row, id: "native-3", runtime: "claude", title: "Check the session docs", status: "finished", panel: undefined, endedAt: Date.now() - 4_000_000 },
      { ...row, id: "as-4", title: "Check the public docs", status: "finished", stopped: true, endedAt: Date.now() - 90_000_000 }];
    window.list = true;
    window.click = [/^Finished/];
  },
  "subagents-waiting": ({ make }) => {
    const titles = ["Dashboard share button", "Share link API", "Share link tests", "Share link docs"];
    window.engine.set({ state: "working", turnId: "t1", items: [make.user("Add expiring share links to drafts with 4 subagents"), ...titles.map(title => make.tool("subagent", title, undefined, { status: "running" })), make.say("Okay, four agents are on it.")] });
  },
  "subagents-background": ({ make }) => {
    states["subagents-waiting"]({ make });
    Object.assign(window.engine.chat, { state: "idle", turnId: null });
    window.engine.chat.capabilities.stopBackground = true;
  },
  "agent-change": ({ make, DIFF, ANSWER }) => { states.conversation({ make, DIFF, ANSWER }); window.change = "Codex"; },
  "agent-change-busy": ({ make }) => { states.streaming({ make }); window.change = "Grok"; },
  "agent-changed": ({ make, DIFF, ANSWER }) => {
    states.conversation({ make, DIFF, ANSWER });
    const { chat } = window.engine;
    chat.items = [...chat.items.map(item => ({ ...item, past: "claude" })), make.item("agent-switch", { from: "claude", to: "codex", turnId: null }),
      { ...make.user("Now cover the pending set with a test"), turnId: "t2" }, { ...make.say("The test opens two tabs at once and checks that only one session is made."), turnId: "t2" }];
  },
  untrusted: () => { window.engine.replies.open = { ok: false, error: "Claude has not worked in this folder yet, so it must ask you once if you trust it. Open it in Terminal to answer." }; },
  "approval-options": ({ make }) => { states.approval({ make }); window.click = [/More options/]; },
  "approval-feedback": ({ make }) => { states.approval({ make }); window.after = "Keep the coverage folder"; window.hold = true; },
  output: ({ make }) => {
    window.engine.set({ state: "working", turnId: "t1", items: [make.user("Run the tests"), make.tool("command", "Run", "npm test", { status: "running", output: Array.from({ length: 40 }, (_, i) => "\u001b[32m✓\u001b[0m case " + i).join("\n") + "\n\u001b[31m✗ keeps the session\u001b[0m\n\u001b[2m  at router.ts:14\u001b[0m" })] });
    window.click = [/npm test/];
  },
  choices: ({ make }) => {
    window.engine.set({ items: [make.user("Pick a palette with me"), make.item("visual", { visual: { id: "v2", title: "Which palette?", at: 0, kind: "card", card: { type: "choices", prompt: "Which one fits the brand?", options: [{ id: "a", label: "Warm", description: "Sand and clay" }, { id: "b", label: "Cold", description: "Slate and ice" }] } } })] });
  },
  skills: () => { window.engine.set({}); window.after = "$"; window.hold = true; },
  cards: ({ make }) => {
    window.engine.set({ items: [make.user("Plan it, then show me the numbers"),
      make.item("plan", { text: "# Move to workspaces\n\n" + Array.from({ length: 24 }, (_, i) => (i + 1) + ". Step " + (i + 1) + " of the move, with its check.").join("\n"), state: "accepted" }),
      make.item("compact", { status: "done" }),
      make.item("todo", { steps: [{ text: "Split the packages", status: "done" }, { text: "Point CI at the new paths", status: "pending" }] }),
      make.item("visual", { visual: { id: "v1", title: "Build time by package", at: 0, kind: "card", card: { type: "chart", chart: "bar", unit: "s", x: ["server", "web", "cli"], series: [{ name: "Before", values: [42, 61, 12] }, { name: "After", values: [21, 38, 11] }] } } }),
      make.say("Both packages now build alone.")] });
  },
  notices: ({ make }) => {
    window.engine.set({ items: [make.user("Continue"), make.item("notice", { level: "info", text: "Switched to Medium 5 because Large 5 is busy." }),
      make.item("notice", { level: "error", text: "The model provider closed the connection.", canRetry: true }), { ...make.user("Continue"), turnId: "t2" },
      { ...make.item("notice", { level: "warning", text: "You have used all of your 5 hour limit.", limit: { label: "5 hour limit", resetsAt: Date.now() + 5000e3 }, canRetry: true }), turnId: "t2" }] });
  },
  "limit-waiting": ({ make }) => { states.notices({ make }); window.click = [/^Continue (at|on)/]; },
  uncertain: ({ make }) => { window.engine.set({ items: [make.user("Deploy the preview", { delivery: "uncertain", clientId: "c1" })], state: "failed", error: "Claude exited while it was taking your message." }); },
  closed: ({ make, DIFF, ANSWER }) => { states.conversation({ make, DIFF, ANSWER }); window.engine.chat.state = "closed"; },
  attachments: () => { window.engine.set({}); window.pictures = true; },
  "attachments-sent": () => { window.engine.set({}); window.pictures = "send"; },
  "working-typed": ({ make }) => { states.streaming({ make }); window.after = "Use the shared limiter from the billing service"; window.hold = true; },
  "diff-dialog": ({ make, DIFF, ANSWER }) => { states.conversation({ make, DIFF, ANSWER }); window.click = [/Open diff/]; },
  models: () => { window.engine.set({}); window.click = [/^Model:/]; },
  permissions: () => { window.engine.set({ settings: { model: "large", effort: "high", permissionMode: "bypass" } }); window.click = [/^Permissions:/]; },
  usage: () => { window.engine.tight = 93; window.engine.set({}); window.click = [/^Context/]; },
  commands: () => { window.engine.set({}); window.after = "/"; window.hold = true; },
  find: ({ make, DIFF, ANSWER }) => { states.conversation({ make, DIFF, ANSWER }); window.engine.chat.earlier = true; window.find = "session"; },
  quote: ({ make, DIFF, ANSWER }) => { states.conversation({ make, DIFF, ANSWER }); window.quote = true; },
  files: () => { window.engine.set({}); window.after = "Look at @rou"; window.hold = true; },
};

async function main() {
  const out = process.env.CODARA_CHAT_SHOTS;
  if (!out) throw new Error("Set CODARA_CHAT_SHOTS to a folder for the pictures");
  fs.mkdirSync(out, { recursive: true });
  const only = process.argv[2] && new RegExp(process.argv[2]);
  const built = await bundle();
  const browser = await chromium.launch();
  const shared = `const DIFF = ${JSON.stringify(DIFF)}, ANSWER = ${JSON.stringify(ANSWER)}; const states = {${Object.entries(states).map(([name, run]) => JSON.stringify(name) + ": " + run).join(",\n")}};`;
  const problems = [];
  async function shoot(name, view) {
    const { page, errors, close } = await openPage(browser, built, view);
    const file = `${name}-${view.mode}-${view.width}`;
    try {
      await page.evaluate(`(() => { ${shared} const make = (${data})(); states[${JSON.stringify(name)}]({ make, DIFF, ANSWER }); if (window.terminalRows) { window.engine.agents = window.terminalRows; window.terminal(); } else window.show(window.engine.chat && window.engine.chat.state === "closed" ? { chatId: "chat-1" } : window.engine.chat ? (window.engine.live = true, {}) : {}); })()`);
      const plan = await page.evaluate(() => ({ secret: !!window.engine.openSecrets, ends: window.secretEnds, after: window.after, hold: window.hold, pictures: window.pictures, terminal: !!window.terminalRows, list: window.list, find: window.find, change: window.change, quote: window.quote, click: (window.click ?? []).map(item => item.source) }));
      await page.waitForSelector(plan.terminal ? ".pane-subagents" : plan.secret ? ".secret-prompt" : "textarea");
      await page.waitForTimeout(150);
      if (plan.secret) await page.locator(".secret-prompt input").fill("FAKE_key_for_pictures");
      if (plan.ends) await page.evaluate(() => {
        const item = window.engine.chat.items.at(-1);
        window.engine.emit({ type: "item", item: { ...item, visual: { ...item.visual, card: { ...item.visual.card, outcome: "expired" } } } });
      });
      if (plan.after) {
        await page.locator("textarea").fill(plan.after);
        await page.locator("textarea").press("End");
        if (!plan.hold) await page.locator("textarea").press("Enter");
      }
      if (plan.pictures) {
        const [before, after] = await page.evaluate(() => [["#4b7bec", "#f7b731"], ["#20bf6b", "#eb3b5a"]].map(([from, to]) => {
          const c = document.createElement("canvas"); c.width = 300; c.height = 200;
          const x = c.getContext("2d"), g = x.createLinearGradient(0, 0, 300, 200);
          g.addColorStop(0, from); g.addColorStop(1, to); x.fillStyle = g; x.fillRect(0, 0, 300, 200);
          return c.toDataURL().split(",")[1];
        }));
        const attach = (name, mimeType, data) => page.locator("input[type=file]").setInputFiles([{ name, mimeType, buffer: Buffer.from(data, "base64") }]);
        await page.keyboard.type("Make the header in ");
        await attach("before.png", "image/png", before);
        await page.keyboard.type("look like the one in ");
        await attach("after.png", "image/png", after);
        await page.keyboard.type("and keep it on small windows.");
        if (plan.pictures === "send") await page.keyboard.press("Enter");
        else await attach("notes.pdf", "application/pdf", before);
      }
      if (plan.list) await page.locator(".pane-subagents summary").click();
      for (const source of plan.click) await page.getByRole("button", { name: new RegExp(source) }).first().click();
      if (plan.change) {
        await page.getByRole("button", { name: /^Model:/ }).click();
        await page.getByRole("radio", { name: plan.change }).click();
      }
      if (plan.find) {
        await page.keyboard.press(process.platform === "darwin" ? "Meta+F" : "Control+F");
        await page.keyboard.type(plan.find);
      }
      if (plan.quote) {
        const select = nth => page.locator(".ce-reply li").nth(nth).evaluate(node => getSelection().selectAllChildren(node));
        await select(0);
        await page.getByRole("button", { name: "Quote", exact: true }).click();
        await page.keyboard.type("Why a Map?");
        await select(2);
      }
      await page.waitForTimeout(350);
      const wide = await page.evaluate(() => {
        const pane = document.querySelector(".ce-root") ?? document;
        return [...pane.querySelectorAll(".ce-content, .ce-dock, .ce-composer, .secret-prompt, .ce-strip, .ce-request")].filter(node => node.scrollWidth > node.clientWidth + 2).map(node => node.className);
      });
      if (wide.length) problems.push(file + ": overflows sideways in " + wide.join(", "));
      if (errors.length) problems.push(file + ": " + errors.join(" | "));
      await page.screenshot({ path: path.join(out, file + ".png") });
    } catch (error) {
      problems.push(file + ": " + error.message.split("\n")[0]);
    } finally {
      await close();
    }
  }
  try {
    for (const name of Object.keys(states)) {
      if (only && !only.test(name)) continue;
      await Promise.all([
        shoot(name, { mode: "dark", theme: "graphite", width: 960, height: 720 }), shoot(name, { mode: "light", theme: "graphite-light", width: 960, height: 720 }),
        shoot(name, { mode: "dark", theme: "graphite", width: 320, height: 640 }), shoot(name, { mode: "light", theme: "graphite-light", width: 320, height: 640 }),
      ]);
    }
  } finally {
    await browser.close();
  }
  if (problems.length) {
    console.error(problems.join("\n"));
    process.exitCode = 1;
  } else console.log("Pictures in " + out);
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
