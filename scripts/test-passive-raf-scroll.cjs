// Tests for passive scroll/wheel listeners and once-per-frame scroll handling.
//
//   node scripts/test-passive-raf-scroll.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const esbuild = require(path.join(ROOT, "node_modules", "esbuild"));

function loadCjsFromTs(relPath) {
  const result = esbuild.buildSync({
    entryPoints: [path.join(ROOT, relPath)],
    bundle: true,
    platform: "node",
    format: "cjs",
    packages: "external",
    write: false,
  });
  const mod = { exports: {} };
  new Function("exports", "require", "module", result.outputFiles[0].text)(mod.exports, require, mod);
  return mod.exports;
}

function makeEmitter() {
  const listeners = [];
  return {
    listeners,
    addEventListener(type, fn, opts) {
      const normalized =
        typeof opts === "boolean"
          ? { capture: opts, passive: undefined }
          : { capture: Boolean(opts?.capture), passive: opts?.passive };
      listeners.push({ type, fn, ...normalized });
    },
    removeEventListener(type, fn) {
      for (let i = listeners.length - 1; i >= 0; i -= 1) {
        if (listeners[i].type === type && listeners[i].fn === fn) {
          listeners.splice(i, 1);
        }
      }
    },
    emit(type, event) {
      for (const entry of [...listeners]) {
        if (entry.type === type) entry.fn(event);
      }
    },
  };
}

function testZoomWheelPassiveByDefault() {
  const win = makeEmitter();
  const timers = new Map();
  let nextTimerId = 1;
  win.setTimeout = (fn, ms) => {
    const id = nextTimerId++;
    timers.set(id, { fn, ms });
    return id;
  };
  win.clearTimeout = (id) => {
    timers.delete(id);
  };

  const prevWindow = global.window;
  const prevNavigator = global.navigator;
  global.window = win;
  Object.defineProperty(global, "navigator", {
    value: { platform: "Linux x86_64" },
    configurable: true,
  });

  try {
    const { attachZoomWheelListener } = loadCjsFromTs("src/renderer/src/components/zoom/useViewerZoom.ts");
    const target = makeEmitter();
    let zoomCalls = 0;
    const dispose = attachZoomWheelListener(target, () => {
      zoomCalls += 1;
      return true;
    });

    // At rest: wheel listener must be passive so scrolling stays on the compositor thread.
    const wheelAtRest = target.listeners.filter((l) => l.type === "wheel");
    assert.equal(wheelAtRest.length, 1);
    assert.equal(wheelAtRest[0].passive, true);

    // Normal wheel without Ctrl does not switch to non-passive or trigger zoom.
    let prevented = false;
    target.emit("wheel", { ctrlKey: false, metaKey: false, preventDefault: () => { prevented = true; } });
    assert.equal(zoomCalls, 0);
    assert.equal(prevented, false);
    assert.equal(target.listeners.filter((l) => l.type === "wheel")[0].passive, true);

    // Holding Control swaps to non-passive; Ctrl+wheel calls preventDefault.
    win.emit("keydown", { key: "Control", ctrlKey: true, metaKey: false });
    assert.equal(target.listeners.filter((l) => l.type === "wheel")[0].passive, false);
    target.emit("wheel", { ctrlKey: true, metaKey: false, preventDefault: () => { prevented = true; } });
    assert.equal(zoomCalls, 1);
    assert.equal(prevented, true);

    // Releasing Control returns immediately to passive.
    win.emit("keyup", { key: "Control", ctrlKey: false, metaKey: false });
    assert.equal(target.listeners.filter((l) => l.type === "wheel")[0].passive, true);

    // Trackpad pinch (ctrlKey wheel without keydown) upgrades temporarily and releases on timer.
    target.emit("wheel", { ctrlKey: true, metaKey: false, preventDefault: () => {} });
    assert.equal(zoomCalls, 2);
    assert.equal(target.listeners.filter((l) => l.type === "wheel")[0].passive, false);
    assert.equal(timers.size, 1);
    const [timerEntry] = [...timers.values()];
    timers.clear();
    timerEntry.fn();
    assert.equal(target.listeners.filter((l) => l.type === "wheel")[0].passive, true);

    // Dispose removes every listener.
    dispose();
    assert.equal(target.listeners.length, 0);
    assert.equal(win.listeners.length, 0);
    console.log("PASS attachZoomWheelListener: passive at rest, non-passive on Ctrl/pinch, clean teardown");
  } finally {
    global.window = prevWindow;
    if (prevNavigator === undefined) delete global.navigator;
    else Object.defineProperty(global, "navigator", { value: prevNavigator, configurable: true });
  }
}

