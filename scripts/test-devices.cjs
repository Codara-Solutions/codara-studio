// iPhone simulators and Android emulators (src/main/devices/): who keeps a
// device open and who shuts it down, the scrcpy and serve-sim wire formats,
// the adb and SSH sides against fakes, and codara_device's handler.

const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { Duplex, PassThrough } = require("node:stream");
const esbuild = require("esbuild");
const { WebSocketServer } = require("ws");
const { waitUntil } = require("./wait-until.cjs");

const ROOT = path.resolve(__dirname, "..");
const out = fs.mkdtempSync(path.join(os.tmpdir(), "codara-devices-"));

function load(name, source, stubs = {}) {
  const outfile = path.join(out, `${name}.cjs`);
  esbuild.buildSync({
    stdin: { contents: source, resolveDir: ROOT, loader: "ts" },
    bundle: true, platform: "node", format: "cjs", outfile,
    alias: { "@shared": path.join(ROOT, "src/shared"), ...Object.fromEntries(Object.entries(stubs).map(([from, code], index) => {
      const file = path.join(out, `${name}-stub-${index}.cjs`);
      fs.writeFileSync(file, code);
      return [from, file];
    })) },
    external: ["ssh2", "ssh2/*", "*.node"],
    logLevel: "error",
  });
  return require(outfile);
}

const electron = `module.exports = { nativeImage: { createFromBuffer: () => ({
  getSize: () => ({ width: 1206, height: 2622 }), resize: ({ height }) => ({ toJPEG: () => Buffer.from("small " + height) }) }) } };`;
const { service, scrcpy, android, ios, HELPER_SCRIPT, tool } = load("devices", `
  export * as service from "./src/main/devices/service";
  export * as scrcpy from "./src/main/devices/scrcpy";
  export * as android from "./src/main/devices/android";
  export * as ios from "./src/main/devices/ios";
  export { HELPER_SCRIPT } from "./src/main/devices/ios-helper";
  export * as tool from "./src/main/preview-tools/devices";
`, { electron });

function fakeBackend(platform, startedHere = true) {
  const log = [];
  const gone = [];
  let release = null;
  return {
    log, gone, platform,
    hold() { const wait = new Promise((resolve) => { release = resolve; }); this.wait = wait; return () => release(); },
    list: async () => ({ devices: [] }),
    async open(id) {
      log.push(`open ${id}`);
      await this.wait;
      const say = (name) => async (...args) => void log.push([name, ...args.map((arg) => (typeof arg === "object" ? `${arg.x.toFixed(2)},${arg.y.toFixed(2)}` : arg))].join(" "));
      return {
        device: { id, name: "Fake", platform, machine: null, running: true }, startedHere,
        touch: say("touch"), type: say("type"), enter: say("enter"), home: say("home"), rotate: say("rotate"),
        async screenshot() { log.push("screenshot"); return { data: Buffer.from("png"), mimeType: "image/png" }; },
        async elements() { await new Promise(setImmediate); log.push("elements"); return [{ role: "button", label: "OK", value: "on", x: 0.5, y: 0.25 }]; },
        onGone: (listener) => gone.push(listener),
        close: say("close"),
      };
    },
  };
}

function fakeSdk(name, emulator, adb) {
  const sdk = path.join(out, name);
  for (const [file, body] of [["emulator/emulator", emulator], ["platform-tools/adb", adb]]) {
    fs.mkdirSync(path.dirname(path.join(sdk, file)), { recursive: true });
    fs.writeFileSync(path.join(sdk, file), `#!/bin/sh\nSDK="${sdk}"\n${body}\n`, { mode: 0o755 });
  }
  return sdk;
}

