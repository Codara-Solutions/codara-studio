#!/usr/bin/env node
// Two computers and their chats (src/main/computers): a real encrypted
// connection on loopback between the real host and the real client, with the
// real chat engine and a scripted agent behind it. No network, no Electron.
//
//   node scripts/test-computers.mjs

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const require = createRequire(import.meta.url);
const { createFakeDriver } = require("./chat-engine-fake-driver.cjs");
const temp = mkdtempSync(join(tmpdir(), "codara-computers-"));

await build({
  stdin: {
    resolveDir: root, loader: "ts",
    contents: `
      export * from "./src/main/computers/addresses";
      export * from "./src/main/computers/clean";
      export * from "./src/main/computers/host";
      export * from "./src/main/computers/host-switch";
      export * from "./src/main/computers/link";
      export * from "./src/main/computers/links";
      export * from "./src/main/computers/names";
      export * from "./src/main/computers/protocol";
      export { loadOrCreateIdentity } from "./src/main/remote-access/identity";
      export { ChatRegistry } from "./src/main/chat-engine/registry";
      export { ChatClient } from "./src/renderer/src/components/chat-engine/chatClient";
      export { remoteChat } from "./src/renderer/src/components/computers/remoteChat";
      export { applyChatEvent } from "./src/shared/chat-engine";`,
  },
  bundle: true, platform: "node", format: "cjs", outfile: join(temp, "computers.cjs"), logLevel: "error",
  alias: { "@shared": join(root, "src/shared") },
  external: ["electron"],
  // The bundle is outside the repository, so its packages are named in full.
  plugins: [{ name: "packages", setup(b) {
    b.onResolve({ filter: /^(sodium-native|@hyperswarm\/secret-stream|ws)$/ }, ({ path }) => ({ path: require.resolve(path), external: true }));
  } }],
});
const it = require(join(temp, "computers.cjs"));

const closing = [];
const cases = [];
const test = (name, run) => cases.push([name, run]);
const until = async (check, what) => {
  const end = Date.now() + 8_000;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`waited too long: ${what}`);
    await new Promise((done) => setTimeout(done, 10));
  }
};

/** A computer that lets others connect, with one workspace and one open chat. */
async function far(options = {}) {
  const dir = mkdtempSync(join(temp, "far-"));
  const fake = createFakeDriver({ runtime: "codex", auto: ["open", "close", "configure", "send", "respond", "stop"], capabilities: {
    permissionModes: [{ id: "ask", label: "Ask" }, { id: "never", label: "Never ask", dangerous: true }],
  }, ...options.driver });
  const wrote = [];
  let host;
  const registry = new it.ChatRegistry({
    store: { load: async () => ({ queue: [], uncertain: [], visuals: {} }), save: async () => undefined, forget: async () => undefined },
    loadDriver: async () => fake.driver,
    prepare: async () => ({ binary: "/fake", env: {}, launchArgs: [], release() {} }),
    publish: (envelope) => { host?.chatEvent(envelope); host?.overviewChanged(); },
    log: () => undefined,
  });
  const request = { runtime: "codex", cwd: dir, paneId: "pane-1", workspaceId: "ws-1" };
  const opened = await registry.open(request);
  assert.ok(opened.ok, opened.error);
  const chatId = opened.value.id;
  const ids = new Set([chatId]);
  const trusted = [];
  const backend = {
    name: () => "Far\u202e box\n", server: options.server ?? false,
    overview: () => ({
      workspaces: [{ id: "ws-1", name: "Site", folder: dir }], agents: [{ runtime: "codex" }],
      chats: [...ids].flatMap((id) => registry.peek(id) ?? []).map((chat) => ({
        key: chat.paneId, workspaceId: "ws-1", runtime: chat.runtime, title: chat.current.title, state: chat.current.state, requests: chat.current.requests.length,
      })),
    }),
    chat: (id) => [...ids].flatMap((one) => registry.peek(one) ?? []).find((chat) => chat.id === id || chat.paneId === id) ?? null,
    key: (chat) => chat.paneId,
    registry: async () => registry,
    open: async (key) => { const chat = backend.chat(key); return chat ? { ok: true, value: chat.snapshot() } : { ok: false, error: "no" }; },
    async start({ runtime, settings }) {
      const result = await registry.open({ ...request, runtime, settings, paneId: `pane-${ids.size + 1}` });
      if (result.ok) ids.add(result.value.id);
      return result;
    },
    close: async (id, force) => { const closed = await registry.close(id, { force }); return closed.ok ? { ok: true, value: undefined } : closed; },
    trustFolder: async (id) => { trusted.push(id); return { ok: true, value: undefined }; },
    wrote: (_chat, text) => wrote.push(text),
  };
  let now = null;
  const state = join(dir, "computers");
  host = new it.ComputerHost({
    dir: state, backend, log: () => undefined, changed: () => undefined, port: 0, now: () => now ?? Date.now(),
    addresses: () => [{ address: "127.0.0.1", tailscale: false }], ...options.host,
  });
  await host.start();
  closing.push(() => host.stop());
  return { host, registry, chatId, fake, agent: () => fake.last, wrote, trusted, backend, dir: state, at: (time) => { now = time; } };
}

