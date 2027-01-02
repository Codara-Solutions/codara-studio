#!/usr/bin/env node
"use strict";

// The chat engine (src/main/chat-engine) against a scripted driver: one chat
// per pane and one owner per session, the queue, delivery that is never
// repeated, requests answered once, crashes, and every close race.
//
//   node scripts/test-chat-engine.cjs [name filter]

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { build } = require("esbuild");
const clock = require("./fake-clock.cjs").installFakeClock();
const { createFakeDriver, deferred } = require("./chat-engine-fake-driver.cjs");

const ROOT = path.resolve(__dirname, "..");
const OUT = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "codara-chat-engine-"));
process.on("exit", () => fs.rmSync(OUT, { recursive: true, force: true }));

let mod;
const tests = [];
const test = (name, run) => tests.push([name, run]);
// Node runs setTimeout(0) after 1 ms.
const tick = (ms = 1) => clock.advance(ms);
const ok = (result) => { assert.equal(result.ok, true, result.error); return result.value; };
const refused = (result, pattern) => { assert.equal(result.ok, false, "expected a refusal"); assert.match(result.error, pattern); };
const text = (value) => ({ text: value });
const user = (id, value, at = 1, more = {}) => ({ id, turnId: null, at, type: "user", text: value, delivery: "accepted", ...more });
const said = (id, value, at = 1, turnId = null) => ({ id, turnId, at, type: "assistant", text: value, streaming: false });
const card = (id, at = 5) => ({ id, title: id, at, kind: "html" });

function memoryStore() {
  const saved = new Map();
  const key = (runtime, id) => `${runtime}/${id}`;
  const copy = (chat) => ({ queue: [...chat.queue], uncertain: [...chat.uncertain], visuals: structuredClone(chat.visuals) });
  return {
    saved,
    load: async (runtime, id) => copy(saved.get(key(runtime, id)) ?? mod.emptyStoredChat()),
    save: async (runtime, id, chat) => { saved.set(key(runtime, id), copy(chat)); },
    forget: async (runtime, id) => { saved.delete(key(runtime, id)); },
  };
}

function setup(options = {}) {
  const fake = createFakeDriver(options);
  const store = options.store ?? memoryStore();
  const world = { options, fake, store, events: [], logs: [], released: 0, prepared: 0, gate: null, visuals: [] };
  world.registry = new mod.ChatRegistry({
    store,
    loadDriver: async () => (options.noDriver ? null : fake.driver),
    prepare: async (request) => {
      world.prepared++;
      if (world.gate) await world.gate.promise;
      if (options.prepareFails) throw new Error(options.prepareFails);
      return { binary: "/bin/agent", env: {}, launchArgs: ["--flag"], accountProfileId: "account", release: () => { world.released++; } };
    },
    publish: (envelope) => world.events.push(envelope),
    log: (message) => world.logs.push(message),
    listVisuals: async () => world.visuals,
    ...options.deps,
  });
  world.request = (more = {}) => ({ runtime: "codex", cwd: "/work", paneId: "pane", ...more });
  world.open = async (more) => {
    const opening = world.registry.open(world.request(more));
    await tick();
    return ok(await opening);
  };
  world.snap = async (id) => world.registry.snapshot(id);
  /** What a renderer that started from `snapshot` would show now. */
  world.replay = (snapshot) => world.events.filter((entry) => entry.id === snapshot.id && entry.seq > snapshot.seq)
    .reduce((state, envelope) => {
      assert.equal(envelope.seq, state.seq + 1, "events are numbered without a gap");
      return mod.applyChatEvent(state, envelope);
    }, snapshot);
  return world;
}

/** Opens a chat and gets it into turn t1 with one accepted message. */
async function working(options) {
  const world = setup({ auto: ["open", "close", "configure", "send", "stop"], ...options });
  world.chat = await world.open(options?.request);
  world.process = world.fake.last;
  ok(await world.registry.send(world.chat.id, text("first"), { clientId: "c1" }));
  world.process.turn("t1");
  return world;
}

// ---- Opening ---------------------------------------------------------------

test("a missing driver, a refusal and a failed launch are clear results", async () => {
  let world = setup({ noDriver: true });
  refused(await world.registry.open(world.request()), /cannot run Codex in Chat.*Terminal/);
  assert.equal(await world.registry.forPane("pane"), null);
  world = setup({ refusal: "Codex 1.0 is too old." });
  refused(await world.registry.open(world.request()), /too old/);
  assert.equal(world.released, 1, "the account is released");
  world = setup({ prepareFails: "Cannot find codex." });
  refused(await world.registry.open(world.request()), /Cannot find codex/);
  assert.equal(world.fake.processes.length, 0);
});

test("a double open starts one process and returns one chat", async () => {
  const world = setup({ auto: ["close"] });
  const both = [world.registry.open(world.request()), world.registry.open(world.request())];
  await tick();
  assert.equal(world.fake.processes.length, 1);
  assert.equal((await world.registry.forPane("pane")).state, "starting");
  world.fake.last.pending("open").resolve(world.fake.last.session);
  const [first, second] = await Promise.all(both);
  assert.equal(ok(first).id, ok(second).id);
  assert.equal(ok(first).state, "idle");
  // A reloaded window asks again with what it knew before.
  assert.equal(ok(await world.registry.open(world.request())).id, ok(first).id);
  assert.equal(world.fake.processes.length, 1);
});

test("a pane refuses a second session, and a session a second owner, from start to close", async () => {
  const world = setup({ auto: [] });
  const opening = world.registry.open(world.request({ nativeSessionId: "s1" }));
  await tick();
  refused(await world.registry.open(world.request({ paneId: "other", nativeSessionId: "s1" })), /already open/);
  refused(await world.registry.open(world.request({ nativeSessionId: "s2" })), /already has an open chat/);
  refused(await world.registry.open(world.request({ runtime: "claude" })), /already has an open chat/);
  world.fake.last.pending("open").resolve(world.fake.last.session);
  const { id } = ok(await opening);
  refused(await world.registry.open(world.request({ paneId: "other", nativeSessionId: "s1" })), /already open/);
  const closing = world.registry.close(id);
  await tick();
  refused(await world.registry.open(world.request({ paneId: "other", nativeSessionId: "s1" })), /already open/);
  world.fake.last.pending("close").resolve({ nativeSessionId: "s1", settings: { model: "m" } });
  const handoff = ok(await closing);
  assert.deepEqual(handoff, { runtime: "codex", nativeSessionId: "s1", cwd: "/work", settings: { model: "m" }, accountProfileId: "account" });
  world.fake.auto.add("open");
  assert.equal((await world.open({ paneId: "other", nativeSessionId: "s1" })).state, "idle");
});

test("a new session is claimed when the agent names it, and a claimed one ends the chat", async () => {
  const world = setup();
  await world.open();
  world.fake.last.emit({ type: "patch", patch: { nativeSessionId: "s1" } });
  refused(await world.registry.open(world.request({ paneId: "other", nativeSessionId: "s1" })), /already open/);
  const second = await world.open({ paneId: "other" });
  world.fake.last.emit({ type: "patch", patch: { nativeSessionId: "s1" } });
  const failed = await world.snap(second.id);
  assert.equal(failed.state, "failed");
  assert.match(failed.error, /already open/);
  await tick();
  assert.equal(world.fake.running(), 1, "the second process was ended");
});

test("opening while the pane's chat closes waits until its process is gone", async () => {
  const world = setup({ auto: ["open"] });
  const first = await world.open({ nativeSessionId: "s1" });
  const old = world.fake.last;
  const closing = world.registry.close(first.id);
  await tick();
  const reopening = world.registry.open(world.request({ nativeSessionId: "s1" }));
  const twice = world.registry.open(world.request({ nativeSessionId: "s1" }));
  await tick(20_000);
  assert.equal(world.fake.processes.length, 1, "never two processes on one session");
  refused(await world.registry.open(world.request({ paneId: "other", nativeSessionId: "s1" })), /already open/);
  old.pending("close").resolve({ nativeSessionId: "s1", settings: {} });
  ok(await closing);
  await tick();
  const next = ok(await reopening);
  assert.notEqual(next.id, first.id);
  assert.equal(ok(await twice).id, next.id);
  assert.equal(world.fake.processes.length, 2);
  assert.equal((await world.registry.forPane("pane")).id, next.id);
});

test("a chat that will not close keeps its pane and session", async () => {
  const world = setup({ auto: ["open"] });
  const first = await world.open({ nativeSessionId: "s1" });
  const closing = world.registry.close(first.id);
  await tick();
  const reopening = world.registry.open(world.request({ nativeSessionId: "s1" }));
  await tick();
  world.fake.last.pending("close").reject(new Error("still there"));
  refused(await closing, /not confirmed/);
  await tick();
  refused(await reopening, /not confirmed/);
  assert.equal((await world.registry.forPane("pane")).id, first.id);
  refused(await world.registry.open(world.request({ paneId: "other", nativeSessionId: "s1" })), /already open/);
  world.fake.auto.add("close");
  ok(await world.registry.close(first.id));
  assert.equal(world.released, 1);
});

// ---- Closing races ---------------------------------------------------------

test("closing during starting aborts the driver and leaves nothing running", async () => {
  const world = setup({ auto: ["close"] });
  const opening = world.registry.open(world.request());
  await tick();
  const { id } = await world.registry.forPane("pane");
  const closing = world.registry.close(id);
  await tick();
  assert.equal(world.fake.last.context.signal.aborted, true);
  world.fake.last.pending("open").reject(new Error("aborted"));
  refused(await opening, /closed before/);
  ok(await closing);
  assert.equal(world.released, 1);
  assert.equal(await world.registry.forPane("pane"), null);
});

