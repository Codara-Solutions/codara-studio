#!/usr/bin/env node
"use strict";

// codara_present's cards: what the socket accepts and how it refuses, copying
// as CSV, which picture files a card may name, and the store that keeps every
// visual with its conversation across a pane close and a restart.

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const src = path.join(__dirname, "..", "src");
function load(contents) {
  const compiled = { exports: {} };
  const { outputFiles } = esbuild.buildSync({
    stdin: { contents, resolveDir: src }, write: false, platform: "node", format: "cjs", bundle: true,
    alias: { "@shared": path.join(src, "shared") },
  });
  new Function("module", "exports", "require", outputFiles[0].text)(compiled, compiled.exports, require);
  return compiled.exports;
}
const cards = load('export * from "./shared/chat-cards"; export { axisTicks, labelEvery } from "./renderer/src/components/chat-visuals/chart-scale";');
const main = load('export * from "./main/chat-visuals/visual-files"; export * from "./main/chat-visuals/images"; export { sessionResultFile } from "./main/session-result-file";');

function parsing() {
  const { parseChatCard } = cards;
  const ok = data => {
    const result = parseChatCard(data);
    assert.ok(result.ok, JSON.stringify([data, result]).slice(0, 300));
    return result;
  };
  const no = (data, message) => {
    const result = parseChatCard(data);
    assert.ok(!result.ok, JSON.stringify(data).slice(0, 200));
    assert.match(result.error, message);
  };
  const title = "Title";
  const row = (label, ...values) => ({ label, values });

  const old = { title, columns: ["Build"], rows: [row("Local", 5)], quantities: [2], callerPaneId: "x" };
  assert.deepEqual(ok(old).card, ok({ ...old, type: "numbers" }).card, "a call without a type is unchanged");
  assert.equal(ok(old).card.answer.quantities[0], 2);
  no({ ...old, quantities: [1, 2] }, /matching optional quantities/);
  no({ ...old, type: "html" }, /^type must be one of numbers, bar/);
  no({ ...old, type: "constructor" }, /^type must be/);
  no({ ...old, title: "a\u202eb" }, /one number per column/);

  const line = { type: "line", title, columns: ["a", "b"], unit: "ms", rows: [row("Mon", 1, null), row("Tue", 2, 3)] };
  assert.deepEqual(ok(line).card, { type: "chart", chart: "line", unit: "ms", x: ["Mon", "Tue"],
    series: [{ name: "a", values: [1, 2] }, { name: "b", values: [null, 3] }] });
  no({ ...line, rows: [row("Mon", 1)] }, /rows\[0\]\.values needs one value per column \(2\)/);
  no({ ...line, rows: [row("Mon", 1, "2")] }, /rows\[0\]\.values\[1\] must be a number or null/);
  no({ ...line, rows: [row("Mon", 1, null)] }, /at least one number/);
  no({ ...line, columns: ["a", "a"] }, /distinct/);
  no({ ...line, title: " " }, /title must be one line/);
  no({ ...line, columns: Array.from({ length: 9 }, (_, i) => "c" + i) }, /columns needs 1 to 8/);
  ok({ ...line, columns: ["a"], rows: Array.from({ length: 200 }, (_, i) => row("d" + i, i)) });
  no({ ...line, columns: ["a"], rows: Array.from({ length: 201 }, (_, i) => row("d" + i, i)) }, /1 to 200/);
  no({ ...line, type: "bar", columns: ["a"], rows: Array.from({ length: 41 }, (_, i) => row("d" + i, i)) }, /1 to 40/);
  const pie = { type: "pie", title, columns: ["Share"], rows: [row("a", 1), row("b", 0)] };
  ok(pie);
  no({ ...pie, rows: [row("a", 1), row("b", -1)] }, /Use bar instead/);
  no({ ...pie, rows: [row("a", 0), row("b", 0)] }, /above zero/);
  no({ ...pie, columns: ["a", "b"] }, /exactly 1/);

  const table = { type: "table", title, columns: ["Name", "Note"], rows: [{ cells: ["a", ""] }, { cells: [2, "x\ny"] }] };
  assert.deepEqual(ok(table).card.rows, [["a", ""], ["2", "x\ny"]]);
  no({ ...table, rows: [{ cells: ["a"] }] }, /rows\[0\]\.cells needs one text per column \(2\)/);
  no({ ...table, rows: [["a", "b"]] }, /rows\[0\] must be an object/);
  no({ ...table, rows: [{ cells: ["a", "\x1b[31m"] }] }, /plain text/);

  assert.deepEqual(ok({ type: "diagram", title, mermaid: "flowchart LR\n A-->B" }).card, { type: "diagram", mermaid: "flowchart LR\n A-->B" });
  no({ type: "diagram", title }, /mermaid must be/);
  no({ type: "diagram", title, mermaid: "x".repeat(20_001) }, /20000/);

  const images = [{ path: "a.png" }, { path: "b.png", caption: "New" }];
  assert.deepEqual(ok({ type: "gallery", title, images }).card.images, images);
  assert.deepEqual(ok({ type: "compare", title, images }).card, { type: "compare", before: { path: "a.png" }, after: { path: "b.png", label: "New" } });
  no({ type: "compare", title, images: images.slice(1) }, /before, then after\) needs exactly 2/);
  no({ type: "gallery", title, images: Array(13).fill(images[0]) }, /1 to 12/);

  const choices = { type: "choices", title, prompt: "Which?", options: [{ label: "One" }, { label: "Two", description: "More" }] };
  assert.deepEqual(ok(choices).card.options, [{ id: "1", label: "One" }, { id: "2", label: "Two", description: "More" }]);
  no({ ...choices, options: [{ label: "One" }] }, /2 to 8/);
  no({ ...choices, options: [{ label: "One" }, { label: "One" }] }, /distinct/);
  no({ ...choices, prompt: undefined }, /prompt must be/);

  const data = cards.cardTable(ok(line).card);
  assert.equal(cards.delimited(data, ","), ",a,b\nMon,1,\nTue,2,3");
  assert.equal(cards.delimited({ columns: ["a"], rows: [['x,"y"'], ["1\n2"]] }, ","), 'a\n"x,""y"""\n"1\n2"');
  assert.equal(cards.delimited({ columns: ["a", "b"], rows: [["1,2", "3"]] }, "\t"), "a\tb\n1,2\t3");
  assert.equal(cards.cardTable(ok(choices).card), null);

  assert.deepEqual(cards.axisTicks([0.1, 0.32], true, 4), [0, 0.1, 0.2, 0.3, 0.4]);
  assert.deepEqual(cards.axisTicks([-7, 14], true, 4), [-10, 0, 10, 20]);
  assert.deepEqual(cards.axisTicks([0, 0], true, 4)[0], 0);
  assert.ok(cards.axisTicks([5, 5], false, 4).length > 1);
  assert.equal(cards.labelEvery(40, 13, 30), 4);
}

