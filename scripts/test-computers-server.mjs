#!/usr/bin/env node
// The server without a screen (src/main/computers/server): the real package,
// started as a user starts it, and used from the real client over an encrypted
// loopback connection. The agent is a scripted one, and the service managers
// are stand-ins that only this suite's PATH has. No network, no Electron.
//
//   node scripts/test-computers-server.mjs

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

if (process.platform === "win32") {
  console.log("SKIP: the server does not run on Windows");
  process.exit(0);
}

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const require = createRequire(import.meta.url);
const { createFakeDriver } = require("./chat-engine-fake-driver.cjs");
// Short: a unix socket's path may have 104 bytes.
const temp = realpathSync(mkdtempSync(join(tmpdir(), "cs-")));
const folder = (...parts) => { const path = join(temp, ...parts); mkdirSync(path, { recursive: true }); return path; };

// As npm lays it out: the package, and what it needs next to it.
const modules = folder("npm", "node_modules");
execFileSync(process.execPath, [join(root, "scripts/build-server-package.mjs"), "--out", join(modules, "codara-studio"), "--version", "9.8.7"]);
const { dependencies } = require(join(modules, "codara-studio", "package.json"));
for (const name of Object.keys(dependencies)) {
  mkdirSync(dirname(join(modules, name)), { recursive: true });
  symlinkSync(join(root, "node_modules", name), join(modules, name));
}
const cli = join(modules, "codara-studio", "cli.cjs");

await build({
  stdin: { resolveDir: root, loader: "ts", contents: `
    export * from "./src/main/computers/links";
    export * from "./src/main/computers/server/backend";
    export * from "./src/main/computers/server/service";` },
  bundle: true, platform: "node", format: "cjs", outfile: join(temp, "near.cjs"), logLevel: "error",
  alias: { "@shared": join(root, "src/shared") }, external: ["electron"],
  plugins: [{ name: "packages", setup(b) {
    b.onResolve({ filter: /^(sodium-native|@hyperswarm\/secret-stream|ws)$/ }, ({ path }) => ({ path: require.resolve(path), external: true }));
  } }],
});
const it = require(join(temp, "near.cjs"));

const bin = folder("bin");
const script = (name, text) => { writeFileSync(join(bin, name), text, { mode: 0o755 }); return join(bin, name); };
const agentLog = join(temp, "agent.log");
writeFileSync(agentLog, "");
const grok = script("fake-grok", `#!/bin/sh\nFAKE_LOG="${agentLog}" FAKE_STYLE=grok exec "${process.execPath}" "${join(root, "scripts/chat-driver-fake-acp.mjs")}" "$@"\n`);

// Stands in for launchctl, systemctl and loginctl: notes each call, and starts
// what the written file says, on loopback only.
const managerLog = join(temp, "manager.log");
const manager = `#!${process.execPath}
const fs = require("node:fs"), { spawn } = require("node:child_process");
const name = process.argv[1].split("/").pop(), args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(managerLog)}, [name, ...args].join(" ") + "\\n");
if (name === "loginctl") process.exit(process.env.FAKE_NO_LINGER ? 1 : 0);
const pid = ${JSON.stringify(join(temp, "service.pid"))};
const stop = () => { try { process.kill(+fs.readFileSync(pid, "utf8"), "SIGTERM"); fs.rmSync(pid); return true; } catch { return false; } };
const verb = args.find((arg) => !arg.startsWith("--"));
if (verb === "bootout" || verb === "disable") process.exit(stop() ? 0 : 3);
if (verb === "print" || verb === "is-active") process.exit(fs.existsSync(pid) ? 0 : 3);
if (verb !== "bootstrap" && verb !== "restart") process.exit(0);
stop();
const file = verb === "bootstrap" ? args.at(-1) : process.env.HOME + "/.config/systemd/user/codara-studio.service";
const text = fs.readFileSync(file, "utf8");
const command = verb === "bootstrap" ? [.../<string>([^<]*)<\\/string>/g[Symbol.matchAll](text.split("ProgramArguments")[1].split("</array>")[0])].map((m) => m[1])
  : [.../"([^"]*)"|(\\S+)/g[Symbol.matchAll](/ExecStart=(.*)/.exec(text)[1])].map((m) => m[1] ?? m[2]);
if (command.at(-2) !== "--address" || command.at(-1) !== "127.0.0.1") process.exit(9);
const child = spawn(command[0], command.slice(1), { detached: true, stdio: "ignore", env: process.env });
fs.writeFileSync(pid, String(child.pid));
child.unref();
`;
for (const name of ["launchctl", "systemctl", "loginctl"]) script(name, manager);