test("a start that finishes after the close still has its process ended", async () => {
  const world = setup({ auto: ["close"] });
  const opening = world.registry.open(world.request());
  await tick();
  const closing = world.registry.close((await world.registry.forPane("pane")).id);
  await tick();
  world.fake.last.pending("open").resolve(world.fake.last.session);
  refused(await opening, /closed before/);
  ok(await closing);
  assert.equal(world.fake.running(), 0);
});

test("closing before the process starts means it never starts", async () => {
  const world = setup();
  world.gate = deferred();
  const opening = world.registry.open(world.request());
  await tick();
  const closing = world.registry.close((await world.registry.forPane("pane")).id);
  world.gate.resolve();
  refused(await opening, /closed before/);
  ok(await closing);
  assert.equal(world.fake.processes.length, 0);
  assert.equal(world.released, 1);
});

test("a driver that ignores the abort is reported, then ended when it does answer", async () => {
  const world = setup({ auto: ["close"] });
  const opening = world.registry.open(world.request({ nativeSessionId: "s1" }));
  await tick();
  const closing = world.registry.close((await world.registry.forPane("pane")).id);
  await tick(5_000);
  refused(await closing, /not confirmed/);
  refused(await world.registry.open(world.request({ paneId: "other", nativeSessionId: "s1" })), /already open/);
  world.fake.last.pending("open").resolve(world.fake.last.session);
  await opening;
  await tick();
  assert.equal(world.fake.running(), 0);
  assert.equal(await world.registry.forPane("pane"), null);
});

test("an exit while starting fails the start even if open() never answers", async () => {
  const world = setup({ auto: [] });
  const opening = world.registry.open(world.request());
  await tick();
  world.fake.last.exit({ expected: false, message: "Codex needs you to sign in." });
  await tick(2_000);
  refused(await opening, /sign in/);
  assert.equal(await world.registry.forPane("pane"), null);
  assert.equal(world.released, 1);
});

test("close refuses mid-turn and over background work unless forced", async () => {
  const world = await working();
  const { registry, chat, process } = world;
  refused(await registry.close(chat.id), /still working/);
  process.end("t1");
  process.background = [{ id: "b", title: "npm run dev" }];
  refused(await registry.close(chat.id), /npm run dev/);
  process.background = [];
  const [one, two] = await Promise.all([registry.close(chat.id), registry.close(chat.id)]);
  assert.deepEqual(ok(one), ok(two));
  assert.equal(process.named("close").length, 1);
  refused(await registry.close(chat.id), /no longer open/);
  assert.equal(world.events.at(-1).event.patch.state, "closed");
});

test("a forced close stops the turn, waits for the exit, and keeps the queue for next time", async () => {
  const world = await working({ request: { nativeSessionId: "s1" }, auto: ["open", "configure", "send"] });
  const { registry, chat, process } = world;
  ok(await registry.send(chat.id, { text: "later", images: [{ name: "a", mime: "image/png", bytes: new Uint8Array([1]) }] }, { clientId: "c2" }));
  let closed = false;
  const closing = registry.close(chat.id, { force: true }).then((result) => { closed = true; return result; });
  await tick();
  assert.equal(process.named("stop").length, 1);
  assert.equal(process.named("close").length, 0);
  process.end("t1", "stopped");
  process.pending("stop").resolve();
  await tick(60_000);
  assert.equal(closed, false, "only the driver's word that the process is gone ends a close");
  assert.equal(process.named("send").length, 1, "nothing queued is sent to a closing agent");
  process.pending("close").resolve({ nativeSessionId: "s1", settings: {} });
  ok(await closing);
  world.fake.auto.add("close");
  const again = await world.open({ nativeSessionId: "s1" });
  assert.deepEqual(again.queue.map((entry) => [entry.text, entry.imageCount]), [["later", 1]]);
  await tick(60_000);
  assert.equal(world.fake.last.named("send").length, 0, "a restored queue waits for the user");
  assert.deepEqual([...ok(await registry.unqueue(again.id, again.queue[0].id)).images[0].bytes], [1]);
});

test("a stop that hangs does not hold up a forced close", async () => {
  const world = await working({ auto: ["open", "close", "configure", "send"] });
  const closing = world.registry.close(world.chat.id, { force: true });
  await tick(2_000);
  ok(await closing);
});

test("a message sent while closing is refused; one on its way when the process dies is uncertain", async () => {
  const world = setup({ auto: ["open", "stop"] });
  const chat = await world.open();
  const sending = world.registry.send(chat.id, text("hello"), { clientId: "c1" });
  await tick();
  refused(await world.registry.close(chat.id), /still working/);
  const closing = world.registry.close(chat.id, { force: true });
  await tick();
  refused(await world.registry.send(chat.id, text("more")), /closing/);
  world.fake.last.pending("close").resolve({ nativeSessionId: "s", settings: {} });
  await tick();
  assert.equal(ok(await sending).delivery, "uncertain");
  ok(await closing);
});

test("the process exiting ends a close whose driver never answers", async () => {
  const world = setup({ auto: ["open"] });
  const chat = await world.open();
  const closing = world.registry.close(chat.id);
  await tick();
  world.fake.last.exit({ expected: true });
  await tick(2_000);
  ok(await closing);
  assert.equal(world.released, 1);
});

test("events after the exit or the close change nothing", async () => {
  const world = await working();
  const { registry, chat, process } = world;
  process.exit();
  const failed = await world.snap(chat.id);
  const seen = world.events.length;
  process.emit({ type: "item", item: said("late", "late") });
  process.turn("t9");
  process.exit();
  assert.equal(world.events.length, seen);
  assert.deepEqual(await world.snap(chat.id), failed);
  ok(await registry.close(chat.id));
  const after = world.events.length;
  process.emit({ type: "item", item: said("later", "later") });
  assert.equal(world.events.length, after);
});

test("quitting ends every chat, refuses new ones, and is bounded", async () => {
  const world = await working();
  await world.open({ paneId: "two" });
  world.fake.auto.delete("open");
  void world.registry.open(world.request({ paneId: "three" }));
  await tick();
  const [, , starting] = world.fake.processes;
  const quitting = world.registry.closeAll(2_000);
  await tick();
  refused(await world.registry.open(world.request({ paneId: "four" })), /closing/);
  assert.equal(starting.context.signal.aborted, true);
  starting.pending("open").reject(new Error("aborted"));
  await tick(500);
  assert.equal(await quitting, 0);
  assert.equal(world.fake.running(), 0);
  assert.equal(world.released, 3);

  const stuck = setup({ auto: ["open"] });
  await stuck.open();
  const bounded = stuck.registry.closeAll(2_000);
  await tick(2_000);
  assert.equal(await bounded, 1);
});

// ---- Crashes ---------------------------------------------------------------

test("an unexpected exit mid-turn fails clearly, keeps the message, and frees the session", async () => {
  const world = await working({ request: { nativeSessionId: "s1" } });
  const { registry, chat, process } = world;
  ok(await registry.send(chat.id, text("queued"), { clientId: "c2" }));
  process.emit({ type: "item", item: { ...said("a1", ""), turnId: "t1", streaming: true } });
  process.emit({ type: "delta", itemId: "a1", text: "half" });
  process.emit({ type: "item", item: { id: "x", turnId: "t1", at: 1, type: "tool", kind: "command", title: "ls", status: "running" } });
  process.emit({ type: "request", request: { id: "r", turnId: "t1", at: 1, type: "plan", text: "a\u202Eb", options: [] } });
  assert.equal((await world.snap(chat.id)).requests[0].text, "a[U+202E]b", "what nobody could see is written out");
  process.exit({ expected: false });
  const snapshot = await world.snap(chat.id);
  assert.equal(snapshot.state, "failed");
  assert.match(snapshot.error, /Codex stopped unexpectedly/);
  assert.equal(snapshot.turnId, null);
  assert.deepEqual(snapshot.requests, []);
  assert.deepEqual(snapshot.items.map((item) => item.text ?? item.status), ["first", "half", "stopped"]);
  assert.equal(snapshot.items[1].streaming, false);
  assert.deepEqual(world.replay(chat), snapshot);
  assert.equal(world.released, 1);
  refused(await registry.send(chat.id, text("x")), /unexpectedly/);
  refused(await registry.stop(chat.id), /unexpectedly/);
  const again = await world.open({ nativeSessionId: "s1" });
  assert.equal(again.state, "idle");
  assert.deepEqual(again.queue.map((entry) => entry.text), ["queued"]);
});

test("an exit the agent meant, while idle, closes the chat", async () => {
  const world = setup();
  const chat = await world.open();
  world.fake.last.exit({ expected: true });
  await tick();
  assert.equal(await world.snap(chat.id), null);
  assert.equal(world.events.at(-1).event.patch.state, "closed");
});

test("a driver that reports failure has its process ended", async () => {
  const world = setup();
  const chat = await world.open();
  world.fake.last.emit({ type: "patch", patch: { state: "failed", error: "Protocol broke." } });
  assert.equal((await world.snap(chat.id)).error, "Protocol broke.");
  await tick();
  assert.equal(world.fake.running(), 0);
  assert.equal(world.released, 1);
});

test("a chat that crashed before it had a session hands its queue to the next one", async () => {
  const world = await working();
  ok(await world.registry.send(world.chat.id, text("queued")));
  world.process.exit();
  const again = await world.open();
  assert.deepEqual(again.queue.map((entry) => entry.text), ["queued"]);
});

