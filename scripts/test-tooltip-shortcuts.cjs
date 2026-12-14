// The shared tooltip (src/renderer/src/components/tooltip/): the keys it
// shows come from the shortcuts registry by command id, with the user's
// rebinding and each platform's labels, and its timing waits for the first
// tooltip, shows the next ones at once and waits again after a pause.
//
//   node scripts/test-tooltip-shortcuts.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const esbuild = require("esbuild");
const { installFakeClock } = require("./fake-clock.cjs");

const ROOT = path.resolve(__dirname, "..");

async function load(platform) {
  const out = await esbuild.build({
    stdin: {
      contents: [
        'export * from "./src/renderer/src/shortcuts/bindings";',
        'export * from "./src/renderer/src/shortcuts/chord";',
        'export * from "./src/renderer/src/components/tooltip/tooltip-timing";',
      ].join("\n"),
      resolveDir: ROOT,
      loader: "ts",
    },
    tsconfig: path.join(ROOT, "tsconfig.web.json"),
    bundle: true,
    format: "cjs",
    platform: "node",
    write: false,
    logLevel: "silent",
    banner: { js: `var navigator = { platform: ${JSON.stringify(platform)} };` },
  });
  const mod = { exports: {} };
  // eslint-disable-next-line no-new-func
  new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}

let passed = 0;
async function check(name, fn) {
  await fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

async function main() {
  const linux = await load("Linux x86_64");
  const windows = await load("Win32");
  const mac = await load("MacIntel");

  await check("Resume a session reads Ctrl Shift H on Linux and Windows", () => {
    for (const kb of [linux, windows]) {
      const table = kb.buildBindingTable({});
      assert.deepEqual(kb.commandKeys(table, "sessions.openPicker"), ["Ctrl", "Shift", "H"]);
      assert.equal(kb.commandAriaKeys(table, "sessions.openPicker"), "Control+Shift+H");
    }
  });

  await check("on macOS it reads the Mac symbols", () => {
    const table = mac.buildBindingTable({});
    assert.deepEqual(mac.commandKeys(table, "sessions.openPicker"), ["⇧", "⌘", "H"]);
    assert.equal(mac.commandAriaKeys(table, "sessions.openPicker"), "Shift+Meta+H");
  });

  await check("the platform argument renders either set in one process", () => {
    const table = linux.buildBindingTable({ "tab.close": "ctrl+alt+Enter" });
    assert.deepEqual(linux.commandKeys(table, "tab.close", true), ["⌃", "⌥", "↵"]);
    assert.deepEqual(linux.commandKeys(table, "tab.close", false), ["Ctrl", "Alt", "Enter"]);
  });

  await check("the numbered tab hint follows the platform and yields to a rebound digit", () => {
    for (const kb of [linux, windows, mac]) {
      const table = kb.buildBindingTable({});
      assert.equal(kb.chordToAria(kb.tabPositionChord(table, 9)), kb === mac ? "Meta+9" : "Control+9");
      assert.equal(kb.tabPositionChord(table, 10), undefined);
      assert.equal(kb.tabPositionChord(table, 0), undefined);
    }
    const custom = linux.buildBindingTable({ "tab.close": "ctrl+2" });
    assert.equal(linux.tabPositionChord(custom, 2), undefined);
    assert.deepEqual(linux.chordToDisplay(linux.tabPositionChord(custom, 3)), ["Ctrl", "3"]);
  });

  await check("a rebinding replaces the default keys", () => {
    const table = linux.buildBindingTable({ "sessions.openPicker": "ctrl+alt+r" });
    assert.deepEqual(linux.commandKeys(table, "sessions.openPicker"), ["Ctrl", "Alt", "R"]);
    assert.equal(linux.commandAriaKeys(table, "sessions.openPicker"), "Control+Alt+R");
  });

  await check("an unbound command shows no keys and no aria-keyshortcuts", () => {
    const table = linux.buildBindingTable({ "sessions.openPicker": null });
    assert.deepEqual(linux.commandKeys(table, "sessions.openPicker"), []);
    assert.equal(linux.commandAriaKeys(table, "sessions.openPicker"), undefined);
  });

  await check("components name a command id, never key text", () => {
    const files = [
      "src/renderer/src/components/agent-board/AgentsRailSwitch.tsx",
      "src/renderer/src/components/WindowChrome.tsx",
      "src/renderer/src/tabs/TabBar.tsx",
    ];
    for (const file of files) {
      const source = fs.readFileSync(path.join(ROOT, file), "utf8");
      for (const call of source.match(/useTip\([^)]*\)/g) ?? []) {
        assert.doesNotMatch(call, /Ctrl|Shift|⌘|⇧|Alt\b/, `${file}: ${call}`);
      }
      assert.doesNotMatch(source, /data-tip-keys=/, `${file} writes key text itself`);
    }
    const rail = fs.readFileSync(path.join(ROOT, files[0]), "utf8");
    assert.match(rail, /useTip\("Resume a session", "sessions\.openPicker"\)/);
  });

  // Timing runs on the shared fake clock from here on.
  const clock = installFakeClock();
  const events = [];
  const timer = linux.createTipTimer((shown) => events.push([Date.now(), shown]));
  const start = Date.now();
  const at = (ms) => ms - start;
  const log = () => events.map(([t, shown]) => [at(t), shown]);

  await check("the first tooltip waits 500 ms", async () => {
    assert.equal(linux.TIP_DELAY_MS, 500);
    timer.enter("history");
    await clock.advance(499);
    assert.equal(timer.shown(), null);
    await clock.advance(1);
    assert.equal(timer.shown(), "history");
    assert.deepEqual(log(), [[500, "history"]]);
  });

  await check("the neighbour shows at once while one is up", async () => {
    timer.leave("history");
    timer.enter("new");
    assert.equal(timer.shown(), "new");
  });

  await check("a short gap between controls keeps it instant", async () => {
    timer.leave("new");
    await clock.advance(linux.TIP_SKIP_MS - 1);
    timer.enter("settings");
    assert.equal(timer.shown(), "settings");
  });

  await check("after a pause without a tooltip the wait applies again", async () => {
    timer.leave("settings");
    await clock.advance(linux.TIP_SKIP_MS);
    timer.enter("history");
    assert.equal(timer.shown(), null);
    await clock.advance(500);
    assert.equal(timer.shown(), "history");
  });

  await check("leaving before the wait ends shows nothing", async () => {
    timer.dismiss();
    await clock.advance(1000);
    timer.enter("new");
    await clock.advance(200);
    timer.leave("new");
    await clock.advance(1000);
    assert.equal(timer.shown(), null);
  });

  await check("a press dismisses it and drops a pending show", async () => {
    timer.enter("new");
    await clock.advance(500);
    assert.equal(timer.shown(), "new");
    timer.dismiss();
    assert.equal(timer.shown(), null);
    await clock.advance(1000);
    timer.enter("history");
    timer.dismiss();
    await clock.advance(1000);
    assert.equal(timer.shown(), null);
  });

  await check("a stale leave from a control already left changes nothing", async () => {
    timer.enter("history");
    await clock.advance(500);
    timer.leave("new");
    assert.equal(timer.shown(), "history");
  });

  clock.uninstall();
  console.log(`tooltip shortcuts: ${passed} checks passed`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