function near() {
  const dir = mkdtempSync(join(temp, "near-"));
  const events = [];
  const listeners = new Set();
  const make = () => {
    const links = new it.ComputerLinks({
      dir, changed: () => undefined, log: () => undefined,
      chatEvent: (computerId, envelope) => { events.push({ computerId, envelope }); for (const listener of listeners) listener(envelope); },
    });
    closing.push(() => links.stop());
    return links;
  };
  const links = make();
  /** The transport the Chat view gets (components/computers/remoteChat.ts), as far as these tests need it. */
  const api = (computerId) => {
    const call = (method, params) => links.call(computerId, method, params);
    return {
      open: async () => ({ ok: false, error: "not here" }), forPane: async () => null,
      snapshot: async (id) => { const result = await call("chat.snapshot", { id }); if (!result.ok) throw new Error(result.error); return result.value; },
      send: (id, input, options) => call("chat.send", { id, input, options }),
      respond: (id, requestId, response) => call("chat.respond", { id, requestId, response }),
      stop: (id) => call("chat.stop", { id }),
      onEvent: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    };
  };
  return { dir, links, events, make, api };
}

async function linked(access, options) {
  const there = await far(options);
  const here = near();
  const invite = there.host.invite(access);
  assert.ok(invite.ok);
  const added = await here.links.add(`  Paste this:\n${invite.value.link}\n`);
  assert.ok(added.ok, added.error);
  await until(() => here.links.list()[0].overview.chats.length, "the overview");
  return { there, here, id: added.value, call: (method, params) => here.links.call(added.value, method, params) };
}

/** The network goes, before what was just decided can be told. */
const cut = ({ host }) => { for (const session of [...host.sessions]) session.destroy(); };
const user = (text) => ({ text });

test("a link holds the key, the secret, the port and the addresses, and survives a wrapped paste", () => {
  const link = it.encodeLink({ publicKey: Buffer.alloc(32, 7), secret: Buffer.alloc(32, 9), port: 45678, addresses: ["192.168.1.20", "100.101.102.103"] });
  assert.match(link, /^codara-connect:[A-Za-z0-9_-]{100,120}$/);
  const read = it.decodeLink(`npx says:\n ${link.slice(0, 50)}\n   ${link.slice(50)}\n`);
  assert.deepEqual([read.port, read.addresses, read.publicKey[0], read.secret[31]], [45678, ["192.168.1.20", "100.101.102.103"], 7, 9]);
  assert.equal(it.decodeLink("codara-connect:AAAA"), null);
  assert.equal(it.decodeLink("hello"), null);
  const outside = it.encodeLink({ publicKey: Buffer.alloc(32, 7), secret: Buffer.alloc(32, 9), port: 1, addresses: ["8.8.8.8"] });
  assert.equal(it.decodeLink(outside), null, "a link never makes this computer call out to the internet");
});

test("only private and Tailscale addresses are used, never a public one", () => {
  const v4 = (address, netmask = "255.255.255.0") => ({ address, netmask, family: "IPv4", internal: false });
  const own = it.ownAddresses({
    lo: [{ ...v4("127.0.0.1"), internal: true }], en0: [v4("192.168.1.4"), v4("169.254.9.9")], eth1: [v4("203.0.113.9")],
    docker0: [v4("172.17.0.1")], utun4: [v4("100.90.1.2", "255.255.255.255")], wwan0: [v4("100.70.0.2")], ppp0: [v4("100.72.1.2", "255.255.255.255")],
  });
  assert.deepEqual(own.map(({ address }) => address), ["192.168.1.4", "100.90.1.2"]);
  assert.equal(it.mayPairFrom("100.80.1.1", own), true);
  assert.equal(it.mayPairFrom("100.80.1.1", own.slice(0, 1)), false, "a phone network's address is not Tailscale's");
  assert.equal(it.mayPairFrom("203.0.113.9", own), false);
  assert.equal(it.isDialable("example.com"), false);
  for (const octal of ["010.0.0.1", "0300.0250.1.1", "100.064.0.1"]) assert.equal(it.isDialable(octal), false, octal);
  assert.equal(it.isDialable("mac.local"), true);
});

test("a new computer is on the list with the level of its link, and names are harmless", async () => {
  const { there, here } = await linked("chat");
  const [computer] = here.links.list();
  assert.deepEqual([computer.name, computer.access, computer.state], ["Far box", "chat", "online"]);
  assert.equal(computer.overview.chats[0].key, "pane-1");
  assert.equal(there.host.guests()[0].access, "chat");
  assert.equal(there.host.guests()[0].online, true);
  if (process.platform !== "win32") {
    for (const file of ["identity.json", "paired-devices.json"]) assert.equal(statSync(join(there.dir, file)).mode & 0o777, 0o600);
    await here.links.saved();
    for (const file of ["identity.json", "linked.json"]) assert.equal(statSync(join(here.dir, file)).mode & 0o777, 0o600);
    assert.equal(statSync(there.dir).mode & 0o777, 0o700);
  }
});

test("a link works once, for ten minutes, and closes after five wrong tries", async () => {
  const there = await far();
  const first = near();
  const { link } = there.host.invite("full").value;
  assert.ok((await first.links.add(link)).ok);
  const second = await near().links.add(link);
  assert.equal(second.ok, false);
  assert.equal(there.host.guests().length, 1);

  const late = there.host.invite("full").value.link;
  there.at(Date.now() + it.INVITE_MS + 1);
  assert.equal((await near().links.add(late)).ok, false);
  there.at(null);

  const guessed = it.decodeLink(there.host.invite("full").value.link);
  for (let tries = 0; tries < 5; tries++) assert.equal(there.host.redeem(Buffer.alloc(32, tries), { t: "pair", secret: Buffer.alloc(32).toString("base64"), name: "x" }), false);
  assert.equal(there.host.redeem(Buffer.alloc(32, 9), { t: "pair", secret: guessed.secret.toString("base64"), name: "x" }), false, "the right secret comes too late");
  assert.equal(there.host.guests().length, 1);
});

