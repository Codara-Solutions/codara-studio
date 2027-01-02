#!/usr/bin/env node
"use strict";

// "Continue at 3:01 PM" on a usage limit's notice
// (src/main/chat-engine/limit-waits.ts): the chat goes on once, a little after
// the reset, also after a restart, a sleep of the computer or of the chat, and
// never after the user did something else with it.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const clock = require("./fake-clock.cjs").installFakeClock({ start: Date.parse("2026-12-29T12:00:10Z") });
const { createWorld, loadStudio } = require("./chat-studio-harness.cjs");

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "codara-limit-waits-"));
process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));

let mod;
let count = 0;
const tests = [];
const test = (name, run) => tests.push([name, run]);
// The waits are written to a real file, which the fake clock does not wait for.
const settle = async () => { for (let i = 0; i < 6; i++) { await clock.advance(1); await new Promise((done) => clock.real.setTimeout(done, 25)); } };
const later = async (ms) => { await clock.advance(ms); await settle(); };

function studio(more = {}) {
  const file = more.file ?? path.join(dir, `waits-${++count}.json`);
  const world = createWorld(mod, { waits: { file, ...more } });
  return Object.assign(world, { file, saved: () => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [] });
}
async function open(world, pane, session) {
  const opening = world.registry.open({ runtime: "claude", cwd: "/work", paneId: pane, ...(session ? { nativeSessionId: session } : {}) });
  await settle();
  const result = await opening;
  assert.equal(result.ok, true, result.error);
  world.agent = world.fake.last;
  if (!session) world.agent.emit({ type: "patch", patch: { nativeSessionId: `${pane}-session` } });
  await settle();
  return world.registry.peekPane(pane);
}
let turns = 0;
/** The agent's turn ends at the limit. */
function hit(world, resetsAt, start = true) {
  const id = `t${++turns}`;
  if (start) world.agent.turn(id);
  world.agent.emit({ type: "item", item: { id: `n${turns}`, turnId: id, at: Date.now(), type: "notice", level: "error", text: "Limit reached.", limit: { label: "5-hour limit", ...(resetsAt ? { resetsAt } : {}) } } });
  world.agent.end(id, "error");
  return `n${turns}`;
}
async function limited(more = {}) {
  const world = studio(more);
  world.pane = `limit-pane-${count}`;
  world.chat = await open(world, world.pane);
  await world.chat.send({ text: "Build it" });
  world.resetsAt = Date.now() + 2 * HOUR;
  world.notice = hit(world, world.resetsAt);
  await settle();
  return world;
}
async function waiting(more) {
  const world = await limited(more);
  const asked = world.waits.ask(world.chat, world.notice);
  await settle();
  assert.deepEqual(await asked, { ok: true, value: undefined });
  world.at = mod.continueTime(world.resetsAt);
  assert.equal(world.chat.current.continuesAt, world.at);
  assert.equal(world.saved().length, 1);
  return world;
}
const sent = (world) => world.fake.processes.flatMap((process) => process.named("send")).map((call) => call.args[0].text);
const CONTINUES = ["Build it", "Continue where you left off."];
const quiet = (world) => {
  assert.equal(world.registry.peekPane(world.pane)?.current.continuesAt ?? null, null);
  assert.deepEqual(world.saved().filter((entry) => !entry.declined), []);
};

test("the time is a whole minute, a little after the reset", () => {
  const reset = Date.parse("2026-12-29T15:00:00Z");
  assert.equal(mod.continueTime(reset), reset + MINUTE);
  assert.equal(mod.continueTime(reset + 50_000), reset + 2 * MINUTE);
});

test("a limit counts only while it is the last thing, and only with a time", () => {
  const notice = { id: "n", type: "notice", level: "error", text: "", limit: { label: "5-hour limit", resetsAt: 5 } };
  assert.equal(mod.limitStop([notice])?.id, "n");
  assert.equal(mod.limitStop([notice, { id: "s", type: "tool", parentId: "agent" }])?.id, "n");
  assert.equal(mod.limitStop([notice, { id: "u", type: "user", text: "go" }]), null);
  assert.equal(mod.limitStop([{ ...notice, limit: { label: "5-hour limit" } }]), null);
  assert.equal(mod.limitStop([]), null);
});

