#!/usr/bin/env node
// "[Image 1]" marks in a chat message and the pictures they stand for.
"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

const root = path.resolve(__dirname, "..");
const stored = new Map();
globalThis.localStorage = {
  getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value), removeItem: key => stored.delete(key),
};
const { outputFiles } = esbuild.buildSync({
  stdin: { resolveDir: root, loader: "ts", contents: `
    export * from "./src/shared/image-marks"; export * from "./src/renderer/src/components/chat-engine/imageMarks";
    export * from "./src/renderer/src/components/chat-engine/composerDraft"; export { findTrigger } from "./src/renderer/src/components/chat-engine/commandMenu";
    export { sanitizeUserText } from "./src/main/session-titles"; export { catchUpOwnText, catchUpRequest } from "./src/shared/catch-up-brief";
    export { transcriptEntry } from "./src/main/pane-transcript"; export { initialTranscriptState } from "./src/main/session-search/transcript-parsers";` },
  bundle: true, write: false, platform: "node", format: "cjs", alias: { "@shared": path.join(root, "src/shared") }, external: ["electron"],
});
const compiled = { exports: {} };
new Function("module", "exports", "require", outputFiles[0].text)(compiled, compiled.exports, require);
const lib = compiled.exports;

const picture = id => ({ id, name: id + ".png", mime: "image/png", blob: new Blob([id]) });
const names = ({ pictures }) => pictures.map(({ id }) => id).join("");
const seen = draft => [draft.text, names(draft)];
const EMPTY = { text: "", pictures: [] };
const put = (draft, ids, ...at) => lib.insertPictures(draft, [...ids].map(picture), ...at);

