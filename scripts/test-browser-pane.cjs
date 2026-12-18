"use strict";
// The browser pane's pure rules (DESIGN.md, "Browser pane (2026-10)"):
// - which tabs may sleep (src/renderer/src/components/Preview/tabs-memory/
//   sleepPolicy.ts): never one on screen, recording, used by an agent in the
//   last 10 minutes, logged out, edited or playing media. Auto-sleep after
//   the selected time since last use, and nothing when it is off.
// - the words of the tabs view: memory, "asleep 25 min", short URLs;
// - full screen steps: the button and F11 fill the window, F11 again takes
//   the display, Esc always leaves;
// - the address pill (toolbar/address.ts): a port alone opens localhost, and
//   the dev server chip names the server a URL is on; a file path (absolute,
//   ~/ or a Windows drive) opens as a file:// URL, and an address the
//   browser cannot load is refused with a notice instead of loading nothing.
// The real window path is tests/e2e/browser-pane-toolbar.spec.ts.
//
//   node scripts/test-browser-pane.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const PREVIEW = path.join(ROOT, "src/renderer/src/components/Preview");

function bundle(contents) {
  const out = esbuild.buildSync({
    stdin: { contents, resolveDir: PREVIEW, loader: "ts" },
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    logLevel: "silent",
    alias: { "@shared": path.join(ROOT, "src/shared") },
  });
  const mod = { exports: {} };
  new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}

const lib = bundle(`
  export * from "./tabs-memory/sleepPolicy";
  export { isLoadableUrl, normalizeUrl, serverForUrl, serverUrl } from "./toolbar/address";
  export { localFilePath } from "@shared/local-file-address";
`);

// Every page Codara shows paints its own canvas, as in a browser: a
// see-through guest put a dark-scheme text page's light words on the pane's
// white, and a page under a sandbox policy runs no script that could say so.
// The window capture is tests/e2e/browser-sandboxed-text.spec.ts.
function opaquePages() {
  for (const file of ["BrowserPane.tsx", "capture/ResponsiveView.tsx"]) {
    const source = fs.readFileSync(path.join(PREVIEW, file), "utf8");
    const prefs = [...source.matchAll(/"webpreferences",\s*"([^"]*)"/g)].map((m) => m[1]);
    assert.ok(prefs.length > 0, `${file} sets the page's web preferences`);
    for (const pref of prefs) assert.ok(pref.split(",").includes("transparent=no"), `${file}: ${pref} keeps the page opaque`);
  }
}
opaquePages();

const MIN = 60_000;
const NOW = 1_800_000_000_000;

function tab(id, extra = {}) {
  return { id, asleep: false, visible: false, lastSeenAt: NOW - 31 * MIN, isolated: false,
    recording: false, playing: false, edited: false, agentActiveAt: null, ...extra };
}

function blockers() {
  const { sleepBlocker, sleepBlockerText } = lib;
  assert.equal(sleepBlocker(tab("a"), NOW), null);
  assert.equal(sleepBlocker(tab("a", { visible: true }), NOW), "visible");
  assert.equal(sleepBlocker(tab("a", { recording: true }), NOW), "recording");
  assert.equal(sleepBlocker(tab("a", { agentActiveAt: NOW - 9 * MIN }), NOW), "agent");
  assert.equal(sleepBlocker(tab("a", { agentActiveAt: NOW - 11 * MIN }), NOW), null, "an agent that left 11 minutes ago no longer holds the tab");
  assert.equal(sleepBlocker(tab("a", { isolated: true }), NOW), "isolated");
  assert.equal(sleepBlocker(tab("a", { visible: true, recording: true }), NOW), "visible", "the first reason wins");
  assert.equal(sleepBlocker(tab("a", { playing: true }), NOW), "media");
  assert.equal(sleepBlocker(tab("a", { edited: true }), NOW), "edited");
  for (const reason of ["visible", "recording", "agent", "isolated", "media", "edited"]) assert.ok(sleepBlockerText(reason).length > 0);
}

function autoSleep() {
  const { tabsToAutoSleep, AUTO_SLEEP_AFTER_MS } = lib;
  assert.equal(AUTO_SLEEP_AFTER_MS, 30 * MIN);
  const tabs = [
    tab("old"),
    tab("recent", { lastSeenAt: NOW - 29 * MIN }),
    tab("exactly", { lastSeenAt: NOW - 30 * MIN }),
    tab("shown", { visible: true, lastSeenAt: NOW - 90 * MIN }),
    tab("rec", { recording: true }),
    tab("agent", { agentActiveAt: NOW - MIN }),
    tab("agentLeft", { agentActiveAt: NOW - 11 * MIN }),
    tab("media", { playing: true }),
    tab("draft", { edited: true }),
    tab("logged-out", { isolated: true }),
    tab("already", { asleep: true }),
  ];
  assert.deepEqual(tabsToAutoSleep(tabs, NOW, { enabled: true }), ["old", "exactly"]);
  assert.deepEqual(tabsToAutoSleep(tabs, NOW, { enabled: false }), [], "off means off");
  assert.deepEqual(tabsToAutoSleep(tabs, NOW, { enabled: true, afterMs: 10 * MIN }), ["old", "recent", "exactly", "agentLeft"]);
  assert.deepEqual(tabsToAutoSleep(tabs, NOW, { enabled: true, afterMs: 60 * MIN }), []);
  assert.deepEqual(tabsToAutoSleep([], NOW, { enabled: true }), []);
}