test("it goes on once, at that time, and not before", async () => {
  const world = await waiting();
  await later(world.at - Date.now() - 1_000);
  assert.deepEqual(sent(world), ["Build it"]);
  await later(1_000);
  assert.deepEqual(sent(world), CONTINUES);
  quiet(world);
  world.agent.turn("again");
  world.agent.end("again");
  await later(5 * HOUR);
  assert.deepEqual(sent(world), CONTINUES);
});

test("another listener that fails does not keep the wait from hearing of the chat", async () => {
  const log = [];
  const off = mod.panes.onChatEvent(() => { throw new TypeError("private words"); });
  try {
    const world = await waiting();
    await world.chat.send({ text: "I go on myself" });
    await settle();
    quiet(world);
  } finally { off(); }
  const heard = [];
  mod.panes.tellEach([() => { throw new TypeError("private words"); }, (envelope) => heard.push(envelope.seq)], { id: "c", seq: 4, event: { type: "patch", patch: {} } }, (line) => log.push(line));
  assert.deepEqual(heard, [4]);
  assert.deepEqual(log, ["Studio did not take a patch event (TypeError)"]);
});

test("a limit that is still reached shows its new time and waits for the user", async () => {
  const world = await waiting();
  await later(world.at - Date.now());
  const next = Date.now() + 3 * HOUR;
  const notice = hit(world, next);
  await later(10 * HOUR);
  assert.deepEqual(sent(world), CONTINUES);
  quiet(world);
  assert.equal(mod.limitStop(world.chat.current.items).id, notice);
  assert.equal(mod.limitStop(world.chat.current.items).limit.resetsAt, next);
});

test("nothing is asked for without a time, or after the chat moved on", async () => {
  const world = await limited();
  assert.equal((await world.waits.ask(world.chat, "other")).ok, false);
  const bare = hit(world, null);
  await settle();
  assert.equal((await world.waits.ask(world.chat, bare)).ok, false);
  quiet(world);
});

test("with the setting on, a chat goes on by itself at each reset, until it is cancelled", async () => {
  const world = await limited({ automatic: () => true });
  assert.equal(world.chat.current.continuesAt, mod.continueTime(world.resetsAt));
  await later(mod.continueTime(world.resetsAt) - Date.now());
  assert.deepEqual(sent(world), CONTINUES);

  hit(world, Date.now() + 5 * HOUR);
  await settle();
  world.waits.cancel(world.pane);
  await settle();
  // It sleeps, Studio restarts and the chat opens again: still cancelled.
  await world.registry.closeAll(1_000);
  const next = studio({ file: world.file, automatic: () => true });
  await next.waits.load();
  const chat = await open(next, world.pane, `${world.pane}-session`);
  next.agent.emit({ type: "item", item: world.chat.current.items.findLast((item) => item.type === "notice") });
  await later(6 * HOUR);
  assert.equal(chat.current.continuesAt ?? null, null);
  assert.deepEqual(sent(next), []);
});

test("with the setting on, an agent refused again and again right after its reset is left alone", async () => {
  const world = await limited({ automatic: () => true });
  await later(mod.continueTime(world.resetsAt) - Date.now());
  for (let i = 0; i < 6; i++) { hit(world, Date.now() + MINUTE); await settle(); await later(3 * MINUTE); }
  assert.ok(sent(world).length <= 5, `${sent(world).length} messages`);
});

test("a limit told only in words gives its reset", () => {
  const now = Date.parse("2027-01-01T12:00:00Z");
  const after = (message) => { const limit = mod.limitFromText(message, now); return limit && (limit.resetsAt ? limit.resetsAt - now : "unknown"); };
  assert.equal(after("Pi: You have hit your ChatGPT usage limit (plus plan). Try again in ~90 min."), 90 * MINUTE);
  assert.equal(after("Antigravity: RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 4m42s."), 282_000);
  assert.equal(after("Status: RESOURCE_EXHAUSTED, Details: [map[retryDelay:42s] metadata:map[quotaResetDelay:3600s quotaResetTimeStamp:2027-01-01T14:00:00Z]]"), 2 * HOUR);
  assert.equal(after("Status: RESOURCE_EXHAUSTED, metadata:map[quotaResetDelay:3600s quotaResetTimeStamp:soon]"), HOUR);
  assert.equal(after("You have reached your Antigravity quota for this period."), "unknown");
  assert.equal(after("Grok is temporarily overloaded. Please try again in a moment."), null);
});

