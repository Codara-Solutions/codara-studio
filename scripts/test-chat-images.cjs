// Pictures a path-based CLI was given are named in its transcript by the file
// Studio saved. Readers see the number of the picture instead of that path.
const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

const { outputFiles } = esbuild.buildSync({
  entryPoints: [path.join(__dirname, "../src/shared/chat-images.ts")], bundle: true, write: false, platform: "node", format: "cjs",
});
const compiled = { exports: {} };
new Function("module", outputFiles[0].text)(compiled);
const { labelChatImagePaths } = compiled.exports;

assert.equal(labelChatImagePaths("left /tmp/codara-chat-abc/1.png right C:\\temp\\codara-chat-id\\2.jpg"), "left [Image #1] right [Image #2]");
assert.equal(labelChatImagePaths("/tmp/codara-chat-abc/12.png"), "[Image #12]");
for (const text of ["https://example.com/codara-chat-abc/1.png", "/tmp/codara-chat-abc/13.png", "/tmp/other/1.png"]) {
  assert.equal(labelChatImagePaths(text), text);
}
console.log("chat images: ok");
