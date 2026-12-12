// Unit tests for the browser pane's line about a page heavy to draw without
// the graphics card (src/shared/browser-cpu-hint.ts): a heavy, sustained page
// shows it; a short spike does not; the graphics card in use, the variable, a
// crash fallback, the switch waiting for a restart, a dismissal or a line
// already shown this run never show it. The sampler in main runs against a
// fake Electron: it stops while the window is hidden or minimized and forgets
// tabs when the window reloads. The source checks pin the wiring left.
//
//   node scripts/test-browser-cpu-hint.cjs
//
// Exits non-zero on any failed assertion.

const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const MODULE_TS = path.join(ROOT, "src", "shared", "browser-cpu-hint.ts");

let failures = 0;
function check(name, cond, detail) {
  console.log(`${cond ? "  PASS" : "  FAIL"} ${name}${cond || detail === undefined ? "" : ` (${detail})`}`);
  if (!cond) failures += 1;
}

async function load() {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "browser-cpu-hint-test-"));
  const outfile = path.join(outDir, "browser-cpu-hint.cjs");
  await esbuild.build({ entryPoints: [MODULE_TS], bundle: true, platform: "node", format: "cjs", outfile, logLevel: "silent" });
  return { mod: require(outfile), outDir };
}

// What native Wayland gives by default: drawing on the CPU, nothing overriding it.
function gate(overrides = {}) {
  return {
    status:
      overrides.status === null
        ? null
        : { availability: "opt-in", activeNow: false, envOverride: null, turnedOff: null, ...(overrides.status ?? {}) },
    preference: false,
    dismissed: false,
    shownThisRun: false,
    ...Object.fromEntries(Object.entries(overrides).filter(([key]) => key !== "status")),
  };
}