function sleepPreferences() {
  let stored;
  const loadTab = () => {
    globalThis.window = { localStorage: { getItem: () => stored, setItem: (_, value) => { stored = value; } } };
    const tabs = bundle(`export * from "./tabs-memory/browserTabs";`);
    tabs.noteBrowserTab("idle", { workspaceId: "ws", url: "about:blank", isolated: false });
    return tabs;
  };
  for (const [value, minutes] of [["off", 0], ["on", 30], [null, 30], ["invalid", 30], ["1", 30], ["15", 15], ["60", 60], ["120", 120]]) {
    stored = value;
    const tabs = loadTab();
    try {
      assert.deepEqual(tabs.runAutoSleep(Date.now() + (minutes || 1440) * MIN - 1000), [], String(value));
      if (minutes) assert.deepEqual(tabs.runAutoSleep(Date.now() + minutes * MIN), ["idle"], String(value));
      tabs.setAutoSleepMinutes(120);
      assert.equal(stored, "120");
      tabs.setAutoSleepMinutes(0);
      assert.equal(stored, "off");
    } finally {
      tabs.forgetBrowserTab("idle");
    }
  }
}

function pageActivity() {
  const tabs = bundle(`export * from "./tabs-memory/browserTabs";`);
  const page = Object.assign(new EventTarget(), { isConnected: true });
  const send = (type, channel) => page.dispatchEvent(Object.assign(new Event(type), { channel }));
  tabs.noteBrowserTab("page", { workspaceId: "ws", url: "about:blank", isolated: false });
  tabs.watchTabActivity("page", page);
  try {
    assert.ok(tabs.sleepTab("page"));
    send("media-started-playing");
    assert.equal(tabs.isTabAsleep("page"), false, "late playback cancels removal");
    send("media-started-playing");
    send("media-paused");
    assert.equal(tabs.tabSleepBlocker("page"), "media", "a second player is still active");
    send("media-paused");
    assert.equal(tabs.tabSleepBlocker("page"), null);
    send("ipc-message", "spark:page-edited");
    send("did-navigate-in-page");
    assert.equal(tabs.sleepTabsOutside("other"), 0, "an in-page move keeps edits safe during bulk sleep");
    assert.equal(tabs.tabSleepBlocker("page"), "edited");
    send("did-navigate");
    page.isConnected = false;
    send("ipc-message", "spark:page-edited");
    assert.ok(tabs.sleepTab("page"), "a detached page cannot block a new one");
  } finally {
    tabs.forgetBrowserTab("page");
  }
}

function words() {
  const { formatMemory, formatAsleepFor, shortUrl } = lib;
  assert.equal(formatMemory(null), "");
  assert.equal(formatMemory(undefined), "");
  assert.equal(formatMemory(NaN), "");
  assert.equal(formatMemory(0), "0 MB");
  assert.equal(formatMemory(24 * 1024 * 1024 + 300_000), "24 MB");
  assert.equal(formatMemory(1536 * 1024 * 1024), "1.5 GB");
  assert.equal(formatAsleepFor(20_000), "asleep");
  assert.equal(formatAsleepFor(25 * MIN), "asleep 25 min");
  assert.equal(formatAsleepFor(3 * 60 * MIN), "asleep 3 h");
  assert.equal(formatAsleepFor(50 * 60 * MIN), "asleep 2 d");
  assert.equal(formatAsleepFor(-5), "asleep");
  assert.equal(shortUrl("http://localhost:5173/dashboard?x=1"), "localhost:5173/dashboard");
  assert.equal(shortUrl("https://vercel.com/"), "vercel.com");
  assert.equal(shortUrl("file:///tmp/a.html"), "file:///tmp/a.html");
  assert.equal(shortUrl("not a url"), "not a url");
}

function fullScreen() {
  const { nextFullScreenMode } = lib;
  assert.equal(nextFullScreenMode("off", "button"), "window");
  assert.equal(nextFullScreenMode("window", "button"), "off");
  assert.equal(nextFullScreenMode("display", "button"), "off");
  assert.equal(nextFullScreenMode("off", "F11"), "window");
  assert.equal(nextFullScreenMode("window", "F11"), "display");
  assert.equal(nextFullScreenMode("display", "F11"), "off");
  for (const mode of ["off", "window", "display"]) assert.equal(nextFullScreenMode(mode, "Escape"), "off", `Esc leaves ${mode}`);
}

