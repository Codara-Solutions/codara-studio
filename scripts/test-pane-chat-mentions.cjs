const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

const { outputFiles } = esbuild.buildSync({
  entryPoints: [path.join(__dirname, "../src/renderer/src/components/Terminal/paneChatMentions.ts")],
  write: false, platform: "node", format: "cjs", bundle: true,
});
const compiled = { exports: {} };
new Function("module", outputFiles[0].text)(compiled);
const { fileMention, completeMention, fileSuggestions } = compiled.exports;
for (const text of ["dev@example.org", "foo@bar", "see @done ", "plain text", "git@host:path"]) {
  assert.equal(fileMention(text, text.length), null);
}
const text = "Read @one\nand @dir/ma before [Image #1]";
const at = text.indexOf(" before");
const mention = fileMention(text, at);
assert.equal(mention.query, "dir/ma");
const next = completeMention(text, mention, "dir/main file.ts");
assert.equal(next.draft, 'Read @one\nand @"dir/main file.ts" before [Image #1]');
assert.equal(next.draft.slice(next.caret), " before [Image #1]");
assert.deepEqual(completeMention("@", fileMention("@", 1), "README.md"), { draft: "@README.md ", caret: 11 });
const root = "/tmp/fake-home/demo";
const files = ["docs/README.md", "README.md", "other/ReadMe.MD", "readme/output", "bad\nname"].map(name => ({ path: root + "/" + name }));
files.push({ path: root + "-other/README.md" });
assert.deepEqual(fileSuggestions(root + "/", files, "readme").map(x => x.path),
  ["README.md", "docs/README.md", "other/ReadMe.MD", "readme/output"]);
assert.equal(fileSuggestions(root, files, "./docs/")[0].description, "docs/");
assert.equal(fileSuggestions(root, files, "").length, 4);
assert.equal(fileSuggestions("C:\\demo", [{ path: "C:\\demo\\lib\\main.ts" }], "lib\\m")[0].path, "lib/main.ts");
assert.equal(fileSuggestions(root, Array.from({ length: 75 }, (_, i) => ({ path: root + "/" + i })), "").length, 20);
console.log("Chat file references preserve text, bound the result list and distinguish paths.");