function decisions(mod) {
  const { shouldShowCpuHint, cpuHintPossible, withCpuSample, CPU_HINT_HEAVY_PERCENT, CPU_HINT_HEAVY_SAMPLES, CPU_HINT_SAMPLE_MS } = mod;
  const heavy = Array(CPU_HINT_HEAVY_SAMPLES).fill(CPU_HINT_HEAVY_PERCENT + 30);

  console.log("the window");
  check("about ten seconds of readings", Math.abs(CPU_HINT_HEAVY_SAMPLES * CPU_HINT_SAMPLE_MS - 10_000) <= 2_500);
  check("a few seconds between readings", CPU_HINT_SAMPLE_MS >= 2_000 && CPU_HINT_SAMPLE_MS <= 5_000);

  console.log("heavy and sustained");
  check("a page busy for the whole window shows it", shouldShowCpuHint(gate(), heavy));
  check("exactly at the line counts", shouldShowCpuHint(gate(), Array(CPU_HINT_HEAVY_SAMPLES).fill(CPU_HINT_HEAVY_PERCENT)));
  check("more than one core counts", shouldShowCpuHint(gate(), Array(CPU_HINT_HEAVY_SAMPLES).fill(180)));
  check("only the latest readings are read", shouldShowCpuHint(gate(), [0, 0, ...heavy]));

  console.log("not heavy, or not for long");
  check("a short spike does not", !shouldShowCpuHint(gate(), [3, 95, 98, 4]));
  check("one quiet reading in the window does not", !shouldShowCpuHint(gate(), [90, 90, CPU_HINT_HEAVY_PERCENT - 1, 90]));
  check("fewer readings than the window does not", !shouldShowCpuHint(gate(), heavy.slice(1)));
  check("no readings does not", !shouldShowCpuHint(gate(), []));
  check("an idle page does not", !shouldShowCpuHint(gate(), [2, 1, 3, 2]));

  console.log("never, whatever the page does");
  check("the graphics card in use (macOS, Windows, X11)", !shouldShowCpuHint(gate({ status: { availability: "always-on", activeNow: true } }), heavy));
  check("Chromium refusing the driver where Codara never turns it off", !shouldShowCpuHint(gate({ status: { availability: "always-on", activeNow: false } }), heavy));
  check("the switch on in this run", !shouldShowCpuHint(gate({ status: { activeNow: true }, preference: true }), heavy));
  check("the variable set to off", !shouldShowCpuHint(gate({ status: { envOverride: "off" } }), heavy));
  check("the variable set to on", !shouldShowCpuHint(gate({ status: { envOverride: "on", activeNow: true } }), heavy));
  for (const reason of ["gpu-crash", "unclean-exit"]) {
    const turnedOff = { reason, at: "2026-12-10T10:00:00.000Z" };
    check(`Codara turned it off (${reason})`, !shouldShowCpuHint(gate({ status: { turnedOff } }), heavy));
  }
  check("the switch turned on, waiting for a restart", !shouldShowCpuHint(gate({ preference: true }), heavy));
  check("dismissed once", !shouldShowCpuHint(gate({ dismissed: true }), heavy));
  check("already shown in this run", !shouldShowCpuHint(gate({ shownThisRun: true }), heavy));
  check("before main decided", !shouldShowCpuHint(gate({ status: null }), heavy));
  check("nothing is sampled when it can never show", !cpuHintPossible(gate({ dismissed: true })) && cpuHintPossible(gate()));

  console.log("the readings kept");
  let samples = [];
  for (const percent of [10, 20, 30, 40, 50, 60]) samples = withCpuSample(samples, percent);
  check("only the window is kept", samples.length === CPU_HINT_HEAVY_SAMPLES && samples.at(-1) === 60 && samples[0] === 30, samples.join(","));
  check("a missing or broken reading counts as idle", withCpuSample([], Number.NaN)[0] === 0 && withCpuSample([], -5)[0] === 0);

  console.log("Electron's reading is of every core together");
  const { oneCorePercent } = mod;
  // Measured: one busy core of 24 read 4.2 in getAppMetrics and 101% in /proc.
  check("one busy core of 24 is a full core", Math.round(oneCorePercent(4.2, 24)) === 101);
  check("and so is over the line", shouldShowCpuHint(gate(), Array(CPU_HINT_HEAVY_SAMPLES).fill(oneCorePercent(4.2, 24))));
  check("read raw it would never be", !shouldShowCpuHint(gate(), Array(CPU_HINT_HEAVY_SAMPLES).fill(4.2)));
  check("an unknown core count counts as one", oneCorePercent(30, 0) === 30 && oneCorePercent(30, Number.NaN) === 30);
}