let homes = 0;
/** One computer: its own home, with only the stand-ins on its PATH. */
function computer({ agent = true } = {}) {
  const home = folder(`h${homes++}`);
  const project = folder(home.slice(temp.length + 1), "site");
  const env = {
    HOME: home, SHELL: "/bin/sh", PATH: `${bin}:/usr/bin`, SPARK_E2E_BACKGROUND: "1",
    ...(agent ? { CODARA_E2E_BIN_GROK: grok, XAI_API_KEY: "FAKE_key" } : {}),
  };
  const run = (...args) => new Promise((done) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd: project, env: { ...env, ...run.env }, stdio: ["ignore", "pipe", "pipe"] });
    let text = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { text += chunk; });
    child.on("close", (code) => done({ code, text }));
  });
  run.env = {};
  const start = async (...args) => {
    const child = spawn(process.execPath, [cli, "--address", "127.0.0.1", ...args], { cwd: project, env, stdio: ["ignore", "pipe", "pipe"] });
    children.add(child);
    const gone = new Promise((done) => child.on("close", (code) => { children.delete(child); done(code); }));
    const server = { child, text: "", stop: () => { child.kill("SIGTERM"); return gone; }, link: () => /codara-connect:\S+/.exec(server.text)?.[0] };
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { server.text += chunk; });
    await until(() => /service install/.test(server.text) || child.exitCode !== null, `the server: ${server.text}`);
    return server;
  };
  return { home, project, dir: join(home, ".codarastudio", "server"), env, run, start };
}

const children = new Set();
const closing = [];
async function until(check, what) {
  const end = Date.now() + 20_000;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`waited too long: ${typeof what === "function" ? what() : what}`);
    await new Promise((done) => setTimeout(done, 20));
  }
}

async function studio(link) {
  const events = [];
  const links = new it.ComputerLinks({ dir: mkdtempSync(join(temp, "near-")), changed() {}, log() {}, chatEvent: (_id, envelope) => events.push(envelope) });
  closing.push(() => links.stop());
  const added = await links.add(link);
  assert.ok(added.ok, added.error);
  const see = () => links.list()[0];
  await until(() => see().overview.workspaces.length, "the overview");
  return { links, events, see, call: (method, params) => links.call(added.value, method, params) };
}

const cases = [];
const test = (name, run) => cases.push([name, run]);
const mode = (path) => statSync(path).mode & 0o777;

test("one command shows a link, and Studio starts a chat there, answers it, and finds it again after a restart", async () => {
  const there = computer();
  const server = await there.start();
  assert.match(server.text, /Listens on 127\.0\.0\.1, port \d+\./);
  assert.match(server.text, /Grok\n/);
  assert.ok(server.text.includes(there.project));
  assert.match(server.text, /Full control: that computer can make agents run any command here\. For less, use codara-studio link --chat-only\.\n/);
  assert.equal(server.text.match(/codara-connect:/g).length, 1, "one link");
  assert.doesNotMatch(server.text, /npx/, "a copy that did not come from npx never tells to use it");

  const here = await studio(server.link());
  const { server: isServer, access, overview } = here.see();
  assert.deepEqual([isServer, access, overview.workspaces[0].name, overview.agents], [true, "full", "site", [{ runtime: "grok" }]]);
  await until(() => /Connected: /.test(server.text), "the connection to be told");

  const opened = await here.call("chat.start", { workspaceId: overview.workspaces[0].id, runtime: "grok" });
  assert.ok(opened.ok, opened.error);
  const { key, snapshot: { id } } = opened.value;
  assert.ok((await here.call("chat.send", { id, input: { text: "approve" }, options: { clientId: "c1" } })).ok);
  const request = () => here.events.find(({ event }) => event.type === "request")?.event.request;
  await until(request, "the approval");
  assert.match(request().detail, /rm x/);
  await until(() => here.see().overview.chats[0]?.requests === 1, "the list to say it waits");
  assert.ok((await here.call("chat.respond", { id, requestId: request().id, response: { type: "approval", optionId: "yes" } })).ok);
  await until(() => here.see().overview.chats[0]?.state === "idle", "the turn's end");
  const read = await here.call("chat.snapshot", { id });
  assert.ok(read.value.items.some((item) => item.type === "tool" && item.status === "done"), JSON.stringify(read.value.items));

  for (const file of ["server.json", "control.sock", "computers/identity.json", "computers/paired-devices.json"]) assert.equal(mode(join(there.dir, file)), 0o600, file);
  for (const file of [".", "computers"]) assert.equal(mode(join(there.dir, file)), 0o700, file);

  assert.equal(await server.stop(), 0);
  assert.equal(existsSync(join(there.dir, "control.sock")), false);
  await until(() => here.see().state === "offline", "it to be offline");
  const again = await there.start();
  assert.equal(again.link(), undefined, "somebody is connected already, so no link is made unasked");
  here.links.retryAll();
  await until(() => here.see().state === "online" && here.see().overview.chats[0]?.state === "resting", "the chat to rest");
  const reopened = await here.call("chat.open", { key });
  assert.ok(reopened.ok, reopened.error);
  assert.ok(reopened.value.snapshot.items.length, "the agent's own history");

  assert.ok((await here.call("chat.close", { id: key, force: true })).ok);
  await until(() => !here.see().overview.chats.length, "the chat to go");
  assert.doesNotMatch(readFileSync(join(there.dir, "server.json"), "utf8"), /chat-/);
  await again.stop();
});

