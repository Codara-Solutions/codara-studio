#!/usr/bin/env node
"use strict";

// Other apps in the System activity popover (src/main/system-apps.ts and the
// sampler that uses it): their real names and helpers on macOS, Linux and
// Windows, which of them may be asked to quit, and the check main makes again
// when it is asked. Nothing here quits or signals anything.
//
//   node scripts/test-system-apps.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { buildSync } = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "codara-system-apps-"));
const out = path.join(TMP, "system-apps.cjs");
buildSync({
  stdin: {
    contents: 'export * from "./src/main/system-apps"; export { ProcessSampler } from "./src/main/system-metrics-processes";',
    resolveDir: ROOT,
    loader: "ts",
  },
  tsconfig: path.join(ROOT, "tsconfig.node.json"),
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  outfile: out,
  external: ["electron"],
  logLevel: "silent",
});
const apps = require(out);

const UID = process.getuid?.() ?? 501;
const SELF = 900;
const WEBKIT = "/System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices";
const web = (kind) => `${WEBKIT}/com.apple.WebKit.${kind}.xpc/Contents/MacOS/com.apple.WebKit.${kind}`;
const CHROME = "/Applications/Google Chrome.app";
const CHROME_HELPER = `${CHROME}/Contents/Frameworks/Google Chrome Framework.framework/Versions/1/Helpers/Google Chrome Helper (Renderer).app/Contents/MacOS/Google Chrome Helper (Renderer)`;

// `lsappinfo list` as macOS 26 prints it.
const entry = (index, { name, asn, id, bundle, pid, type = "Foreground", members, parent, at = "2026/12/28 09:00:00" }) =>
  [
    `${String(index).padStart(2)}) "${name}" ASN:0x0-0x${asn}: `,
    `    bundleID=${id ? `"${id}"` : "[ NULL ] "}`,
    `    bundle path=${bundle ? `"${bundle}"` : "[ NULL ] "}`,
    `    executable path="${bundle ?? id}"`,
    `    pid = ${pid} !cgsConnection type="${type}" flavor=3 Version="1" fileType="APPL" creator="????" Arch=ARM64 `,
    ...(members ? [`    coalition: 77  { ${members.join(" ")} }`] : []),
    ...(parent ? [`    parentASN="${parent[0]}" ASN:0x0-0x${parent[1]}: `] : []),
    `    checkin time = ${at} ( 3 hours, 11 minutes, 8.6 seconds ago )`,
  ].join("\n");