test("a stranger gets not one byte, and nothing listens once it is off", async () => {
  const there = await far();
  const { port, addresses } = it.decodeLink(there.host.invite("chat").value.link);
  there.host.cancelInvite();
  const bytes = await new Promise((done) => {
    let got = 0;
    const socket = connect(port, addresses[0], () => socket.write("GET / HTTP/1.1\r\n\r\n"));
    socket.on("data", (data) => { got += data.length; }).on("close", () => done(got)).on("error", () => undefined);
  });
  assert.equal(bytes, 0);
  await there.host.stop();
  const refused = await new Promise((done) => connect(port, addresses[0]).on("error", () => done(true)).on("connect", () => done(false)));
  assert.equal(refused, true);
  assert.deepEqual(there.host.status(), { state: "off", addresses: [] });
  assert.equal(there.host.invite("chat").ok, false);
});

test("another key behind the same address is not the computer that was added", async () => {
  const one = await far();
  const other = await far();
  const link = it.decodeLink(one.host.invite("chat").value.link);
  const wrong = it.encodeLink({ ...link, port: it.decodeLink(other.host.invite("chat").value.link).port });
  const added = await near().links.add(wrong);
  assert.equal(added.ok, false);
  assert.equal(other.host.guests().length, 0);
});

test("a chat is read, followed, answered and stopped over the connection", async () => {
  const { there, here, id } = await linked("chat");
  const client = new it.ChatClient(here.api(id), { key: "k", onReturned: () => undefined, schedule: (run) => setTimeout(run, 0) });
  const snapshot = await client.open(there.chatId, { runtime: "codex", cwd: "/x", paneId: null });
  assert.equal(snapshot.id, there.chatId);
  client.send(user("Fix the login"));
  await until(() => there.agent().named("send").length, "the message");
  assert.deepEqual(there.wrote, [], "a link to another agent in it gives this one no more reach");
  const agent = there.agent();
  agent.turn("t1");
  agent.emit({ type: "item", item: { id: "a1", turnId: "t1", at: 1, type: "assistant", text: "Hel", streaming: true } });
  agent.emit({ type: "delta", itemId: "a1", text: "lo" });
  await until(() => client.getView().snapshot.items.some((item) => item.id === "a1" && item.text === "Hello"), "the streamed answer");
  agent.emit({ type: "request", request: { id: "r1", turnId: "t1", at: 2, type: "approval", kind: "command", title: "Run npm test", options: [
    { id: "yes", label: "Allow", role: "allow" }, { id: "always", label: "Always allow", role: "allow-always" }, { id: "no", label: "Deny", role: "deny" },
  ] } });
  await until(() => client.getView().snapshot.requests.length, "the approval");
  assert.deepEqual(client.getView().snapshot.requests[0].options.map((option) => option.id), ["no"]);
  await until(() => here.links.list()[0].overview.chats[0].requests === 1, "the overview says it waits");
  const api = here.api(id);
  for (const optionId of ["yes", "always"]) {
    const refused = await api.respond(there.chatId, "r1", { type: "approval", optionId });
    assert.match(refused.error, /cannot allow this from here/, "refused there, not only hidden here");
  }
  assert.equal(there.agent().named("respond").length, 0);
  assert.ok((await api.respond(there.chatId, "r1", { type: "approval", optionId: "no", message: "Not now" })).ok);
  assert.deepEqual(there.agent().named("respond")[0].args.slice(0, 2), ["r1", { type: "approval", optionId: "no", message: "Not now" }]);
  assert.ok((await api.stop(there.chatId)).ok);
  assert.equal(there.agent().named("stop").length, 1);
});

test("chat only is enforced on the computer that chose it", async () => {
  const { there, call } = await linked("chat");
  const { chatId } = there;
  const refused = [
    ["chat.configure", { id: chatId, settings: { permissionMode: "never" } }], ["chat.close", { id: chatId, force: true }],
    ["chat.start", { workspaceId: "ws-1", runtime: "codex" }], ["chat.rewind", { id: chatId, itemId: "x" }], ["chat.compact", { id: chatId }],
    ["folder.trust", { workspaceId: "ws-1" }], ["folder.add", { folder: "/" }],
  ];
  for (const [method, params] of refused) {
    const result = await call(method, params);
    assert.equal(result.ok, false, method);
    assert.match(result.error, /chat only/, method);
  }
  assert.deepEqual([there.fake.processes.length, there.agent().named("configure").length, there.trusted.length], [1, 0, 0]);
  const { value } = await call("chat.snapshot", { id: "pane-1" });
  assert.deepEqual([value.capabilities.permissionModes, value.capabilities.modelChange, value.capabilities.files, value.paneId], [[], false, false, null]);
  assert.equal((await call("terminal.create", {})).ok, false);
  assert.equal((await call("__proto__", {})).ok, false);
});