test("a second command talks to the server that runs", async () => {
  const there = computer();
  const none = await there.run("link");
  assert.deepEqual([none.code, none.text.trim()], [1, "The server is not running. Start it with: codara-studio"]);
  const server = await there.start("--chat-only");
  assert.match(server.text, /Chat only: that computer can use chats that exist, and start none\. It can decline what an agent asks to do, not allow it\.\nA chat that already works without asking does what its messages say\./);
  const here = await studio(server.link());
  const refused = await here.call("chat.start", { workspaceId: here.see().overview.workspaces[0].id, runtime: "grok" });
  assert.match(refused.error, /lets you chat only/);
  assert.equal((await here.call("folder.add", { folder: there.project })).ok, false);

  const other = join(there.home, "docs");
  mkdirSync(other);
  const more = await there.run(other);
  assert.equal(more.code, 0, more.text);
  assert.match(more.text, /runs already[\s\S]*codara-connect:/);
  await until(() => here.see().overview.workspaces.some(({ name }) => name === "docs"), "the new folder");
  const name = here.see().name;
  const status = await there.run("status");
  assert.match(status.text, /Computers:\n  \S{8}  .+ \(connected\)\nService: not installed/);
  // The far side names this computer, and both are the same one here.
  const removed = await there.run("remove", name);
  assert.match(removed.text, /cannot connect any more/);
  await until(() => here.see().state === "removed", "the end");
  await server.stop();
});

test("a computer with an odd or a shared name is removed by its id", async () => {
  const there = computer();
  const server = await there.start();
  const link = async () => /codara-connect:\S+/.exec((await there.run("link", "--chat-only")).text)[0];
  const guests = [await studio(server.link()), await studio(await link()), await studio(await link())];
  await server.stop();
  // Each of the three gives this computer's own name. The trust list holds what they said.
  const file = join(there.dir, "computers", "paired-devices.json");
  const list = JSON.parse(readFileSync(file, "utf8"));
  const ids = list.devices.map(({ publicKey }) => publicKey.slice(0, 8));
  for (const [index, name] of ["twin", "Twin", "--x"].entries()) list.devices[index].name = name;
  writeFileSync(file, JSON.stringify(list), { mode: 0o600 });
  const again = await there.start();
  const status = await there.run("status");
  for (const id of ids) assert.ok(status.text.includes(`  ${id}  `), status.text);
  const both = await there.run("remove", "twin");
  assert.equal(both.code, 1);
  assert.match(both.text, /More than one computer has this name\. Use the id: /);
  assert.ok(both.text.includes(`${ids[0]} or ${ids[1]}`));
  assert.match((await there.run("remove", ids[1])).text, /^Twin cannot connect any more/m);
  assert.match((await there.run("remove", "--", "--x")).text, /^--x cannot connect any more/m);
  assert.match((await there.run("remove", "--x")).text, /Unknown option --x/);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).devices.map(({ name }) => name), ["twin"]);
  assert.equal(guests.length, 3);
  await again.stop();
});