async function pictures(dir) {
  const work = path.join(dir, "work");
  await fs.mkdir(path.join(work, ".git"), { recursive: true });
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
  await fs.writeFile(path.join(work, "a.png"), png);
  await fs.writeFile(path.join(work, "fake.png"), "not a picture");
  await fs.writeFile(path.join(work, ".git", "x.png"), png);
  await fs.writeFile(path.join(work, "big.png"), Buffer.concat([png, Buffer.alloc(4 * 1024 * 1024)]));
  await fs.writeFile(path.join(work, "icon.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>");
  await fs.writeFile(path.join(dir, "outside.png"), png);
  await fs.symlink(path.join(dir, "outside.png"), path.join(work, "link.png"));
  await fs.symlink(dir, path.join(work, "up"));

  const read = name => main.sessionResultFile(work, undefined, name, true, async () => {});
  const gallery = (...names) => ({ type: "gallery", images: names.map(name => ({ path: name })) });
  const none = async () => null;
  const { card } = await main.resolveCardImages(gallery("a.png"), read, none);
  assert.deepEqual(card.images, [{ path: path.join(work, "a.png") }]);
  for (const name of ["../outside.png", path.join(dir, "outside.png"), "link.png", "up/outside.png", "fake.png",
    ".git/x.png", "big.png", "icon.svg", "missing.png", "https://example.org/a.png", "~/a.png"]) {
    const { error } = await main.resolveCardImages(gallery("a.png", name), read, none);
    assert.match(error ?? "", /^Can't show .*inside this local workspace or the temp folder\.$/, name);
  }

  const allowed = async () => {};
  assert.match(await main.readCardImage(card, 0, allowed), /^data:image\/png;base64,/);
  for (const index of [1, -1, "0", "length", null]) assert.equal(await main.readCardImage(card, index, allowed), null);
  assert.equal(await main.readCardImage(card, 0, async () => { throw new Error("outside every workspace"); }), null);
  // Approved once, then swapped for a link that leads elsewhere.
  await fs.rm(path.join(work, "a.png"));
  await fs.symlink(path.join(dir, "outside.png"), path.join(work, "a.png"));
  assert.equal(await main.readCardImage(card, 0, allowed), null);
  assert.equal(await main.readCardImage(gallery("relative.png"), 0, allowed), null);

  // A screenshot in the temp folder is kept with its card, so deleting the file does not empty it.
  const shot = path.join(dir, "shot.png");
  await fs.writeFile(shot, png);
  const temporary = await main.resolveCardImages(gallery(shot), read);
  await fs.rm(shot);
  assert.match(await main.readCardImage(temporary.card, 0, allowed, temporary.content), /^data:image\/png;base64,/);
  for (const name of [path.join(work, ".git", "x.png"), path.join(work, "fake.png"), "shot.png", __filename]) {
    assert.ok((await main.resolveCardImages(gallery(name), none)).error, name);
  }
  const large = path.join(dir, "large.png");
  await fs.writeFile(large, Buffer.concat([png, Buffer.alloc(3.5 * 1024 * 1024)]));
  assert.match((await main.resolveCardImages(gallery(large), read)).error, /3 MB together/);
}

async function storage(root) {
  const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const visual = (n, extra) => ({ id: id(n), title: "V" + n, at: n, kind: "card", card: { type: "diagram", mermaid: "x" }, ...extra });
  const page = n => visual(n, { kind: "html", card: undefined });
  const ids = async (store, owner) => (await store.list(owner)).map(item => Number(item.id.slice(-12)));
  let dir = path.join(root, "a");
  const open = (options = {}) => new main.ChatVisualStore({ dir, now: () => 1000, ...options });

  let store = open();
  assert.deepEqual(await store.list({ paneId: "p" }), []);
  await store.save({ paneId: "p" }, visual(2));
  await store.save({ paneId: "p" }, visual(1));
  await store.save({ paneId: "q", sessionId: "other" }, visual(3));
  await store.save({ chatId: "c", paneId: "r" }, page(4), "<p>hello</p>");
  if (process.platform !== "win32") {
    assert.equal((await fs.stat(dir)).mode & 0o777, 0o700);
    for (const name of await fs.readdir(dir)) assert.equal((await fs.stat(path.join(dir, name))).mode & 0o777, 0o600, name);
  }
  assert.ok((await fs.readdir(dir)).every(name => /^[0-9a-f-]{36}\.(json|content)$/.test(name)), "no temporary file stays");

  // A restart, and the session is only learned now. Another pane then resumes it.
  store = open();
  assert.deepEqual(await ids(store, { paneId: "p", sessionId: "s" }), [1, 2], "oldest first");
  store = open();
  assert.deepEqual(await ids(store, { paneId: "new", sessionId: "s" }), [1, 2]);
  assert.deepEqual(await ids(store, { paneId: "p", sessionId: "later" }), [], "a claimed visual stays with its session");
  assert.deepEqual(await ids(store, { paneId: "p" }), []);
  assert.deepEqual(await ids(store, { chatId: "c" }), [4]);
  assert.deepEqual(await ids(store, { chatId: "c", sessionId: "native" }), [4]);
  assert.equal(await open().content(id(4)), "<p>hello</p>");
  assert.deepEqual(await ids(open(), { sessionId: "native" }), [4]);

  for (const bad of ["../a", "", "A".repeat(36), id(1).toUpperCase().replace("0", "A"), id(1) + "/..", null, undefined, {}]) {
    assert.equal(await store.content(bad), null);
    assert.equal(await store.get(bad), null);
    await store.remove(bad);
    await assert.rejects(store.save({ paneId: "p" }, { ...visual(1), id: bad }), /Invalid visual/);
  }
  await assert.rejects(store.save({ paneId: "p" }, page(9), "x".repeat(main.VISUAL_LIMITS.contentBytes + 1)), /4 MB/);

  await store.remove(id(4));
  assert.equal(await store.content(id(4)), null);
  await store.forget("s");
  assert.deepEqual(await ids(open(), { sessionId: "s" }), []);
  await fs.writeFile(path.join(dir, id(7) + ".json"), "{broken");
  await fs.writeFile(path.join(dir, id(8) + ".content"), "orphan");
  assert.deepEqual(await ids(open(), { sessionId: "other" }), [3], "a damaged record costs only itself");
  assert.ok(!(await fs.readdir(dir)).includes(id(8) + ".content"));

  // Room is made in closed sessions first, and what went leaves its title.
  dir = path.join(root, "b");
  store = open({ limits: { total: 3 }, paneOpen: pane => pane === "open" });
  await store.save({ paneId: "open", sessionId: "live" }, visual(1));
  await store.save({ paneId: "shut", sessionId: "closed" }, visual(2));
  await store.save({ paneId: "shut", sessionId: "closed" }, page(3), "page");
  await store.save({ paneId: "open", sessionId: "live" }, visual(4));
  assert.deepEqual((await store.list({ sessionId: "live" })).map(item => item.kind), ["card", "card"]);
  assert.deepEqual(await store.get(id(2)), { id: id(2), title: "V2", at: 2, kind: "html" });
  await store.save({ paneId: "open", sessionId: "live" }, visual(5));
  assert.equal(await store.content(id(3)), null, "an evicted page has no content");
  await store.save({ paneId: "open", sessionId: "live" }, visual(6));
  store = open({ limits: { total: 3 } });
  assert.deepEqual((await store.list({ sessionId: "live" })).map(item => item.kind), ["html", "card", "card", "card"], "the newest always fits");

  dir = path.join(root, "c");
  store = open({ limits: { perSession: 2, bytes: 1500, markers: 1 } });
  for (const n of [1, 2, 3, 4]) await store.save({ sessionId: "s" }, visual(n));
  assert.deepEqual(await ids(store, { sessionId: "s" }), [2, 3, 4], "markers are bounded too");
  await store.save({ sessionId: "s" }, page(5), "x".repeat(1300));
  assert.equal((await store.content(id(5))).length, 1300);
  assert.equal((await store.get(id(4))).kind, "html");

  await store.saveState(id(5), '{"seats":4}');
  for (const [n, json] of [[5, "[1]"], [5, "{"], [5, JSON.stringify({ a: "x".repeat(17_000) })], [9, "{}"], ["../x", "{}"]]) await store.saveState(typeof n === "number" ? id(n) : n, json);
  assert.deepEqual([await open().state(id(5)), await store.state(id(9)), await store.state("../x")], ['{"seats":4}', null, null], "what the user set in a page comes back");
  await store.remove(id(5));
  assert.deepEqual((await fs.readdir(dir)).filter(name => name.includes(id(5))), [], "and goes with it");

  dir = path.join(root, "d");
  const late = main.VISUAL_LIMITS.unownedAge + 10;
  await open().save({ paneId: "p" }, visual(1));
  await open().save({ paneId: "p", sessionId: "s" }, visual(2));
  assert.deepEqual(await ids(open({ now: () => late }), { paneId: "p", sessionId: "s" }), [2], "one no session claimed expires");

  dir = path.join(root, "e");
  store = open();
  await Promise.all(Array.from({ length: 20 }, (_, n) => store.save({ sessionId: "s" }, visual(n))));
  assert.equal((await open().list({ sessionId: "s" })).length, 20);
}

async function run() {
  parsing();
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "chat-visuals-")));
  try {
    await pictures(root);
    await storage(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
  console.log("chat visuals passed");
}
run().catch(error => { console.error(error); process.exit(1); });