test("a chat at work when Studio closes goes on once after the restart, one at rest or long gone does not", async () => {
  const world = studio();
  const chat = await open(world, "cut-pane");
  await chat.send({ text: "Build it" });
  world.agent.turn("cut");
  const rest = await open(world, "rest-pane");
  await settle();
  assert.deepEqual(world.studio.cutOff(Date.now()).map(({ paneId }) => paneId), ["cut-pane"]);
  assert.equal(rest.working, null);
  await Promise.all([world.waits.close(world.studio.cutOff(Date.now())), settle()]);
  await Promise.all([world.registry.closeAll(1_000), settle()]);
  assert.deepEqual(world.saved().map(({ paneId }) => paneId), ["cut-pane"]);
  assert.deepEqual(sent(world), ["Build it"], "nothing goes out while Studio closes");
  fs.copyFileSync(world.file, `${world.file}.later`);

  const next = studio({ file: world.file });
  await next.waits.load();
  await open(next, "cut-pane", "cut-pane-session");
  await settle();
  assert.deepEqual(sent(next), [mod.RESTARTED_TEXT]);
  assert.deepEqual(next.saved(), []);

  await later(2 * HOUR);
  const morning = studio({ file: `${world.file}.later` });
  await morning.waits.load();
  await open(morning, "cut-pane", "cut-pane-session");
  await settle();
  assert.deepEqual(sent(morning), []);
});

test("Cancel, a message, Rewind and another account each end the wait", async () => {
  let login = "account";
  const ways = {
    cancel: (world) => world.waits.cancel(world.pane),
    message: (world) => world.chat.send({ text: "Never mind" }),
    rewind: (world) => world.agent.emit({ type: "remove-items", ids: [world.notice] }),
    account: (world) => { login = "other"; return world.waits.accountsChanged(); },
  };
  for (const [name, act] of Object.entries(ways)) {
    login = "account";
    const world = await waiting({ login: async () => login });
    await act(world);
    await settle();
    quiet(world);
    await later(3 * HOUR);
    assert.ok(!sent(world).includes(CONTINUES[1]), name);
  }
});

test("an account changed while Studio was closed also ends it", async () => {
  const world = await waiting();
  await world.registry.closeAll(1_000);
  const next = studio({ file: world.file, login: async () => "other" });
  await next.waits.load();
  await open(next, world.pane, `${world.pane}-session`);
  await later(3 * HOUR);
  assert.deepEqual(sent(next), []);
  assert.deepEqual(next.saved(), []);
});

test("after a restart it shows the time again and goes on", async () => {
  const world = await waiting();
  await world.registry.closeAll(1_000);
  assert.equal(world.saved().length, 1);
  const next = studio({ file: world.file });
  await next.waits.load();
  const chat = await open(next, world.pane, `${world.pane}-session`);
  assert.equal(chat.current.continuesAt, world.at);
  await later(3 * HOUR);
  assert.deepEqual(sent(next), [CONTINUES[1]]);
  const third = studio({ file: world.file });
  await third.waits.load();
  await open(third, `${world.pane}`, `${world.pane}-session`).catch(() => {});
  await later(HOUR);
  assert.deepEqual(sent(third), []);
});

test("a time that passed while Studio was closed wakes the chat once and goes on once", async () => {
  const world = await waiting();
  await world.registry.closeAll(1_000);
  await later(4 * HOUR);
  const woken = [];
  const next = studio({ file: world.file, wake: async (pane) => { woken.push(pane); } });
  await next.waits.load();
  await settle();
  next.waits.check();
  await settle();
  assert.deepEqual(woken, [world.pane]);
  // It could not open then. Whenever it does, it goes on.
  await open(next, world.pane, `${world.pane}-session`);
  await settle();
  assert.deepEqual(sent(next), [CONTINUES[1]]);
  assert.deepEqual(next.saved(), []);
});

test("timers stand still while the computer sleeps: the check after it catches up", async () => {
  const world = await waiting();
  clock.jumpWall(3 * HOUR);
  await settle();
  assert.deepEqual(sent(world), ["Build it"]);
  world.waits.check();
  world.waits.check();
  await settle();
  assert.deepEqual(sent(world), CONTINUES);
  await later(3 * HOUR);
  assert.deepEqual(sent(world), CONTINUES);
  clock.jumpWall(-3 * HOUR);
});