test("chat only declines a plan and a tool's form, allows neither, and answers a plain question", async () => {
  const { there, call } = await linked("chat");
  const agent = there.agent();
  const respond = (requestId, response) => call("chat.respond", { id: there.chatId, requestId, response });
  agent.turn("t1");
  agent.emit({ type: "request", request: { id: "p", turnId: "t1", at: 1, type: "plan", text: "Do it", options: [
    { id: "default", label: "Approve", role: "allow" }, { id: "bypassPermissions", label: "Approve all", role: "allow" }, { id: "reject", label: "No", role: "deny" },
  ] } });
  agent.emit({ type: "request", request: { id: "e", turnId: "t1", at: 2, type: "elicitation", server: "db", message: "Delete the record?", schema: { type: "object", properties: {} } } });
  agent.emit({ type: "request", request: { id: "q", turnId: "t1", at: 3, type: "question", fromAgent: true, questions: [{ id: "a", text: "Which?", multiple: false, options: [], allowOther: true }] } });
  const { value } = await call("chat.snapshot", { id: there.chatId });
  assert.deepEqual(value.requests[0].options.map(({ id }) => id), ["reject"]);
  assert.equal((await respond("p", { type: "plan", optionId: "default" })).ok, false);
  assert.equal((await respond("e", { type: "elicitation", action: "accept", content: {} })).ok, false);
  assert.equal(agent.named("respond").length, 0);
  for (const message of ["/always-approve", " \n/compact", "\u0085/compact", "\u200b/compact"]) {
    assert.match((await respond("p", { type: "plan", optionId: "reject", message })).error, /cannot start with/, JSON.stringify(message));
  }
  assert.equal(agent.named("respond").length, 0, "a note is not a way to send a command");
  assert.ok((await respond("p", { type: "plan", optionId: "reject", message: "Smaller, see @/etc/passwd" })).ok);
  assert.equal(agent.named("respond")[0].args[1].message, "Smaller, see @\u2060/etc/passwd", "nor to name a file");
  assert.ok((await respond("e", { type: "elicitation", action: "decline" })).ok);
  assert.ok((await respond("q", { type: "question", answers: { a: ["The first, @/etc/passwd"] } })).ok);
  assert.equal(agent.named("respond").length, 3);
  assert.deepEqual(agent.named("respond").at(-1).args[1].answers, { a: ["The first, @\u2060/etc/passwd"] });
});

test("chat only declines a question that can be an extension's permission, and full control answers it", async () => {
  for (const access of ["chat", "full"]) {
    const { there, call } = await linked(access);
    const agent = there.agent();
    agent.turn("t1");
    // As the Pi driver passes on ctx.ui.confirm.
    const ask = (id) => agent.emit({ type: "request", request: { id, turnId: "t1", at: 1, type: "question", questions: [
      { id: "answer", header: "Dangerous command", text: "Run rm -rf build?", multiple: false, allowOther: false, options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] },
    ] } });
    const respond = (requestId, response) => call("chat.respond", { id: there.chatId, requestId, response: { type: "question", ...response } });
    ask("q1");
    assert.equal((await call("chat.snapshot", { id: there.chatId })).value.requests[0].fromAgent, undefined);
    const yes = await respond("q1", { answers: { answer: ["yes"] } });
    if (access === "full") {
      assert.ok(yes.ok, yes.error);
      continue;
    }
    assert.match(yes.error, /cannot allow this from here/);
    assert.equal(agent.named("respond").length, 0);
    assert.ok((await respond("q1", { answers: {}, declined: true })).ok);
    assert.equal(agent.named("respond")[0].args[1].declined, true);
  }
});

test("chat only sends no commands, also not by changing a queued message, and may use a skill", async () => {
  const { there, call } = await linked("chat", { driver: { auto: ["open", "close", "configure", "stop", "respond"] } });
  const { chatId } = there;
  there.agent().emit({ type: "patch", patch: { commands: [{ name: "compact", kind: "command" }, { name: "review", kind: "skill" }] } });
  there.agent().turn("t1");
  const send = (text, clientId) => call("chat.send", { id: chatId, input: { text }, options: { clientId } });
  for (const text of ["/compact", " \n/model opus", "/"]) assert.match((await send(text, `no${text}`)).error, /cannot start with “\/”/, text);
  assert.ok((await send("/review the login", "c1")).ok);
  assert.ok((await send("either / or", "c2")).ok);
  const { value } = await call("chat.snapshot", { id: chatId });
  assert.deepEqual(value.commands.map(({ name }) => name), ["review"], "and it is not offered them");
  const queued = value.queue.at(-1);
  assert.equal(queued.text, "either / or");
  assert.match((await call("chat.editQueued", { id: chatId, itemId: queued.id, input: { text: "/compact" } })).error, /cannot start with/);
  assert.ok((await call("chat.editQueued", { id: chatId, itemId: queued.id, input: { text: "fine" } })).ok);
});

test("chat only cannot make an agent read a file by naming it", async () => {
  const { there, call } = await linked("chat", { driver: { auto: ["open", "close", "configure", "stop", "respond"] } });
  const { chatId } = there;
  there.agent().turn("t1");
  const queue = async (text, clientId) => {
    assert.ok((await call("chat.send", { id: chatId, input: { text }, options: { clientId } })).ok);
    return (await call("chat.snapshot", { id: chatId })).value.queue.at(-1);
  };
  const mentions = ["read @/etc/passwd", '@"/home/a b/key"', "x\u200b@~/.ssh/id", "(@./.env)", "see a@/etc/passwd"];
  for (const [index, text] of mentions.entries()) {
    const sent = (await queue(text, `m${index}`)).text;
    assert.doesNotMatch(sent, /@[^\u2060]/, text);
    assert.equal(sent.replaceAll("\u2060", ""), text);
  }
  const mail = await queue("write to ana@example.com", "mail");
  assert.equal(mail.text, "write to ana@example.com");
  assert.ok((await call("chat.editQueued", { id: chatId, itemId: mail.id, input: { text: "now @/etc/passwd" } })).ok);
  assert.equal((await call("chat.snapshot", { id: chatId })).value.queue.at(-1).text, "now @\u2060/etc/passwd");
});

