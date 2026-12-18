"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

async function test() {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "studio-transfer-"));
  const file = path.join(temp, "work.codara-session");
  try {
    const root = path.resolve(__dirname, "..");
    const { outputFiles } = await esbuild.build({
      stdin: {
        contents: 'export * from "./src/main/session-search/transfer"; export * from "./src/main/session-search/transfer-file";',
        resolveDir: root,
      },
      tsconfig: path.join(root, "tsconfig.node.json"),
      bundle: true, write: false, platform: "node", external: ["electron", "../fs-sandbox", "../git-exec"],
    });
    const mod = {};
    new Function("require", "module", outputFiles[0].text)(id => {
      if (id === "electron") return { dialog: {
        showSaveDialog: async () => ({ filePath: file }),
        showOpenDialog: async () => ({ filePaths: [file] }),
      } };
      if (id === "../git-exec" || id === "../fs-sandbox") return {};
      return require(id);
    }, mod);
    const { transfer, updateTransfer, openTransfer, sealTransfer, buildTransfer, readTransfer, transferCode } = mod.exports;
    let source = {
      agent: "claude", title: "Work in progress", cwd: null, branch: "review", sessionId: "private",
      first: { role: "user", text: "Read a sample" }, total: 2, recent: [{ role: "assistant", text: "Blue sky" }],
    };
    const read = async () => source;
    const run = action => transfer({ key: "session-a", ...action }, read);
    for (const agent of ["claude", "codex", "pi", "grok", "antigravity"]) {
      const note = buildTransfer({ ...source, agent }, "", "");
      const code = transferCode();
      const sealed = sealTransfer(note, code);
      assert.deepEqual(openTransfer(sealed, code), note);
      assert(!sealed.equals(sealTransfer(note, code)));
      assert(!sealed.includes("Blue sky"));
      assert(!sealed.includes(code));
      assert(!JSON.stringify(note).includes("private"));
      assert.throws(() => openTransfer(sealed, transferCode()));
      sealed[sealed.length - 1] ^= 1;
      assert.throws(() => openTransfer(sealed, code));
    }
    const before = await run({ kind: "preview" });
    assert.deepEqual(Object.keys(before).sort(), ["active", "note", "version"]);
    assert(!JSON.stringify(before).includes(source.sessionId));
    source.title = "Work changed";
    const action = { kind: "save", follow: true, version: before.version, instruction: "Review this" };
    assert.match((await run(action)).error, /review it again/);
    action.version = (await run({ kind: "preview" })).version;
    const result = await run(action);
    assert.ok(result.active, result.error);
    const opened = await run({ kind: "open", cwd: "", code: result.code });
    assert.match(opened.note.context, /Blue sky[\s\S]*Review this/);
    const original = await readTransfer(file);
    if (process.platform !== "win32") assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
    await updateTransfer(read);
    assert.deepEqual(await readTransfer(file), original);
    source.recent = [{ role: "assistant", text: "Updated" }];
    await updateTransfer(read);
    const checkpoint = openTransfer(await readTransfer(file), result.code);
    assert.match(checkpoint.context, /Updated[\s\S]*Review this/);
    assert(!checkpoint.context.includes("Blue sky"));
    await fs.writeFile(file, "external change");
    source.title = "Later";
    await updateTransfer(read);
    assert.ok((await run({ kind: "status" })).active.error);
    await run({ kind: "stop" });
    assert.equal((await run({ kind: "status" })).active, undefined);
    assert.match((await run({ ...action, version: (await run({ kind: "preview" })).version })).error, /new file name/);
    assert.equal(await fs.readFile(file, "utf8"), "external change");
    assert.deepEqual(await fs.readdir(temp), ["work.codara-session"]);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}
test().catch(error => { console.error(error); process.exitCode = 1; });