/** With this SDK, a fresh home and no network. */
async function withSdk(sdk, act) {
  const before = { ANDROID_HOME: process.env.ANDROID_HOME, CODARA_HOME_DIR: process.env.CODARA_HOME_DIR };
  const { fetch } = globalThis;
  Object.assign(process.env, { ANDROID_HOME: sdk, CODARA_HOME_DIR: path.join(out, "home") });
  globalThis.fetch = async () => { throw new Error("offline"); };
  try {
    await act();
  } finally {
    globalThis.fetch = fetch;
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const tests = {
  async "a device is let go with its last owner, and an owner counts as gone after two misses"() {
    const backend = fakeBackend("android");
    const devices = new service.DeviceService([backend]);
    const chat = { key: "pane:a", up: true, alive() { return this.up; } };
    const other = { key: "pane:b", alive: () => true };
    const first = await devices.open("android:x", chat);
    assert.equal(await devices.open("android:x", other), first, "one device, shared");
    chat.up = false;
    await devices.dropGoneOwners();
    await devices.session("android:x", "pane:a");
    chat.up = true;
    await devices.dropGoneOwners();
    chat.up = false;
    await devices.dropGoneOwners();
    await devices.session("android:x", "pane:a");
    await devices.dropGoneOwners();
    await assert.rejects(devices.session("android:x", "pane:a"), /Open "android:x" first/);
    assert.deepEqual(backend.log, ["open android:x"], "still in use by the other chat");
    await devices.close("android:x", "pane:b");
    assert.deepEqual(backend.log, ["open android:x", "close"]);
  },

  async "overlapping checks count as one miss, and a slow close does not hold up the others"() {
    const backend = fakeBackend("android");
    const devices = new service.DeviceService([backend]);
    const answers = [];
    const gone = { key: "pane:gone", alive: () => false };
    const moving = { key: "pane:moving", alive: () => new Promise((resolve) => answers.push(resolve)) };
    (await devices.open("android:slow", gone)).close = () => new Promise(() => {});
    await devices.open("android:x", moving);
    const passes = [devices.dropGoneOwners(), devices.dropGoneOwners()];
    await waitUntil(() => answers.length);
    await new Promise(setImmediate);
    for (const answer of answers) answer(false);
    await Promise.all(passes);
    await devices.session("android:x", "pane:moving");
    answers.length = 0;
    void devices.dropGoneOwners();
    await waitUntil(() => answers.length, "the check after a slow close");
    await assert.rejects(devices.session("android:slow", "pane:gone"), /first/);
    answers[0](true);
  },

  async "quitting closes a device that is still booting, and opens no more"() {
    const backend = fakeBackend("ios");
    const booted = backend.hold();
    const devices = new service.DeviceService([backend]);
    const opening = devices.open("ios:m:1", { key: "pane:a", alive: () => true });
    await waitUntil(() => backend.log.length === 1);
    const closing = devices.closeAll();
    booted();
    await Promise.all([opening, closing]);
    assert.deepEqual(backend.log, ["open ios:m:1", "close"]);
    await assert.rejects(devices.open("ios:m:1", { key: "pane:a", alive: () => true }), /closing/);
  },

  async "a device that went away by itself is opened again only once the old one is closed"() {
    const backend = fakeBackend("android");
    const devices = new service.DeviceService([backend]);
    const owner = { key: "pane:a", alive: () => true };
    const first = await devices.open("android:x", owner);
    let closed;
    first.close = () => new Promise((resolve) => { closed = () => { backend.log.push("close"); resolve(); }; });
    backend.gone[0]();
    await assert.rejects(devices.session("android:x", "pane:a"), /first/);
    const again = devices.open("android:x", owner);
    await waitUntil(() => closed);
    closed();
    await again;
    assert.deepEqual(backend.log, ["open android:x", "close", "open android:x"]);
    await devices.closeAll();
  },

  async "a swipe sends its touches on time without waiting for a slow link"() {
    const sent = [];
    const answers = [];
    const swiping = service.swipe({ touch: (phase) => { sent.push(phase); return new Promise((resolve) => answers.push(resolve)); } }, { x: 0, y: 0 }, { x: 1, y: 1 });
    await waitUntil(() => sent.at(-1) === "up");
    assert.equal(sent[0], "down");
    for (const answer of answers) answer();
    await swiping;
  },

  "scrcpy: touches and pastes as the server reads them"() {
    const touch = scrcpy.touchMessage("down", 0.5, 1, 720, 1616);
    assert.equal(touch.length, 32);
    assert.deepEqual([touch[0], touch[1], touch.readInt32BE(10), touch.readInt32BE(14), touch.readUInt16BE(18), touch.readUInt16BE(20), touch.readUInt16BE(22)], [2, 0, 360, 1615, 720, 1616, 0xffff]);
    assert.deepEqual([...scrcpy.keysMessage("a b")], [1, 0, 0, 0, 3, 97, 32, 98]);
    assert.equal(scrcpy.keysMessage("ñ"), null, "the key map has no such key");
    const paste = scrcpy.pasteMessage("ñ");
    assert.deepEqual([...paste], [9, 0, 0, 0, 0, 0, 0, 0, 1, 1, 0, 0, 0, 2, 0xc3, 0xb1]);
  },

  "iPhone: typed letters are keys, and what depends on the keyboard is pasted"() {
    assert.deepEqual(ios.typedKeys("Az 10"), [[4, true], [29, false], [0x2c, false], [0x1e, false], [0x27, false]].map(([usage, shift]) => ({ usage, shift })));
    assert.equal(ios.typedKeys("é"), null);
    assert.equal(ios.typedKeys("a@b"), null);
    assert.deepEqual(ios.typedKeys("@.\"~", true), [[0x1f, true], [0x37, false], [0x34, true], [0x35, true]].map(([usage, shift]) => ({ usage, shift })), "on the US keyboard symbols are keys too");
    assert.equal(ios.typedKeys("é", true), null);
  },

  "scrcpy: a stream cut anywhere gives whole frames, key frames with their parameters"() {
    const packet = (flag, body) => { const head = Buffer.alloc(12); head[0] = flag; head.writeUInt32BE(body.length, 8); return Buffer.concat([head, Buffer.from(body)]); };
    const session = Buffer.alloc(12);
    session[0] = 0x80;
    session.writeUInt32BE(1616, 8);
    const stream = Buffer.concat([Buffer.from("h264"), session, packet(0x40, "PARAMS"), packet(0x20, "KEY"), packet(0, "NEXT")]);
    for (const size of [1, 7, stream.length]) {
      const frames = [];
      const read = scrcpy.videoReader((frame) => frames.push([Buffer.from(frame.data).toString(), frame.key]));
      for (let at = 0; at < stream.length; at += size) read(stream.subarray(at, at + size));
      assert.deepEqual(frames, [["PARAMSKEY", true], ["NEXT", false]]);
    }
  },

  "serve-sim: its stream becomes Annex B, without the JPEG it opens with"() {
    const unit = (body) => Buffer.concat([Buffer.from([0, 0, 0, body.length]), Buffer.from(body)]);
    const envelope = (tag, body) => unit(Buffer.concat([Buffer.from([tag]), body]));
    const avcc = Buffer.from([1, 0, 0, 0, 0xff, 0xe1, 0, 2, 7, 8, 1, 0, 1, 9]);
    const frames = [];
    ios.avccReader((frame) => frames.push([[...frame.data], frame.key]))(
      Buffer.concat([envelope(4, Buffer.from("jpeg")), envelope(1, avcc), envelope(2, Buffer.concat([unit([1]), unit([2])])), envelope(3, unit([3]))]));
    assert.deepEqual(frames, [[[0, 0, 0, 1, 7, 8, 0, 0, 0, 1, 9, 0, 0, 0, 1, 1, 0, 0, 0, 1, 2], true], [[0, 0, 0, 1, 3], false]]);
  },

  "elements are placed on the picture as it is sent"() {
    const xml = `<hierarchy rotation="0"><node text="" content-desc="" class="android.view.View" bounds="[0,0][100,200]"/><node text="A &amp; B" class="android.widget.Button" content-desc="" bounds="[0,100][100,200]"/><node text="hi" hint="Name" class="android.widget.EditText" content-desc="" bounds="[0,0][50,100]"/></hierarchy>`;
    assert.deepEqual(android.readElements(xml, 100, 200), [{ role: "Button", label: "A & B", x: 0.5, y: 0.75 }, { role: "EditText", label: "Name", value: "hi", x: 0.25, y: 0.25 }]);
    const node = { role: "button", label: "OK", center: { x: 20, y: 25 } };
    assert.deepEqual(ios.readSnapshot({ screen: { width: 100, height: 200 }, nodes: [node] }), [{ role: "button", label: "OK", x: 0.2, y: 0.125 }]);
    assert.deepEqual(ios.readSnapshot({ screen: { width: 200, height: 100 }, nodes: [node] }), [{ role: "button", label: "OK", x: 0.25, y: 0.9 }], "a landscape app lies on its side in an upright picture");
  },

  async "a device's service is reached through the adb server"() {
    const asked = [];
    const server = net.createServer((socket) => socket.on("data", (data) => {
      asked.push(data.toString());
      socket.write(data.toString().endsWith("missing") ? "FAIL" : asked.length % 2 ? "OKAY" : "OKAYhello");
    })).listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const { port } = server.address();
    const socket = await android.adbSocket("emulator-5554", "localabstract:scrcpy_1", { port });
    let text = "";
    socket.on("data", (chunk) => { text += chunk; });
    await waitUntil(() => text === "hello");
    assert.deepEqual(asked, ["001chost:transport:emulator-5554", "0016localabstract:scrcpy_1"]);
    socket.destroy();
    await assert.rejects(android.adbSocket("emulator-5554", "localabstract:missing", { port }), /refused/);
    server.close();
    const silent = net.createServer((socket) => socket.once("data", () => socket.write("OKAY"))).listen(0, "127.0.0.1");
    await new Promise((resolve) => silent.once("listening", resolve));
    const held = new Promise((resolve) => silent.once("connection", (socket) => socket.once("close", resolve)));
    await assert.rejects(android.adbSocket("emulator-5554", "localabstract:scrcpy_1", { port: silent.address().port, timeout: 50 }), /does not answer/);
    await held;
    silent.close();
  },

  "the adb server starts without the files Codara has open"() {
    if (process.platform === "win32") return;
    const run = (...command) => spawnSync("/bin/bash", ["-c", ...command], { stdio: ["ignore", "pipe", "pipe", "pipe"] }).stdout.toString().trim();
    const probe = "{ true >&3; } 2>/dev/null && echo open || echo closed";
    assert.equal(run(probe), "open");
    assert.equal(run(android.WITHOUT_OPEN_FILES, "bash", "/bin/bash", "-c", probe), "closed");
  },

  async "two emulators opened together get a port each, and another program's emulator is not taken for ours"() {
    if (process.platform === "win32") return;
    const sdk = fakeSdk("two", `[ "$1" = -list-avds ] && { echo one; echo two; echo three; exit; }
echo "$2" > "$SDK/$4"; mv "$SDK/$4" "$SDK/emulator-$4"; exec sleep 60`, `case "$*" in *boot_completed*) [ -f "$SDK/$2" ] || exit 1; echo 1; sed s/three/stranger/ "$SDK/$2";; esac`);
    await withSdk(sdk, async () => {
      const backend = android.androidBackend();
      const opened = await Promise.allSettled(["one", "two"].map((name) => backend.open(`android:${name}`)));
      for (const { reason } of opened) assert.match(reason.message, /offline/, "both booted, up to the download");
      const ports = fs.readdirSync(sdk).filter((file) => file.startsWith("emulator-"));
      assert.deepEqual(ports.map((file) => fs.readFileSync(path.join(sdk, file), "utf8").trim()).sort(), ["one", "two"]);
      await assert.rejects(backend.open("android:three"), /is another emulator/);
    });
  },

  async "an emulator without a graphics card draws in software, and one that cannot be used is stopped"() {
    if (process.platform === "win32") return;
    const sdk = fakeSdk("plain", `[ "$1" = -list-avds ] && { echo phone; exit; }
echo "$$ $*" >> "$SDK/started"
case "$*" in *swiftshader*) touch "$SDK/up";; *) echo "Could not start renderer";; esac
exec sleep 60`, `case "$*" in *boot_completed*) [ -f "$SDK/up" ] && printf '1\\nphone\\n';; esac`);
    await withSdk(sdk, () => assert.rejects(android.androidBackend().open("android:phone"), /offline/));
    const started = fs.readFileSync(path.join(sdk, "started"), "utf8").trim().split("\n");
    assert.deepEqual(started.map((line) => [line.includes("-no-window"), line.includes("swiftshader")]), [[true, false], [true, true]]);
    for (const line of started) assert.throws(() => process.kill(Number(line.split(" ")[0]), 0), /ESRCH/, "the emulator is stopped");
  },

  async "an iPhone is driven over SSH with a token, and its helper ends with the session"() {
    const udid = "E9ADFC55-0000-0000-0000-000000000000";
    const commands = [];
    let config = null;
    let inputEnded = false;
    const got = [];
    const allowed = (request) => request.headers.authorization === `Bearer ${config?.token}`;
    const server = http.createServer((request, response) => {
      if (!allowed(request)) return response.writeHead(401).end();
      response.end(request.url.endsWith("/screenshot") ? "jpeg" : JSON.stringify({ screen: { width: 1, height: 2 }, nodes: [] }));
    });
    const sockets = new WebSocketServer({ noServer: true });
    server.on("upgrade", (request, socket, head) => allowed(request) && sockets.handleUpgrade(request, socket, head, (ws) => ws.on("message", (data) => {
      const body = JSON.parse(data.subarray(1));
      got.push([data[0], body.type ?? body.button ?? body.orientation, body.usage].filter((part) => part !== undefined).join(" "));
      if (body.ack) ws.send(Buffer.concat([Buffer.from([0x84]), Buffer.from(JSON.stringify({ ack: body.ack, ok: true }))]));
    })));
    server.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const { port } = server.address();
    const mac = {
      async exec(command, options) {
        commands.push(command);
        if (command.includes("simctl list")) return { code: 0, stderr: "", stdout: JSON.stringify({ devices: {
          "com.apple.CoreSimulator.SimRuntime.iOS-26-5": [{ udid, name: "iPhone 17", state: "Shutdown" }],
          "com.apple.CoreSimulator.SimRuntime.watchOS-26-5": [{ udid, name: "Watch", state: "Shutdown" }] } }) };
        if (command.includes("pbcopy")) got.push(`copy ${options.stdin}`);
        return { code: 0, stderr: "", stdout: "/node\n/sim\n" };
      },
      ensure: async () => ({ exec(command, done) {
        commands.push(command);
        const channel = new Duplex({ read() {}, write(chunk, encoding, next) { next(); } });
        channel.stderr = new PassThrough();
        channel.write = (line) => { config = JSON.parse(line); channel.push(`${JSON.stringify({ port, booted: true })}\n`); return true; };
        channel.end = () => { inputEnded = true; channel.destroy(); };
        done(undefined, channel);
      } }),
      forwardOut: async (host, to) => { assert.equal(host, "127.0.0.1"); return net.connect(to, host); },
    };
    const backend = ios.iosBackend({ ids: async () => ["mac", "away"], connected: (id) => id === "mac", get: async () => mac });
    const listed = await backend.list();
    assert.deepEqual(listed.devices, [{ id: `ios:mac:${udid}`, name: "iPhone 17 (iOS 26.5)", platform: "ios", machine: "mac", running: false }]);
    assert.match(listed.notes[0], /away/);
    await assert.rejects(backend.open(`ios:mac:${udid};reboot`), /No device/);
    const session = await backend.open(`ios:mac:${udid}`);
    assert.equal(session.startedHere, true);
    assert.ok(config.token.length >= 32 && !commands.some((command) => command.includes(config.token)), "the token stays off the command line");
    await service.tap(session, { x: 0.5, y: 0.5 });
    await session.type("ñ");
    await session.rotate();
    await session.home();
    assert.deepEqual(got, ["3 begin", "3 end", "copy ñ", "6 down 227", "6 down 25", "6 up 25", "6 up 227", "7 landscape_left", "4 home"]);
    assert.equal(Buffer.from((await session.screenshot()).data).toString(), "jpeg");
    await session.close();
    assert.equal(inputEnded, true, "the helper shuts down what it booted once its input ends");
    server.closeAllConnections();
    server.close();
    sockets.close();
  },

  async "a tunnel that stays silent ends the open, whether it never opens or never answers"() {
    const udid = "E9ADFC55-0000-0000-0000-000000000000";
    const silent = () => new Duplex({ read() {}, write(chunk, encoding, next) { next(); } });
    let inputEnded = 0;
    let tunnel;
    const mac = {
      exec: async (command) => ({ code: 0, stderr: "", stdout: command.includes("simctl list")
        ? JSON.stringify({ devices: { "com.apple.CoreSimulator.SimRuntime.iOS-26-5": [{ udid, name: "iPhone 17", state: "Shutdown" }] } }) : "/node\n/sim\n" }),
      ensure: async () => ({ exec(command, done) {
        const channel = silent();
        channel.stderr = new PassThrough();
        channel.end = () => { inputEnded += 1; channel.destroy(); };
        channel.push(`${JSON.stringify({ port: 1, booted: true })}\n`);
        done(undefined, channel);
      } }),
      forwardOut: () => tunnel,
    };
    const backend = ios.iosBackend({ ids: async () => ["mac"], connected: () => true, get: async () => mac }, undefined, 50);
    const opened = silent();
    let open;
    for (tunnel of [Promise.resolve(opened), new Promise((resolve) => { open = resolve; })]) {
      const hung = new Promise((resolve) => setTimeout(resolve, 5_000, "hung").unref());
      assert.match(String(await Promise.race([backend.open(`ios:mac:${udid}`).catch((error) => error.message), hung])), /did not answer/);
    }
    assert.equal(inputEnded, 2, "the helper ends too");
    assert.equal(opened.destroyed, true);
    const late = silent();
    open(late);
    await waitUntil(() => late.destroyed);
  },

  async "a simulator Codara booted shuts down with its last helper, and one the user booted never"() {
    if (process.platform === "win32") return;
    const mac = path.join(out, "mac");
    const root = path.join(mac, "serve-sim");
    const state = path.join(mac, "state");
    fs.mkdirSync(path.join(root, "dist"), { recursive: true });
    fs.writeFileSync(path.join(root, "package.json"), '{"type":"module"}');
    fs.writeFileSync(path.join(root, "dist/middleware.js"), "export const simMiddleware = () => () => {}; export const startDeviceInProcess = async () => undefined;");
    // The file holds the state and the time of the boot, as simctl lists them.
    fs.writeFileSync(path.join(mac, "xcrun"), `#!/bin/sh
cd "${mac}"; read -r now at < state
case "$2" in
list) printf '{"devices":{"iOS":[{"udid":"U-1","state":"%s","lastBootedAt":"%s"}]}}' "$(echo $now | tr _ ' ')" "$at";;
boot) [ ! -e broken ] || { echo "no runtime" >&2; exit 1; }; echo "boot $now" >> log; [ "$now" = Shutdown ] || exit 1; echo "Booted boot-$(wc -l < log)" > next; mv next state;;
shutdown) echo shutdown >> log; echo "Shutting_Down $at" > next; mv next state; sleep 0.5; echo "Shutdown $at" > next; mv next state;;
esac
`, { mode: 0o755 });
    const set = (value) => fs.writeFileSync(state, `${value}\n`);
    const log = () => fs.readFileSync(path.join(mac, "log"), "utf8").trim().split("\n");
    fs.writeFileSync(path.join(mac, "log"), "");
    set("Shutdown before");
    const helpers = [];
    const start = async () => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", HELPER_SCRIPT], { env: { ...process.env, PATH: `${mac}:${process.env.PATH}` }, stdio: ["pipe", "pipe", "inherit"] });
      const helper = { child, exited: new Promise((resolve) => child.once("exit", resolve)) };
      helpers.push(helper);
      let output = "";
      child.stdout.on("data", (chunk) => { output += chunk; });
      child.stdin.write(`${JSON.stringify({ udid: "U-1", token: "t", root })}\n`);
      await waitUntil(() => output.includes("\n"));
      Object.assign(helper, JSON.parse(output));
      return helper;
    };
    const end = async (helper, signal) => { if (signal) helper.child.kill(signal); else helper.child.stdin.end(); await helper.exited; };
    try {
      const lost = await start();
      const next = await start();
      assert.deepEqual([lost.booted, next.booted], [true, true]);
      await end(lost);
      assert.deepEqual(log(), ["boot Shutdown"], "the helper of a lost connection leaves the simulator to the new one");

      next.child.stdin.end();
      await waitUntil(() => fs.readFileSync(state, "utf8").startsWith("Shutting"));
      const restarted = await start();
      assert.equal(restarted.booted, true);
      assert.deepEqual(log(), ["boot Shutdown", "shutdown", "boot Shutdown"], "it boots once the shutdown is over");

      await end(restarted, "SIGKILL");
      const after = await start();
      assert.equal(after.booted, true, "the boot a crash left running is still Codara's");
      await end(after, "SIGKILL");
      set("Booted by-the-user");
      const joined = await start();
      assert.equal(joined.booted, false);
      await end(joined);
      assert.equal(log().length, 3, "a boot of the user is left running, whatever a crash left behind");

      set("Shutdown before");
      // This test's own pid: a live process that is no helper.
      const reused = path.join(mac, "running", `U-1.${process.pid}`);
      fs.writeFileSync(reused, "");
      fs.writeFileSync(`${reused}.leaving`, "");
      await end(await start());
      assert.deepEqual(log().slice(3), ["boot Shutdown", "shutdown"], "a crashed helper's pid that another program has now counts for nothing");

      fs.writeFileSync(path.join(mac, "broken"), "");
      const failed = await start();
      assert.match(failed.error, /no runtime/, "a boot that fails is not left to serve-sim, whose boot nobody would end");
      await end(failed);
      assert.deepEqual(fs.readdirSync(path.join(mac, "running")), []);
    } finally {
      for (const { child } of helpers) child.kill("SIGKILL");
    }
  },

  async "codara_device: an agent's exit to the prompt lets its device go, a chat between turns keeps it"() {
    const backend = fakeBackend("android");
    const devices = new service.DeviceService([backend]);
    const agents = new Set(["terminal", "chat"]);
    const host = { paneRuns: () => true, paneAgentRuns: (id) => agents.has(id), devices: () => devices };
    const open = (pane) => tool.deviceTools["device.action"].run({ id: `android:${pane}`, action: "open", driver: { key: `pane:${pane}` } }, "device.action", host);
    for (const pane of ["terminal", "chat", "unknown"]) await open(pane);
    agents.delete("terminal");
    await devices.dropGoneOwners();
    await devices.session("android:terminal", "pane:terminal");
    await devices.dropGoneOwners();
    await assert.rejects(devices.session("android:terminal", "pane:terminal"), /first/);
    await devices.session("android:chat", "pane:chat");
    await devices.session("android:unknown", "pane:unknown");
    await devices.closeAll();
  },

  async "codara_device: only who opened a device drives it, and bad arguments are said"() {
    const backend = fakeBackend("android", false);
    const devices = new service.DeviceService([backend]);
    const run = (params, key = "pane:a") => tool.deviceTools["device.action"].run({ id: "android:x", driver: { key }, ...params }, "device.action", { paneRuns: () => true, devices: () => devices });
    await assert.rejects(run({ action: "tap", x: 0.5, y: 0.5 }), /Open "android:x" first/);
    assert.equal((await run({ action: "open" })).shutsDownOnClose, false);
    await assert.rejects(run({ action: "home" }, "pane:b"), /first/);
    await assert.rejects(run({ action: "tap", x: 300, y: 0.5 }), (error) => error.constructor.name === "PreviewToolParamsError");
    await run({ action: "tap", x: 0.5, y: "0.25" });
    await run({ action: "type", text: "hi\n" });
    assert.deepEqual(await run({ action: "look" }), { dataUrl: `data:image/jpeg;base64,${Buffer.from("small 1280").toString("base64")}`, elements: ['button "OK"="on" 0.500,0.250'] });
    await run({ action: "close" });
    assert.deepEqual(backend.log, ["open android:x", "touch down 0.50,0.25", "touch up 0.50,0.25", "type hi", "enter", "elements", "screenshot", "close"], "the picture is taken once the screen has settled");
  },
};

// A test that waits for ever empties the event loop, and Node then ends with this code.
process.exitCode = 1;
(async () => {
  try {
    for (const [name, test] of Object.entries(tests)) {
      await test();
      console.log(`ok  ${name}`);
    }
    process.exitCode = 0;
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