test("an ended chat without a session keeps its messages for the pane until one opens", async () => {
  const world = setup({ auto: ["open", "close"] });
  const chat = await world.open();
  const sending = world.registry.send(chat.id, text("precious"), { clientId: "c1" });
  await tick();
  ok(await world.registry.send(chat.id, text("next")));
  world.fake.last.exit();
  ok(await sending);
  // The Restart button closes the failed chat before it opens another.
  ok(await world.registry.close(chat.id, { force: true }));
  world.options.prepareFails = "Codex is not installed.";
  refused(await world.registry.open(world.request()), /not installed/);
  world.options.prepareFails = null;
  const again = await world.open();
  assert.deepEqual(again.items.map((item) => [item.text, item.delivery]), [["precious", "uncertain"]]);
  assert.deepEqual([again.queue.map((entry) => entry.text), again.queueHeld], [["next"], true]);
  ok(await world.registry.unqueue(again.id, again.queue[0].id));
  ok(await world.registry.dismiss(again.id, "user:c1"));
  ok(await world.registry.close(again.id));
  const last = await world.open();
  assert.deepEqual([last.items, last.queue], [[], []], "handed over once");
});

test("a start that fails before it read the saved queue leaves it alone", async () => {
  const world = await working({ request: { nativeSessionId: "s1" } });
  ok(await world.registry.send(world.chat.id, text("queued")));
  ok(await world.registry.close(world.chat.id, { force: true }));
  const saved = () => world.store.saved.get("codex/s1").queue.map((entry) => entry.input.text);
  world.options.prepareFails = "Codex is not installed.";
  refused(await world.registry.open(world.request({ nativeSessionId: "s1" })), /not installed/);
  assert.deepEqual(saved(), ["queued"]);
  world.options.prepareFails = null;
  world.gate = deferred();
  const opening = world.registry.open(world.request({ nativeSessionId: "s1" }));
  await tick();
  const closing = world.registry.close((await world.registry.forPane("pane")).id);
  world.gate.resolve();
  refused(await opening, /closed before/);
  ok(await closing);
  assert.deepEqual(saved(), ["queued"]);
  world.gate = null;
  const { load } = world.store;
  world.store.load = async () => { throw new Error("EIO"); };
  const blind = await world.open({ nativeSessionId: "s1" });
  assert.deepEqual(blind.queue, []);
  ok(await world.registry.close(blind.id));
  assert.deepEqual(saved(), ["queued"], "what could not be read is not replaced");
  world.store.load = load;
  assert.deepEqual((await world.open({ nativeSessionId: "s1" })).queue.map((entry) => entry.text), ["queued"]);
});

// ---- Sending ---------------------------------------------------------------

test("a sent message shows at once, then as accepted, and the chat works until the turn ends", async () => {
  const world = setup();
  const chat = await world.open();
  const sending = world.registry.send(chat.id, { text: "hi", images: [{ name: "p.png", mime: "image/png", bytes: new Uint8Array([1, 2]) }] }, { clientId: "c1" });
  await tick();
  let snapshot = await world.snap(chat.id);
  assert.equal(snapshot.state, "working");
  assert.equal(snapshot.items[0].delivery, "sending");
  assert.equal(snapshot.items[0].images[0].url, "data:image/png;base64,AQI=");
  world.fake.last.pending("send").resolve();
  assert.equal(ok(await sending).delivery, "accepted");
  assert.equal((await world.snap(chat.id)).state, "working", "accepted, and its turn has not begun");
  world.fake.last.turn("t1");
  world.fake.last.end("t1");
  snapshot = await world.snap(chat.id);
  assert.equal(snapshot.state, "idle");
  assert.equal(snapshot.items[0].delivery, "accepted");
  assert.deepEqual(world.replay(chat), snapshot);
});

test("an accepted message that starts no turn leaves the chat idle", async () => {
  const world = setup({ auto: ["open", "close", "send"] });
  const chat = await world.open();
  ok(await world.registry.send(chat.id, text("/status")));
  await tick(30_000);
  assert.equal((await world.snap(chat.id)).state, "idle");
  ok(await world.registry.send(chat.id, text("/status")));
  world.fake.last.emit({ type: "patch", patch: { state: "idle" } });
  assert.equal((await world.snap(chat.id)).state, "idle");
});

test("a refused message leaves nothing behind and can be tried again with its id", async () => {
  const world = setup();
  const chat = await world.open();
  const first = world.registry.send(chat.id, text("hi"), { clientId: "c1" });
  await tick();
  world.fake.last.pending("send").reject(new Error("Image too large."));
  refused(await first, /Image too large/);
  assert.deepEqual((await world.snap(chat.id)).items, []);
  assert.equal((await world.snap(chat.id)).state, "idle");
  world.fake.auto.add("send");
  assert.equal(ok(await world.registry.send(chat.id, text("hi"), { clientId: "c1" })).delivery, "accepted");
});

test("one clientId is one message, however often it is sent", async () => {
  const world = setup();
  const chat = await world.open();
  const send = () => world.registry.send(chat.id, text("hi"), { clientId: "c1" });
  const [a, b] = [send(), send()];
  await tick();
  world.fake.last.pending("send").resolve();
  assert.deepEqual([ok(await a), ok(await b), ok(await send())].map((entry) => entry.delivery), ["accepted", "accepted", "accepted"]);
  assert.equal(world.fake.last.named("send").length, 1);
  world.fake.last.turn("t1");
  const queued = () => world.registry.send(chat.id, text("next"), { clientId: "c2" });
  ok(await queued());
  ok(await queued());
  assert.equal((await world.snap(chat.id)).queue.length, 1);
});

test("an uncertain message is marked, kept over a restart, and never sent again", async () => {
  const world = setup({ auto: ["open", "close"] });
  const chat = await world.open({ nativeSessionId: "s1" });
  const sending = world.registry.send(chat.id, text("deploy"), { clientId: "c1" });
  await tick();
  world.fake.last.pending("send").reject(new mod.DeliveryUncertainError("no answer"));
  assert.equal(ok(await sending).delivery, "uncertain");
  assert.equal(ok(await world.registry.send(chat.id, text("deploy"), { clientId: "c1" })).delivery, "uncertain");
  await tick(120_000);
  assert.equal(world.fake.last.named("send").length, 1);
  world.fake.last.exit();
  let again = await world.open({ nativeSessionId: "s1" });
  assert.deepEqual(again.items.map((item) => [item.text, item.delivery]), [["deploy", "uncertain"]]);
  await tick(60_000);
  assert.equal(world.fake.last.named("send").length, 0);
  // The agent's own history shows it did arrive.
  ok(await world.registry.close(again.id));
  world.fake.history = [user("h1", "deploy", Date.now())];
  again = await world.open({ nativeSessionId: "s1" });
  assert.deepEqual(again.items.map((item) => [item.id, item.delivery]), [["h1", "accepted"]]);
});

test("the agent's copy of a message becomes the item already shown", async () => {
  const world = setup({ auto: ["open", "close", "send"] });
  const chat = await world.open();
  ok(await world.registry.send(chat.id, text("by id"), { clientId: "c1" }));
  world.fake.last.turn("t1");
  world.fake.last.emit({ type: "item", item: user("n1", "rewritten", 9, { clientId: "c1", turnId: "t1" }) });
  world.fake.last.emit({ type: "item", item: said("a", "ok") });
  world.fake.last.end("t1");
  ok(await world.registry.send(chat.id, text("by text"), { clientId: "c2" }));
  world.fake.last.emit({ type: "item", item: user("n2", "by text") });
  world.fake.last.end("t2");
  world.fake.last.emit({ type: "item", item: user("n3", "from elsewhere") });
  const { items } = await world.snap(chat.id);
  assert.deepEqual(items.map((item) => [item.id, item.text]),
    [["user:c1", "by id"], ["a", "ok"], ["user:c2", "by text"], ["n3", "from elsewhere"]]);
  assert.equal(items[0].turnId, "t1");
  const rewinding = world.registry.rewind(chat.id, "user:c1");
  await tick();
  assert.deepEqual(world.fake.last.pending("rewind").args, ["n1"], "the driver hears its own id");
  world.fake.last.pending("rewind").resolve(text("by id"));
  assert.equal(ok(await rewinding).text, "by id");
  assert.deepEqual((await world.snap(chat.id)).items, []);
});

test("a repeat from the agent settles a message that was uncertain", async () => {
  const world = setup();
  const chat = await world.open({ nativeSessionId: "s1" });
  const sending = world.registry.send(chat.id, text("hi"), { clientId: "c1" });
  await tick();
  world.fake.last.pending("send").reject(new mod.DeliveryUncertainError());
  ok(await sending);
  world.fake.last.emit({ type: "item", item: user("n1", "hi") });
  assert.equal((await world.snap(chat.id)).items[0].delivery, "accepted");
  await tick();
  assert.deepEqual(world.store.saved.get("codex/s1").uncertain, []);
});

test("a message the driver reports as not delivered says so, also after the agent took it", async () => {
  for (const before of [false, true]) {
    const world = await working({ request: { nativeSessionId: "s1" } });
    const { registry, chat, process } = world;
    const steering = registry.send(chat.id, text("also"), { steer: true, clientId: "c2" });
    await tick();
    const dropped = () => process.emit({ type: "item", item: user("c2", "also", 2, { clientId: "c2", delivery: "failed", turnId: "t1" }) });
    if (before) dropped();
    process.pending("steer")[before ? "reject" : "resolve"](new mod.DeliveryUncertainError());
    ok(await steering);
    if (!before) dropped();
    assert.equal((await world.snap(chat.id)).items.find((item) => item.clientId === "c2").delivery, "failed");
    await tick();
    assert.deepEqual(world.store.saved.get("codex/s1")?.uncertain ?? [], []);
  }
});

