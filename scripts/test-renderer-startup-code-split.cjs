#!/usr/bin/env node
// test-runner: heavy (launches Chromium through Playwright)
"use strict";

// The renderer's code split (src/renderer/src/lazyParts.tsx) must not change
// what the user sees. In headless Chromium, with React and the real modules:
//   - a part behind useLatch stays mounted after it closes (Find in files
//     keeps its query and toggles, quick open its file-list cache); without
//     the latch it remounts and loses them
//   - a composer shortcut pressed before the chat chunk loaded reaches the
//     composer once it mounts (sendToComposer); the old next-frame broadcast
//     reached no one
//   - the shortcut still reaches listeners outside the chat chunk on the next
//     frame, so a chat that remembers a worker grid comes back at once
//   - a chunk that fails to load shows a retry in its own place (none for a
//     workspace that is not shown), and Retry loads it; an ordinary render error still reaches the app's boundary
//   - the idle preload loads the chunks one at a time, in order, and stops
//     when cancelled
// Then the wiring in App.tsx, the chip cache that keeps ChatComposer out of
// the entry chunk, and, when out/renderer exists, the entry and chunk files.
//
//   node scripts/test-renderer-startup-code-split.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");
const { chromium } = require("@playwright/test");

const ROOT = path.resolve(__dirname, "..");

async function launchBrowser() {
  try {
    return await chromium.launch();
  } catch (error) {
    const cache = path.join(os.homedir(), process.platform === "darwin" ? "Library/Caches/ms-playwright" : ".cache/ms-playwright");
    const candidates = [];
    for (const directory of fs.existsSync(cache) ? fs.readdirSync(cache) : []) {
      for (const binary of ["chrome-headless-shell-mac-arm64/chrome-headless-shell", "chrome-headless-shell-mac-x64/chrome-headless-shell", "chrome-headless-shell-linux64/chrome-headless-shell", "chrome-linux/headless_shell"]) {
        const candidate = path.join(cache, directory, binary);
        if (fs.existsSync(candidate)) candidates.push(candidate);
      }
    }
    if (!candidates.length) throw error;
    return chromium.launch({ executablePath: candidates.sort().pop() });
  }
}