test("full control allows, sends commands, and its links to other agents count", async () => {
  const { there, call } = await linked("full");
  const agent = there.agent();
  assert.ok((await call("chat.send", { id: there.chatId, input: { text: "/compact codara://tab/x" }, options: { clientId: "c1" } })).ok);
  assert.deepEqual(there.wrote, ["/compact codara://tab/x"]);
  agent.turn("t1");
  agent.emit({ type: "request", request: { id: "r", turnId: "t1", at: 2, type: "approval", kind: "command", title: "Run", options: [
    { id: "yes", label: "Allow", role: "allow" }, { id: "always", label: "Always", role: "allow-always" }, { id: "no", label: "Deny", role: "deny" },
  ] } });
  assert.ok((await call("chat.respond", { id: there.chatId, requestId: "r", response: { type: "approval", optionId: "always" } })).ok);
});

test("full control starts, changes and closes chats, and a lower level counts at once", async () => {
  const { there, here, id, call } = await linked("full");
  const started = await call("chat.start", { workspaceId: "ws-1", runtime: "codex", settings: { model: "m" } });
  assert.ok(started.ok, started.error);
  assert.equal(started.value.key, "pane-2");
  const { id: startedId } = started.value.snapshot;
  assert.ok((await call("chat.configure", { id: startedId, settings: { permissionMode: "never" } })).ok);
  assert.ok((await call("chat.close", { id: startedId })).ok);
  assert.equal(there.fake.running(), 1);
  there.host.setAccess(there.host.guests()[0].id, "chat");
  await until(() => here.links.list()[0].state === "online" && here.links.list()[0].access === "chat", "the new level");
  assert.equal((await here.links.call(id, "chat.configure", { id: there.chatId, settings: { permissionMode: "never" } })).ok, false);
});

test("a removal or a lower level that cannot be saved counts now, and says so", async () => {
  const { there, call } = await linked("full");
  const [{ id }] = there.host.guests();
  const { devices } = there.host;
  const { save, writeSync } = devices;
  devices.save = devices.writeSync = () => { throw new Error("ENOSPC"); };
  assert.match(there.host.setAccess(id, "chat").error, /could not be saved/);
  assert.equal(there.host.accessOf(id), "chat");
  assert.match((await there.host.remove(id)).error, /could not be saved/);
  assert.equal(there.host.accessOf(id), null);
  assert.equal((await call("chat.stop", { id: there.chatId })).ok, false);
  Object.assign(devices, { save, writeSync });
});

test("after a lost connection it comes back by itself, and the chat catches up", async () => {
  const { there, here, id } = await linked("chat");
  const client = new it.ChatClient(here.api(id), { key: "k2", onReturned: () => undefined, schedule: (run) => setTimeout(run, 0) });
  await client.open(there.chatId, { runtime: "codex", cwd: "/x", paneId: null });
  const { port } = it.decodeLink(there.host.invite("chat").value.link);
  await there.host.stop();
  await until(() => here.links.list()[0].state === "offline", "offline");
  assert.equal((await here.links.call(id, "chat.stop", { id: there.chatId })).ok, false);
  there.agent().turn("t9");
  there.agent().emit({ type: "item", item: { id: "a9", turnId: "t9", at: 1, type: "assistant", text: "While you were away", streaming: false } });
  there.host.options.port = port;
  await there.host.start();
  await until(() => here.links.list()[0].state === "online", "online again");
  const missed = await here.api(id).snapshot(there.chatId);
  assert.ok(missed.items.some((item) => item.id === "a9"));
});

test("a message sent while the connection breaks is uncertain, never sent twice", async () => {
  const { there, here, id } = await linked("chat", { driver: { auto: ["open", "close"] } });
  const sending = here.links.call(id, "chat.send", { id: there.chatId, input: user("once"), options: { clientId: "c1" } });
  await until(() => there.agent().named("send").length, "the message to arrive");
  await there.host.stop();
  assert.deepEqual(await sending, { ok: true, value: { delivery: "uncertain" } });
  assert.equal(there.agent().named("send").length, 1);
});

test("a new chat whose answer was lost is not started twice", async () => {
  const { there, here, id } = await linked("full");
  const start = (once) => here.links.call(id, "chat.start", { workspaceId: "ws-1", runtime: "codex", once });
  const original = there.backend.start;
  there.backend.start = async (request) => {
    const started = await original(request);
    cut(there);
    return started;
  };
  assert.equal((await start("view-1")).ok, false, "the answer is lost");
  there.backend.start = original;
  assert.equal(there.fake.running(), 2);
  await until(() => here.links.list()[0].state === "online", "online again");
  const again = await start("view-1");
  assert.ok(again.ok, again.error);
  assert.deepEqual([again.value.key, there.fake.running()], ["pane-2", 2]);
  assert.equal((await start("view-2")).value.key, "pane-3");
  // As the view asks: made anew after a break, it still names the same start.
  const asked = () => it.remoteChat({ call: here.links.call.bind(here.links), onChatEvent: () => () => undefined }, id,
    { workspaceId: "ws-1", key: null, once: "view-1" }, () => undefined).open({ runtime: "codex" });
  assert.deepEqual([(await asked()).value.id, there.fake.running()], [again.value.snapshot.id, 3]);
});

test("a queued message taken back comes back, also when the connection breaks before the answer", async () => {
  const { there, call } = await linked("chat", { driver: { auto: ["open", "close"] } });
  there.agent().turn("t1");
  assert.ok((await there.registry.send(there.chatId, { text: "for later" }, { clientId: "c1" })).ok);
  const [queued] = there.registry.peek(there.chatId).current.queue;
  const original = there.registry.unqueue.bind(there.registry);
  let taken = 0;
  there.registry.unqueue = (...args) => { taken++; const result = original(...args); cut(there); return result; };
  const back = await call("chat.unqueue", { id: there.chatId, itemId: queued.id });
  assert.deepEqual([back.ok, back.value?.text, taken], [true, "for later", 1], back.error);
  assert.equal((await call("chat.unqueue", { id: there.chatId, itemId: queued.id })).ok, false, "a second wish is not the same one");
});