test("an uncertain message comes back at its place, and not at all once dismissed", async () => {
  const world = setup();
  const lost = { id: "q", clientId: "c1", at: 500_000, input: text("continue") };
  world.store.saved.set("codex/s1", { queue: [], uncertain: [lost], visuals: {} });
  world.fake.history = [user("u1", "continue", 1_000), said("a1", "one", 1_000), user("u2", "later", 900_000), said("a2", "two", 900_001)];
  let chat = await world.open({ nativeSessionId: "s1" });
  assert.deepEqual(chat.items.map((item) => item.id), ["u1", "a1", "user:c1", "u2", "a2"]);
  refused(await world.registry.dismiss(chat.id, "u1"), /not waiting/);
  ok(await world.registry.dismiss(chat.id, "user:c1"));
  assert.deepEqual(world.replay(chat).items.map((item) => item.id), ["u1", "a1", "u2", "a2"]);
  ok(await world.registry.close(chat.id));
  chat = await world.open({ nativeSessionId: "s1" });
  assert.deepEqual(chat.items.map((item) => item.id), ["u1", "a1", "u2", "a2"]);
});

test("old text without a time is no proof that a message arrived", async () => {
  const world = setup();
  const lost = { id: "q", clientId: "c1", at: Date.now() - 3_000, input: text("continue") };
  world.store.saved.set("codex/s1", { queue: [], uncertain: [lost], visuals: {} });
  world.fake.history = [user("u1", "continue", Date.now(), { timeUnknown: true }), said("a1", "one", Date.now())];
  const chat = await world.open({ nativeSessionId: "s1" });
  assert.deepEqual(chat.items.map((item) => [item.id, item.delivery]), [["u1", "accepted"], ["a1", undefined], ["user:c1", "uncertain"]]);
});

test("input the agent cannot take is refused before it is shown", async () => {
  const world = setup({ capabilities: { images: false, files: false } });
  const chat = await world.open();
  refused(await world.registry.send(chat.id, { text: "", images: [{ name: "a", mime: "image/png", bytes: new Uint8Array(1) }] }), /pictures/);
  refused(await world.registry.send(chat.id, { text: "", files: ["/a"] }), /files/);
  assert.deepEqual((await world.snap(chat.id)).items, []);
  refused(await world.registry.send("nope", text("x")), /no longer open/);
});

// ---- Queue -----------------------------------------------------------------

test("messages queue while the agent works and go out one per turn, in order", async () => {
  const world = await working();
  const { registry, chat, process } = world;
  for (const word of ["second", "third"]) assert.equal(ok(await registry.send(chat.id, text(word))).delivery, "queued");
  assert.deepEqual((await world.snap(chat.id)).queue.map((entry) => entry.text), ["second", "third"]);
  process.end("t1");
  assert.equal((await world.snap(chat.id)).state, "working", "the next message is about to go");
  // Sent in the gap: it must not overtake the queue.
  assert.equal(ok(await registry.send(chat.id, text("fourth"))).delivery, "queued");
  await tick();
  assert.deepEqual(process.named("send").map((call) => call.args[0].text), ["first", "second"]);
  process.turn("t2");
  process.end("t2");
  await tick();
  process.turn("t3");
  assert.deepEqual(process.named("send").map((call) => call.args[0].text), ["first", "second", "third"]);
  assert.deepEqual((await world.snap(chat.id)).queue.map((entry) => entry.text), ["fourth"]);
});

test("a turn the agent starts by itself keeps the queue waiting", async () => {
  const world = await working();
  ok(await world.registry.send(world.chat.id, text("second")));
  world.process.end("t1");
  world.process.turn("t2");
  await tick(1_000);
  assert.equal(world.process.named("send").length, 1);
  world.process.end("t2");
  await tick();
  assert.equal(world.process.named("send").length, 2);
});

test("stop and a failed turn hold the queue until a later turn succeeds", async () => {
  for (const status of ["stopped", "error"]) {
    const world = await working();
    const { registry, chat, process } = world;
    ok(await registry.send(chat.id, text("second")));
    if (status === "stopped") ok(await registry.stop(chat.id));
    process.end("t1", status);
    await tick(60_000);
    assert.equal(process.named("send").length, 1);
    assert.equal((await world.snap(chat.id)).state, "idle");
    assert.equal(ok(await registry.send(chat.id, text("fix"))).delivery, "accepted");
    process.turn("t2");
    process.end("t2");
    await tick();
    assert.deepEqual(process.named("send").map((call) => call.args[0].text), ["first", "fix", "second"]);
  }
});

test("a turn the agent begins by itself does not release what a stop held", async () => {
  const world = await working();
  const { registry, chat, process } = world;
  const sent = () => process.named("send").map((call) => call.args[0].text);
  ok(await registry.send(chat.id, text("second")));
  ok(await registry.stop(chat.id));
  process.end("t1", "stopped");
  process.turn("woken");
  process.end("woken");
  await tick();
  assert.deepEqual(sent(), ["first"]);
  assert.equal((await world.snap(chat.id)).queueHeld, true);
  ok(await registry.send(chat.id, text("go on")));
  process.turn("t2");
  process.end("t2");
  await tick();
  assert.deepEqual(sent(), ["first", "go on", "second"]);
});

test("a message written into a turn the agent began after a stop goes out when it ends", async () => {
  const world = await working();
  const { registry, chat, process } = world;
  ok(await registry.stop(chat.id));
  process.end("t1", "stopped");
  process.turn("woken");
  ok(await registry.send(chat.id, text("next")));
  process.end("woken");
  await tick();
  assert.deepEqual(process.named("send").map((call) => call.args[0].text), ["first", "next"]);
});

test("a queued message is recorded before it is sent, so a dead app never repeats it", async () => {
  const fresh = setup({ auto: ["open", "close"] });
  const chat = await fresh.open({ nativeSessionId: "s1" });
  const process = fresh.fake.last;
  process.turn("t1");
  ok(await fresh.registry.send(chat.id, text("second"), { clientId: "c2" }));
  process.end("t1");
  await tick();
  process.pending("send");
  const saved = fresh.store.saved.get("codex/s1");
  assert.deepEqual([saved.queue.length, saved.uncertain.map((entry) => entry.clientId)], [0, ["c2"]]);
  // The next Studio reads what this one left.
  const next = setup({ store: fresh.store, auto: ["open", "close", "send"] });
  const again = await next.open({ nativeSessionId: "s1" });
  assert.deepEqual(again.items.map((item) => item.delivery), ["uncertain"]);
  await tick(60_000);
  assert.equal(next.fake.last.named("send").length, 0);
});

test("a queued message the agent refuses goes back to the front and says why", async () => {
  const world = await working();
  const { registry, chat, process } = world;
  for (const word of ["second", "third"]) ok(await registry.send(chat.id, text(word)));
  world.fake.auto.delete("send");
  process.end("t1");
  await tick();
  process.pending("send").reject(new Error("Limit reached."));
  await tick(60_000);
  const snapshot = await world.snap(chat.id);
  assert.deepEqual(snapshot.queue.map((entry) => entry.text), ["second", "third"]);
  assert.match(snapshot.items.at(-1).text, /Limit reached/);
  assert.equal(snapshot.state, "idle");
  assert.equal(process.named("send").length, 2);
});

test("unqueue returns the message once, and only while it waits", async () => {
  const world = await working();
  const { registry, chat, process } = world;
  ok(await registry.send(chat.id, { text: "second", files: ["/a"] }, { clientId: "c2" }));
  const [{ id }] = (await world.snap(chat.id)).queue;
  assert.deepEqual(ok(await registry.unqueue(chat.id, id)), { text: "second", files: ["/a"] });
  refused(await registry.unqueue(chat.id, id), /already sent/);
  ok(await registry.send(chat.id, text("second again"), { clientId: "c2" }));
  const again = (await world.snap(chat.id)).queue[0].id;
  process.end("t1");
  await tick();
  refused(await registry.unqueue(chat.id, again), /already sent/);
  assert.equal(process.named("send").length, 2);
});

test("the queue is bounded", async () => {
  const world = await working();
  for (let i = 0; i < 50; i++) ok(await world.registry.send(world.chat.id, text(`${i}`)));
  refused(await world.registry.send(world.chat.id, text("one more")), /Too much/);
});

test("a queued message can be edited and moved, and its pictures stay", async () => {
  const world = await working({ request: { nativeSessionId: "s1" } });
  const { registry, chat, process } = world;
  const picture = { name: "p.png", mime: "image/png", bytes: new Uint8Array([1, 2]) };
  ok(await registry.send(chat.id, { text: "a", images: [picture] }));
  ok(await registry.send(chat.id, text("b")));
  const queue = async () => (await world.snap(chat.id)).queue;
  const [a, b] = await queue();
  assert.equal(a.images[0].url, "data:image/png;base64,AQI=");
  ok(await registry.reorderQueue(chat.id, [b.id, a.id]));
  assert.deepEqual((await queue()).map((entry) => entry.text), ["b", "a"]);
  for (const wrong of [[a.id], [a.id, a.id], [a.id, b.id, "x"], []]) refused(await registry.reorderQueue(chat.id, wrong), /queue changed/);
  ok(await registry.editQueued(chat.id, a.id, text("a2")));
  assert.equal((await queue())[1].imageCount, 1);
  refused(await registry.editQueued(chat.id, b.id, text(" ")), /Write a message/);
  ok(await registry.editQueued(chat.id, a.id, { text: "a2", files: ["/f"], skill: { name: "s" } }));
  assert.deepEqual([(await queue())[1].files, (await queue())[1].skill], [["/f"], { name: "s" }]);
  ok(await registry.editQueued(chat.id, a.id, { text: "a3", images: [] }));
  assert.equal((await queue())[1].files, undefined);
  assert.deepEqual((await queue()).map((entry) => [entry.id, entry.text, entry.imageCount]), [[b.id, "b", 0], [a.id, "a3", 0]]);
  await tick();
  assert.deepEqual(world.store.saved.get("codex/s1").queue.map((entry) => entry.input.text), ["b", "a3"]);
  process.end("t1");
  await tick();
  assert.equal(process.named("send").at(-1).args[0].text, "b");
  refused(await registry.editQueued(chat.id, b.id, text("late")), /already sent/);
  refused(await registry.reorderQueue(chat.id, [b.id, a.id]), /queue changed/);
  assert.deepEqual(world.replay(chat), await world.snap(chat.id));
});