function address() {
  const { normalizeUrl, serverForUrl, serverUrl } = lib;
  assert.equal(normalizeUrl(""), null);
  assert.equal(normalizeUrl("  "), null);
  assert.equal(normalizeUrl("5173"), "http://localhost:5173");
  assert.equal(normalizeUrl(":3000"), "http://localhost:3000");
  assert.equal(normalizeUrl("3000/admin"), "http://localhost:3000/admin");
  assert.equal(normalizeUrl("99999"), "99999", "not a port");
  assert.equal(normalizeUrl("localhost:8080"), "http://localhost:8080");
  assert.equal(normalizeUrl("127.0.0.1:4000/x"), "http://127.0.0.1:4000/x");
  assert.equal(normalizeUrl("vercel.com"), "https://vercel.com");
  assert.equal(normalizeUrl("https://example.com/a"), "https://example.com/a");

  // A path is a file on this computer. Left as is, loadURL rejected it
  // silently and a new tab resolved it against Studio's own page (the Vite
  // server under npm run dev).
  assert.equal(normalizeUrl("/home/me/report.pdf"), "file:///home/me/report.pdf");
  assert.equal(normalizeUrl("  /home/me/My Docs/notes v2.md "), "file:///home/me/My%20Docs/notes%20v2.md");
  assert.equal(normalizeUrl("/tmp/a#1.md"), "file:///tmp/a%231.md");
  assert.equal(normalizeUrl("/tmp/a?b.md"), "file:///tmp/a%3Fb.md", "a ? in a name is not a query");
  assert.equal(normalizeUrl("~/Documents/x.pdf", "/home/me"), "file:///home/me/Documents/x.pdf");
  assert.equal(normalizeUrl("~/Documents/x.pdf", "/home/me/"), "file:///home/me/Documents/x.pdf");
  assert.equal(normalizeUrl("C:\\Users\\me\\x.pdf"), "file:///C:/Users/me/x.pdf");
  assert.equal(normalizeUrl("file:///tmp/x.pdf"), "file:///tmp/x.pdf");
  assert.equal(normalizeUrl("//cdn.example.com/x.js"), "//cdn.example.com/x.js", "protocol-relative, not a path");
  const { isLoadableUrl, localFilePath } = lib;
  assert.equal(isLoadableUrl("file:///home/me/report.pdf"), true);
  assert.equal(isLoadableUrl("https://example.com"), true);
  assert.equal(isLoadableUrl(normalizeUrl("~/x.pdf")), false, "with no home known a ~ path is refused, not loaded as nothing");
  assert.equal(isLoadableUrl(normalizeUrl("99999")), false);
  assert.equal(localFilePath("~", "/home/me"), "/home/me");
  assert.equal(localFilePath("~other/x", "/home/me"), null, "another user's home is not expanded");
  assert.equal(localFilePath("~/x", null), null);
  assert.equal(localFilePath("notes.md", "/home/me"), null);
  assert.equal(localFilePath("http://localhost:3000", "/home/me"), null);
  assert.equal(localFilePath("D:/data/x.md", null), "D:/data/x.md");
  assert.equal(localFilePath("D:/data/x.md", null, false), null, "off Windows a drive path is no path");

  const servers = [
    { id: "web", url: "http://localhost:5173/", port: 5173 },
    { id: "api", url: null, port: 8000 },
    { id: "docs", url: null, port: null },
  ];
  assert.equal(serverUrl(servers[1]), "http://localhost:8000");
  assert.equal(serverUrl(servers[2]), null);
  assert.equal(serverForUrl(servers, "http://localhost:5173/dashboard")?.id, "web");
  assert.equal(serverForUrl(servers, "http://127.0.0.1:8000/docs")?.id, "api", "127.0.0.1 is localhost");
  assert.equal(serverForUrl(servers, "http://localhost:9999/"), null);
  assert.equal(serverForUrl(servers, "https://example.com:5173/"), null, "a remote host on the same port is not the dev server");
  assert.equal(serverForUrl(servers, "garbage"), null);
}

// A woken tab counts as waking (agent calls wait for it) until its page is
// ready, and at most 15 s: a page that never gets there fails calls at once.
function waking() {
  globalThis.window ??= { localStorage: { getItem: () => null, setItem() {} } };
  const tabs = bundle(`export * from "./tabs-memory/browserTabs";`);
  const realNow = Date.now;
  let now = NOW;
  Date.now = () => now;
  try {
    tabs.noteBrowserTab("w", { workspaceId: "ws", url: "http://localhost:3000/", isolated: false });
    assert.ok(tabs.sleepTab("w"));
    tabs.wakeTab("w");
    assert.equal(tabs.isTabWaking("w"), true);
    now += 14_000;
    assert.equal(tabs.isTabWaking("w"), true, "still waking within 15 s");
    now += 1_000;
    assert.equal(tabs.isTabWaking("w"), false, "a page that never got ready stops holding calls");
    assert.ok(tabs.sleepTab("w"));
    tabs.wakeTab("w");
    tabs.noteTabReady("w");
    assert.equal(tabs.isTabWaking("w"), false, "ready ends waking");
  } finally {
    Date.now = realNow;
    tabs.forgetBrowserTab("w");
  }
}

blockers();
autoSleep();
sleepPreferences();
pageActivity();
words();
fullScreen();
address();
waking();
console.log("browser pane: sleep blockers, idle times, edits and media, tabs view words, full screen steps, address pill, waking ends within 15 s");