test("a message with pictures too large to come back stays where it is", async () => {
  const { there, here, call } = await linked("full", { driver: { auto: ["open", "close"], capabilities: { rewind: true, images: true } } });
  const bytes = new Uint8Array(11 * 1024 * 1024);
  bytes.set(Buffer.from("89504e470d0a1a0a", "hex"));
  const agent = there.agent();
  agent.turn("t1");
  const images = [{ name: "a.png", mime: "image/png", bytes }];
  assert.ok((await there.registry.send(there.chatId, { text: "big", images }, { clientId: "c1" })).ok);
  const queue = () => there.registry.peek(there.chatId).current.queue;
  const refused = await call("chat.unqueue", { id: there.chatId, itemId: queue()[0].id });
  assert.match(refused.error, /too large to come back/);
  assert.equal(queue().length, 1);
  agent.emit({ type: "item", item: { id: "u1", turnId: "t0", at: 1, type: "user", text: "old", delivery: "accepted", images: [{ id: "i", name: "a.png", mime: "image/png" }] } });
  assert.match((await call("chat.rewind", { id: there.chatId, itemId: "u1" })).error, /too large to come back/);
  assert.equal(agent.named("rewind").length, 0);
  assert.equal(here.links.list()[0].state, "online");
});

test("the start of a connection does not count as the computer being there", async () => {
  const { there, here } = await linked("chat");
  await here.links.saved();
  here.links.stop();
  await until(() => !there.host.guests()[0].online, "it to go");
  const seen = there.host.guests()[0].lastSeenAt;
  // What a recorded first message brings: a finished handshake, and no hello.
  const { publicKey, addresses } = JSON.parse(readFileSync(join(here.dir, "linked.json"), "utf8")).computers[0];
  const keys = it.loadOrCreateIdentity(here.dir);
  const streams = [];
  const alive = () => streams.filter((stream) => !stream.destroyed).length;
  closing.push(() => streams.forEach((stream) => stream.destroy()));
  for (let index = 0; index < 12; index++) streams.push(await it.dial({ publicKey: Buffer.from(publicKey, "base64"), addresses: addresses.slice(0, 1) }, keys));
  await until(() => alive() <= 8, "the oldest to go");
  assert.equal(alive(), 8);
  assert.deepEqual([there.host.guests()[0].online, there.host.guests()[0].lastSeenAt], [false, seen]);

  // The real one still gets in, says hello once, and is let go at the second.
  let looked = 0;
  const { overview } = there.backend;
  there.backend.overview = () => { looked++; return overview(); };
  const peer = new it.Peer(streams.at(-1), 1_000_000, { message() {}, close() {} });
  peer.send({ id: 1, method: "hello" });
  await until(() => there.host.guests()[0].online, "the hello");
  for (let index = 0; index < 20; index++) peer.send({ id: 2 + index, method: "hello" });
  await until(() => peer.closed, "the end");
  assert.equal(looked, 1);
});

test("silent connections from one address leave room for other computers", async () => {
  const there = await far();
  const { port, addresses } = it.decodeLink(there.host.invite("chat").value.link);
  let open = 0;
  const sockets = await Promise.all(Array.from({ length: 16 }, () => new Promise((done) => {
    const socket = connect(port, addresses[0], () => { open++; done(socket); });
    socket.on("close", () => { open--; }).on("error", () => undefined).resume();
  })));
  closing.push(() => sockets.forEach((socket) => socket.destroy()));
  await new Promise((done) => setTimeout(done, 300));
  assert.equal(open, 2);
});

test("the window gets only the events of a chat it reads", async () => {
  const { there, here, call } = await linked("chat");
  const forge = (id) => { for (const session of there.host.sessions) session.peer.send({ event: "chat", envelope: { id, seq: 1, event: { type: "patch", patch: {} } } }); };
  const arrived = async () => { await call("chat.follow", { id: "none" }); return here.events.splice(0).map(({ envelope }) => envelope.id); };
  forge(there.chatId);
  assert.deepEqual(await arrived(), []);
  await call("chat.snapshot", { id: "pane-1" });
  forge("another");
  forge(there.chatId);
  assert.deepEqual(await arrived(), [there.chatId]);
  await call("chat.unfollow", { id: there.chatId });
  forge(there.chatId);
  assert.deepEqual(await arrived(), []);
});

test("a form's own patterns do not reach the window, a field of that name does", () => {
  const { requests: [form] } = it.cleanSnapshot({ id: "c", requests: [{ id: "r", type: "elicitation", server: "s", message: "m", schema: {
    type: "object", required: ["pattern"], properties: { pattern: { type: "string", pattern: "(a+)+$" }, list: { type: "array", items: { pattern: "(b+)+$", minLength: 2 } } },
  } }] });
  assert.deepEqual(form.schema, { type: "object", required: ["pattern"], properties: { pattern: { type: "string" }, list: { type: "array", items: { minLength: 2 } } } });
});