test("the snapshot says when the queue waits for the user", async () => {
  const world = await working();
  const { registry, chat, process } = world;
  const held = async () => (await world.snap(chat.id)).queueHeld === true;
  ok(await registry.stop(chat.id));
  process.end("t1", "stopped");
  assert.equal(await held(), false, "nothing is waiting");
  process.turn("t2");
  ok(await registry.send(chat.id, text("a")));
  process.end("t2", "error");
  assert.equal(await held(), true);
  ok(await registry.send(chat.id, text("go")));
  process.turn("t3");
  world.fake.auto.delete("send");
  process.end("t3");
  assert.equal(await held(), false);
  await tick();
  process.pending("send").reject(new Error("no"));
  await tick();
  assert.equal(await held(), true, "a refused message waits too");
  const [{ id }] = (await world.snap(chat.id)).queue;
  ok(await registry.unqueue(chat.id, id));
  assert.equal(await held(), false);
  assert.deepEqual(world.replay(chat), await world.snap(chat.id));
});

test("turns keep their times and how they ended, the newest ones only", async () => {
  const world = await working();
  const { chat, process } = world;
  const started = Date.now();
  await tick(5_000);
  process.end("t1", "error");
  assert.deepEqual((await world.snap(chat.id)).turns.t1, { startedAt: started, endedAt: started + 5_000, status: "error" });
  for (let i = 0; i < 250; i++) {
    process.turn(`n${i}`);
    process.end(`n${i}`);
  }
  process.turn("last");
  const { turns } = await world.snap(chat.id);
  assert.equal(Object.keys(turns).length, 200);
  assert.deepEqual([turns.t1, turns.last.status, turns.n249.status], [undefined, "running", "done"]);
  process.exit();
  assert.equal((await world.snap(chat.id)).turns.last.status, "error");
});

test("background work is stopped by item, where the agent can", async () => {
  const world = setup({ auto: ["open", "close", "stopBackground"] });
  const chat = await world.open();
  ok(await world.registry.stopBackground(chat.id, ["x"]));
  ok(await world.registry.stopBackground(chat.id));
  assert.deepEqual(world.fake.last.named("stopBackground").map((call) => call.args), [[["x"]], [undefined]]);
  const plain = setup({ capabilities: { stopBackground: false } });
  refused(await plain.registry.stopBackground((await plain.open()).id), /cannot stop/);
});

test("Studio can look at a chat from its creation without changing it", async () => {
  const seen = [];
  const world = setup({ history: long(400), deps: { opened: (chat) => seen.push([chat.phase, chat.pid, world.fake.processes.length]) } });
  const { id } = await world.open();
  assert.deepEqual(seen, [["starting", null, 0]]);
  const chat = world.registry.peek(id);
  assert.equal(world.registry.peekPane("pane"), chat);
  assert.deepEqual([chat.pid, chat.account, chat.current === chat.current], [999_999_999, "account", true]);
  world.fake.last.exit();
  assert.equal(chat.pid, null);
  assert.deepEqual([world.registry.peek("no"), world.registry.peekPane("no")], [null, null]);
});

// ---- Steering --------------------------------------------------------------

test("steer joins the running turn, and queues where it cannot", async () => {
  let world = await working({ auto: ["open", "close", "send", "steer"] });
  assert.equal(ok(await world.registry.send(world.chat.id, text("also"), { steer: true })).delivery, "accepted");
  assert.equal((await world.snap(world.chat.id)).items.at(-1).steered, true);
  assert.equal(world.process.named("steer").length, 1);
  world = await working({ capabilities: { steer: false } });
  assert.equal(ok(await world.registry.send(world.chat.id, text("also"), { steer: true })).delivery, "queued");
});

test("a message sent while the chat is only compacted waits, and is no steer", async () => {
  for (const typed of [true, false]) for (const status of ["done", "error", "stopped"]) {
    const world = setup({ auto: ["open", "close", "send", "steer"] });
    const { registry } = world;
    const chat = await world.open();
    const process = world.fake.last;
    const item = (more) => process.emit({ type: "item", item: { turnId: "t1", at: 1, ...more } });
    const compacting = typed ? registry.send(chat.id, text("/compact"), { clientId: "c1" }) : registry.compact(chat.id);
    await tick();
    process.turn("t1");
    item({ id: "k", type: "compact", status: "running" });
    item({ id: "s", type: "assistant", text: "A subagent beside it", streaming: false, parentId: "agent" });
    assert.equal(ok(await registry.send(chat.id, text("do X"), { steer: true, clientId: "c2" })).delivery, "queued");
    item({ id: "k", type: "compact", status: status === "done" ? "done" : "error" });
    process.end("t1", status);
    if (!typed) process.pending("compact")[status === "done" ? "resolve" : "reject"](new Error("Overloaded"));
    await compacting;
    await tick();
    const { items, queueHeld } = await world.snap(chat.id);
    assert.equal(process.named("steer").length, 0);
    if (status === "stopped") assert.equal(queueHeld, true, "the user stopped it");
    else {
      const sent = items.find((each) => each.text === "do X");
      assert.deepEqual([sent?.steered, queueHeld ?? false], [undefined, false], `${typed} ${status}`);
    }
  }
});

test("a /compact that joined running work does not keep the next message from it", async () => {
  const { registry, chat, process } = await working({ auto: ["open", "close", "send", "steer"] });
  ok(await registry.send(chat.id, text("/compact"), { steer: true }));
  assert.equal(ok(await registry.send(chat.id, text("stop that"), { steer: true })).delivery, "accepted");
  assert.equal(process.named("steer").length, 2);
});

test("a steer the turn outran is sent as its own message, once", async () => {
  const world = await working();
  const { registry, chat, process } = world;
  const steering = registry.send(chat.id, text("also"), { steer: true, clientId: "c2" });
  await tick();
  process.end("t1");
  process.pending("steer").reject(new Error("no active turn"));
  assert.equal(ok(await steering).delivery, "accepted");
  assert.deepEqual(process.named("send").map((call) => call.args[0].text), ["first", "also"]);
  assert.equal((await world.snap(chat.id)).items.filter((item) => item.text === "also").length, 1);
});

test("an uncertain steer is not sent again", async () => {
  const world = await working();
  const steering = world.registry.send(world.chat.id, text("also"), { steer: true });
  await tick();
  world.process.end("t1");
  world.process.pending("steer").reject(new mod.DeliveryUncertainError());
  assert.equal(ok(await steering).delivery, "uncertain");
  await tick(60_000);
  assert.equal(world.process.named("send").length, 1);
});

// ---- Stop, requests, settings ----------------------------------------------

test("stop waits for a message on its way and stops the turn it starts", async () => {
  const world = setup({ auto: ["open", "close"] });
  const chat = await world.open();
  const process = world.fake.last;
  const sending = world.registry.send(chat.id, text("oops"));
  await tick();
  const stopping = Promise.all([world.registry.stop(chat.id), world.registry.stop(chat.id)]);
  await tick();
  assert.equal(process.named("stop").length, 0);
  process.pending("send").resolve();
  await sending;
  process.turn("t1");
  await tick();
  assert.equal(process.named("stop").length, 1);
  process.end("t1", "stopped");
  process.pending("stop").resolve();
  for (const result of await stopping) ok(result);
  ok(await world.registry.stop(chat.id));
  assert.equal(process.named("stop").length, 1, "nothing to stop");
});

test("a turn that finishes while it is being stopped still holds the queue", async () => {
  const world = await working({ auto: ["open", "close", "send"] });
  ok(await world.registry.send(world.chat.id, text("second")));
  const stopping = world.registry.stop(world.chat.id);
  await tick();
  world.process.end("t1", "done");
  world.process.pending("stop").resolve();
  ok(await stopping);
  await tick(60_000);
  assert.equal(world.process.named("send").length, 1);
});

const approval = (id = "r1") => ({
  id, turnId: "t1", at: 1, type: "approval", kind: "command", title: "rm", options: [
    { id: "yes", label: "Allow", role: "allow" }, { id: "no", label: "Deny", role: "deny" }],
});

test("a request is answered exactly once, with a choice it offered", async () => {
  const world = await working();
  const { registry, chat, process } = world;
  process.emit({ type: "request", request: approval() });
  assert.equal((await world.snap(chat.id)).state, "waiting");
  refused(await registry.respond(chat.id, "r1", { type: "approval", optionId: "maybe" }), /not offered/);
  refused(await registry.respond(chat.id, "r1", { type: "question", answers: {} }), /does not fit/);
  const answer = () => registry.respond(chat.id, "r1", { type: "approval", optionId: "yes" });
  const first = answer();
  refused(await answer(), /already answered/);
  await tick();
  assert.equal((await world.snap(chat.id)).state, "working");
  process.pending("respond").reject(new Error("busy"));
  refused(await first, /busy/);
  assert.equal((await world.snap(chat.id)).state, "waiting", "not delivered: it can be answered again");
  const second = answer();
  await tick();
  process.pending("respond").resolve();
  ok(await second);
  refused(await answer(), /already answered/);
  assert.deepEqual((await world.snap(chat.id)).requests, []);
  assert.equal(process.named("respond").length, 2);
});

