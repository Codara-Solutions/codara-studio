// Pure routing tests for the workbench's active-tab decisions
// (src/renderer/src/tabs/workbenchRouting.ts). Bundles the REAL module so the
// checks exercise production code.
//
//   node scripts/test-workbench-routing.cjs
//
// What is pinned here:
//   1. When the stored active id is gone, the effective active tab is the
//      first tab in the strip, or null in an empty workspace.
//   2. Tab shortcuts follow the strip: no docked pages, hidden chats or
//      collapsed groups.
//
// Exits non-zero on any failed assertion.

const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const ENTRY = path.join(ROOT, "src", "renderer", "src", "tabs", "workbenchRouting.ts");

const chat = (id) => ({ id, kind: "chat", title: "Cora" });
const preview = (id, runId) => ({
  id,
  kind: "preview",
  title: "preview",
  url: "http://localhost:3000",
  ...(runId ? { runId } : {}),
});
const workerTerminal = (id, runId) => ({
  id,
  kind: "terminal",
  title: "Workers",
  root: { kind: "leaf", paneId: `${id}-p1` },
  activePaneId: `${id}-p1`,
  scope: { kind: "workers", runId },
});
const plainTerminal = (id) => ({
  id,
  kind: "terminal",
  title: "Terminal",
  root: { kind: "leaf", paneId: `${id}-p1` },
  activePaneId: `${id}-p1`,
});

async function main() {
  const outfile = path.join(os.tmpdir(), "codara-workbench-routing-test", "workbenchRouting.cjs");
  fs.mkdirSync(path.dirname(outfile), { recursive: true });
  await esbuild.build({
    entryPoints: [ENTRY],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    logLevel: "silent",
  });
  const { resolveEffectiveActiveId, runOwnedTabRunId, tabShortcutTarget } = require(outfile);

  let failures = 0;
  const check = (name, cond, detail) => {
    if (!cond) failures += 1;
    console.log(`${cond ? "PASS" : "FAIL"} ${name}${!cond && detail ? ` — ${detail}` : ""}`);
  };

  // ── runOwnedTabRunId ───────────────────────────────────────────────────────
  check("worker terminal maps to its run", runOwnedTabRunId(workerTerminal("t1", "run-b")) === "run-b");
  check("run-tagged browser is a workspace tab", runOwnedTabRunId(preview("p1", "run-b")) === null);
  check("plain preview is not run-owned", runOwnedTabRunId(preview("p2")) === null);
  check("chat tab is not run-owned", runOwnedTabRunId(chat("run-a")) === null);

  // ── resolveEffectiveActiveId ────────────────────────────────────────────
  {
    const visible = [chat("run-a"), preview("p-b", "run-b")];
    check(
      "a stored active id that is still visible wins",
      resolveEffectiveActiveId("p-b", visible) === "p-b",
    );
  }
  {
    // Closing a chat leaves its browser available in the workspace.
    const visible = [preview("p-b", "run-b"), plainTerminal("t-plain")];
    const got = resolveEffectiveActiveId(null, visible);
    check("fallback can select a retained browser", got === "p-b", got);
    check(
      "an invalid stored id falls through to the retained browser",
      resolveEffectiveActiveId("gone", visible) === "p-b",
    );
  }
  {
    // A worker tab has its own tab in the strip, so it may be the fallback.
    const visible = [workerTerminal("wt", "run-b")];
    check("a worker tab may be the fallback", resolveEffectiveActiveId(null, visible) === "wt");
  }
  {
    check("no tabs resolves to null", resolveEffectiveActiveId(null, []) === null);
    // A plain (user-opened, runId-less) preview is a normal top-strip tab and
    // MAY be the fallback.
    const visible = [preview("p-user")];
    check("a plain preview may be the fallback", resolveEffectiveActiveId(null, visible) === "p-user");
  }

  // The keyboard follows the top strip even when a page lives in a split, and a group is collapsed.
  {
    const host = plainTerminal("host");
    host.root.content = { type: "tab", tabId: "page", tabKind: "preview" };
    const worker = workerTerminal("worker", "run-b");
    const layout = [
      host, preview("page"), chat("run-b"), worker,
      { ...plainTerminal("hidden"), group: { id: "fold", collapsed: true } }, preview("last"),
    ];
    const jump = (from, target) => tabShortcutTarget(layout, from, target);
    check("tab 2 skips the docked page and the hidden chat", jump("host", 2) === worker.id);
    check("tab 3 skips collapsed groups", jump("host", 3) === "last");
    check("a missing number does nothing", jump("host", 4) === null);
    check("cycling leaves the docked split", jump("host", "next") === worker.id);
    check("cycling from a worker goes to the tab before it", jump("worker", "previous") === "host");
    check("cycling skips a folded group", jump(worker.id, "next") === "last");
    check("cycling wraps in either direction", jump("host", "previous") === "last" && jump("last", "next") === "host");
    check("a single tab stays focused", tabShortcutTarget([worker], "worker", "next") === null);
    check("an empty workspace stays empty", tabShortcutTarget([], null, "previous") === null);
  }

  if (failures > 0) {
    console.error(`\n${failures} workbench-routing check(s) failed.`);
    process.exit(1);
  }
  console.log("\nAll workbench-routing checks passed.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