const HARNESS = `import React, { Suspense, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { LazyPartBoundary, lazyPart, preloadWhenIdle, useLatch } from "./src/renderer/src/lazyParts";
import { composerListenerMounted, sendToComposer } from "./src/renderer/src/components/chat/composerReady";

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
let nextInstance = 0;

function Panel({ open }) {
  const [instance] = useState(() => ++nextInstance);
  return <div data-panel={instance} hidden={!open} />;
}
function LatchedHost({ open }) {
  const mounted = useLatch(open);
  return mounted ? <Panel open={open} /> : null;
}
function UnlatchedHost({ open }) {
  return open ? <Panel open={open} /> : null;
}

async function latch(Host) {
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const seen = [];
  for (const open of [true, false, true]) {
    root.render(<Host open={open} />);
    await tick();
    seen.push(el.querySelector("[data-panel]")?.getAttribute("data-panel") ?? null);
  }
  root.unmount();
  el.remove();
  return seen;
}

const got = [];
function FakeComposer({ visible = true }) {
  useEffect(() => {
    if (!visible) return;
    const onFocus = () => got.push("focus");
    window.addEventListener("spark:focus-composer", onFocus);
    const release = composerListenerMounted();
    return () => {
      release();
      window.removeEventListener("spark:focus-composer", onFocus);
    };
  }, [visible]);
  return <div data-composer hidden={!visible} />;
}

async function shortcut(waitForChunk) {
  got.length = 0;
  const chat = lazyPart("Chat", () => new Promise((r) => setTimeout(() => r({ default: FakeComposer }), 200)));
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  root.render(<Suspense fallback={null}><chat.Component /></Suspense>);
  if (waitForChunk) await sendToComposer("spark:focus-composer", chat.preload);
  else window.requestAnimationFrame(() => window.dispatchEvent(new CustomEvent("spark:focus-composer")));
  await tick(400);
  const result = { got: [...got], mounted: Boolean(el.querySelector("[data-composer]")) };
  root.unmount();
  el.remove();
  return result;
}

// The chat tab remembers a worker grid: the chat stays hidden (its composer
// does not listen) until the always-mounted surface memory hears
// spark:focus-composer and brings the conversation back.
function RememberedSurface({ chat }) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const leave = () => setVisible(true);
    window.addEventListener("spark:focus-composer", leave);
    return () => window.removeEventListener("spark:focus-composer", leave);
  }, []);
  return <Suspense fallback={null}><chat.Component visible={visible} /></Suspense>;
}

async function rememberedSurface() {
  got.length = 0;
  const chat = lazyPart("Chat", () => Promise.resolve({ default: FakeComposer }));
  await chat.preload();
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  root.render(<RememberedSurface chat={chat} />);
  await tick();
  const started = performance.now();
  void sendToComposer("spark:focus-composer", chat.preload);
  await tick(400);
  const result = { got: [...got], visible: el.querySelector("[data-composer]")?.hidden === false, fast: performance.now() - started < 2_000 };
  root.unmount();
  el.remove();
  return result;
}

class Outer extends React.Component {
  state = { error: null };
  static getDerivedStateFromError(error) { return { error }; }
  render() { return this.state.error ? <div data-outer-error>{this.state.error.message}</div> : this.props.children; }
}

async function chunkFailure() {
  let calls = 0;
  const part = lazyPart("Diff", () => {
    calls += 1;
    return calls === 1 ? Promise.reject(new Error("chunk missing")) : Promise.resolve({ default: () => <div data-loaded /> });
  });
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  root.render(<Outer><div data-sibling /><LazyPartBoundary><Suspense fallback={null}><part.Component /></Suspense></LazyPartBoundary></Outer>);
  await tick(100);
  const failed = { retry: Boolean(el.querySelector("[data-lazy-part-error] button")), sibling: Boolean(el.querySelector("[data-sibling]")), outer: Boolean(el.querySelector("[data-outer-error]")) };
  el.querySelector("[data-lazy-part-error] button")?.click();
  await tick(100);
  const retried = { loaded: Boolean(el.querySelector("[data-loaded]")), calls };
  root.unmount();
  el.remove();
  return { failed, retried };
}

async function hiddenFailure() {
  const part = lazyPart("Preview", () => Promise.reject(new Error("chunk missing")));
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const tree = (hidden) => <LazyPartBoundary hidden={hidden}><Suspense fallback={null}><part.Component /></Suspense></LazyPartBoundary>;
  root.render(tree(true));
  await tick(100);
  const hidden = Boolean(el.querySelector("[data-lazy-part-error]"));
  root.render(tree(false));
  await tick(30);
  const shown = Boolean(el.querySelector("[data-lazy-part-error]"));
  root.unmount();
  el.remove();
  return { hidden, shown };
}

async function renderError() {
  const Broken = () => { throw new Error("render bug"); };
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  root.render(<Outer><LazyPartBoundary><Broken /></LazyPartBoundary></Outer>);
  await tick(100);
  const result = { outer: el.querySelector("[data-outer-error]")?.textContent ?? null, retry: Boolean(el.querySelector("[data-lazy-part-error]")) };
  root.unmount();
  el.remove();
  return result;
}

async function idlePreload() {
  const log = [];
  const queued = [];
  const schedule = (run) => { queued.push(run); return () => log.push("cancelled"); };
  const load = (name) => () => { log.push(name); return Promise.resolve(); };
  const cancel = preloadWhenIdle([load("chat"), load("search"), load("files")], schedule);
  const before = [...log];
  queued.shift()();
  await tick(0);
  queued.shift()();
  await tick(0);
  cancel();
  const pending = queued.length;
  queued.shift()?.();
  await tick(0);
  return { before, log, pending };
}

window.__run = async () => ({
  latched: await latch(LatchedHost),
  unlatched: await latch(UnlatchedHost),
  waited: await shortcut(true),
  nextFrame: await shortcut(false),
  rememberedSurface: await rememberedSurface(),
  chunkFailure: await chunkFailure(),
  hiddenFailure: await hiddenFailure(),
  renderError: await renderError(),
  idlePreload: await idlePreload(),
});
window.__ready = true;
`;

