// Unit tests for the browser pane's line about a page heavy to draw without
// the graphics card (src/shared/browser-cpu-hint.ts): a heavy, sustained page
// shows it; a short spike does not; the graphics card in use, the variable, a
// crash fallback, the switch waiting for a restart, a dismissal or a line
// already shown this run never show it. The source checks pin the wiring the
// pure module cannot see.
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
  check(
    "Codara turned it off after a graphics crash",
    !shouldShowCpuHint(gate({ status: { turnedOff: { reason: "gpu-crash", at: "2026-12-10T10:00:00.000Z" } } }), heavy),
  );
  check(
    "Codara turned it off after an unclean exit",
    !shouldShowCpuHint(gate({ status: { turnedOff: { reason: "unclean-exit", at: "2026-12-10T10:00:00.000Z" } } }), heavy),
  );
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
  // Measured in the e2e spec: one busy core of 24 read 4.2 in getAppMetrics and 101% in /proc.
  check("one busy core of 24 is a full core", Math.round(oneCorePercent(4.2, 24)) === 101);
  check("and so is over the line", shouldShowCpuHint(gate(), Array(CPU_HINT_HEAVY_SAMPLES).fill(oneCorePercent(4.2, 24))));
  check("read raw it would never be", !shouldShowCpuHint(gate(), Array(CPU_HINT_HEAVY_SAMPLES).fill(4.2)));
  check("an unknown core count counts as one", oneCorePercent(30, 0) === 30 && oneCorePercent(30, Number.NaN) === 30);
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
  const types = read("src", "shared", "types.ts");
  check("not dismissed by default", /browserCpuHintDismissed: false,/.test(types));
  check(
    "only a stored true counts as dismissed",
    /browserCpuHintDismissed: src\.browserCpuHintDismissed === true,/.test(read("src", "main", "preferences-store.ts")),
  );
  const row = read("src", "renderer", "src", "components", "settings", "GpuDrawingRow.tsx");
  check("the setting's help text no longer says slower computers", !/slower computers/i.test(row));
  // Literal, so the Settings search tests can see the row renders it.
  const titles = row.match(/title="[^"]+"/g) ?? [];
  check(
    "every title of the row is the anchor the line opens",
    titles.length === 3 && titles.every((t) => t === `title="${mod.GPU_DRAWING_SETTING_TITLE}"`),
    titles.join(", "),
  );
  check(
    "the search entry says it too",
    !/slower computers/i.test(read("src", "renderer", "src", "components", "settings", "settings-index.ts")),
  );
}

(async () => {
  const { mod, outDir } = await load();
  try {
    decisions(mod);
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
