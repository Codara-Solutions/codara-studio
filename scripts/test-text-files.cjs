#!/usr/bin/env node
"use strict";

// Opening and saving a text file keeps what the person did not touch: its
// encoding, byte order mark, line endings, permissions and links. Also the
// pure text rules Preview and Edit share.
//
//   node scripts/test-text-files.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");
const ROOT = path.resolve(__dirname, "..");

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codara-text-files-"));
  try {
    const outfile = path.join(dir, "bundle.cjs");
    await esbuild.build({
      stdin: {
        contents: `export { readFileEx, writeTextFile } from "./src/main/fs-tree";
          export { applyChanges, editorText } from "./src/renderer/src/components/editor-cm/lineEndings";
          export { formatJson, isMinified } from "./src/renderer/src/components/editor-cm/formatJson";
          export * from "./src/renderer/src/lib/markdown-text";
          export { ChangeSet, Text } from "@codemirror/state";`,
        resolveDir: ROOT, loader: "ts",
      },
      outfile, bundle: true, platform: "node", format: "cjs", logLevel: "silent",
      plugins: [{ name: "stubs", setup(build) {
        build.onResolve({ filter: /^electron$|\/remote\/remote-fs$/ }, (args) => ({ path: args.path, namespace: "stub" }));
        build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "module.exports = { app: { getPath: () => '' }, shell: {} };" }));
      } }],
      alias: { "@shared": path.join(ROOT, "src", "shared") },
    });
    const M = require(outfile);
    const at = (name, bytes) => {
      const file = path.join(dir, name);
      if (bytes) fs.writeFileSync(file, bytes);
      return file;
    };

    // Every encoding survives an edit byte for byte.
    const utf16 = Buffer.from("\ufeffNotes\r\n", "utf16le");
    const files = {
      "plain.txt": Buffer.from("Résumé\n"),
      "bom.txt": Buffer.from("\ufeffRésumé\n"),
      "latin.txt": Buffer.from([0x52, 0xe9, 0x73, 0x80, 0x93, 0x81, 0x0d, 0x0a]),
      "le.txt": utf16,
      "be.txt": Buffer.from(utf16).swap16(),
    };
    for (const [name, bytes] of Object.entries(files)) {
      const file = at(name, bytes);
      const read = await M.readFileEx(file);
      assert.equal(read.kind, "text", name);
      assert.ok(!/[\ufeff\ufffd]/.test(read.content), name);
      await M.writeTextFile(file, read.content, { encoding: read.encoding });
      assert.deepEqual(fs.readFileSync(file), bytes, name);
    }
    const latin = await M.readFileEx(at("latin.txt"));
    assert.equal(latin.content, "Rés€“\x81\r\n");
    // A letter the old encoding lacks moves the file to UTF-8 instead of losing it.
    const moved = await M.writeTextFile(at("latin.txt"), "Ж", { encoding: latin.encoding });
    assert.equal(moved.encoding, "utf-8");
    assert.equal(fs.readFileSync(at("latin.txt"), "utf8"), "Ж");
    // A damaged UTF-8 file opens, and is never written back.
    const broken = Buffer.concat([Buffer.from("é è à ü ö log "), Buffer.from([0xc3])]);
    const damaged = await M.readFileEx(at("cut.log", broken));
    assert.equal(damaged.encoding, "damaged");
    await assert.rejects(M.writeTextFile(at("cut.log"), "x", { encoding: "damaged" }), /broken characters/);
    assert.deepEqual(fs.readFileSync(at("cut.log")), broken);

    if (process.platform !== "win32") {
      const script = at("run.sh", "echo 1\n");
      fs.chmodSync(script, 0o755);
      fs.symlinkSync(script, at("link.sh"));
      await M.writeTextFile(at("link.sh"), "echo 2\n");
      assert.ok(fs.lstatSync(at("link.sh")).isSymbolicLink(), "a save goes through a link");
      assert.equal(fs.readFileSync(script, "utf8"), "echo 2\n");
      assert.equal(fs.statSync(script).mode & 0o777, 0o755, "a save keeps the permissions");
      if (process.getuid() !== 0) {
        fs.chmodSync(script, 0o444);
        await assert.rejects(M.writeTextFile(script, "x"), /read-only/);
        assert.equal(fs.readFileSync(script, "utf8"), "echo 2\n");
      }
    }

    // Random edits in files with mixed endings: the editor's text and the
    // file's own stay the same document, and untouched lines keep their bytes.
    let seed = 7;
    const random = (n) => (seed = (seed * 48271) % 2147483647) % n;
    for (let round = 0; round < 400; round++) {
      const own = Array.from({ length: 1 + random(8) }, (_, i) => `line ${i}${["\r\n", "\n", "\r\n"][random(3)]}`).join("") + (random(2) ? "end" : "");
      const text = M.editorText(own);
      const from = random(text.length + 1);
      const to = from + random(text.length - from + 1);
      const second = to + random(text.length - to + 1);
      const changes = M.ChangeSet.of([{ from, to, insert: ["", "new", "a\nb"][random(3)] }, { from: second, insert: "!" }], text.length);
      const next = M.applyChanges(own, changes);
      assert.equal(M.editorText(next), changes.apply(M.Text.of(text.split("\n"))).toString());
      const kept = own.split(/(?<=\n)/).slice(0, text.slice(0, from).split("\n").length - 1).join("");
      assert.ok(next.startsWith(kept));
    }
    assert.equal(M.applyChanges("a\r\nb\nc\r\n", M.ChangeSet.of({ from: 1, insert: "\nx" }, 6)), "a\r\nx\r\nb\nc\r\n");

    // Formatted JSON keeps every token as written.
    const json = '{"id":12345678901234567890,"a":[],"a":{"s":"x, \\"{y}\\"","n":1.0},"l":[1,null]}';
    assert.equal(M.formatJson(json), '{\n  "id": 12345678901234567890,\n  "a": [],\n  "a": {\n    "s": "x, \\"{y}\\"",\n    "n": 1.0\n  },\n  "l": [\n    1,\n    null\n  ]\n}');
    assert.equal(M.formatJson("[1]\n[2]"), "[\n  1\n]\n[\n  2\n]");
    assert.ok(M.isMinified(`[${"1,".repeat(400)}1]`) && !M.isMinified("[1]") && !M.isMinified("{\n  \"a\": 1\n}\n".repeat(100)));

    const last = (text) => { const l = text.split("\n"); return M.frontmatterLastLine((n) => l[n - 1]); };
    assert.equal(last("---\ntitle: A\n---\n# B"), 3);
    assert.equal(last("+++\ntitle = 'A'\n+++\n"), 3);
    assert.equal(last("---\nA chapter\n---\n"), 0, "a document may begin with a rule");
    assert.equal(last("---\ntitle: never closed\n"), 0);
    assert.deepEqual(M.frontmatterRows(["title: 'A: b'", "tags:", "  - x", "  - y", "# note", "kind: [a, b]"]), [["title", "A: b"], ["tags", "x, y"], ["kind", "a, b"]]);

    assert.equal(M.setTask("a\r\n- [ ] b\r\n> 1. [x] c", 2, true), "a\r\n- [x] b\r\n> 1. [x] c");
    assert.equal(M.setTask("a\r\n- [ ] b\r\n> 1. [x] c", 3, false), "a\r\n- [ ] b\r\n> 1. [ ] c");
    assert.equal(M.setTask("no box", 1, true), "no box");
    assert.equal(M.headingSlug("What's next, Q3?"), "whats-next-q3");
    assert.ok(M.isRtl("1. שלום world") && !M.isRtl("Hello שלום"));
    console.log("PASS text files: encodings, line endings, permissions and links kept; JSON, front matter and task text rules");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
main().catch((error) => { console.error(error.stack ?? String(error)); process.exitCode = 1; });