// src/main/browser/cpu-drawing-hint.ts bundled against a fake Electron, fake
// timers and fake preferences, so its timer and listeners run for real.
async function loadSampler(outDir) {
  const outfile = path.join(outDir, "cpu-drawing-hint.cjs");
  const fakes = {
    electron: `
      const { EventEmitter } = require("node:events");
      const world = globalThis.__cpuHintWorld;
      module.exports = {
        app: { getAppMetrics: () => world.metrics() },
        BrowserWindow: { fromWebContents: (wc) => wc.window ?? null },
        webContents: { fromId: (id) => world.guests.get(id) ?? null },
      };`,
    "../gpu-drawing": `module.exports = { gpuDrawingCurrentStatus: () => globalThis.__cpuHintWorld.status() };`,
    "../preferences-store": `module.exports = { getPreferenceCached: (key) => globalThis.__cpuHintWorld.prefs[key] };`,
    "../file-log": `module.exports = { logMain: () => {} };`,
    "./preview-cdp": `module.exports = { previewTabGuests: () => [...globalThis.__cpuHintWorld.tabs] };`,
  };
  await esbuild.build({
    entryPoints: [path.join(ROOT, "src", "main", "browser", "cpu-drawing-hint.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    logLevel: "silent",
    plugins: [
      {
        name: "fakes",
        setup(build) {
          build.onResolve({ filter: /.*/ }, (args) => (args.path in fakes ? { path: args.path, namespace: "fake" } : undefined));
          build.onLoad({ filter: /.*/, namespace: "fake" }, (args) => ({ contents: fakes[args.path], loader: "js" }));
        },
      },
    ],
  });
  return outfile;
}

function fakeWorld() {
  const { EventEmitter } = require("node:events");
  const window = Object.assign(new EventEmitter(), {
    visible: true,
    minimized: false,
    isVisible() { return this.visible; },
    isMinimized() { return this.minimized; },
    isDestroyed: () => false,
  });
  const owner = Object.assign(new EventEmitter(), { window, sent: [], isDestroyed: () => false });
  owner.send = (channel, payload) => owner.sent.push([channel, payload]);
  const guest = (pid) => ({ isDestroyed: () => false, getOSProcessId: () => pid });
  const cores = require("node:os").availableParallelism();
  const world = {
    owner,
    window,
    prefs: { waylandHardwareAcceleration: false, browserCpuHintDismissed: false },
    statusReads: 0,
    status() {
      world.statusReads += 1;
      return { availability: "opt-in", activeNow: false, envOverride: null, turnedOff: null };
    },
    tabs: new Map([["busy", 1], ["idle", 2]]),
    guests: new Map([[1, guest(101)], [2, guest(102)]]),
    // The busy page keeps one core full; Electron reports it over every core.
    metrics: () => [
      { pid: 101, cpu: { percentCPUUsage: 100 / cores } },
      { pid: 102, cpu: { percentCPUUsage: 1 / cores } },
    ],
  };
  return world;
}

async function sampler(outDir) {
  const outfile = await loadSampler(outDir);
  const realSet = global.setInterval;
  const realClear = global.clearInterval;
  const timers = new Map();
  let nextTimer = 1;
  global.setInterval = (fn) => {
    const id = nextTimer++;
    timers.set(id, fn);
    return id;
  };
  global.clearInterval = (id) => timers.delete(id);
  const tick = (times = 1) => {
    for (let i = 0; i < times; i += 1) for (const fn of [...timers.values()]) fn();
  };
  const fresh = () => {
    // The cache is keyed by the real path, and macOS's temp folder is a link:
    // by the path as written nothing is deleted and one module's state
    // (the line already shown) runs through every case.
    delete require.cache[require.resolve(outfile)];
    const world = fakeWorld();
    globalThis.__cpuHintWorld = world;
    timers.clear();
    let watchHandler;
    require(outfile).registerCpuDrawingHintIpc((channel, fn) => {
      if (channel === "cpuHint:watch") watchHandler = fn;
    });
    const watch = (tabId, shown, sender = world.owner) => watchHandler({ sender }, tabId, shown);
    return { world, watch };
  };
  try {
    console.log("the sampler in main");
    {
      const { world, watch } = fresh();
      await watch("busy", true);
      check("one timer while a tab is on screen", timers.size === 1);
      tick(4);
      check("a busy tab on screen gets the line", world.owner.sent.length === 1 && world.owner.sent[0][1].tabId === "busy", JSON.stringify(world.owner.sent));
      check("and the timer stops once it is shown", timers.size === 0);
      check("the graphics card status is read from disk once", world.statusReads === 1, world.statusReads);
    }
    {
      const { world, watch } = fresh();
      await watch("busy", true);
      world.window.visible = false;
      world.window.emit("hide");
      check("hidden to the tray, the timer stops", timers.size === 0);
      tick(8);
      check("and nothing is sampled or shown", world.owner.sent.length === 0);
      world.window.visible = true;
      world.window.emit("show");
      check("shown again, it samples again", timers.size === 1);
      tick(4);
      check("and the line can still show", world.owner.sent.length === 1);
    }
    {
      const { world, watch } = fresh();
      await watch("busy", true);
      world.window.minimized = true;
      tick(1);
      check("minimized, the next reading stops the timer", timers.size === 0);
      world.window.emit("restore");
      check("still minimized, a stray restore starts nothing", timers.size === 0);
      world.window.minimized = false;
      world.window.emit("restore");
      check("restored, it samples again", timers.size === 1);
    }
    {
      const { world, watch } = fresh();
      world.window.visible = false;
      await watch("busy", true);
      check("a tab reported while the window is hidden starts nothing", timers.size === 0);
    }
    {
      const { world, watch } = fresh();
      await watch("busy", true);
      world.owner.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
      check("a reload of the window forgets its tabs and stops", timers.size === 0);
      tick(4);
      check("so the tab it never reported again gets nothing", world.owner.sent.length === 0);
      await watch("idle", true);
      tick(4);
      check("the new page's tabs are sampled, and only them", timers.size === 1 && world.owner.sent.length === 0);
      await watch("idle", false);
      check("and the timer stops when they leave the screen", timers.size === 0);
    }
    {
      const { world, watch } = fresh();
      await watch("busy", true);
      world.owner.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false });
      world.owner.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
      check("a frame or same-page navigation keeps the tabs", timers.size === 1);
      world.owner.emit("render-process-gone", {}, { reason: "crashed" });
      check("a crashed window page forgets its tabs", timers.size === 0);
    }
    {
      const { world, watch } = fresh();
      await watch("busy", true);
      world.prefs.browserCpuHintDismissed = true;
      tick(1);
      check("dismissed, the next reading stops the timer", timers.size === 0);
      await watch("busy", true);
      check("and a tab coming on screen starts nothing", timers.size === 0);
    }
  } finally {
    global.setInterval = realSet;
    global.clearInterval = realClear;
    delete globalThis.__cpuHintWorld;
  }
}

