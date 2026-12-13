const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");
const root = path.join(__dirname, "..");
const code = esbuild.buildSync({
  stdin: { contents: 'export * from "./src/renderer/src/components/Terminal/chatImageDraft"; export * from "./src/shared/pane-chat-images";', resolveDir: root },
  bundle: true, write: false, platform: "node", alias: { "@shared": path.join(root, "src/shared") },
}).outputFiles[0].text;
const api = {};
new Function("module", code)(api);
const { editImages, changedImages, imageSegments, labelChatImagePaths } = api.exports;
const start = "Quoted [Image #1] 🧩";
const original = editImages(start, [], start.length, start.length, "", ["one", "three"]);
assert.equal(original.draft, start + " [Image #1] [Image #2]");
for (const left of ["", "Heading", "Heading ", "Heading\n", "\t"]) {
  const withFile = editImages(left, [], left.length, left.length, "", ["one"]);
  const removed = changedImages(withFile.draft, withFile.images, withFile.draft.slice(0, -1), withFile.caret - 1);
  assert.equal(removed.draft, left);
  assert.equal(removed.caret, left.length);
}
const pair = editImages("", [], 0, 0, "", ["one", "two"]);
const onlySecond = editImages(pair.draft, pair.images, 0, pair.images[1].at - 1, "");
assert.equal(onlySecond.draft, "[Image #1]");
assert.equal(onlySecond.images[0].file, "two");
const middle = original.images[1].at;
const inserted = editImages(original.draft, original.images, middle, middle, "middle", ["two"]);
assert.deepEqual(inserted.images.map(i => i.file), ["one", "two", "three"]);
assert.deepEqual(imageSegments(inserted.draft, inserted.images.map(i => i.at)), [start + " ", " middle ", "", ""]);
const partial = changedImages(inserted.draft, inserted.images,
  inserted.draft.slice(0, inserted.caret - 1) + inserted.draft.slice(inserted.caret), inserted.caret - 1);
assert.deepEqual(partial.images.map(i => i.file), ["one", "three"]);
assert.equal(partial.draft, start + " [Image #1] middle[Image #2]");
const typed = changedImages(partial.draft, partial.images, partial.draft.slice(0, start.length + 2) +
  "z" + partial.draft.slice(start.length + 2), start.length + 3);
assert.equal(typed.draft, start + " [Image #1]z middle[Image #2]");
assert.equal(typed.images[1].at, typed.draft.lastIndexOf("[Image #2]"));
assert.deepEqual(changedImages(typed.draft, typed.images, "new", 3).images, []);
assert.equal(labelChatImagePaths("left /tmp/codara-chat-abc/1.png right C:\\temp\\codara-chat-id\\2.jpg"), "left [Image #1] right [Image #2]");
assert.equal(labelChatImagePaths("https://example.com/codara-chat-abc/1.png"), "https://example.com/codara-chat-abc/1.png");