test("an uncertain answer is not repeated, and a new request may reuse an id", async () => {
  const world = await working();
  const { registry, chat, process } = world;
  process.emit({ type: "request", request: approval() });
  let answering = registry.respond(chat.id, "r1", { type: "approval", optionId: "no" });
  await tick();
  process.pending("respond").reject(new mod.DeliveryUncertainError());
  refused(await answering, /may not have received/);
  refused(await registry.respond(chat.id, "r1", { type: "approval", optionId: "no" }), /already answered/);
  process.emit({ type: "request", request: approval() });
  answering = registry.respond(chat.id, "r1", { type: "approval", optionId: "no" });
  await tick();
  process.emit({ type: "request-closed", id: "r1" });
  process.emit({ type: "request", request: { ...approval(), title: "second" } });
  process.pending("respond").resolve();
  ok(await answering);
  assert.deepEqual((await world.snap(chat.id)).requests.map((request) => request.title), ["second"]);
});

test("a request ends with its turn, and questions check their answers", async () => {
  const world = await working();
  const { registry, chat, process } = world;
  process.emit({ type: "request", request: { id: "q", turnId: "t1", at: 1, type: "question", questions: [
    { id: "one", text: "?", options: [{ id: "a", label: "A" }], multiple: false, allowOther: false },
    { id: "free", text: "?", options: [], multiple: false, allowOther: true }] } });
  const reply = (answers, more) => registry.respond(chat.id, "q", { type: "question", answers, ...more });
  refused(await reply({ other: ["a"] }), /does not fit/);
  refused(await reply({ one: ["b"] }), /not offered/);
  refused(await reply({ free: ["x", "y"] }), /one answer/);
  const declining = reply({}, { declined: true });
  await tick();
  assert.equal(process.pending("respond").args[1].declined, true);
  process.end("t1", "error");
  assert.deepEqual((await world.snap(chat.id)).requests, []);
  process.pending("respond").resolve();
  ok(await declining);
});

test("settings are checked, applied in order, and before the message that follows", async () => {
  const world = setup({ auto: ["open", "close", "send"], capabilities: { fastMode: false } });
  const chat = await world.open();
  const process = world.fake.last;
  refused(await world.registry.configure(chat.id, { fastMode: true }), /fast mode/);
  refused(await world.registry.configure(chat.id, { permissionMode: "yolo" }), /permission mode/);
  const change = world.registry.configure(chat.id, { model: "big" });
  const sending = world.registry.send(chat.id, text("hi"));
  await tick();
  assert.equal(process.named("send").length, 0);
  process.pending("configure").resolve();
  ok(await change);
  ok(await sending);
  assert.equal((await world.snap(chat.id)).settings.model, "big");
  const failing = world.registry.configure(chat.id, { model: "none" });
  await tick();
  process.pending("configure").reject(new Error("No such model."));
  refused(await failing, /No such model/);
  assert.equal((await world.snap(chat.id)).settings.model, "big");
});

test("a setting shows what the agent runs with, not what was asked", async () => {
  const world = setup({ auto: ["open", "close"] });
  const chat = await world.open({ settings: { model: "a", effort: "low" } });
  const change = world.registry.configure(chat.id, { effort: "max" });
  await tick();
  world.fake.last.emit({ type: "patch", patch: { settings: { model: "a", effort: "medium" } } });
  world.fake.last.pending("configure").resolve();
  ok(await change);
  assert.equal((await world.snap(chat.id)).settings.effort, "medium");
});

test("a message written while the chat goes back after a stop is sent once it is back", async () => {
  const world = await working();
  const { registry, chat, process } = world;
  ok(await registry.stop(chat.id));
  process.end("t1", "stopped");
  const rewinding = registry.rewind(chat.id, "user:c1");
  await tick();
  assert.equal(ok(await registry.send(chat.id, text("do Y"), { clientId: "c2" })).delivery, "queued");
  process.pending("rewind").resolve(text("first"));
  ok(await rewinding);
  await tick();
  assert.deepEqual((await world.snap(chat.id)).items.map((item) => item.text), ["do Y"]);
});

test("rewind, fork and compact need an idle agent that supports them", async () => {
  const world = await working();
  const { registry, chat, process } = world;
  for (const result of [registry.rewind(chat.id, "user:c1"), registry.fork(chat.id), registry.compact(chat.id)]) {
    refused(await result, /Wait for the agent/);
  }
  process.end("t1");
  const forking = registry.fork(chat.id);
  refused(await registry.compact(chat.id), /Wait for the agent/);
  assert.equal(ok(await registry.send(chat.id, text("queued"))).delivery, "queued");
  await tick();
  process.pending("fork").resolve({ nativeSessionId: "s2" });
  assert.equal(ok(await forking).nativeSessionId, "s2");
  await tick();
  assert.equal(process.named("send").length, 2, "the queue moves on after it");
  const plain = setup({ capabilities: { compact: false } });
  refused(await plain.registry.compact((await plain.open()).id), /cannot compact/);
});

// ---- Events, history and visuals -------------------------------------------

test("text deltas are joined, kept in order, and never lost to a snapshot", async () => {
  const world = await working();
  const { chat, process } = world;
  process.emit({ type: "item", item: { ...said("a", ""), turnId: "t1", streaming: true } });
  const before = world.events.length;
  for (const letter of "hello") process.emit({ type: "delta", itemId: "a", text: letter });
  assert.equal(world.events.length, before);
  await tick(50);
  assert.deepEqual(world.events.slice(before).map((entry) => entry.event), [{ type: "delta", itemId: "a", text: "hello" }]);
  process.emit({ type: "delta", itemId: "a", text: " you" });
  assert.equal((await world.snap(chat.id)).items.at(-1).text, "hello you");
  process.emit({ type: "delta", itemId: "a", text: "!" });
  process.emit({ type: "item", item: said("b", "next") });
  assert.deepEqual(world.events.slice(-2).map((entry) => entry.event.type), ["delta", "item"]);
  process.emit({ type: "delta", itemId: "a", text: "stale" });
  process.emit({ type: "item", item: said("a", "final") });
  await tick(50);
  assert.equal((await world.snap(chat.id)).items.at(-2).text, "final");
  process.emit({ type: "something-new", data: 1 });
  process.emit({ type: "delta", itemId: "unknown", text: "x" });
  assert.deepEqual(world.replay(chat), await world.snap(chat.id));
});

test("drivers cannot set the engine's own fields", async () => {
  const world = await working();
  world.process.emit({ type: "patch", patch: { state: "closed", queue: [{ id: "x" }], title: "T", commands: [{ name: "c", kind: "command" }] } });
  const snapshot = await world.snap(world.chat.id);
  assert.deepEqual([snapshot.state, snapshot.queue, snapshot.title, snapshot.commands.length], ["working", [], "T", 1]);
});

const long = (count) => Array.from({ length: count }, (_, index) => said(`i${index}`, `${index}`, index + 1));
const asked = (count) => long(count).map((item, index) => index % 10 ? item : user(item.id, item.text, item.at));

test("a long history is served in pages and stays consistent", async () => {
  const world = setup({ history: asked(650) });
  const chat = await world.open();
  assert.equal(chat.items.length, 300);
  assert.equal(chat.items[0].id, "i350");
  assert.equal(chat.earlier, true);
  world.fake.last.emit({ type: "item", item: said("i10", "changed", 11) });
  assert.deepEqual(world.replay(chat).items, chat.items, "a view that has no such item leaves it out");
  assert.equal(world.replay({ ...chat, items: asked(650) }).items[10].text, "changed", "one that still shows it follows");
  let page = ok(await world.registry.earlier(chat.id, "i350"));
  assert.deepEqual([page.items.length, page.items[0].id, page.earlier], [100, "i250", true]);
  assert.equal(ok(await world.registry.earlier(chat.id, "i350")).items[0].id, "i250", "asked twice, the same page");
  while (page.earlier) page = ok(await world.registry.earlier(chat.id, page.items[0].id));
  assert.equal(page.items[0].id, "i0");
  assert.equal((await world.snap(chat.id)).items.length, 300, "a new snapshot is bounded again");
  refused(await world.registry.earlier(chat.id, "nope"), /no longer/);
  await tick();
});

/** The renderer's own client on this engine. `frame` applies what has arrived. */
async function viewer(world, chatId = null) {
  const errors = [];
  const frames = [];
  const listeners = new Set();
  const { publish } = world.registry.deps;
  world.registry.deps.publish = (envelope) => { publish(envelope); for (const listener of listeners) listener(envelope); };
  const api = new Proxy(world.registry, { get: (target, name) => name === "onEvent"
    ? (listener) => { listeners.add(listener); return () => listeners.delete(listener); }
    : typeof target[name] === "function" ? target[name].bind(target) : target[name] });
  const client = new mod.ChatClient(api, { key: `view${Math.random()}`, onReturned() {}, onError: (error) => errors.push(error), schedule: (run) => frames.push(run) });
  const opening = client.open(chatId, world.request());
  await tick();
  await opening;
  const frame = async () => { for (const run of frames.splice(0)) run(); await tick(); };
  return { client, errors, frame, ids: () => client.getView().snapshot.items.map((item) => item.id), view: () => client.getView().snapshot };
}


