"use strict";
// The browser pane's pure rules (DESIGN.md, "Browser pane (2026-10)"):
// - which tabs may sleep (src/renderer/src/components/Preview/tabs-memory/
//   sleepPolicy.ts): never one on screen, recording, used by an agent in the
//   last 10 minutes, logged out, edited, playing, downloading, asking or
//   debugged. Auto-sleep after the selected time since last use, and nothing
//   when it is off;
// - when a hidden page may be slowed, and that no timer runs without need;
// - the reasons a page did not load, and what the list of recent pages keeps.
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
    loader: { ".css": "empty" },
    alias: { "@shared": path.join(ROOT, "src/shared") },
  });
  const mod = { exports: {} };
  new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}

const lib = bundle(`
  export * from "./tabs-memory/sleepPolicy";
  export * from "./pageFailure";
  export { historySrc, parseHistorySrc } from "@shared/browser-tabs";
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
    recording: false, playing: false, edited: false, downloading: false, dialog: false, devTools: false, agentActiveAt: null, ...extra };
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
  assert.equal(sleepBlocker(tab("a", { downloading: true }), NOW), "download");
  assert.equal(sleepBlocker(tab("a", { dialog: true }), NOW), "dialog");
  assert.equal(sleepBlocker(tab("a", { devTools: true }), NOW), "devtools");
  for (const reason of ["visible", "recording", "agent", "isolated", "media", "edited", "download", "dialog", "devtools"]) assert.ok(sleepBlockerText(reason).length > 0);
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

function resting() {
  const { mayThrottle, nextCheckAt } = lib;
  assert.equal(mayThrottle(tab("a"), NOW), true);
  for (const busy of [{ recording: true }, { playing: true }, { devTools: true }, { agentActiveAt: NOW - 9 * MIN }]) {
    assert.equal(mayThrottle(tab("a", busy), NOW), false, JSON.stringify(busy));
  }
  const after = 30 * MIN;
  assert.equal(nextCheckAt(tab("a", { lastSeenAt: NOW }), NOW, after), NOW + after);
  assert.equal(nextCheckAt(tab("a", { agentActiveAt: NOW - 2 * MIN }), NOW, after), NOW + 8 * MIN, "first when the agent's hold ends");
  assert.equal(nextCheckAt(tab("a", { lastSeenAt: NOW - 40 * MIN, agentActiveAt: NOW - 12 * MIN }), NOW, after), NOW + 18 * MIN);
  for (const still of [{ visible: true }, { edited: true }, { asleep: true }]) {
    assert.equal(nextCheckAt(tab("a", still), NOW, after), null, `nothing to wait for: ${JSON.stringify(still)}`);
  }
  assert.equal(nextCheckAt(tab("a"), NOW, 0), null, "off sets no timer");
}

// Sound and downloads are only seen by main, which knows the page's id; the
// page is told to rest or not, once per change.
function guestUse() {
  const told = [];
  const parked = [];
  globalThis.window = {
    localStorage: { getItem: () => null, setItem() {} },
    spark: { previewBridge: { throttleTab: async (r) => void told.push(r.on), parkTab: async (r) => void parked.push(r) } },
  };
  const tabs = bundle(`export * from "./tabs-memory/browserTabs";`);
  const page = Object.assign(new EventTarget(), { isConnected: true, getWebContentsId: () => 7 });
  tabs.noteBrowserTab("p", { workspaceId: "ws", url: "http://localhost:3000/", isolated: false });
  tabs.watchTabActivity("p", page);
  try {
    page.dispatchEvent(new Event("dom-ready"));
    assert.deepEqual(told, [true]);
    tabs.noteGuestUse(8, { audible: true });
    assert.equal(tabs.tabSleepBlocker("p"), null, "another page's sound");
    tabs.noteGuestUse(7, { audible: true });
    assert.equal(tabs.tabSleepBlocker("p"), "media");
    tabs.noteGuestUse(7, { audible: false });
    tabs.noteGuestUse(7, { downloads: 1 });
    assert.equal(tabs.tabSleepBlocker("p"), "download");
    tabs.noteGuestUse(7, { downloads: 0 });
    assert.equal(tabs.tabSleepBlocker("p"), null);
    assert.deepEqual(told, [true, false, true], "sound lifts the rest, silence brings it back");
    tabs.setTabHistory("p", true);
    assert.equal(tabs.takeTabHistory("p"), true);
    assert.equal(tabs.takeTabHistory("p"), false, "a history is used once");
    tabs.setTabHistory("p", true);
  } finally {
    tabs.forgetBrowserTab("p");
  }
  assert.deepEqual(parked, [{ tabId: "p", webContentsId: null }], "closing a sleeping tab drops its history");
}

function historyAddress() {
  const { historySrc, parseHistorySrc } = lib;
  const url = "https://example.com/a?b=%20#c";
  assert.deepEqual(parseHistorySrc(historySrc("tab-1", url)), { tabId: "tab-1", url });
  for (const src of ["https://example.com/", "about:blank", "about:blank#codara-history=%", "about:blank#codara-history=%5B1%5D", undefined]) {
    assert.equal(parseHistorySrc(src), null, String(src));
  }
}

function failures() {
  const { loadFailure, crashFailure } = lib;
  const text = (code, url) => loadFailure(code, "ERR", url).text;
  assert.match(text(-102, "http://localhost:4000/"), /Nothing answers at localhost:4000/);
  assert.match(text(-102, "https://example.com/"), /example\.com refused/);
  assert.match(text(-105, "https://nope.invalid/"), /No site was found/);
  assert.match(text(-106, "https://example.com/"), /offline/);
  assert.match(text(-118, "https://example.com/"), /too long/);
  assert.match(text(-202, "https://example.com/"), /not secure/);
  assert.match(text(-6, "file:///tmp/a.html"), /not there/);
  assert.match(text(-999, "garbage"), /could not be opened/);
  assert.equal(loadFailure(-102, "ERR_CONNECTION_REFUSED", "http://localhost:1/").detail, "ERR_CONNECTION_REFUSED (-102)");
  assert.match(crashFailure("oom", "https://example.com/").text, /ran out of memory/);
}

function recentPages() {
  let stored = JSON.stringify([{ url: "http://localhost:1/", title: "Old", workspaceId: "a" }, { nonsense: true }]);
  globalThis.window = { localStorage: { getItem: () => stored, setItem: (_, value) => { stored = value; } } };
  const recent = bundle(`export * from "./recentPages";`);
  const kept = () => JSON.parse(stored).map((page) => `${page.workspaceId}:${page.title}`);
  recent.noteRecentPage({ url: "http://localhost:2/", title: "Two", workspaceId: "a" });
  assert.deepEqual(kept(), ["a:Two", "a:Old"], "a broken entry is dropped");
  recent.noteRecentPage({ url: "http://localhost:1/", title: "One", workspaceId: "a" });
  recent.noteRecentPage({ url: "http://localhost:1/", title: "One", workspaceId: "b" });
  assert.deepEqual(kept(), ["b:One", "a:One", "a:Two"], "the last one first, once per workspace");
  for (const url of ["https://a.example/cb?code=1", "https://a.example/#access_token=1", "https://me:pw@a.example/", "about:blank", "data:text/html,x"]) {
    assert.equal(recent.mayRemember(url), false, url);
  }
  assert.equal(recent.mayRemember("https://a.example/search?q=keyboard"), true);
  recent.clearRecentPages("a");
  assert.deepEqual(kept(), ["b:One"], "clearing is for this workspace");
}

blockers();
resting();
guestUse();
historyAddress();
failures();
recentPages();
autoSleep();
sleepPreferences();
pageActivity();
words();
fullScreen();
address();
waking();
console.log("browser pane: sleep blockers, resting pages, history, failures, recent pages, idle times, edits and media, tabs view words, full screen steps, address pill, waking ends within 15 s");