async function behaviour() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codara-code-split-"));
  let browser;
  try {
    await esbuild.build({
      stdin: { contents: HARNESS, resolveDir: ROOT, sourcefile: "code-split-harness.tsx", loader: "tsx" },
      bundle: true,
      platform: "browser",
      format: "iife",
      outfile: path.join(directory, "view.js"),
      jsx: "automatic",
      alias: { "@shared": path.join(ROOT, "src", "shared") },
      logLevel: "silent",
      define: { "process.env.NODE_ENV": '"development"' },
    });
    fs.writeFileSync(path.join(directory, "index.html"), '<!doctype html><html><body><script src="view.js"></script></body></html>');
    browser = await launchBrowser();
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto("file://" + path.join(directory, "index.html"));
    await page.waitForFunction(() => window.__ready === true, null, { timeout: 10_000 });
    const r = await page.evaluate(() => window.__run());

    const [first, closed, reopened] = r.latched;
    assert.ok(first, "the latched panel renders when opened");
    assert.equal(closed, first, "a closed latched panel stays mounted (hidden)");
    assert.equal(reopened, first, "reopening a latched panel shows the same instance, with its state");
    assert.equal(r.unlatched[1], null, "control: without the latch, closing unmounts");
    assert.notEqual(r.unlatched[2], r.unlatched[0], "control: without the latch, reopening remounts and loses state");

    assert.deepEqual(r.waited, { got: ["focus"], mounted: true }, "a shortcut pressed before the chat chunk loaded reaches the composer");
    assert.deepEqual(r.nextFrame.got, [], "control: the next-frame broadcast fires before the chunk loads and reaches no one");
    assert.deepEqual(r.rememberedSurface, { got: ["focus"], visible: true, fast: true }, "a shortcut on a chat that remembers a worker grid brings the conversation back and focuses its composer at once");

    assert.deepEqual(r.chunkFailure.failed, { retry: true, sibling: true, outer: false }, "a failed chunk shows a retry in place and the rest stays");
    assert.deepEqual(r.chunkFailure.retried, { loaded: true, calls: 2 }, "Retry loads the chunk again");
    assert.deepEqual(r.hiddenFailure, { hidden: false, shown: true }, "a failed part of a workspace not shown draws no retry until it is shown");
    assert.deepEqual(r.renderError, { outer: "render bug", retry: false }, "a render error still reaches the app's boundary");

    assert.deepEqual(r.idlePreload.before, [], "nothing loads before the window is idle");
    assert.deepEqual(r.idlePreload.log, ["chat", "search", "cancelled"], "one chunk per idle period, in order, until cancelled");
    assert.equal(r.idlePreload.pending, 1);
    // React's development build also reports errors its boundaries caught.
    assert.deepEqual(errors.filter((m) => m !== "Diff did not load: chunk missing" && m !== "Preview did not load: chunk missing" && m !== "render bug"), []);
  } finally {
    await browser?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function loadChipCache() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codara-test-chip-cache-"));
  const outfile = path.join(tmp, "composerChipCache.cjs");
  try {
    esbuild.buildSync({
      entryPoints: [path.join(ROOT, "src/renderer/src/components/chat/composerChipCache.ts")],
      bundle: true,
      format: "cjs",
      platform: "node",
      outfile,
    });
    return require(outfile);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function wiring() {
  const cache = loadChipCache();
  assert.equal(cache.peekChatComposerChipConfig("ws-1:draft-1"), undefined);
  const cfg = { backend: "pi", model: "claude-opus-5-5", effort: "high", profileId: "default" };
  cache.setChatComposerChipConfig("ws-1:draft-1", cfg);
  assert.deepEqual(cache.peekChatComposerChipConfig("ws-1:draft-1"), cfg);
  cache.deleteChatComposerChipConfig("ws-1:draft-1");
  assert.equal(cache.peekChatComposerChipConfig("ws-1:draft-1"), undefined);

  const app = fs.readFileSync(path.join(ROOT, "src/renderer/src/App.tsx"), "utf8");
  assert.ok(!app.includes('from "./components/chat/ChatComposer"'), "App.tsx must not statically import ChatComposer");
  for (const [name, target] of [
    ["ChatStack", "./tabs/ChatStack"],
    ["DiffStack", "./tabs/DiffStack"],
    ["PreviewStack", "./tabs/PreviewStack"],
    ["SearchPanel", "./components/Search/SearchPanel"],
    ["FileSearchPanel", "./components/Search/FileSearchPanel"],
    ["SshManagerDialog", "./components/remote/SshManagerDialog"],
  ]) {
    assert.ok(app.includes(`() => import("${target}"))`), `${name} is loaded through lazyPart`);
    assert.ok(!new RegExp(`^import\\s+${name}\\s+from`, "m").test(app), `${name} has no static import in App.tsx`);
    assert.equal((app.match(new RegExp(`<${name}\\b`, "g")) ?? []).length, (app.match(new RegExp(`<LazyPartBoundary[^>]*>\\s*<Suspense[^>]*>\\s*<${name}\\b`, "g")) ?? []).length, `${name} renders inside LazyPartBoundary and Suspense`);
  }
  assert.match(app, /const searchPanelMounted = useLatch\(searchOpen\)/);
  assert.match(app, /const fileSearchPanelMounted = useLatch\(fileSearchOpen\)/);
  assert.match(app, /\{searchPanelMounted && \(/);
  assert.match(app, /\{fileSearchPanelMounted && \(/);
  assert.match(app, /const chatStackMounted = useLatch\(/);
  for (const event of ["spark:focus-composer", "spark:open-model-picker", "spark:open-thinking-picker"]) {
    assert.ok(app.includes(`void sendToComposer("${event}", ChatStackPart.preload);`), `${event} waits for the chat chunk`);
    assert.ok(!app.includes(`dispatchEvent(new CustomEvent("${event}"))`), `${event} is not broadcast before the chunk loads`);
  }
  assert.match(app, /preloadWhenIdle\(\[ChatStackPart\.preload, SearchPanelPart\.preload, FileSearchPanelPart\.preload\]\)/);
  const composer = fs.readFileSync(path.join(ROOT, "src/renderer/src/components/chat/ChatComposer.tsx"), "utf8");
  assert.match(composer, /const releaseListening = composerListenerMounted\(\);/);

  const indexHtmlPath = path.join(ROOT, "out/renderer/index.html");
  if (!fs.existsSync(indexHtmlPath)) return "no out/ build present";
  const html = fs.readFileSync(indexHtmlPath, "utf8");
  const m = html.match(/<script\s+type="module"[^>]*src="\.\/([^"]+)"/);
  assert.ok(m, "entry module script must exist in out/renderer/index.html");
  const entryBytes = fs.statSync(path.join(ROOT, "out/renderer", m[1])).size;
  assert.ok(entryBytes < 1_350_000, `renderer entry chunk regressed: ${entryBytes} bytes (limit 1,350,000)`);
  const assets = fs.readdirSync(path.join(ROOT, "out/renderer/assets"));
  for (const prefix of ["ChatStack-", "DiffStack-", "PreviewStack-", "SearchPanel-", "FileSearchPanel-", "SshManagerDialog-"]) {
    assert.ok(assets.some((f) => f.startsWith(prefix) && f.endsWith(".js")), `expected lazy chunk ${prefix}*.js in out/renderer/assets`);
  }
  return `entry ${(entryBytes / 1000).toFixed(1)} kB`;
}

(async () => {
  await behaviour();
  const build = wiring();
  console.log(`test-renderer-startup-code-split: ok (${build})`);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