const LISTED = [
  { name: "loginwindow", asn: "1", id: "com.apple.loginwindow", bundle: "/System/Library/CoreServices/loginwindow.app", pid: 60, type: "UIElement" },
  { name: "Google Chrome", asn: "2", id: "com.google.Chrome", bundle: CHROME, pid: 812, members: [812, 813] },
  { name: "Safari", asn: "3", id: "com.apple.Safari", bundle: "/System/Volumes/Preboot/Cryptexes/App/System/Applications/Safari.app", pid: 700, members: [700, 701] },
  { name: "Safari Web Content", asn: "4", id: "com.apple.WebKit.WebContent", pid: 701, type: "UIElement" },
  { name: "\u200eBar", asn: "5", id: "com.bar", bundle: "/Applications/com.bar.app", pid: 710, type: "UIElement" },
  { name: "Bar Networking", asn: "6", id: "com.apple.WebKit.Networking", bundle: `${WEBKIT}/com.apple.WebKit.Networking.xpc`, pid: 711, type: "UIElement", parent: ["Bar", "5"] },
  { name: "Bar Web Content", asn: "7", id: "com.apple.WebKit.WebContent", pid: 712, type: "UIElement", parent: ["Bar Networking", "6"] },
  { name: "Term", asn: "8", id: "com.term", bundle: "/Applications/Term.app", pid: 850, members: [850, 899] },
  { name: "Codara Studio", asn: "9", id: "com.codara.app", bundle: "/Applications/Codara Studio.app", pid: SELF },
  { name: "Codara Studio", asn: "a", id: "com.codara.app", bundle: "/Users/x/Codara Studio.app", pid: 950 },
  { name: "Helper", asn: "b", id: "com.helper", bundle: "/Library/Application Support/Helper.app", pid: 960, type: "UIElement" },
  { name: "Agent", asn: "c", id: "com.agent", bundle: "/Users/x/Tools/Agent.app", pid: 961, type: "UIElement" },
  { name: "Rooted", asn: "d", id: "com.rooted", bundle: "/Applications/Rooted.app", pid: 970 },
  { name: "Twin", asn: "e", id: "com.twin", bundle: "/Applications/Twin.app", pid: 980 },
  { name: "Twin", asn: "f", id: "com.twin", bundle: "/Applications/Twin.app", pid: 981 },
];
const LSAPPINFO = LISTED.map((app, index) => entry(index + 1, app)).join("\n") + "\n";
const main = (bundle, name = path.basename(bundle, ".app")) => `${bundle}/Contents/MacOS/${name}`;
// pid, ppid, uid, path
const PROCESSES = [
  [1, 0, 0, "/sbin/launchd"],
  [60, 1, 0, main("/System/Library/CoreServices/loginwindow.app")],
  [812, 1, UID, main(CHROME)],
  [813, 812, UID, CHROME_HELPER],
  [700, 1, UID, main(LISTED[2].bundle)],
  [701, 1, UID, web("WebContent")],
  [710, 1, UID, main("/Applications/com.bar.app")],
  [711, 1, UID, web("Networking")],
  [712, 1, UID, web("WebContent")],
  [713, 1, UID, web("GPU")],
  [850, 1, UID, main("/Applications/Term.app")],
  [899, 850, UID, "/bin/zsh"],
  [SELF, 899, UID, main("/Applications/Codara Studio.app")],
  [950, 1, UID, main("/Users/x/Codara Studio.app")],
  [960, 1, UID, main(LISTED[10].bundle)],
  [961, 1, UID, main(LISTED[11].bundle)],
  [970, 1, 0, main("/Applications/Rooted.app")],
  [980, 1, UID, main("/Applications/Twin.app")],
  [981, 1, UID, main("/Applications/Twin.app")],
  [990, 1, UID, "/opt/homebrew/bin/node"],
].map(([pid, ppid, uid, startKey]) => ({ pid, ppid, uid, startKey }));