test("a chat asleep is opened for it, and another session in its pane never gets it", async () => {
  const woken = [];
  const world = await waiting({ wake: async (pane) => { woken.push(pane); } });
  assert.equal((await Promise.all([world.chat.close(), settle()]))[0].ok, true);
  assert.equal(world.saved().length, 1);
  await later(world.at - Date.now());
  assert.deepEqual(woken, [world.pane]);
  await open(world, world.pane, "somebody-else");
  world.waits.check();
  await settle();
  assert.deepEqual(sent(world), ["Build it"]);
  assert.deepEqual(world.saved(), []);
});

test("a chat that could not be opened is tried again, a few times", async () => {
  let refusals = 2;
  const woken = [];
  const world = await waiting({ wake: async (pane) => { woken.push(pane); return { refused: refusals-- > 0 ? "It could not start." : null }; } });
  await Promise.all([world.chat.close(), settle()]);
  await later(world.at - Date.now());
  assert.equal(woken.length, 1);
  await later(MINUTE);
  await later(MINUTE);
  assert.equal(woken.length, 3);
  await later(10 * MINUTE);
  assert.equal(woken.length, 3, "it opened");

  const never = await waiting({ wake: async (pane) => { woken.push(pane); throw new Error("no window"); } });
  await Promise.all([never.chat.close(), settle()]);
  woken.length = 0;
  await later(never.at - Date.now());
  for (let i = 0; i < 10; i++) await later(MINUTE);
  assert.equal(woken.length, 5);
  assert.equal(never.saved().length, 1, "it still goes on once somebody opens it");
});

test("a time that comes while the chat changes agents is kept, and used when it stays", async () => {
  const world = await waiting();
  assert.equal(world.chat.leave(), null);
  await later(world.at - Date.now() + MINUTE);
  assert.deepEqual(sent(world), ["Build it"]);
  assert.equal(world.saved().length, 1);
  assert.equal(world.chat.current.continuesAt, world.at);
  world.chat.stay();
  world.waits.check();
  await settle();
  assert.deepEqual(sent(world), CONTINUES);
  quiet(world);
});

test("a turn the agent begins by itself moves the time, or ends the wait when it works", async () => {
  const world = await waiting();
  const next = Date.now() + 4 * HOUR;
  hit(world, next);
  await settle();
  assert.equal(world.chat.current.continuesAt, mod.continueTime(next));
  await later(world.at - Date.now() + MINUTE);
  assert.deepEqual(sent(world), ["Build it"]);
  world.agent.turn("own");
  world.agent.emit({ type: "item", item: { id: "said", turnId: "own", at: Date.now(), type: "assistant", text: "The build is done.", streaming: false } });
  world.agent.end("own");
  await settle();
  quiet(world);
});

test("without a written file nothing is promised, and nothing is sent that could go out again", async () => {
  const blocked = path.join(dir, "not-a-folder");
  fs.writeFileSync(blocked, "");
  const world = await limited({ file: path.join(blocked, "waits.json") });
  const asked = world.waits.ask(world.chat, world.notice);
  await settle();
  assert.equal((await asked).ok, false);
  assert.equal(world.chat.current.continuesAt ?? null, null);
  await later(3 * HOUR);
  assert.deepEqual(sent(world), ["Build it"]);
});

test("it keeps the computer awake for the last hour, asleep or not", async () => {
  const world = await waiting();
  const work = () => mod.panes.chatWork(Date.now());
  assert.deepEqual(work(), { working: 0, waking: 0 });
  await later(world.at - Date.now() - 50 * MINUTE);
  assert.deepEqual(work(), { working: 0, waking: 1 });
  await Promise.all([world.chat.close(), settle()]);
  assert.deepEqual(work(), { working: 0, waking: 1 });
  world.waits.cancel(world.pane);
  await settle();
  assert.deepEqual(work(), { working: 0, waking: 0 });
});

(async () => {
  ({ mod } = await loadStudio());
  const only = process.argv[2];
  let failed = 0;
  for (const [name, run] of tests) {
    if (only && !name.includes(only)) continue;
    try {
      await run();
      console.log(`ok - ${name}`);
    } catch (error) {
      failed++;
      console.error(`not ok - ${name}\n${error.stack}`);
    }
  }
  process.exit(failed ? 1 : 0);
})();