function testTerminalViewportPassiveAndNoTimerChurn() {
  const win = makeEmitter();
  let setTimeoutCalls = 0;
  let clearTimeoutCalls = 0;
  const timers = new Map();
  let nextTimerId = 1;
  win.setTimeout = (fn, ms) => {
    setTimeoutCalls += 1;
    const id = nextTimerId++;
    timers.set(id, { fn, ms });
    return id;
  };
  win.clearTimeout = (id) => {
    clearTimeoutCalls += 1;
    timers.delete(id);
  };

  const prevWindow = global.window;
  global.window = win;
  try {
    const { createTerminalViewportRecovery } = loadCjsFromTs(
      "src/renderer/src/components/Terminal/terminalViewport.ts",
    );
    const viewport = makeEmitter();
    viewport.scrollTop = 0;
    const terminal = {
      element: {
        querySelector(sel) {
          if (sel === ".xterm-viewport") return viewport;
          if (sel === ".xterm-screen") return { style: { height: "400px" } };
          return null;
        },
      },
      rows: 24,
      buffer: { active: { baseY: 100, viewportY: 100 } },
      scrollToBottom() {
        this.buffer.active.viewportY = this.buffer.active.baseY;
      },
      scrollToLine(line) {
        this.buffer.active.viewportY = line;
      },
    };

    const recovery = createTerminalViewportRecovery(terminal, () => true);

    // Scroll and pointerdown listeners on xterm viewport must be passive.
    const scrollListener = viewport.listeners.find((l) => l.type === "scroll");
    const pointerListener = viewport.listeners.find((l) => l.type === "pointerdown");
    assert.equal(scrollListener?.passive, true);
    assert.equal(pointerListener?.passive, true);

    // 50 rapid wheel/input events must arm only 1 settle timer (zero timer churn).
    for (let i = 0; i < 50; i += 1) {
      terminal.buffer.active.viewportY = Math.max(0, 100 - i);
      recovery.userInput();
    }
    assert.equal(setTimeoutCalls, 1, `Expected 1 settle timer across 50 userInput bursts, got ${setTimeoutCalls}`);
    assert.equal(clearTimeoutCalls, 0);

    recovery.dispose();
    assert.equal(viewport.listeners.length, 0);
    console.log("PASS terminalViewport: passive listeners + 1 settle timer across 50 wheel events");
  } finally {
    global.window = prevWindow;
  }
}

function testSourceInvariants() {
  const anchored = fs.readFileSync(
    path.join(ROOT, "src/renderer/src/components/chat/composer/AnchoredMenu.tsx"),
    "utf8",
  );
  assert.match(anchored, /window\.addEventListener\("scroll", onScroll, \{ capture: true, passive: true \}\)/);
  assert.match(anchored, /scrollRaf = window\.requestAnimationFrame\(/);
  assert.match(anchored, /window\.cancelAnimationFrame\(scrollRaf\)/);

  const settings = fs.readFileSync(
    path.join(ROOT, "src/renderer/src/components/SettingsDialog.tsx"),
    "utf8",
  );
  assert.match(settings, /pane\.addEventListener\("scroll", onScroll, \{ passive: true \}\)/);
  assert.match(settings, /raf = window\.requestAnimationFrame\(/);
  assert.doesNotMatch(settings, /const \[scrolled, setScrolled\] = useState/);

  const styles = fs.readFileSync(path.join(ROOT, "src/renderer/src/styles.css"), "utf8");
  assert.doesNotMatch(styles, /\.st-(?:section|card)\s*\{[^}]*content-visibility:\s*auto/);

  const chat = fs.readFileSync(
    path.join(ROOT, "src/renderer/src/components/chat/ChatConversation.tsx"),
    "utf8",
  );
  assert.match(chat, /initialItemCount=\{Math\.min\(rowCount, 24\)\}/);
  assert.match(chat, /el\.dataset\.scrolling = "true"/);
  assert.match(chat, /useSyncExternalStore\(\s*visibleRangeStore\.subscribe/);
  assert.doesNotMatch(chat, /const \[scrolling, setScrolling\] = useState/);
  assert.doesNotMatch(chat, /const \[visibleRange, setVisibleRange\] = useState/);
  console.log("PASS source invariants: passive+rAF AnchoredMenu & SettingsDialog, zero-rerender ChatConversation, initialItemCount=24 preserved");
}

function main() {
  testZoomWheelPassiveByDefault();
  testTerminalViewportPassiveAndNoTimerChurn();
  testSourceInvariants();
}

main();