function sourceChecks(mod) {
  console.log("wiring");
  const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), "utf8");
  const main = read("src", "main", "browser", "cpu-drawing-hint.ts");
  check("main samples on one timer at the module's rate", (main.match(/setInterval\(/g) ?? []).length === 1 && /setInterval\(sample, CPU_HINT_SAMPLE_MS\)/.test(main));
  check("main reads the page's own process", /getOSProcessId\(\)/.test(main) && /app\.getAppMetrics\(\)/.test(main));
  check("main turns Electron's reading into one core's", /oneCorePercent\(metric\.cpu\.percentCPUUsage, cores\)/.test(main));
  check("main runs nothing in the page", !/executeJavaScript|insertCSS|setFrameRate|setBackgroundThrottling/.test(main));
  check("main never turns the switch on", !/setPreference\("waylandHardwareAcceleration"/.test(main));
  check("the channels are registered through the gated handle", /registerCpuDrawingHintIpc\(handle\);/.test(read("src", "main", "ipc.ts")));
  check("not dismissed by default", /browserCpuHintDismissed: false,/.test(read("src", "shared", "types.ts")));
  const store = read("src", "main", "preferences-store.ts");
  check("only a stored true counts as dismissed", /browserCpuHintDismissed: src\.browserCpuHintDismissed === true,/.test(store));
  const settings = (file) => read("src", "renderer", "src", "components", "settings", file);
  const row = settings("GpuDrawingRow.tsx");
  const line = read("src", "renderer", "src", "components", "Preview", "CpuDrawingHint.tsx");
  // A page can be busy computing, not drawing: the line must not claim the cause.
  check("the line does not say the page is heavy to draw", !/heavy to draw|slow drawing/i.test(line) && /may make it smoother/.test(line));
  check("the line listens only while its tab is on screen", /if \(!tabId \|\| !onScreen\) return;\s*const unsubscribe = window\.spark\.gpuDrawing\.onTabHint/.test(line));
  check("the help text no longer says slower computers", !/slower computers/i.test(row + settings("settings-index.ts")));
  // Literal, so the Settings search tests can see the row renders it.
  const titles = row.match(/title="[^"]+"/g) ?? [];
  const anchor = `title="${mod.GPU_DRAWING_SETTING_TITLE}"`;
  check("every title of the row is the anchor the line opens", titles.length === 3 && titles.every((t) => t === anchor), titles.join(", "));
}

(async () => {
  const { mod, outDir } = await load();
  try {
    decisions(mod);
    await sampler(outDir);
    sourceChecks(mod);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
  if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log("\nall browser CPU hint checks passed");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