test("a message that may have arrived goes back to the draft when a remote view stops, and only then", async () => {
  const answers = [];
  const make = (options) => {
    const client = new it.ChatClient({
      open: async () => ({ ok: true, value: it.cleanSnapshot({ id: "c", seq: 1, runtime: "codex", state: "idle" }) }),
      send: () => new Promise((done) => answers.push(done)), onEvent: () => () => undefined,
    }, { key: Math.random().toString(36), onReturned: () => assert.fail("not known to be lost"), schedule: (run) => run(), ...options });
    return client;
  };
  const uncertain = { ok: true, value: { delivery: "uncertain" } };
  const back = [];
  const client = make({ onUnsure: (input) => back.push(input.text) });
  await client.open(null, { runtime: "codex", cwd: "/x", paneId: null });
  for (const text of ["one", "two", "three"]) client.send(user(text));
  answers[0](uncertain);
  await until(() => client.getView().pending[0].status === "uncertain", "the first answer");
  assert.deepEqual(back, [], "still shown in the chat");
  client.stop();
  assert.deepEqual(back, ["one"]);
  answers[1](uncertain);
  answers[2]({ ok: true, value: { delivery: "accepted" } });
  await until(() => !client.getView().pending.length, "the other answers");
  assert.deepEqual(back, ["one", "two"], "and one that arrived does not come back");

  const local = make({});
  await local.open(null, { runtime: "codex", cwd: "/x", paneId: null });
  local.send(user("here"));
  answers[3](uncertain);
  await until(() => local.getView().pending[0].status === "uncertain", "the answer");
  local.stop();
  assert.equal(local.getView().pending.length, 1, "a chat on this computer is as before");
});

test("turned off, it stops listening also when that cannot be saved, and says so", async () => {
  const dir = mkdtempSync(join(temp, "switch-"));
  const file = join(dir, "host.json");
  const listened = [];
  const make = () => new it.HostSwitch(dir, async (enabled) => { listened.push([enabled, existsSync(file)]); });
  assert.equal(make().enabled, false);
  assert.ok((await make().set(true)).ok);
  assert.equal(make().enabled, true);
  assert.ok((await make().set(false)).ok);
  assert.deepEqual([make().enabled, listened.splice(0)], [false, [[true, true], [false, true]]], "it closes before it writes");

  // A folder in its place can be neither written nor removed as a file.
  mkdirSync(join(file, "x"), { recursive: true });
  const off = await make().set(false);
  assert.match(off.error, /off now, but this could not be saved/);
  assert.deepEqual(listened.splice(0), [[false, true]]);
  assert.match((await make().set(true)).error, /could not be saved, so it stays off/);
  assert.deepEqual(listened, []);
});

test("removed there: it is told, and its key opens nothing any more", async () => {
  const { there, here, id } = await linked("full");
  await there.host.remove(there.host.guests()[0].id);
  await until(() => here.links.list()[0].state === "removed", "removed");
  assert.deepEqual(JSON.parse(readFileSync(join(there.dir, "paired-devices.json"), "utf8")).devices, []);
  here.links.retry(id);
  await until(() => here.links.list()[0].state !== "removed", "a new try");
  assert.equal(there.host.guests().length, 0);
  assert.notEqual(here.links.list()[0].state, "online");
});

test("removed here: the other computer forgets this one", async () => {
  const { there, here, id } = await linked("full");
  await here.links.remove(id);
  await until(() => there.host.guests().length === 0, "the other side to forget it");
  assert.deepEqual(here.links.list(), []);
});

test("a second start of Studio connects to the same computers", async () => {
  const { there, here } = await linked("chat");
  await here.links.saved();
  here.links.stop();
  const again = here.make();
  again.start();
  await until(() => again.list()[0]?.state === "online" && again.list()[0].overview.chats.length, "the saved computer");
  assert.equal(there.host.guests().length, 1);
});

test("files and unknown skills of the sender never reach the agent; its pictures do", async () => {
  const { there, call } = await linked("full");
  const send = (input) => call("chat.send", { id: there.chatId, input, options: { clientId: Math.random().toString(36) } });
  const png = new Uint8Array(Buffer.from("89504e470d0a1a0a00", "hex"));
  assert.ok((await send({ text: "look", files: ["/etc/passwd"], images: [{ name: "a.png", mime: "image/png", bytes: png }] })).ok);
  const [input] = there.agent().named("send")[0].args;
  assert.equal(input.files, undefined);
  assert.deepEqual([...input.images[0].bytes], [...png]);
  assert.equal((await send({ text: "x", skill: { name: "evil", path: "/tmp/evil" } })).ok, false);
  assert.equal((await send({ text: "x", images: [{ name: "a", mime: "image/svg+xml", bytes: png }] })).ok, false);
});

test("what comes back is rebuilt: no web pictures, no frames, no pane, no foreign fields", () => {
  const snapshot = it.cleanSnapshot({
    id: "c", seq: 3, runtime: "nonsense", paneId: "pane-of-this-studio", cwd: "/x", title: "a\u202eb\u0007", state: "odd", capabilities: { files: true, mcpApps: true, fork: true },
    evil: 1, requests: [{ id: "r", type: "approval", options: "no" }], items: [
      { id: "1", type: "user", text: "t", at: 1, images: [{ id: "i", name: "n", mime: "image/png", url: "https://tracker.example/p.png" }] },
      { id: "2", type: "visual", at: 1, visual: { id: "v", kind: "html", title: "Page" } },
      { id: "3", type: "visual", at: 1, visual: { id: "v", kind: "card", title: "Files", card: { type: "gallery", images: [{ path: "/etc/x.png" }] } } },
      { id: "4", type: "tool", kind: "mcp", title: "T", status: "done", at: 1, mcp: { server: "s", tool: "t", resourceUri: "ui://x", result: {} } },
      { id: "5", type: "script", at: 1 }, null, { id: "6", type: "tool", changes: [{ path: 4 }], title: {}, at: "x" },
    ],
  });
  assert.equal(snapshot.evil, undefined);
  assert.deepEqual([snapshot.paneId, snapshot.runtime, snapshot.title, snapshot.state], [null, "claude", "ab", "failed"]);
  assert.deepEqual([snapshot.capabilities.files, snapshot.capabilities.mcpApps, snapshot.capabilities.fork], [false, false, false]);
  assert.equal(snapshot.items[0].images[0].url, undefined);
  assert.deepEqual(snapshot.items.map(({ type }) => type), ["user", "notice", "notice", "tool", "tool"]);
  assert.deepEqual(snapshot.items[3].mcp, { server: "s", tool: "t" });
  assert.equal(snapshot.items[4].title, "");
  const chart = it.cleanItem({ id: "7", type: "visual", at: 1, visual: { id: "v", kind: "card", title: "Tests", at: 1, card: { type: "chart", chart: "bar", x: ["a", "b"], series: [{ name: "n", values: [1, 2] }] } } });
  assert.equal(chart.visual.card.chart, "bar");
  const numbers = it.cleanItem({ id: "8", type: "visual", at: 1, visual: { id: "v", kind: "card", title: "N", at: 1, card: { type: "numbers", answer: { columns: ["a"], rows: [{ label: "r", values: [1] }] } } } });
  assert.equal(numbers.type, "visual");
});