test("another reader of a long chat takes nothing from the view that is open", async () => {
  const world = setup({ auto: ["open", "close", "configure", "rewind"], history: asked(350) });
  const one = await viewer(world);
  assert.equal(one.ids()[0], "i50");
  for (let i = 350; i < 400; i++) world.fake.last.emit({ type: "item", item: said(`i${i}`, "new", i) });
  await one.frame();
  await world.registry.forPane("pane");
  world.fake.last.emit({ type: "item", item: said("i60", "changed", 61) });
  await one.client.loadEarlier();
  await one.frame();
  assert.deepEqual([one.errors, one.ids()[0], one.view().earlier], [[], "i0", false]);
  assert.deepEqual([one.ids().length, one.view().items[60].text], [400, "changed"]);
  ok(await world.registry.rewind(one.view().id, "i20"));
  await one.frame();
  assert.equal(one.ids().at(-1), "i19");
  const two = await viewer(world, one.view().id);
  assert.deepEqual([two.ids().length, two.view().earlier], [20, false], "a remounted view is not blank");
});

test("a rewind past everything on screen shows what is left", async () => {
  const world = setup({ auto: ["open", "close", "configure", "rewind"], history: asked(700) });
  const { client, ids, view, frame, errors } = await viewer(world);
  assert.equal(ids()[0], "i400");
  ok(await world.registry.rewind(view().id, "i400"));
  await frame();
  assert.deepEqual([ids().length, ids().at(-1), view().earlier, errors], [300, "i399", true, []]);
  client.stop();
});

test("a rewind to the oldest loaded message first reads what came before it", async () => {
  const world = setup({ auto: ["open", "close", "configure", "rewind"], history: [user("n0", "hi", 100), said("n1", "yes", 101)] });
  const chat = await world.open();
  world.fake.last.emit({ type: "patch", patch: { earlier: true } });
  const rewinding = world.registry.rewind(chat.id, "n0");
  await tick();
  world.fake.last.pending("earlier").resolve({ items: long(2), earlier: false });
  ok(await rewinding);
  assert.deepEqual((await world.snap(chat.id)).items.map((item) => item.id), ["i0", "i1"]);
});

test("an open chat stays small however long it runs, and can be read back to its start", async () => {
  const world = setup({ auto: ["open", "close", "configure"] });
  const { client, ids, view, frame, errors } = await viewer(world);
  const all = asked(3_000);
  let most = 0;
  for (const [index, item] of all.entries()) {
    world.fake.last.emit({ type: "item", item });
    if (index % 25) continue;
    await frame();
    most = Math.max(most, view().items.length, world.registry.peekPane("pane").current.items.length);
  }
  await frame();
  assert.ok(most <= 425, `held ${most} items`);
  assert.equal(view().items[0].type, "user", "whole turns go");
  client.follow(false);
  while (view().earlier) await client.loadEarlier();
  world.fake.last.emit({ type: "item", item: said("end", "end") });
  await frame();
  assert.deepEqual([ids().length, ids()[0], errors], [3_001, "i0", []], "nothing goes while it is being read");
  assert.deepEqual(ids().slice(0, 3_000), all.map((item) => item.id));
  client.follow(true);
  assert.ok(ids().length <= 400);
});

const agentRow = (id, rest = {}) => ({ id, turnId: "t1", at: 1, type: "tool", kind: "subagent", title: id, status: "running", background: true, ...rest });
const stepOf = (parentId, id, rest = {}) => ({ id, turnId: "t2", at: 1, type: "tool", kind: "command", title: id, status: "done", parentId, ...rest });

test("a chat opens with the whole of a long last turn, its message included", async () => {
  const world = setup({ history: [...asked(200), user("u1", "go"), ...long(700).map((item) => ({ ...item, id: `t${item.id}` }))] });
  const { items, earlier } = await world.open();
  assert.deepEqual([items[0].id, items.length, earlier], ["u1", 701, true]);
});

test("a subagent with more steps than the chat holds stays in the list, and nothing of it shows as the parent's", async () => {
  const world = setup({ auto: ["open", "close", "configure", "rewind"] });
  const { client, view, frame, ids } = await viewer(world);
  const emit = (item) => world.fake.last.emit({ type: "item", item });
  const parent = [user("u1", "go"), agentRow("docs"), said("a1", "It runs.")];
  parent.forEach(emit);
  for (let i = 0; i < 900; i++) emit(stepOf("docs", `s${i}`, i === 899 ? { status: "error" } : {}));
  emit({ ...said("late", "The subagent's words."), parentId: "docs" });
  await frame();
  const rows = { runtime: "claude", asking: new Set(), canStopBackground: true };
  const looks = (snapshot) => {
    const turns = mod.createTimeline()({ items: snapshot.items, active: false, turns: snapshot.turns });
    assert.deepEqual(turns.map((turn) => [turn.key, turn.failures, turn.blocks.map((block) => block.type)]), [["u1", 0, ["agents", "item"]]]);
    const [row] = mod.chatAgentRows(snapshot.items, null, rows);
    assert.deepEqual([row.id, row.status, row.activity], ["native-docs", "working", "s899"]);
    assert.ok(snapshot.items.length <= 505, `held ${snapshot.items.length} items`);
    assert.equal(snapshot.earlier, false, "steps that went are no earlier turns");
  };
  looks(view());
  looks(await world.snap(view().id));
  // It ends, its row leaves the window, and a message sets it to work again.
  emit(agentRow("docs", { status: "done", endedAt: 2 }));
  for (const item of asked(450)) emit(item);
  await frame();
  assert.ok(!ids().includes("docs"));
  emit(agentRow("docs", { resumedAt: 9 }));
  await frame();
  await frame();
  assert.equal(mod.chatAgentRows(view().items, null, rows)[0]?.status, "working");
  assert.deepEqual(ids().filter((id) => parent.some((item) => item.id === id)), ["u1", "docs", "a1"], "with its whole turn, in order");
  assert.equal(view().earlier, false);
  ok(await world.registry.rewind(view().id, "u1"));
  await frame();
  assert.deepEqual([ids(), (await world.snap(view().id)).items], [[], []], "going back takes the steps that had left too");
});

test("a reopened chat shows the parent's turns, not the end of its subagent", async () => {
  const world = setup({ history: [user("u1", "go"), agentRow("docs", { status: "stopped" }), ...Array.from({ length: 700 }, (_, i) => stepOf("docs", `s${i}`)), said("a1", "It runs.")] });
  const { items, earlier } = await world.open();
  assert.deepEqual(items.filter((item) => !item.parentId).map((item) => item.id), ["u1", "docs", "a1"]);
  assert.deepEqual([items.length, earlier], [303, false]);
});

test("output still arriving for work that left the window is kept", async () => {
  const world = await working();
  const tool = { id: "x", turnId: "t1", at: 1, type: "tool", kind: "command", title: "serve", status: "running", output: "a" };
  world.process.emit({ type: "item", item: tool });
  for (const item of asked(450)) world.process.emit({ type: "item", item });
  world.process.emit({ type: "delta", itemId: "x", text: "b" });
  await tick(50);
  assert.equal(ok(await world.registry.earlier(world.chat.id, "i0")).items.at(-1).output, "ab");
  world.process.emit({ type: "item", item: { ...tool, status: "done", output: "y".repeat(200_000) + "END" } });
  const { output } = ok(await world.registry.earlier(world.chat.id, "i0")).items.at(-1);
  assert.ok(output.length < 66_000 && output.endsWith("END"));
  assert.match(output, /\[134467 characters left out\]/);
});

test("history the agent still holds is fetched once and joined on", async () => {
  const world = setup({ history: long(3).map((item) => ({ ...item, id: `n${item.id}`, at: 100 })) });
  const chat = await world.open();
  world.fake.last.emit({ type: "patch", patch: { earlier: true } });
  assert.equal((await world.snap(chat.id)).earlier, true);
  const both = [world.registry.earlier(chat.id, "ni0"), world.registry.earlier(chat.id, "ni0")];
  await tick();
  assert.equal(world.fake.last.named("earlier").length, 1);
  world.fake.last.pending("earlier").resolve({ items: long(2), earlier: false });
  for (const result of await Promise.all(both)) assert.deepEqual(ok(result).items.map((item) => item.id), ["i0", "i1"]);
  assert.equal(ok(await world.registry.earlier(chat.id, "i0")).earlier, false);
});

test("a window that reloads while the chat starts sees the gap and reads again", async () => {
  const world = setup({ auto: ["close"], history: long(2) });
  const opening = world.registry.open(world.request());
  await tick();
  const early = await world.registry.forPane("pane");
  assert.deepEqual([early.state, early.items.length], ["starting", 0]);
  world.fake.last.pending("open").resolve(world.fake.last.session);
  ok(await opening);
  assert.ok(world.events[0].seq > early.seq + 1);
});

test("a saved conversation is readable before its agent runs", async () => {
  const world = setup({ auto: ["close"], history: long(2) });
  const opening = world.registry.open(world.request({ nativeSessionId: "s1" }));
  await tick();
  const early = await world.registry.forPane("pane");
  world.fake.last.context.historyRead();
  assert.ok(world.events.at(-1).seq > early.seq + 1, "a view that waits reads again");
  const shown = await world.registry.forPane("pane");
  assert.deepEqual([shown.state, shown.items.map((item) => item.id)], ["starting", ["i0", "i1"]]);
  const said = world.events.length;
  world.fake.last.pending("open").resolve(world.fake.last.session);
  assert.deepEqual(ok(await opening).items.map((item) => item.id), ["i0", "i1"]);
  assert.ok(world.events[said].seq > shown.seq + 1);
});

