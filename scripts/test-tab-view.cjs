// What a person set in a diff, review, Automations or Usage tab rides on the
// tab record: how a save merges into it, and what of a diff tab's record
// survives a saved layout that anyone could have edited.
//
//   node scripts/test-tab-view.cjs
//
// The functions are pure, so they run here as bundled TypeScript. That the
// view comes back after a workspace switch is
// tests/e2e/workspace-tabs-keep-state.spec.ts.

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const TABS = path.join(ROOT, "src", "renderer", "src", "tabs");

async function load() {
  const out = await esbuild.build({
    entryPoints: [path.join(TABS, "tabView.ts")],
    bundle: true,
    format: "cjs",
    platform: "node",
    write: false,
    logLevel: "silent",
    // The hooks are not run here: React stays the one Node resolves.
    external: ["react"],
  });
  const mod = { exports: {} };
  // eslint-disable-next-line no-new-func
  new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

(async () => {
  const view = await load();
  const scroll = { top: 400, left: 0, height: 3000, width: 800 };

  await test("a save starts a record for its scope and merges into it after", () => {
    const first = view.mergeTabView(undefined, "/repo", { collapsed: ["a.ts"] });
    assert.deepEqual(first, { scope: "/repo", collapsed: ["a.ts"] });
    const second = view.mergeTabView(first, "/repo", { scroll: { preview: scroll } });
    assert.deepEqual(second, { scope: "/repo", collapsed: ["a.ts"], scroll: { preview: scroll } });
  });

  await test("a save for another scope starts over, so one repository's folds never reach another", () => {
    const record = { scope: "/repo-a", collapsed: ["a.ts"], scroll: { preview: scroll } };
    assert.deepEqual(view.mergeTabView(record, "/repo-b", { search: "x" }), { scope: "/repo-b", search: "x" });
  });

  await test("an undefined value removes the key (a cleared search, a discarded form)", () => {
    const record = { scope: "ws", search: "nightly", draft: { name: "n" } };
    assert.deepEqual(view.mergeTabView(record, "ws", { draft: undefined }), { scope: "ws", search: "nightly" });
    assert.deepEqual(view.mergeTabView(record, "ws", { search: undefined, draft: undefined }), { scope: "ws" });
  });

  await test("a save that changes nothing keeps the same record, so the tab list does not re-render", () => {
    const record = { scope: "usage", windowDays: 365, metric: "tokens" };
    assert.equal(view.mergeTabView(record, "usage", { windowDays: 365 }), record);
    assert.equal(view.mergeTabView(record, "usage", {}), record);
    assert.notEqual(view.mergeTabView(record, "usage", { windowDays: 30 }), record);
  });

  await test("a diff tab's saved record keeps its scope, scroll and folds", () => {
    const raw = { scope: "/repo", scroll: { preview: scroll }, collapsed: ["a.ts", "b.ts"] };
    assert.deepEqual(view.sanitizeDiffTabView(raw), raw);
  });

  await test("a diff tab's saved record drops what is not well formed", () => {
    assert.equal(view.sanitizeDiffTabView(undefined), undefined);
    assert.equal(view.sanitizeDiffTabView("x"), undefined);
    assert.equal(view.sanitizeDiffTabView({ collapsed: ["a.ts"] }), undefined, "no scope, nothing kept");
    assert.equal(view.sanitizeDiffTabView({ scope: "" }), undefined);
    assert.deepEqual(
      view.sanitizeDiffTabView({ scope: "/repo", scroll: { preview: { top: "far" } }, collapsed: ["a.ts", 4, null], extra: 1 }),
      { scope: "/repo", collapsed: ["a.ts"] },
    );
    assert.deepEqual(view.sanitizeDiffTabView({ scope: "/repo", collapsed: "a.ts" }), { scope: "/repo" });
  });

  await test("a diff tab's saved folds are capped", () => {
    const many = Array.from({ length: view.MAX_COLLAPSED_FILES + 50 }, (_, i) => `f${i}.ts`);
    assert.equal(view.sanitizeDiffTabView({ scope: "/repo", collapsed: many }).collapsed.length, view.MAX_COLLAPSED_FILES);
  });

  console.log(`\n${passed} passed`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