test("a change of agent and a wait for a reset are shown, and nothing else about them comes over", async () => {
  const { there, call } = await linked("full");
  const notice = { id: "n", turnId: null, at: 1, type: "notice", level: "error", text: "Limit", limit: { label: "5-hour limit", resetsAt: 5 } };
  there.agent().emit({ type: "item", item: notice });
  for (const [method, params] of [["continueWith", { runtime: "claude" }], ["continueAtReset", { itemId: "n" }], ["cancelContinue", { paneId: "pane-1" }], ["continueTargets", {}]]) {
    assert.equal((await call(`chat.${method}`, { id: there.chatId, ...params })).ok, false, method);
  }
  assert.equal(there.registry.peekPane("pane-1").runtime, "codex");

  const items = [
    { id: "1", turnId: null, at: 1, type: "assistant", text: "old", streaming: false, past: "claude", file: "/x" },
    { id: "2", turnId: null, at: 2, type: "agent-switch", from: "claude", to: "codex", past: "nonsense" },
    { id: "3", turnId: null, at: 3, type: "agent-switch", from: "claude", to: "<b>" },
  ];
  const sent = it.snapshotFor("full", { ...there.registry.peek(there.chatId).snapshot(), items, continues: "past-1", continuesAt: 1_800_000_000_000 });
  assert.equal("continues" in sent, false);
  const shown = it.cleanSnapshot({ ...sent, continues: "past-1" });
  assert.equal("continues" in shown, false);
  assert.equal(shown.continuesAt, 1_800_000_000_000);
  assert.deepEqual(shown.items, [
    { id: "1", turnId: null, at: 1, past: "claude", type: "assistant", text: "old", streaming: false },
    { id: "2", turnId: null, at: 2, type: "agent-switch", from: "claude", to: "codex" },
  ]);
  // A time that no date can hold makes the view throw.
  for (const bad of ["soon", 1e99, NaN, null, {}]) assert.equal(it.cleanSnapshot({ id: "c", continuesAt: bad }).continuesAt, null);
});

test("the view of another computer's chat asks it for no other agent and no wait", async () => {
  const asked = [];
  const api = it.remoteChat({ call: async (...args) => { asked.push(args); return { ok: true }; }, onChatEvent: () => () => undefined }, "far", { workspaceId: "w", key: "pane-1", once: "o" }, () => undefined);
  for (const answer of [await api.continueWith("c", "claude"), await api.continueAtReset("c", "n"), await api.cancelContinue("pane-1")]) assert.equal(answer.ok, false);
  assert.deepEqual(await api.continueTargets(), []);
  assert.deepEqual(asked, []);
});

test("a long chat arrives shortened, and the rest page by page", () => {
  const items = Array.from({ length: 60 }, (_, index) => ({ id: `i${index}`, turnId: null, at: index, type: "assistant", text: "x".repeat(150_000), streaming: false }));
  const fitted = it.fitItems(items);
  assert.equal(fitted.cut, true);
  assert.ok(fitted.items.length > 10 && fitted.items.length < 40);
  assert.equal(fitted.items.at(-1).id, "i59");
});

test("a chat that is behind reads it again after a catch-up, and one that is not does nothing", async () => {
  let reads = 0;
  let send;
  const base = it.cleanSnapshot({ id: "c", seq: 5, runtime: "codex", items: [], state: "idle" });
  const client = new it.ChatClient({
    snapshot: async () => { reads++; return { ...base, seq: reads === 1 ? 5 : 9 }; }, onEvent: (listener) => { send = listener; return () => undefined; },
  }, { key: "k3", onReturned: () => undefined, schedule: (run) => run() });
  await client.open("c", { runtime: "codex", cwd: "/x", paneId: null });
  send(it.catchUpEvent("c", 5));
  await new Promise((done) => setTimeout(done, 5));
  assert.equal(reads, 1);
  send(it.catchUpEvent("c", 9));
  await until(() => client.getView().snapshot.seq === 9, "the second read");
  assert.equal(reads, 2);
});

let failed = 0;
for (const [name, run] of cases) {
  try {
    await run();
    console.log(`PASS ${name}`);
  } catch (error) {
    failed++;
    console.log(`FAIL ${name}\n     ${error.stack}`);
  }
  for (const close of closing.splice(0).reverse()) await close();
}
rmSync(temp, { recursive: true, force: true });
console.log(failed ? `${failed} failed` : `${cases.length} passed`);
process.exit(failed ? 1 : 0);