test("folders and addresses that would give away too much are refused", async () => {
  const there = computer();
  for (const [args, said] of [
    [[there.home], /not the whole home folder/], [["/"], /not the whole home folder/], [["missing"], /no such folder/],
    [["--address", "8.8.8.8"], /never a public one/], [["--address", "0.0.0.0"], /never a public one/], [["--address", "10.255.255.254"], /does not have the address/],
    [["--all"], /Unknown option --all/],
  ]) {
    const { code, text } = await there.run(...(args.includes("--address") ? args : ["--address", "127.0.0.1", ...args]));
    assert.equal(code, 1, text);
    assert.match(text, said);
    assert.doesNotMatch(text, /codara-connect/);
  }
});

test("without an agent it says what to install, and one without a sign-in says so", async () => {
  // Looks only where this suite can say what is there.
  const backend = (agents) => new it.ServerBackend({ dir: mkdtempSync(join(temp, "s-")), loadDriver: async () => null, prepare: async () => { throw new Error("no"); }, agents, log() {}, event() {}, changed() {} });
  assert.deepEqual((await backend(async () => []).overview()).agents, []);
  const there = computer({ agent: false });
  const server = await there.start();
  // A developer's own computer has agents in places every login shell knows.
  if (!/Agents:\n  /.test(server.text)) assert.match(server.text, /No agent is installed here\. Install one, for example Claude Code or Codex, and sign in\./);
  await server.stop();
  const unsigned = computer();
  delete unsigned.env.XAI_API_KEY;
  const other = await unsigned.start();
  assert.match(other.text, /Grok: No sign-in found\. Run “grok” on that computer once\./);
  await other.stop();
});

test("an idle agent is let go, its chat stays, and an empty one leaves nothing", async () => {
  const dir = mkdtempSync(join(temp, "idle-"));
  const project = folder("idle-project");
  const fake = createFakeDriver({ runtime: "codex", auto: ["open", "close", "configure", "send", "stop"] });
  const backend = new it.ServerBackend({
    dir, loadDriver: async () => fake.driver, prepare: async () => ({ binary: "/fake", env: {}, launchArgs: [], release() {} }),
    agents: async () => [{ runtime: "codex" }], log() {}, event() {}, changed() {}, idleMs: 60,
  });
  assert.ok((await backend.addFolder(project)).ok);
  const start = async () => (await backend.start({ workspaceId: backend.folders[0].id, runtime: "codex" })).value;
  const chat = await start();
  await (await backend.registry()).send(chat.id, { text: "hi" }, { clientId: "a" });
  fake.last.emit({ type: "patch", patch: { nativeSessionId: "s-9", title: "Fix it" } });
  fake.last.turn("t1");
  await new Promise((done) => setTimeout(done, 200));
  assert.equal(fake.running(), 1, "never while it works");
  fake.last.end("t1");
  await until(() => fake.running() === 0, "the agent to go");
  await until(async () => (await backend.overview()).chats[0]?.state === "resting", "the chat to rest");
  assert.equal((await backend.overview()).chats[0].title, "Fix it");
  await start();
  await until(() => fake.running() === 0, "the empty one to go");
  await until(async () => (await backend.overview()).chats.length === 1, "one chat");
  await backend.stop();
  const next = new it.ServerBackend({ dir, loadDriver: async () => null, prepare: async () => null, agents: async () => [], log() {}, event() {}, changed() {} });
  assert.deepEqual((await next.overview()).chats.map(({ title, state }) => [title, state]), [["Fix it", "resting"]]);
});

