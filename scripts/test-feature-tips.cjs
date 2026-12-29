#!/usr/bin/env node
"use strict";

// Feature tips: the catalog, the moments they wait for, where a card goes,
// the store behind feature-tips.json and the IPC around it. The waits and the
// real controls are tests/e2e/feature-tips.spec.ts.
//
//   node scripts/test-feature-tips.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const RENDERER = path.join(ROOT, "src", "renderer", "src");
const read = (file) => fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");

const sent = [];
const electronStub = {
  name: "feature-tips-electron-stub",
  setup(build) {
    build.onResolve({ filter: /^electron$/ }, () => ({ path: "electron", namespace: "stub" }));
    build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
      contents: `
        module.exports = {
          app: { getPath: () => require("node:os").tmpdir() },
          BrowserWindow: { getAllWindows: () => globalThis.__featureTipsWindows ?? [] },
          webContents: { getAllWebContents: () => { throw new Error("broadcast must target app windows only"); } },
        };`,
      loader: "js",
    }));
  },
};

async function load(dir, name, contents) {
  const outfile = path.join(dir, `${name}.cjs`);
  await esbuild.build({
    stdin: { contents, resolveDir: ROOT },
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    alias: { "@shared": path.join(ROOT, "src", "shared") },
    plugins: [electronStub],
    loader: { ".css": "empty" },
    logLevel: "silent",
  });
  return require(outfile);
}

