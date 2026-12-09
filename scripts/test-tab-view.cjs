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

  await test("a saved layout keeps no Automations or Usage view, so a half-typed automation never reaches disk", () => {
    const tabs = [
      { id: "a", kind: "automations", view: { scope: "ws", search: "nightly", draft: { prompt: "curl -H 'Authorization: x'" } } },
      { id: "u", kind: "usage", view: { scope: "usage", windowDays: 30 } },
      { id: "d", kind: "diff", view: { scope: "/repo", collapsed: ["a.ts"] } },
      { id: "e", kind: "editor", view: { path: "/repo/a.ts" } },
    ];
    const saved = view.withoutRunOnlyTabViews(tabs);
    assert.ok(!("view" in saved[0]) && !("view" in saved[1]), "no view on automations or usage");
    assert.equal(saved[2], tabs[2], "a diff tab keeps its view");
    assert.equal(saved[3], tabs[3], "a file tab keeps its view");
    assert.ok("view" in tabs[0], "the tabs in memory keep theirs for this run");
    assert.equal(view.savesTabView("automations"), false);
    assert.equal(view.savesTabView("usage"), false);
    assert.equal(view.savesTabView("diff"), true);
  });

  await test("a layout with no run-only view is saved as it is", () => {
    const tabs = [{ id: "a", kind: "automations" }, { id: "d", kind: "diff", view: { scope: "/repo" } }];
    assert.equal(view.withoutRunOnlyTabViews(tabs), tabs);
  });

  await test("a diff reloading after a change stays on screen but read-only", () => {
    const scope = "[\"/repo\",\"a.ts\",\"working\"]";
    const before = view.diffLoadKey(scope, 1, false);
    const loaded = { scope, key: before, diff: { lines: ["old"] } };
    assert.deepEqual(view.shownDiff(loaded, scope, before), { diff: loaded.diff, refreshing: false });
    // A stage bumps the git version: the old hunks stay visible, no action may run on them.
    assert.deepEqual(view.shownDiff(loaded, scope, view.diffLoadKey(scope, 2, false)), { diff: loaded.diff, refreshing: true });
    // An untracked file just staged: its made-up "all added" diff is no patch to discard.
    assert.deepEqual(view.shownDiff(
      { scope, key: view.diffLoadKey(scope, 1, true), diff: loaded.diff }, scope, view.diffLoadKey(scope, 1, false),
    ).refreshing, true);
  });

  await test("another file, side or repository shows no diff until its own loads", () => {
    const scope = "[\"/repo\",\"a.ts\",\"working\"]";
    const loaded = { scope, key: view.diffLoadKey(scope, 1, false), diff: { lines: [] } };
    const other = "[\"/repo\",\"a.ts\",\"staged\"]";
    assert.deepEqual(view.shownDiff(loaded, other, view.diffLoadKey(other, 1, false)), { diff: null, refreshing: false });
    assert.deepEqual(view.shownDiff(null, scope, loaded.key), { diff: null, refreshing: false });
  });

  console.log(`\n${passed} passed`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