(async () => {
  const parsed = apps.parseLsappinfo(LSAPPINFO);
  assert.equal(parsed.length, LISTED.length);
  assert.deepEqual(parsed[1], {
    asn: "ASN:0x0-0x2",
    name: "Google Chrome",
    bundleId: "com.google.Chrome",
    bundlePath: CHROME,
    pid: 812,
    type: "Foreground",
    startedAt: "2026/12/28 09:00:00",
    parentAsn: null,
    members: [812, 813],
  });
  assert.deepEqual([parsed[3].bundlePath, parsed[4].name, parsed[6].parentAsn], [null, "Bar", "ASN:0x0-0x6"]);
  assert.equal(
    apps.parseLsappinfo(LSAPPINFO.replace("checkin time = 2026", "checkin time = 3 seconds ago, 2026"))[0].startedAt,
    "2026/12/28 09:00:00",
    "a launch of this minute is written differently, and is the same launch a minute later",
  );
  assert.deepEqual(apps.parseLsappinfo("nothing here"), []);
  assert.equal(apps.outermostBundle(CHROME_HELPER), CHROME);
  assert.equal(apps.outermostBundle("/usr/bin/ssh"), null);

  // ── Names, and what may be asked to quit ─────────────────────────────────

  let clock = 1_000_000;
  let reads = 0;
  const directory = new apps.MacAppDirectory({
    selfPid: SELF,
    uid: UID,
    now: () => clock,
    appFolders: ["/Applications"],
    read: async () => {
      reads += 1;
      return LSAPPINFO;
    },
  });
  await directory.update(PROCESSES);
  const identity = Object.fromEntries(PROCESSES.map((process) => [process.pid, directory.of(process)]));
  assert.deepEqual(
    Object.fromEntries(Object.entries(identity).map(([pid, found]) => [pid, found?.name ?? null])),
    {
      1: "macOS", 60: "macOS", 812: "Google Chrome", 813: "Google Chrome", 700: "Safari", 701: "Safari",
      710: "Bar", 711: "Bar", 712: "Bar", 713: "macOS", 850: "Term", 899: null, 900: "Codara Studio", 950: "Codara Studio",
      960: "Helper", 961: "Agent", 970: "Rooted", 980: "Twin", 981: "Twin", 990: null,
    },
    "helpers and web views count as their app, the system as macOS, and a file named after a bundle id takes the app's name",
  );
  assert.deepEqual(
    Object.entries(identity).filter(([, found]) => found?.quit).map(([pid]) => Number(pid)),
    [700, 710, 812, 980, 981],
    "never Codara, a second Codara, the terminal it runs in, the system's, root's or a background helper",
  );
  assert.deepEqual(identity[812].quit, { pid: 812, startedAt: "2026/12/28 09:00:00" });
  assert.equal(directory.serviceName(701, web("WebContent")), "Safari Web Content");
  assert.equal(directory.serviceName(713, web("GPU")), "GPU", "never the bundle id");
  assert.equal(directory.serviceName(812, main(CHROME)), null);

  // The listing is read again only for something new.
  clock += 60_000;
  await directory.update(PROCESSES);
  assert.equal(reads, 1, "nothing new, nothing read");
  await directory.update([...PROCESSES, { pid: 990, ppid: 1, uid: UID, startKey: main("/Applications/New.app") }]);
  assert.equal(reads, 2);
  await directory.update([...PROCESSES, { pid: 991, ppid: 1, uid: UID, startKey: main("/Applications/Newer.app") }]);
  assert.equal(reads, 2, "at most every few seconds");

  // ── The sampler on a Mac listing ─────────────────────────────────────────

  const sampler = new apps.ProcessSampler({
    platform: "darwin",
    appPid: SELF,
    logicalCores: () => 8,
    now: () => clock,
    listMacApps: async () => LSAPPINFO,
    listProcesses: async () =>
      PROCESSES.map((process) => ({
        ...process,
        sid: null,
        name: path.basename(process.startKey),
        cpuSeconds: null,
        cpuCorePercent: process.pid === 813 ? 50 : 1,
        memoryBytes: process.pid * 1024 ** 2,
      })),
  });
  const { groups } = await sampler.sample([]);
  const outside = groups.find((group) => group.owner === "outside");
  const byName = Object.fromEntries(outside.apps.map((app) => [app.name, app]));
  assert.deepEqual([byName["Google Chrome"].processCount, byName["Google Chrome"].memoryBytes], [2, (812 + 813) * 1024 ** 2]);
  assert.deepEqual(byName["Google Chrome"].processes.map((process) => process.pid), [813, 812]);
  assert.deepEqual(byName["Google Chrome"].quit, identity[812].quit);
  assert.equal(byName.Twin.quit, null, "two running copies: which one is not Studio's to pick");
  assert.equal(byName.macOS.quit, null);
  assert.ok(!Object.keys(byName).some((name) => name.startsWith("com.")), "no bundle ids");

  // ── Main checks again ────────────────────────────────────────────────────

  const request = { pid: 812, startedAt: "2026/12/28 09:00:00", name: "Google Chrome" };
  const now = { apps: parsed, processes: PROCESSES, selfPid: SELF, uid: UID, appFolders: ["/Applications"] };
  const judge = (change = {}, state = {}) => {
    const verdict = apps.judgeQuit({ ...request, ...change }, { ...now, ...state });
    return verdict.ok ? verdict.app.pid : verdict.reason;
  };
  const patched = (pid, fields) => PROCESSES.map((process) => (process.pid === pid ? { ...process, ...fields } : process));
  assert.equal(judge(), 812);
  assert.equal(judge({ startedAt: "2026/12/28 08:00:00" }), "gone", "another launch under the same pid");
  assert.equal(judge({ name: "Safari" }), "gone", "not the app the person was asked about");
  assert.equal(judge({ pid: 4242 }), "gone");
  assert.equal(judge({}, { processes: PROCESSES.filter((process) => process.pid !== 812) }), "gone");
  assert.equal(judge({}, { processes: patched(812, { startKey: "/bin/sleep" }) }), "gone", "the pid runs something else now");
  assert.equal(judge({}, { processes: patched(812, { uid: 0 }) }), "refused", "another user's");
  assert.equal(judge({}, { processes: patched(899, { ppid: 812 }) }), "refused", "Codara's own ancestor");
  assert.equal(judge({ pid: 850, name: "Term" }), "refused");
  assert.equal(judge({ pid: SELF, name: "Codara Studio" }), "refused");
  assert.equal(judge({ pid: 950, name: "Codara Studio" }), "refused");
  assert.equal(judge({ pid: 60, name: "loginwindow" }), "refused");
  assert.equal(judge({ pid: 970, name: "Rooted" }), "refused");
  assert.equal(judge({}, { apps: parsed.filter((app) => app.pid !== SELF) }), "refused", "Codara not found in the list: nothing is proven");

  assert.deepEqual(apps.validQuitRequest({ ...request, extra: 1 }), request);
  for (const bad of [null, 5, {}, { ...request, pid: 1 }, { ...request, pid: -812 }, { ...request, pid: "812" }, { ...request, startedAt: "" }, { ...request, name: "" }]) {
    assert.equal(apps.validQuitRequest(bad), null);
  }
  assert.deepEqual(await apps.quitApp({ pid: 0 }), { ok: false, reason: "refused" });
  assert.deepEqual(apps.parseMacOwners("  812     1   502 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome\n junk\n"), [
    { pid: 812, ppid: 1, uid: 502, startKey: main(CHROME) },
  ]);

  // Only the window's own gated channel reaches it.
  const source = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");
  assert.match(source("src/main/ipc.ts"), /\n  handle\("system:quitApp"/, "the trusted-window gate");
  const reaching = [];
  const walk = (dir) => {
    for (const item of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const file = path.join(dir, item.name);
      if (item.isDirectory()) walk(file);
      else if (/\.(?:[cm]?[jt]sx?|py)$/.test(item.name) && /quitApp\b/.test(source(file))) reaching.push(file.split(path.sep).join("/"));
    }
  };
  for (const dir of ["src", "resources", "cli"]) walk(dir);
  assert.deepEqual(reaching.sort(), [
    "src/main/ipc.ts",
    "src/main/system-apps.ts",
    "src/preload/index.ts",
    "src/renderer/src/components/system-activity/runAction.ts",
  ]);
  assert.ok(!/SIGKILL|SIGTERM|process\.kill|forceTerminate/.test(source("src/main/system-apps.ts")), "it only ever asks");

  // ── Linux and Windows names ──────────────────────────────────────────────

  const entryText = (exec, name, more = "") => `[Desktop Entry]\nType=Application\nName=${name}\nName[es]=Otro\nExec=${exec}\n${more}\n[Desktop Action new]\nName=New Window\nExec=other\n`;
  assert.deepEqual(apps.parseDesktopEntry(entryText("env FOO=1 /usr/bin/thing %U", "Thing")), { name: "Thing", command: "/usr/bin/thing" });
  assert.deepEqual(apps.parseDesktopEntry(entryText('"/opt/My App/app" --x', "My App")), { name: "My App", command: "/opt/My App/app" });
  assert.equal(apps.parseDesktopEntry(entryText("/usr/bin/python3 /x.py", "Script")), null, "a launcher is not the app");
  assert.equal(apps.parseDesktopEntry(entryText("thing", "Thing", "NoDisplay=true")), null);
  assert.equal(apps.parseDesktopEntry(""), null);
  const opt = path.join(fs.realpathSync(TMP), "opt", "chrome");
  const bin = path.join(TMP, "bin");
  const desktop = path.join(TMP, "applications");
  for (const dir of [opt, bin, desktop]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(opt, "google-chrome"), "");
  fs.symlinkSync(path.join(opt, "google-chrome"), path.join(bin, "google-chrome-stable"));
  fs.writeFileSync(path.join(desktop, "chrome.desktop"), entryText(`${path.join(bin, "google-chrome-stable")} %U`, "Google Chrome"));
  fs.writeFileSync(path.join(desktop, "code.desktop"), entryText("/usr/bin/code-example-app", "Visual Studio Code"));
  const names = await apps.readDesktopNames([desktop, path.join(TMP, "missing")]);
  assert.equal(apps.desktopNameOf(names, path.join(opt, "chrome"), "chrome"), "Google Chrome", "found by the folder its launcher links into");
  assert.equal(apps.desktopNameOf(names, "/usr/share/code/code-example-app", "code"), "Visual Studio Code");
  assert.equal(apps.desktopNameOf(names, "/usr/bin/zsh", "zsh"), null);
  assert.ok(![...names.keys()].includes("/usr/bin"), "a shared folder names nothing");
  assert.deepEqual([apps.windowsAppName("chrome"), apps.windowsAppName("Code"), apps.windowsAppName("svchost")], ["Google Chrome", "Visual Studio Code", null]);

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log("PASS system apps: real names with their helpers, what may be asked to quit, main's second check, and the one channel that reaches it");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