test("service install runs a copy of its own, and shows the link the service made", async () => {
  const there = computer();
  const byHand = await there.start();
  const installed = await there.run("service", "install", "--address", "127.0.0.1");
  assert.equal(installed.code, 0, installed.text);
  assert.match(installed.text, /installed and runs\.[\s\S]*codara-connect:/);
  await until(() => byHand.child.exitCode !== null, "the one started by hand to end");
  const app = join(there.dir, "app", "9.8.7", "node_modules");
  assert.ok(readdirSync(app).includes("sodium-native"));
  assert.ok(!existsSync(join(app, "sodium-native", "node_modules")));
  const here = await studio(/codara-connect:\S+/.exec(installed.text)[0]);
  assert.equal(here.see().overview.workspaces[0].name, "site");
  assert.match((await there.run("status")).text, /Service: running/);
  const log = join(there.dir, "server.log");
  if (existsSync(log)) assert.doesNotMatch(readFileSync(log, "utf8"), /codara-connect/);

  // Again, as for a new version.
  assert.equal((await there.run("service", "install", "--address", "127.0.0.1")).code, 0);
  assert.deepEqual(readdirSync(join(there.dir, "app")), ["9.8.7"]);
  const removed = await there.run("service", "uninstall");
  assert.match(removed.text, /stopped and removed/);
  await until(() => here.see().state === "offline", "it to stop");
  assert.match((await there.run("service", "uninstall")).text, /not installed/);
  assert.match(readFileSync(managerLog, "utf8"), process.platform === "darwin" ? /launchctl bootstrap gui\/\d+ .*com\.codara\.studio\.server\.plist/ : /systemctl --user enable codara-studio\.service/);
});

test("the service files hold odd folder names, and refuse a line break", async () => {
  const plan = { node: "/opt/my node/bin/node", cli: '/home/a "b"/50% $HOME/cli.cjs', stateHome: "/srv/x&y", log: "/tmp/l<g", path: "/usr/bin:/a b" };
  const unit = it.systemdUnit(plan);
  assert.ok(unit.includes('ExecStart="/opt/my node/bin/node" "/home/a \\"b\\"/50%% $$HOME/cli.cjs" run\n'), unit);
  assert.ok(unit.includes('Environment="CODARA_HOME_DIR=/srv/x&y"\n'));
  const agent = it.launchAgent(plan);
  assert.ok(agent.includes("<string>/srv/x&amp;y</string>") && agent.includes("<string>/tmp/l&lt;g</string>"));
  if (process.platform === "darwin") {
    const file = join(temp, "agent.plist");
    writeFileSync(file, agent);
    execFileSync("/usr/bin/plutil", ["-lint", file]);
  }
  for (const write of [it.systemdUnit, it.launchAgent]) assert.throws(() => write({ ...plan, cli: "/a\nExecStart=/bad" }), /line break/);
  assert.equal(it.servicePath("/usr/bin:/home/me/.npm/_npx/ab/node_modules/.bin::/opt/x"), "/usr/bin:/opt/x");
});

test("on Linux: a system without systemd, and a user who may not stay after logout", async () => {
  const home = folder("linux");
  const plan = { node: "/usr/bin/node", cli: "/x/cli.cjs", stateHome: null, log: "/x/log", path: "/usr/bin" };
  const host = (fails) => { const ran = []; return { ran, platform: "linux", home, uid: 1, user: "sam", run: async (command, args) => { ran.push([command, ...args].join(" ")); return { code: fails(command, args) ? 1 : 0, text: "no" }; } }; };
  const none = await it.installService(host(() => true), plan);
  assert.match(none.error, /no systemd/);
  assert.equal(existsSync(join(home, ".config")), false, "nothing is written then");
  const some = host((command) => command === "loginctl");
  const limited = await it.installService(some, plan);
  assert.match(limited.note, /stops when you log out[\s\S]*sudo loginctl enable-linger sam/);
  assert.deepEqual(some.ran, ["systemctl --user show-environment", "systemctl --user daemon-reload", "systemctl --user enable codara-studio.service", "systemctl --user restart codara-studio.service", "loginctl enable-linger sam"]);
  assert.equal(mode(join(home, ".config/systemd/user/codara-studio.service")), 0o600);
  assert.deepEqual(await it.installService(host(() => false), plan), { ok: true });
  assert.equal(await it.serviceState(host(() => false)), "running");
  assert.equal((await it.uninstallService(host(() => false))).ok, true);
});

let failed = 0;
for (const [name, run] of cases) {
  try {
    await run();
    console.log(`ok   ${name}`);
  } catch (error) {
    failed++;
    console.error(`FAIL ${name}\n${error.stack}`);
  }
  for (const close of closing.splice(0)) await close();
  for (const child of children) child.kill("SIGKILL");
}
try { process.kill(Number(readFileSync(join(temp, "service.pid"), "utf8"))); } catch { /* It ended. */ }
rmSync(temp, { recursive: true, force: true });
console.log(`${cases.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
