// Guards the promise that an e2e run never reaches the person at the machine
// (src/main/e2e-background.ts): on Linux every runner that boots Electron puts
// it on a private Xvfb display (scripts/virtual-display.cjs), and an Ozone
// switch passed on the command line would move the window back onto the
// desktop, so no spec may pass one.
//
//   node scripts/test-e2e-desktop-isolation.cjs
//
// Exits non-zero on any failed assertion.

const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");

const ROOT = path.resolve(__dirname, "..");
const E2E_DIR = path.join(ROOT, "tests", "e2e");

function listSpecs(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listSpecs(full));
    else if (/\.(ts|js|mjs|cjs)$/.test(entry.name)) out.push(full);
  }
  return out;
}

let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`FAIL ${name}\n     ${error.message}`);
  }
}

check("no e2e file passes an Ozone platform switch", () => {
  const offenders = [];
  for (const file of listSpecs(E2E_DIR)) {
    const lines = fs.readFileSync(file, "utf8").split("\n");
    lines.forEach((line, index) => {
      if (/["'`]--ozone-platform/.test(line)) offenders.push(`${path.relative(ROOT, file)}:${index + 1}`);
    });
  }
  assert.deepEqual(offenders, [], `--ozone-platform overrides the headless e2e backend:\n     ${offenders.join("\n     ")}`);
});

check("no e2e file turns background mode off", () => {
  const offenders = [];
  for (const file of listSpecs(E2E_DIR)) {
    const text = fs.readFileSync(file, "utf8");
    if (/SPARK_E2E_BACKGROUND\s*:\s*["'`]0/.test(text)) offenders.push(path.relative(ROOT, file));
  }
  assert.deepEqual(offenders, []);
});

check("no suite launches the app with its window on the desktop", () => {
  const source = fs.readFileSync(path.join(ROOT, "scripts", "test-app-exit-electron.cjs"), "utf8");
  const launches = source.match(/appEnv\(home.*$/gm).filter((line) => !line.includes("extra = {}"));
  assert.ok(launches.length > 0);
  assert.deepEqual(launches.filter((line) => !line.includes('SPARK_E2E_BACKGROUND: "1"')), []);
});

check("a test app cancels native dialogs and opens nothing outside itself", () => {
  const out = require("esbuild").buildSync({
    entryPoints: [path.join(ROOT, "src", "main", "e2e-background.ts")],
    bundle: true, platform: "node", format: "cjs", external: ["electron"], write: false,
  }).outputFiles[0].text;
  const load = (background) => {
    const touched = [];
    const real = (names) => Object.fromEntries(names.map((name) => [name, () => touched.push(name)]));
    const electron = {
      app: { commandLine: { appendSwitch() {} } },
      dialog: real(["showMessageBox", "showMessageBoxSync", "showOpenDialog", "showSaveDialog", "showErrorBox"]),
      shell: real(["openExternal", "openPath", "showItemInFolder"]),
    };
    const compiled = { exports: {} };
    new Function("module", "exports", "require", "process", out)(
      compiled, compiled.exports, () => electron, { env: background ? { SPARK_E2E_BACKGROUND: "1" } : {} },
    );
    compiled.exports.isolateE2eFromDesktop();
    return { ...electron, touched };
  };
  const quiet = load(true);
  assert.equal(quiet.dialog.showMessageBoxSync({}, { message: "Quit?", buttons: ["Quit", "Stay"], cancelId: 1 }), 1);
  assert.equal(quiet.dialog.showMessageBoxSync({ message: "Sure?", buttons: ["Yes", "Later", "No"] }), 2);
  void quiet.dialog.showOpenDialog({});
  void quiet.shell.openExternal("https://example.test");
  assert.deepEqual(quiet.touched, []);
  const usual = load(false);
  usual.dialog.showMessageBox({});
  usual.shell.openExternal("https://example.test");
  assert.deepEqual(usual.touched, ["showMessageBox", "openExternal"], "the real app is left alone");
});

check("isolateE2eFromDesktop mutes audio", () => {
  const source = fs.readFileSync(path.join(ROOT, "src", "main", "e2e-background.ts"), "utf8");
  const start = source.indexOf("export function isolateE2eFromDesktop");
  assert.ok(start >= 0, "isolateE2eFromDesktop is missing");
  const body = source.slice(start, source.indexOf("\n}", start));
  assert.match(body, /appendSwitch\("mute-audio"\)/);
  // This Electron segfaults creating a window on the headless backend.
  assert.doesNotMatch(body, /"headless"/);
});

check("the Playwright config, the unit runner and the measure scripts refuse without a private display", () => {
  const config = fs.readFileSync(path.join(ROOT, "playwright.config.ts"), "utf8");
  assert.match(config, /require\("\.\/scripts\/virtual-display\.cjs"\)/);
  assert.match(config, /\nkeepTestAppOffDesktop\(\);/);
  const runner = fs.readFileSync(path.join(ROOT, "scripts", "run-all-tests.cjs"), "utf8");
  assert.match(runner, /require\("\.\/virtual-display\.cjs"\)\.keepTestRunOffDesktop\(\);/);
  for (const name of ["measure-startup.cjs", "measure-spawns.cjs"]) {
    const text = fs.readFileSync(path.join(__dirname, name), "utf8");
    assert.match(text, /keepTestAppOffDesktop\(\);/, name);
    assert.doesNotMatch(text, /useVirtualDisplay/, `${name} must not go on without a display`);
  }
});

// A private socket and lock folder stands in for /tmp/.X11-unix and /tmp,
// and a fake starter for Xvfb, so nothing here touches a real display.
const DEAD_PID = 99_999_999; // above any pid_max
function fakeDisplays(t) {
  const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "codara-vdisplay-"));
  const started = [];
  const options = {
    socketDir: path.join(dir, "sockets"),
    lockDir: dir,
    first: 5,
    last: 7,
    startServer: (_xvfb, n) => {
      started.push({ n, socketLeft: fs.existsSync(path.join(dir, "sockets", `X${n}`)) });
      return { kill() {} };
    },
  };
  fs.mkdirSync(options.socketDir);
  t.after.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return {
    options,
    started,
    env: (extra = {}) => ({ PATH: "", CODARA_XVFB: process.execPath, ...extra }),
    leftovers: (n, pid) => {
      fs.writeFileSync(path.join(options.socketDir, `X${n}`), "");
      fs.writeFileSync(path.join(dir, `.X${n}-lock`), `${String(pid).padStart(10)}\n`);
    },
    socketPath: (n) => path.join(options.socketDir, `X${n}`),
  };
}

function withFakes(fn) {
  return async () => {
    if (process.platform !== "linux") return;
    const t = { after: [] };
    const warn = console.warn;
    const error = console.error;
    console.warn = () => {};
    console.error = () => {};
    try {
      await fn(fakeDisplays(t));
    } finally {
      console.warn = warn;
      console.error = error;
      for (const undo of t.after.reverse()) await undo();
    }
  };
}

const asyncChecks = [];
function checkAsync(name, fn) {
  asyncChecks.push([name, fn]);
}

checkAsync(
  "busy displays do not consume retries, but a broken Xvfb stops after three attempts",
  withFakes(({ options, env, leftovers }) => {
    const { useVirtualDisplay } = require("./virtual-display.cjs");
    leftovers(5, process.pid);
    const attempts = [];
    const startServer = (_, n) => { attempts.push(n); return null; };
    assert.equal(useVirtualDisplay(env(), { ...options, last: 104, startServer }), null);
    assert.deepEqual(attempts, [6, 7, 8]);
  }),
);

checkAsync(
  "a display whose Xvfb was killed hard (socket and lock file with a dead PID) is reused",
  withFakes(({ options, started, env, leftovers }) => {
    for (let n = 5; n <= 7; n += 1) leftovers(n, DEAD_PID);
    const e = env({ DISPLAY: ":0" });
    const { useVirtualDisplay } = require("./virtual-display.cjs");
    assert.equal(useVirtualDisplay(e, options), ":5");
    assert.equal(e.DISPLAY, ":5");
    assert.deepEqual(started, [{ n: 5, socketLeft: false }], "the dead socket goes before Xvfb starts");
  }),
);

checkAsync(
  "a display with a live server is skipped, by its lock file's PID or by its listening socket",
  withFakes(async ({ options, started, env, leftovers, socketPath }) => {
    leftovers(5, process.pid);
    const server = require("node:net").createServer();
    await new Promise((resolve, reject) => server.once("error", reject).listen(socketPath(6), resolve));
    try {
      const e = env();
      assert.equal(require("./virtual-display.cjs").useVirtualDisplay(e, options), ":7");
      assert.deepEqual(
        started.map((s) => s.n),
        [7],
      );
      assert.ok(fs.existsSync(socketPath(5)), "a live server's socket is never removed");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }),
);

checkAsync(
  "a live server this run cannot see (another PID and network namespace) keeps its socket",
  withFakes(async ({ options, started, env, leftovers, socketPath }) => {
    leftovers(5, DEAD_PID);
    fs.rmSync(socketPath(5));
    const server = require("node:net").createServer();
    await new Promise((resolve, reject) => server.once("error", reject).listen(socketPath(5), resolve));
    try {
      const hidden = { ...options, listSockets: () => new Set() };
      assert.equal(require("./virtual-display.cjs").useVirtualDisplay(env(), hidden), ":6");
      assert.deepEqual(
        started.map((s) => s.n),
        [6],
      );
      assert.ok(fs.existsSync(socketPath(5)), "a socket that still answers is never removed");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }),
);

checkAsync(
  "a leftover socket goes only when its connection is refused: a check that cannot run keeps it",
  withFakes(async ({ options, started, env, leftovers, socketPath }) => {
    leftovers(5, DEAD_PID);
    fs.rmSync(socketPath(5));
    // A real socket nobody listens on any more: its server is killed hard.
    const child = require("node:child_process").spawn(
      process.execPath,
      ["-e", "require('node:net').createServer().listen(process.argv[1],()=>console.log('up'))", socketPath(5)],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    await new Promise((resolve, reject) => {
      child.stdout.once("data", resolve);
      child.once("error", reject);
    });
    child.kill("SIGKILL");
    await new Promise((resolve) => child.once("exit", resolve));
    assert.ok(fs.lstatSync(socketPath(5)).isSocket(), "the killed server left its socket");

    const { useVirtualDisplay } = require("./virtual-display.cjs");
    const hidden = { ...options, listSockets: () => new Set() };
    const first = env();
    const second = env();
    const node = process.execPath;
    // The check is a small Node process: here it cannot start at all.
    process.execPath = path.join(options.lockDir, "no-such-node");
    try {
      assert.equal(useVirtualDisplay(first, hidden), ":6");
      assert.ok(fs.existsSync(socketPath(5)), "an unanswered check never removes a socket");
    } finally {
      process.execPath = node;
    }
    assert.equal(useVirtualDisplay(second, hidden), ":5", "a refused connection frees the number");
    assert.deepEqual(
      started.map((s) => s.n),
      [6, 5],
    );
  }),
);

checkAsync(
  "with every display held by a live server, nothing that opens windows gets the desktop",
  withFakes(({ options, started, env, leftovers }) => {
    for (let n = 5; n <= 7; n += 1) leftovers(n, process.pid);
    const { keepTestAppOffDesktop, keepTestRunOffDesktop, useVirtualDisplay } = require("./virtual-display.cjs");
    const throwing = { ...options, throwInstead: true };
    assert.throws(() => keepTestAppOffDesktop(env({ DISPLAY: ":0" }), throwing), /Refusing to boot the app.*DISPLAY/);
    assert.throws(
      () => keepTestAppOffDesktop(env({ WAYLAND_DISPLAY: "wayland-1" }), throwing),
      /Refusing to boot the app.*WAYLAND_DISPLAY/,
    );

    // The unit runner goes on with no display at all, and its suites refuse
    // at once instead of looking for one again.
    const run = env({
      DISPLAY: ":0",
      WAYLAND_DISPLAY: "wayland-1",
      XDG_SESSION_TYPE: "wayland",
      ELECTRON_OZONE_PLATFORM_HINT: "wayland",
    });
    assert.equal(keepTestRunOffDesktop(run, options), null);
    assert.equal(run.DISPLAY, undefined);
    assert.equal(run.WAYLAND_DISPLAY, undefined);
    // A Wayland client falls back to the default wayland-0 socket from these.
    assert.equal(run.XDG_SESSION_TYPE, undefined);
    assert.equal(run.ELECTRON_OZONE_PLATFORM_HINT, undefined);
    const suite = { ...run };
    assert.throws(() => keepTestAppOffDesktop(suite, throwing), /Refusing to boot the app.*WAYLAND_DISPLAY/);
    assert.equal(useVirtualDisplay({ ...run }, options), null);
    assert.equal(suite.DISPLAY, undefined);
    assert.deepEqual(started, [], "no Xvfb is started on a live server's display");

    // The opt-outs still show the windows.
    for (const extra of [{ CI: "true" }, { CODARA_TEST_ALLOW_VISIBLE: "1" }, { SPARK_E2E_BACKGROUND: "0" }]) {
      const visible = env({ DISPLAY: ":0", ...extra });
      assert.equal(keepTestRunOffDesktop(visible, options), null);
      assert.equal(visible.DISPLAY, ":0", JSON.stringify(extra));
      assert.equal(keepTestAppOffDesktop(env({ DISPLAY: ":0", ...extra }), throwing), null);
    }
  }),
);

check("useVirtualDisplay points a child environment at the display and leaves opt-outs alone", () => {
  const { useVirtualDisplay } = require("./virtual-display.cjs");
  assert.equal(useVirtualDisplay({ SPARK_E2E_BACKGROUND: "0", PATH: "" }), null);
  if (process.platform !== "linux") return;
  const env = { PATH: "", CODARA_XVFB: "/nonexistent/Xvfb", WAYLAND_DISPLAY: "wayland-1" };
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.equal(useVirtualDisplay(env), null);
  } finally {
    console.warn = warn;
  }
  assert.equal(env.WAYLAND_DISPLAY, "wayland-1", "without Xvfb the desktop environment is untouched");
  const display = useVirtualDisplay({ ...process.env });
  if (!display) return;
  const child = { CODARA_E2E_DISPLAY: display, WAYLAND_DISPLAY: "wayland-1", DISPLAY: ":1", PATH: "" };
  assert.equal(useVirtualDisplay(child), display, "a child reuses its parent's display");
  assert.equal(child.DISPLAY, display);
  assert.equal(child.XDG_SESSION_TYPE, "x11");
  assert.equal(child.WAYLAND_DISPLAY, undefined);
});

check("every unit suite that boots Electron puts it on the private display first", () => {
  // A suite run on its own (`node scripts/test-x.cjs`) skips the runner, and
  // with it the runner's private display: it must ask for one itself.
  const launches = /\b(?:spawn|spawnSync|execFile|execFileSync)\(\s*(?:electron\b|require\("electron"\))|\b_electron\b/;
  const offenders = [];
  for (const name of fs.readdirSync(__dirname)) {
    if (!/^test-.*\.(cjs|mjs)$/.test(name)) continue;
    const text = fs.readFileSync(path.join(__dirname, name), "utf8");
    if (!launches.test(text)) continue;
    // Electron as plain Node opens no window.
    if (/ELECTRON_RUN_AS_NODE/.test(text) && !/BrowserWindow/.test(text)) continue;
    if (!/keepTestAppOffDesktop\(|useVirtualDisplay\(/.test(text)) offenders.push(name);
  }
  assert.deepEqual(offenders, [], "call keepTestAppOffDesktop() (scripts/virtual-display.cjs) before launching Electron");
});

check("a suite refuses to boot the app onto a real Linux desktop it cannot hide from", () => {
  if (process.platform !== "linux") return;
  const { keepTestAppOffDesktop } = require("./virtual-display.cjs");
  const noXvfb = { PATH: "", CODARA_XVFB: "/nonexistent/Xvfb" };
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.throws(
      () => keepTestAppOffDesktop({ ...noXvfb, WAYLAND_DISPLAY: "wayland-1" }, { throwInstead: true }),
      /Refusing to boot the app.*WAYLAND_DISPLAY/,
    );
    assert.throws(
      () => keepTestAppOffDesktop({ ...noXvfb, DISPLAY: ":0" }, { throwInstead: true }),
      /Refusing to boot the app.*DISPLAY/,
    );
    assert.throws(
      () => keepTestAppOffDesktop({ ...noXvfb, DISPLAY: ":0", CI: "false" }, { throwInstead: true }),
      /Refusing to boot the app/,
      "CI=false is not CI",
    );
    // No desktop at all, CI, or an explicit opt-in: it goes ahead.
    assert.equal(keepTestAppOffDesktop({ ...noXvfb }, { throwInstead: true }), null);
    assert.equal(keepTestAppOffDesktop({ ...noXvfb, DISPLAY: ":0", CI: "true" }, { throwInstead: true }), null);
    assert.equal(
      keepTestAppOffDesktop({ ...noXvfb, WAYLAND_DISPLAY: "wayland-1", CODARA_TEST_ALLOW_VISIBLE: "1" }, { throwInstead: true }),
      null,
    );
  } finally {
    console.warn = warn;
  }
});

check("playwright.config.ts defaults the suite to background mode", () => {
  const config = fs.readFileSync(path.join(ROOT, "playwright.config.ts"), "utf8");
  assert.match(config, /process\.env\.SPARK_E2E_BACKGROUND \?\?= "1"/);
});

(async () => {
  for (const [name, fn] of asyncChecks) {
    try {
      await fn();
      console.log(`ok   ${name}`);
    } catch (error) {
      failures += 1;
      console.log(`FAIL ${name}\n     ${error.message}`);
    }
  }
  if (failures > 0) {
    console.log(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log("\nall e2e desktop isolation checks passed");
})();