async function main() {
  // Insert: sensible spaces, numbers by place, the caret after the mark.
  assert.deepEqual([...seen(put(EMPTY, "ab")), put(EMPTY, "ab").caret], ["[Image 1] [Image 2] ", "ab", 20]);
  const mid = put({ text: "make look right", pictures: [] }, "a", 5);
  assert.deepEqual([...seen(mid), mid.caret], ["make [Image 1] look right", "a", 15]);
  assert.equal(put({ text: "see()", pictures: [] }, "a", 4).text, "see([Image 1])");
  assert.equal(put({ text: "see.", pictures: [] }, "a", 3).text, "see [Image 1].");
  const two = put(mid, "b", 0);
  assert.deepEqual(seen(two), ["[Image 1] make [Image 2] look right", "ba"]);
  assert.deepEqual(seen(put(two, "c", 0, 14)), ["[Image 1] [Image 2] look right", "ca"], "a selection it replaces takes its picture along");
  const many = put(EMPTY, "abcdefghij");
  assert.ok(put(many, "x", 0).text.endsWith("[Image 10] [Image 11] "));
  assert.equal(names(put(many, "x", 0)), "xabcdefghij");

  // Remove a picture, or its mark.
  assert.deepEqual(seen(lib.removePicture(two, "b")), ["make [Image 1] look right", "a"]);
  assert.deepEqual(seen(lib.removePicture(two, "a")), ["[Image 1] make look right", "b"]);
  const edit = (draft, text, caret, lifted) => lib.editText(draft, text, caret, lifted);
  assert.deepEqual(seen(edit(two, "make [Image 2] look right", 0)), ["make [Image 1] look right", "a"]);
  assert.deepEqual(seen(edit(two, "[Image 1 make [Image 2] look right", 8)), [" make [Image 1] look right", "a"], "part of a mark deleted takes the rest");
  assert.deepEqual(seen(edit(two, "[Image 1] so make [Image 2] look right", 13)), ["[Image 1] so make [Image 2] look right", "ba"]);
  assert.deepEqual(seen(edit(two, "", 0)), ["", ""]);
  assert.deepEqual(seen(edit({ text: "make  look right", pictures: [] }, "make [Image 1] look right", 14, new Map([[1, picture("a")]]))), ["make [Image 1] look right", "a"]);

  // Typed by hand it is text, even beside a real one.
  assert.deepEqual(seen(edit(EMPTY, "[Image 1]", 9)), ["[Image 1]", ""]);
  const typed = put({ text: "[Image 1] or", pictures: [] }, "a");
  assert.deepEqual([typed.text, typed.pictures[0].at], ["[Image 1] or [Image 1] ", 13]);
  assert.deepEqual(seen(edit(typed, " or [Image 1] ", 0)), [" or [Image 1] ", "a"]);
  assert.equal(lib.markAt(typed, 9, "Backspace"), null);
  assert.deepEqual(lib.markAt(typed, 22, "Backspace").start, 13);
  assert.deepEqual([lib.markAt(typed, 13, "Delete").end, lib.markAt(typed, 13, "Backspace")], [22, null]);

  // Merge, send, return, recall, reload.
  const draft = (text, ids, at) => ({ ...lib.EMPTY_DRAFT, ...put({ text, pictures: [] }, ids, at) });
  const merged = lib.mergeDraft(draft("first ", "a"), draft("second ", "b"));
  assert.deepEqual(seen(merged), ["first [Image 1] \n\nsecond [Image 2] ", "ab"]);
  assert.deepEqual(seen(lib.mergeDraft({ ...lib.EMPTY_DRAFT, text: "old", pictures: [picture("a")] }, draft("", "b"))), ["old [Image 1]\n\n[Image 2] ", "ab"]);
  const input = await lib.draftInput(draft("fix now", "ab", 4), "/w", true);
  assert.deepEqual([input.text, input.images.map(({ name }) => name)], ["fix [Image 1] [Image 2] now", ["a.png", "b.png"]]);
  assert.deepEqual(lib.inputDraft(input).pictures.map(({ name, at }) => [name, at]), [["a.png", 4], ["b.png", 14]]);
  const alone = await lib.draftInput(draft("", "ab"), "/w", true);
  assert.deepEqual([alone.text, alone.images.length, lib.inputDraft(alone).text], ["", 2, "[Image 1] [Image 2]"]);
  assert.equal(lib.recalledDraft(input.text, 2, input.images).pictures.length, 2);
  assert.deepEqual(seen(lib.recalledDraft(input.text, 2, undefined)), ["fix now", ""]);
  assert.deepEqual(seen(lib.recalledDraft("old words", 1, undefined)), ["old words", ""]);
  lib.writeDraft("k", draft("fix now", "ab", 4));
  assert.equal(JSON.parse(stored.get("codara:chat-draft:k")).text, "fix now");
  lib.writeDraft("k", draft("", "ab"));
  assert.equal(stored.has("codara:chat-draft:k"), false);
  assert.equal(lib.keepImageMarks("a [Image 1] b [Image 2] c", [false, true]), "a b [Image 1] c", "a picture lost from the saved queue");

  // A mention and two pictures in one sentence. The agent gets a longer text
  // than the box shows, so every place has to move with it.
  const codex = { name: "Codex: tests", link: "codara://tab/w/one" };
  const other = { name: "Codex: tests", link: "codara://tab/w/two" };
  const mixed = { ...lib.EMPTY_DRAFT, ...put(put({ text: "Ask @Codex: tests to make like  now", pictures: [] }, "a", 26), "b", 41), agents: [codex] };
  assert.equal(mixed.text, "Ask @Codex: tests to make [Image 1] like [Image 2] now");
  const places = value => value.pictures.map(({ at }, index) => value.text.startsWith(`[Image ${index + 1}]`, at));
  assert.deepEqual(places(mixed), [true, true]);
  const written = "Ask [@Codex: tests](codara://tab/w/one) to make [Image 1] like [Image 2] now";
  const sent = await lib.draftInput(mixed, "/w", true);
  assert.deepEqual([sent.text, sent.images.map(({ name }) => name)], [written, ["a.png", "b.png"]]);
  for (const back of [lib.inputDraft(sent), lib.recalledDraft(sent.text, 2, sent.images)]) {
    assert.deepEqual([back.text, back.agents, back.pictures.map(({ name }) => name), places(back)], [mixed.text, [codex], ["a.png", "b.png"], [true, true]]);
  }
  const lost = lib.recalledDraft(sent.text, 2, undefined);
  assert.deepEqual([lost.text, lost.agents, lost.pictures], ["Ask @Codex: tests to make like now", [codex], []], "pictures gone, the mention stays");
  const both = lib.mergeDraft(mixed, { ...draft("tell @Codex: tests ", "c"), agents: [other] });
  assert.deepEqual([...seen(both), places(both)], ["Ask @Codex: tests to make [Image 1] like [Image 2] now\n\ntell @Codex: tests 2 [Image 3] ", "abc", [true, true, true]]);
  assert.deepEqual(both.agents, [codex, { ...other, name: "Codex: tests 2" }]);
  // The same words typed by hand before a real mark stay words through a merge.
  const byHand = { ...lib.EMPTY_DRAFT, ...put({ text: "[Image 1] @Codex: tests ", pictures: [] }, "a"), agents: [codex] };
  assert.deepEqual(lib.mergeDraft(byHand, lib.EMPTY_DRAFT).pictures[0].at, 24);
  // One caret and one delete for both.
  assert.deepEqual([lib.markAt(mixed, 17, "Backspace"), lib.markAt(mixed, 4, "Delete"), lib.markAt(mixed, 9, "inside")].map(range => [range.start, range.end]), [[4, 17], [4, 17], [4, 17]]);
  assert.deepEqual(lib.markAt(mixed, 30, "inside").start, 26);
  const cut = edit(mixed, mixed.text.replace("dex: tests", ""), 7);
  assert.deepEqual([...seen(cut), places(cut)], ["Ask  to make [Image 1] like [Image 2] now", "ab", [true, true]], "part of a mention deleted takes the rest");
  const ahead = put(mixed, "c", 0);
  assert.deepEqual([...seen(ahead), places(ahead)], ["[Image 1] Ask @Codex: tests to make [Image 2] like [Image 3] now", "cab", [true, true, true]]);
  lib.writeDraft("mixed", mixed);
  assert.deepEqual(JSON.parse(stored.get("codara:chat-draft:mixed")), { text: "Ask @Codex: tests to make like now", files: [], agents: [codex] });

  // Commands.
  assert.equal(lib.commandFirst("[Image 1] [Image 2] /review main"), "/review [Image 1] [Image 2] main");
  for (const text of ["[Image 1] /usr/bin is wrong", "see [Image 1] /review", "/review [Image 1]"]) assert.equal(lib.commandFirst(text), text);
  assert.deepEqual(["[Image 1] /rev", "[Image 1] [Image 2] $no", "see [Image 1] /rev"].map(text => lib.findTrigger(text, text.length)?.kind ?? null), ["command", "skill", null]);

  // What drivers send, and read back.
  assert.deepEqual(lib.imageParts("a [Image 1] b [Image 2]", 2), ["a ", 0, "[Image 1] b ", 1, "[Image 2]"]);
  assert.deepEqual(lib.imageParts("[Image 2] b", 3), [0, 1, 2, "[Image 2] b"], "order holds when a mark is missing");
  assert.equal(lib.imageParts("no marks", 1), null);
  assert.equal(lib.joinImagePart("a ", "[Image 1] b", true, 1), "a [Image 1] b");
  assert.equal(lib.joinImagePart("a", "[Image 2] b", true, 1), "a\n[Image 2] b");

  // Titles and Catch-up lines.
  assert.equal(lib.withoutImageMarks("[Image 1] fix [Image 2] this", 2), "fix this");
  assert.equal(lib.withoutImageMarks("[Image 1] typed", 0), "[Image 1] typed");
  assert.equal(lib.sanitizeUserText("[Image 1] fix this"), "fix this");
  assert.equal(lib.catchUpOwnText("[Image 1] [Image 2] fix this"), "fix this");
  assert.equal(lib.catchUpRequest("[Image 1] Fix the header").text, "Fix the header");
  const row = { type: "user", uuid: "u", timestamp: "2026-01-01T00:00:00Z", message: { role: "user", content: [
    { type: "text", text: "make " }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }, { type: "text", text: "[Image 1] blue" }] } };
  assert.equal(lib.transcriptEntry(JSON.stringify(row), "claude", lib.initialTranscriptState())?.message.text, "make [Image 1] blue");
  console.log("chat image marks: ok");
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