test("huge tool output is clipped", async () => {
  const world = await working();
  const tool = { id: "x", turnId: "t1", at: 1, type: "tool", kind: "command", title: "yes", status: "running", output: "" };
  world.process.emit({ type: "item", item: tool });
  for (let i = 0; i < 5; i++) {
    world.process.emit({ type: "delta", itemId: "x", text: "y".repeat(100_000) });
    await tick(50);
  }
  assert.ok((await world.snap(world.chat.id)).items.at(-1).output.length <= 400_000);
  assert.equal((await world.snap(world.chat.id)).items.at(-1).outputTruncated, true);
  world.process.emit({ type: "item", item: { ...tool, status: "done", output: "a".repeat(400_000) + "END" } });
  const { output } = (await world.snap(world.chat.id)).items.at(-1);
  assert.ok(output.length < 263_000 && output.endsWith("END"));
});

test("visuals join the pane's chat and come back in the same place", async () => {
  const world = await working({ request: { nativeSessionId: "s1" } });
  const { registry, chat, process } = world;
  assert.equal(registry.showVisual("other", card("v0")), false);
  process.emit({ type: "item", item: { ...said("a", "one"), turnId: "t1" } });
  assert.equal(registry.showVisual("pane", card("v1")), true);
  process.emit({ type: "item", item: { ...said("b", "two"), turnId: "t1" } });
  assert.equal(registry.showVisual("pane", { ...card("v1"), title: "again" }), true);
  assert.deepEqual((await world.snap(chat.id)).items.map((item) => item.id), ["user:c1", "a", "visual:v1", "b"]);
  process.end("t1");
  ok(await registry.close(chat.id));
  assert.equal(registry.showVisual("pane", card("v2")), false);

  world.visuals = [card("v1")];
  const turn = (id, value) => ({ ...said(id, value, 1), turnId: "t1" });
  world.fake.history = [user("h", "first", 1, { turnId: "t1" }), turn("a", "one"), turn("b", "two")];
  let again = await world.open({ nativeSessionId: "s1" });
  assert.deepEqual(again.items.map((item) => item.id), ["h", "a", "visual:v1", "b"], "by item id");
  ok(await registry.close(again.id));
  world.fake.history = [user("item-1", "first", 1, { turnId: "t1" }), turn("item-2", "one"), turn("item-3", "two")];
  again = await world.open({ nativeSessionId: "s1" });
  assert.deepEqual(again.items.map((item) => item.id), ["item-1", "item-2", "visual:v1", "item-3"], "by place in its turn");

  const rewinding = registry.rewind(again.id, "item-1");
  await tick();
  world.fake.last.pending("rewind").resolve(text("first"));
  ok(await rewinding);
  assert.deepEqual((await world.snap(again.id)).items, []);
  ok(await registry.close(again.id));
  world.fake.history = [];
  assert.deepEqual((await world.open({ nativeSessionId: "s1" })).items, [], "a rewound visual stays away");
});

test("a page is drawn while its call is written, and the finished one takes its place", async () => {
  const world = await working();
  const { registry, chat, process } = world;
  const items = async () => (await world.snap(chat.id)).items.filter((item) => item.type === "visual");
  const call = (id, status) => process.emit({ type: "item", item: { id, turnId: "t1", at: 1, type: "tool", kind: "mcp", title: "codara_html_render", status } });
  const write = (itemId, json) => process.emit({ type: "drawing", itemId, json });
  const json = JSON.stringify({ height: 3, more: { html: "no" }, title: 'Say "hi"', html: '<p class="a">caf\u00e9 \ud83d\ude00\n{{ n }}</p>', list: ["html", "x"] }).replace("\u00e9", "\\u00e9");
  call("c1", "running");
  // Cut everywhere, also inside an escape.
  for (const char of json) write("c1", char);
  await tick(60);
  const [drawn] = await items();
  assert.equal(drawn.draft, '<p class="a">caf\u00e9 \ud83d\ude00\n{{ n }}</p>');
  assert.deepEqual([drawn.visual.title, drawn.visual.kind, drawn.turnId], ['Say "hi"', "html", "t1"]);
  const drafts = world.events.filter(({ event }) => event.type === "delta" && event.itemId === drawn.id);
  assert.ok(drafts.length <= 2, `the pieces go out together, not one by one: ${drafts.length}`);
  const open = registry.peekPane("pane");
  assert.equal(open.claimDrawing("Another"), undefined);
  assert.equal(open.claimDrawing('Say "hi"'), drawn.visual.id);
  assert.equal(open.claimDrawing('Say "hi"'), undefined, "one page each");
  registry.showVisual("pane", { ...card(drawn.visual.id), title: 'Say "hi"' });
  call("c1", "done");
  const [shown, ...others] = await items();
  assert.deepEqual([shown.id, shown.draft, others.length], [drawn.id, undefined, 0]);

  call("c2", "running");
  write("c2", '{"title":"Broken","html":"<p>x');
  assert.equal((await items()).length, 2);
  call("c2", "error");
  assert.equal((await items()).length, 1, "a refused page leaves");
  call("c3", "running");
  write("c3", '{"title":"Cut off","html":"<p>x');
  process.end("t1", "stopped");
  assert.equal((await items()).length, 1, "so does one its turn never finished");
});

test("visuals saved before the session had a name appear once it has", async () => {
  const world = setup();
  const chat = await world.open();
  world.visuals = [card("v1")];
  world.fake.last.emit({ type: "patch", patch: { nativeSessionId: "s1" } });
  await tick();
  assert.deepEqual((await world.snap(chat.id)).items.map((item) => item.id), ["visual:v1"]);
});

test("a finished MCP App tool shows its app; a failure there leaves the turn alone", async () => {
  const captured = [];
  let answer = async () => card("app");
  const host = {};
  const world = await working({ extra: { mcp: host }, deps: {
    captureMcpApp: (input) => { captured.push(input); return answer(); },
    appContext: async () => [{ key: "k", text: "note" }],
  } });
  const { registry, chat, process } = world;
  assert.equal(registry.mcpHost(chat.id), host);
  assert.deepEqual(process.named("send")[0].args[0].appContext, [{ key: "k", text: "note" }]);
  const tool = (id, status, resourceUri = "ui://x") => ({
    id, turnId: "t1", at: 1, type: "tool", kind: "mcp", title: "x", status, mcp: { server: "s", tool: "t", resourceUri } });
  process.emit({ type: "item", item: tool("m1", "running") });
  process.emit({ type: "item", item: tool("m1", "done") });
  process.emit({ type: "item", item: tool("m1", "done") });
  process.emit({ type: "item", item: tool("m2", "done", undefined) });
  process.emit({ type: "item", item: { ...tool("m3", "done"), mcp: { server: "s", tool: "t" } } });
  await tick();
  assert.deepEqual(captured.map((entry) => entry.item.id), ["m1", "m2"]);
  assert.equal(captured[0].host, host);
  // The store announces what it saves, and the capture returns the same visual.
  const both = card("both");
  answer = async () => { assert.equal(registry.showVisual("pane", structuredClone(both)), true); return both; };
  const before = world.events.length;
  process.emit({ type: "item", item: tool("m6", "done") });
  await tick();
  assert.equal(world.events.slice(before).filter(({ event }) => event.item?.type === "visual").length, 1);
  answer = () => { throw new Error("broken"); };
  process.emit({ type: "item", item: tool("m4", "done") });
  answer = async () => { throw new Error("broken"); };
  process.emit({ type: "item", item: tool("m5", "done") });
  await tick();
  const snapshot = await world.snap(chat.id);
  assert.equal(snapshot.state, "working");
  assert.equal(snapshot.items.filter((item) => item.type === "visual").length, 2);
});

test("nothing the user wrote reaches the log", async () => {
  const world = await working({ request: { nativeSessionId: "s1" }, store: {
    load: async () => { throw new Error("SECRET"); }, save: async () => { throw new Error("SECRET"); }, forget: async () => undefined } });
  ok(await world.registry.send(world.chat.id, text("SECRET")));
  world.process.exit();
  await tick();
  assert.ok(world.logs.length > 0);
  assert.ok(!world.logs.join("\n").includes("SECRET"));
});

async function main() {
  const file = (...parts) => JSON.stringify(path.join(ROOT, "src", ...parts));
  const outfile = path.join(OUT, "engine.cjs");
  await build({
    stdin: { contents: `
      export * from ${file("main", "chat-engine", "registry.ts")};
      export * from ${file("main", "chat-engine", "driver.ts")};
      export * from ${file("renderer", "src", "components", "chat-engine", "chatClient.ts")};
      export { createTimeline } from ${file("renderer", "src", "components", "chat-engine", "turns.ts")};
      export { chatAgentRows } from ${file("renderer", "src", "components", "chat-engine", "sessions.ts")};
      export { emptyStoredChat } from ${file("main", "chat-engine", "store.ts")};
      export { applyChatEvent } from ${file("shared", "chat-engine.ts")};`, resolveDir: ROOT },
    bundle: true, platform: "node", format: "cjs", target: "node20", outfile, logLevel: "silent",
    alias: { "@shared": path.join(ROOT, "src", "shared") },
  });
  mod = require(outfile);
  process.on("unhandledRejection", (error) => { console.error("unhandled rejection", error); process.exit(1); });
  let failed = 0;
  for (const [name, run] of tests) {
    if (process.argv[2] && !name.includes(process.argv[2])) continue;
    try {
      await run();
      console.log(`PASS ${name}`);
    } catch (error) {
      failed++;
      console.log(`FAIL ${name}\n${error.stack}`);
    }
  }
  process.exit(failed ? 1 : 0);
}
// A promise nobody settles would otherwise end the run quietly, as if it had passed.
process.exitCode = 1;
void main();
