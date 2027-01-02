const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

const { outputFiles } = esbuild.buildSync({
  entryPoints: [path.join(__dirname, "../src/renderer/src/components/chat-engine/fileMentions.ts")],
  write: false, platform: "node", format: "cjs", bundle: true,
});
const compiled = { exports: {} };
new Function("module", outputFiles[0].text)(compiled);
const { fileMention, completeMention, enterFolder, fileSuggestions } = compiled.exports;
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
  ["readme/", "README.md", "docs/README.md", "other/ReadMe.MD", "readme/output"]);
assert.equal(fileSuggestions(root, files, "./docs/")[1].folder, "docs/");
assert.deepEqual(fileSuggestions(root, files, "").map(x => x.path).slice(0, 4), ["docs/", "other/", "readme/", "README.md"]);
const nested = ["res/a.md", "res/icons/big/x.png", "res/icons/y.png", "src/res.ts"].map(name => ({ path: root + "/" + name }));
assert.deepEqual(fileSuggestions(root, nested, "res").map(x => x.path).slice(0, 2), ["res/", "src/res.ts"]);
assert.deepEqual(fileSuggestions(root, nested, "res/").map(x => x.path), ["res/", "res/icons/", "res/a.md", "res/icons/big/", "res/icons/y.png", "res/icons/big/x.png"]);
assert.deepEqual(enterFolder("See @re now", fileMention("See @re", 7), "res/"), { draft: "See @res/ now", caret: 9 });
const spaced = enterFolder("@my", fileMention("@my", 3), "my files/");
assert.equal(spaced.draft, '@"my files/');
assert.equal(fileMention(spaced.draft, spaced.caret).query, "my files/");
assert.equal(completeMention(spaced.draft, fileMention(spaced.draft, spaced.caret), "my files/a.md").draft, '@"my files/a.md" ');
assert.equal(fileSuggestions("C:\\demo", [{ path: "C:\\demo\\lib\\main.ts" }], "lib\\m")[0].path, "lib/main.ts");
assert.equal(fileSuggestions(root, Array.from({ length: 75 }, (_, i) => ({ path: root + "/" + i })), "").length, 20);
console.log("Chat file references preserve text, bound the result list and distinguish paths.");