function rendererSources() {
  return fs.readdirSync(RENDERER, { recursive: true })
    .filter((file) => /\.tsx?$/.test(file) && !file.startsWith(path.join("components", "feature-tips")))
    .map((file) => read(path.join(RENDERER, file)))
    .join("\n");
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codara-feature-tips-"));
  const home = path.join(dir, "home");
  fs.mkdirSync(home);
  process.env.CODARA_HOME_DIR = home;
  const tips = await load(dir, "shared", 'export * from "./src/shared/feature-tips";');
  const mainModule = await load(dir, "main", 'export * from "./src/main/feature-tips";');
  const dom = await load(dir, "dom", 'export * from "./src/renderer/src/components/feature-tips/feature-tips-dom";');
  const { tipMoments } = await load(dir, "moments", 'export * from "./src/renderer/src/components/feature-tips/tip-moments";');
  const {
    FEATURE_TIPS, FEATURE_TIPS_TIMING, boxesOverlap, dueTips, featureTipsMode, normalizeFeatureTipsState,
    placeBeside, placeInCorner, renderTipText, tipWait, withFeatureUsed, withTipShown, withTipsEnabled,
  } = tips;
  const empty = () => normalizeFeatureTipsState(null);
  let failures = 0;
  const pendingChecks = [];
  const check = (name, fn) => {
    pendingChecks.push(
      Promise.resolve()
        .then(fn)
        .then(
          () => console.log(`ok - ${name}`),
          (error) => {
            failures += 1;
            console.error(`not ok - ${name}`);
            console.error(error.stack || error.message);
          },
        ),
    );
  };
  const serial = async (name, fn) => {
    await Promise.all(pendingChecks.splice(0));
    check(name, fn);
    await Promise.all(pendingChecks.splice(0));
  };

  const sources = rendererSources();

  check("the catalog is small, plain and unique", () => {
    assert.ok(FEATURE_TIPS.length <= 10);
    assert.equal(new Set(FEATURE_TIPS.map((tip) => tip.id)).size, FEATURE_TIPS.length);
    for (const tip of FEATURE_TIPS) {
      assert.match(tip.id, /^[a-z0-9-]+$/);
      assert.doesNotMatch(tip.title + tip.body, /[\u2013\u2014]/);
      assert.ok(tip.body.length <= 170, `${tip.id} is long`);
      assert.ok(tip.target || tip.open || /\{shortcut:/.test(tip.body), `${tip.id} does not say where to go`);
    }
  });

  check("every control, command and event a tip names exists", () => {
    const commands = read(path.join(RENDERER, "shortcuts", "commands.ts"));
    for (const tip of FEATURE_TIPS) {
      for (const [, attribute, value] of (tip.target ?? "").matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)) {
        assert.ok(sources.includes(attribute), `${tip.id}: nothing renders ${attribute}`);
        if (value && value !== "true") assert.ok(sources.includes(`"${value}"`), `${tip.id}: nothing renders ${value}`);
      }
      const named = [...tip.body.matchAll(/\{shortcut:([\w.]+)\}/g)].map((match) => match[1]);
      for (const id of [...named, ...(tip.commands ?? [])]) assert.ok(commands.includes(`id: "${id}"`), `${tip.id}: no command ${id}`);
      if (tip.open) assert.ok(sources.includes(`"${tip.open.event}"`), `${tip.id}: nothing listens to ${tip.open.event}`);
    }
  });

  check("shortcut tokens become the live chord, and an unbound one drops the tip", () => {
    assert.equal(renderTipText("Press {shortcut:jump.open}.", () => "Ctrl+J"), "Press Ctrl+J.");
    assert.equal(renderTipText("Press {shortcut:jump.open}.", () => null), null);
  });

  check("what older versions used and showed is kept, and the rest is dropped", () => {
    const state = normalizeFeatureTipsState({
      version: 1, enabled: false, lastTipAt: 7, used: { "split-panes": 3, "Bad id": 1, "keep-awake": "x" },
      tips: { "jump-palette": { shownAt: 5, outcome: "dismissed" }, "browser-point": { shownAt: 6 }, delegate: {} },
    });
    assert.deepEqual(state, {
      version: 1, enabled: false, lastTipAt: 7, used: { "split-panes": 3 },
      tips: { "jump-palette": { shownAt: 5 }, "browser-point": { shownAt: 6 } },
    });
    assert.deepEqual(normalizeFeatureTipsState({ version: 2, enabled: false }), empty());
    assert.deepEqual(normalizeFeatureTipsState([]), empty());
  });

  check("a tip comes at its moment only, and never after it was shown or its feature used", () => {
    const now = new Set(["waiting", "working"]);
    const ids = (state) => dueTips(state, now).map((tip) => tip.id);
    assert.deepEqual(ids(empty()), ["agent-board", "delegate", "keep-awake"]);
    const later = withFeatureUsed(withTipShown(empty(), "agent-board", 1), "delegate", 2);
    assert.deepEqual(ids(later), ["keep-awake"]);
    assert.deepEqual(ids(withTipsEnabled(later, false)), []);
    assert.equal(withFeatureUsed(later, "delegate", 9), later, "only the first use counts");
    assert.equal(withFeatureUsed(later, "nope", 9), later);
  });

  check("a tip waits for the settle time, a calm moment and the gap after the last one", () => {
    const timing = { settleMs: 100, afterGuideMs: 500, idleMs: 10, gapMs: 1_000 };
    assert.equal(tipWait(empty(), 1_000, 1_100, 0, timing), 100);
    assert.equal(tipWait(empty(), 1_000, 0, 995, timing), 5);
    assert.equal(tipWait(empty(), 1_000, 0, 0, timing), 0);
    assert.equal(tipWait(withTipShown(empty(), "delegate", 900), 1_000, 0, 0, timing), 900);
    assert.equal(tipWait(withTipShown(empty(), "delegate", 9e12), 1_000, 0, 0, timing), 1_500, "a clock set back");
    assert.ok(FEATURE_TIPS_TIMING.settleMs >= 60_000 && FEATURE_TIPS_TIMING.afterGuideMs >= 10 * 60_000);
  });

  check("moments come from what the agents are doing", () => {
    const pane = (paneId, runtimeState) => ({ kind: "leaf", paneId, worker: { source: "manual", runtime: "claude", state: "done", runtimeState } });
    const tab = (id, state) => ({ id, kind: "terminal", title: id, root: pane(`${id}-pane`, state) });
    const at = (change) => [...tipMoments({
      workspaces: [{ id: "w", name: "w", cwd: "/w" }], runs: [], layouts: [], attention: {}, branches: { w: "main" }, activeWorkspaceId: "w", ...change,
    })].sort();
    const layouts = (...tabs) => [{ workspaceId: "w", tabs }];
    assert.deepEqual(at({}), ["any"]);
    assert.deepEqual(at({ attention: { x: { p: { tabId: "t", kind: "blocked" }, q: { tabId: "u", kind: "complete" } } } }), ["any", "finished", "waiting"]);
    assert.deepEqual(at({ layouts: layouts(tab("a", "working"), tab("b", "idle")) }), ["any", "working"]);
    const two = layouts(tab("a", "working"), tab("b", "working"));
    assert.deepEqual(at({ layouts: two }), ["any", "together", "working"]);
    assert.deepEqual(at({ layouts: two, branches: { w: null } }), ["any", "working"], "a plain folder has no worktrees");
    assert.deepEqual(at({ layouts: layouts(...Array.from({ length: 8 }, (_, i) => ({ id: `${i}`, kind: "editor" }))) }), ["any", "many-tabs"]);
  });

  check("the e2e runner gets no tips unless the spec asks", () => {
    assert.equal(featureTipsMode({}).autoTips, true);
    assert.equal(featureTipsMode({ SPARK_E2E_BACKGROUND: "1" }).autoTips, false);
    assert.equal(featureTipsMode({ SPARK_E2E_BACKGROUND: "0" }).autoTips, false);
    assert.equal(featureTipsMode({ SPARK_E2E_BACKGROUND: "1", CODARA_E2E_FEATURE_TIPS: "1" }).autoTips, true);
  });

  check("focus in a browser page or a frame counts as typing: those keys never reach the window", () => {
    const saved = ["document", "HTMLTextAreaElement", "HTMLInputElement", "HTMLIFrameElement"].map((name) => [
      name,
      Object.getOwnPropertyDescriptor(globalThis, name),
    ]);
    class FakeElement {
      constructor(tagName) {
        this.tagName = tagName;
      }
      closest() {
        return null;
      }
    }
    class FakeTextArea extends FakeElement {
      constructor(value, classes = []) {
        super("TEXTAREA");
        this.value = value;
        this.classList = { contains: (name) => classes.includes(name) };
      }
    }
    class FakeInput extends FakeElement {
      constructor(type, value) {
        super("INPUT");
        this.type = type;
        this.value = value;
      }
    }
    class FakeIFrame extends FakeElement {
      constructor() {
        super("IFRAME");
      }
    }
    Object.assign(globalThis, { HTMLTextAreaElement: FakeTextArea, HTMLInputElement: FakeInput, HTMLIFrameElement: FakeIFrame });
    const focused = (element) => {
      globalThis.document = { activeElement: element };
      return dom.mayBeTyping();
    };
    try {
      assert.equal(focused(null), false);
      assert.equal(focused(new FakeElement("BODY")), false);
      assert.equal(focused(new FakeElement("WEBVIEW")), true, "a page in the Codara browser has the keyboard");
      assert.equal(focused(new FakeIFrame()), true);
      assert.equal(focused(new FakeTextArea("half a sentence")), true, "an unfinished draft");
      assert.equal(focused(new FakeTextArea("   ")), false);
      assert.equal(focused(new FakeTextArea("ls -la", ["xterm-helper-textarea"])), false, "a terminal counts by key idle time only");
      assert.equal(focused(new FakeInput("search", "needle")), true);
      assert.equal(focused(new FakeInput("checkbox", "on")), false);
      const inTip = new FakeElement("WEBVIEW");
      inTip.closest = () => ({});
      assert.equal(focused(inTip), false, "the tip layer itself never holds a tip back");
    } finally {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else delete globalThis[name];
      }
    }
  });

  check("a tip's control counts only where the person can see it", () => {
    const saved = ["document", "window"].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
    const box = (left, top, width = 20, height = 20) => ({ left, top, width, height, right: left + width, bottom: top + height });
    const cover = { contains: () => false, closest: () => null };
    const element = (rect, covered = false) => {
      const self = { covered, closest: () => null, getBoundingClientRect: () => rect, contains: (other) => other === self };
      return self;
    };
    const withDom = (elements, fn) => {
      globalThis.window = { innerWidth: 1000, innerHeight: 800 };
      globalThis.document = {
        querySelectorAll: () => elements,
        elementsFromPoint: (x, y) => {
          const hit = elements.find((candidate) => {
            const rect = candidate.getBoundingClientRect();
            return !candidate.covered && x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom;
          });
          return [hit ?? cover];
        },
      };
      return fn();
    };
    try {
      const here = element(box(100, 100));
      // A pane in a background tab keeps its toolbar in the DOM with no box.
      const hidden = element(box(0, 0, 0, 0));
      assert.equal(withDom([hidden, here], () => dom.firstOnScreen("button")), here);
      assert.equal(withDom([hidden], () => dom.firstOnScreen("button")), null);
      assert.equal(withDom([element(box(400, 100), true)], () => dom.firstOnScreen("button")), null, "covered");
      assert.equal(withDom([element(box(2000, 100))], () => dom.firstOnScreen("button")), null, "outside the window");
    } finally {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else delete globalThis[name];
      }
    }
  });

  check("a popover without a dialog or menu role holds tips back", () => {
    const saved = ["document", "window"].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
    const popover = { closest: () => null, getBoundingClientRect: () => ({ left: 0, top: 0, width: 200, height: 120 }) };
    try {
      globalThis.window = { innerWidth: 1000, innerHeight: 800 };
      globalThis.document = {
        querySelectorAll: (selector) => (selector.split(/,\s*/).includes(".spark-overlay-surface") ? [popover] : []),
      };
      assert.equal(dom.blockingSurfaceOpen(), true, "the comment dock and other glass layers count as open");
      globalThis.document = { querySelectorAll: () => [] };
      assert.equal(dom.blockingSurfaceOpen(), false);
    } finally {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else delete globalThis[name];
      }
    }
  });

  check("the tip card takes a clear corner, bottom right first, and never covers the composer", () => {
    const viewport = { width: 1360, height: 860 };
    const size = { width: 340, height: 160 };
    const base = { viewport, size, avoid: [], margin: 16, topInset: 30, bottomInset: 24 };
    assert.deepEqual(placeInCorner(base), { left: 1360 - 16 - 340, top: 860 - 24 - 16 - 160 });
    const composer = { left: 700, top: 700, width: 640, height: 110 };
    const spot = placeInCorner({ ...base, avoid: [composer] });
    assert.deepEqual(spot, { left: 16, top: 860 - 24 - 16 - 160 });
    assert.ok(!boxesOverlap({ ...spot, ...size }, composer));
    const wide = { left: 0, top: 650, width: 1360, height: 210 };
    assert.deepEqual(placeInCorner({ ...base, avoid: [wide] }), { left: 1360 - 16 - 340, top: 46 });
    const dialog = { left: 0, top: 0, width: 1360, height: 860 };
    assert.equal(placeInCorner({ ...base, avoid: [dialog] }), null, "nothing clear: no tip");
    assert.equal(placeInCorner({ ...base, viewport: { width: 300, height: 860 } }), null);
  });

  check("a card sits beside its control, flips when there is no room, and avoids the composer", () => {
    const viewport = { width: 1360, height: 860 };
    const size = { width: 340, height: 150 };
    const base = { size, viewport, avoid: [], gap: 14, margin: 12 };
    const bell = { left: 1300, top: 4, width: 24, height: 22 };
    const below = placeBeside({ ...base, target: bell, preferred: "bottom" });
    assert.equal(below.placement, "bottom");
    assert.equal(below.top, 4 + 22 + 14);
    assert.equal(below.left, 1360 - 12 - 340, "clamped inside the window");
    const chip = { left: 1060, top: 838, width: 180, height: 20 };
    const above = placeBeside({ ...base, target: chip, preferred: "bottom" });
    assert.equal(above.placement, "top");
    const tools = { left: 840, top: 787, width: 70, height: 24 };
    const composer = { left: 288, top: 728, width: 664, height: 96 };
    const clear = placeBeside({ ...base, target: tools, preferred: "top", avoid: [composer] });
    assert.ok(clear, "a spot exists");
    assert.ok(!boxesOverlap({ left: clear.left, top: clear.top, ...size }, composer));
    assert.ok(!boxesOverlap({ left: clear.left, top: clear.top, ...size }, tools));
    assert.equal(
      placeBeside({ ...base, target: tools, avoid: [{ left: 0, top: 0, width: 1360, height: 860 }] }),
      null,
    );
  });

  check("a card never enters the title bar or the status bar", () => {
    const viewport = { width: 1360, height: 860 };
    const size = { width: 340, height: 150 };
    const base = { size, viewport, avoid: [], gap: 14, margin: 12, topInset: 30, bottomInset: 24 };
    // A rail button near the top: beside it, the card is pushed below the
    // title bar instead of clamping to 12 px over its drag region.
    const railButton = { left: 10, top: 40, width: 20, height: 20 };
    const right = placeBeside({ ...base, target: railButton, preferred: "right" });
    assert.equal(right.placement, "right");
    assert.equal(right.top, 30);
    assert.equal(placeBeside({ ...base, topInset: 0, target: railButton, preferred: "right" }).top, 12, "no title bar: the margin");
    // The bell sits in the title bar; below it is still fine.
    const bell = { left: 1300, top: 4, width: 24, height: 22 };
    const below = placeBeside({ ...base, target: bell, preferred: "bottom" });
    assert.equal(below.placement, "bottom");
    assert.ok(below.top >= 30);
    // Above a control whose top edge is just under the title bar there is no room.
    const tab = { left: 600, top: 120, width: 80, height: 24 };
    assert.equal(placeBeside({ ...base, target: tab, preferred: "top" }).placement, "bottom");
    // The status chip: above it, clear of the status bar.
    const chip = { left: 1060, top: 838, width: 180, height: 20 };
    const above = placeBeside({ ...base, target: chip, preferred: "bottom" });
    assert.equal(above.placement, "top");
    assert.ok(above.top + size.height <= 860 - 24);
    // A side placement that cannot fit between the bands is skipped, not squeezed over one.
    const short = { ...base, viewport: { width: 1360, height: 200 } };
    assert.equal(placeBeside({ ...short, target: { left: 600, top: 90, width: 20, height: 20 }, preferred: "right" }), null);
  });

  await serial("the store keeps every write in order and survives a corrupt file", async () => {
    const file = path.join(home, "store", "feature-tips.json");
    const store = mainModule.createFeatureTipsStore(() => file);
    assert.deepEqual(await store.load(), empty());
    assert.equal(fs.existsSync(file), false, "loading writes nothing");
    await Promise.all([
      store.update((state) => withFeatureUsed(state, "delegate", 1)),
      store.update((state) => withFeatureUsed(state, "keep-awake", 2)),
      store.update((state) => withTipShown(state, "home-widget", 3)),
    ]);
    const disk = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.deepEqual(disk.used, { delegate: 1, "keep-awake": 2 });
    assert.deepEqual(disk.tips, { "home-widget": { shownAt: 3 } });
    fs.writeFileSync(file, "{ not json");
    assert.deepEqual(await mainModule.createFeatureTipsStore(() => file).load(), empty());
  });

  await serial("IPC: the channels, and broadcasts to app windows only when something changed", async () => {
    const handlers = new Map();
    mainModule.registerFeatureTipsIpc((channel, listener) => handlers.set(channel, listener));
    globalThis.__featureTipsWindows = [
      { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: (...args) => sent.push(args) } },
    ];
    const invoke = (channel, ...args) => handlers.get(`feature-tips:${channel}`)({}, ...args);
    await invoke("record-use", "delegate");
    await invoke("record-use", "delegate");
    await invoke("record-use", ["delegate"]);
    assert.equal(sent.length, 1);
    assert.equal(sent[0][0], "feature-tips:changed");
    await invoke("tip-shown", "home-widget");
    const state = await invoke("set-enabled", false);
    assert.equal(state.enabled, false);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, mainModule.FEATURE_TIPS_FILE), "utf8")), state);
  });

  await Promise.all(pendingChecks.splice(0));
  fs.rmSync(dir, { recursive: true, force: true });
  if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log("\nall feature tips checks passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
