// Regression tests for the five Studio UI/state bugs:
//   1. NodeContextPanel Rules-of-Hooks order in WorkerForm and StepForm
//   2. GitPanel cross-workspace switch races, stale counts, amend reword, nested repo init
//   3. SettingsDialog unsaved draft preservation on external settings refresh
//   4. WindowChrome narrow-window overlap (flex flow + left/right brand clearance)
//   5. railTabCount excluding hibernated panes from the running count
//
//   node scripts/test-five-studio-bugs.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const ts = require(path.join(ROOT, "node_modules", "typescript"));
const esbuild = require(path.join(ROOT, "node_modules", "esbuild"));

function read(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

function testRailTabCountExcludesHibernatedPane() {
  const result = esbuild.buildSync({
    entryPoints: [path.join(ROOT, "src/renderer/src/tabs/railTabCount.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    alias: { "@shared": path.join(ROOT, "src", "shared") },
    write: false,
  });
  const mod = { exports: {} };
  new Function("exports", "require", "module", result.outputFiles[0].text)(mod.exports, require, mod);

  const sleepingLeaf = {
    kind: "leaf",
    paneId: "pane-sleep",
    hibernation: { runtime: "claude", sleptAt: Date.now() },
    worker: {
      runtime: "claude",
      runId: "manual",
      workerTaskId: "w",
      attemptId: "a",
      source: "manual",
      state: "running",
      agentRunning: true,
      runtimeState: "working",
    },
  };
  const awakeLeaf = {
    kind: "leaf",
    paneId: "pane-awake",
    worker: {
      runtime: "claude",
      runId: "manual",
      workerTaskId: "w2",
      attemptId: "a2",
      source: "manual",
      state: "running",
      agentRunning: true,
      runtimeState: "working",
    },
  };
  const tabs = [
    { id: "t-sleep", kind: "terminal", title: "sleep", root: sleepingLeaf, activePaneId: "pane-sleep" },
    { id: "t-awake", kind: "terminal", title: "awake", root: awakeLeaf, activePaneId: "pane-awake" },
  ];
  const signals = {
    runningRunIds: new Set(),
    workingPaneIds: { "pane-sleep": true, "pane-awake": true },
    busyShellPaneIds: new Set(["pane-sleep", "pane-awake"]),
  };
  assert.deepEqual(mod.exports.railTabCount(tabs, signals), { open: 2, running: 1 });
  assert.deepEqual(mod.exports.railTabCount([tabs[0]], signals), { open: 1, running: 0 });
  console.log("PASS railTabCount: hibernated pane excluded from running count");
}

function testNodeContextPanelHooksOrder() {
  const filePath = path.join(ROOT, "src/renderer/src/components/automations/flow/NodeContextPanel.tsx");
  const src = fs.readFileSync(filePath, "utf8");
  const sf = ts.createSourceFile(filePath, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

  const hookNames = new Set(["useState", "useEffect", "useLayoutEffect", "useMemo", "useCallback", "useRef"]);
  const targets = new Set(["WorkerForm", "StepForm"]);
  const checked = new Set();

  function inspectTopLevelStatements(fnNode) {
    assert.ok(fnNode.body && ts.isBlock(fnNode.body), `${fnNode.name.text} must have a block body`);
    let seenEarlyReturn = false;
    function containsHookCall(node) {
      let found = null;
      function walk(n) {
        if (found) return;
        // Skip nested callbacks/functions inside hooks or event handlers.
        if (ts.isFunctionLike(n)) return;
        if (ts.isCallExpression(n)) {
          if (ts.isIdentifier(n.expression) && hookNames.has(n.expression.text)) {
            found = n.expression.text;
            return;
          }
          if (
            ts.isPropertyAccessExpression(n.expression) &&
            ts.isIdentifier(n.expression.expression) &&
            n.expression.expression.text === "React" &&
            hookNames.has(n.expression.name.text)
          ) {
            found = n.expression.name.text;
            return;
          }
        }
        ts.forEachChild(n, walk);
      }
      walk(node);
      return found;
    }

    function containsTopLevelReturn(stmt) {
      let found = false;
      function walk(n) {
        if (found || ts.isFunctionLike(n)) return;
        if (ts.isReturnStatement(n)) {
          found = true;
          return;
        }
        ts.forEachChild(n, walk);
      }
      walk(stmt);
      return found;
    }

    for (const stmt of fnNode.body.statements) {
      const hook = containsHookCall(stmt);
      if (hook) {
        assert.equal(
          seenEarlyReturn,
          false,
          `${fnNode.name.text} calls hook ${hook} after an early return`,
        );
      }
      if (containsTopLevelReturn(stmt)) {
        seenEarlyReturn = true;
      }
    }
  }

  function visit(node) {
    if (ts.isFunctionDeclaration(node) && node.name && targets.has(node.name.text)) {
      checked.add(node.name.text);
      inspectTopLevelStatements(node);
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);

  assert.equal(checked.size, targets.size, "Expected to verify both WorkerForm and StepForm");
  console.log("PASS NodeContextPanel: WorkerForm & StepForm call all hooks unconditionally before early returns");
}

function testGitPanelGuards() {
  const src = read("src/renderer/src/components/git/GitPanel.tsx");
  assert.match(src, /setDiffStats\(null\);\s*setIssueCount\(null\);\s*setStashCount\(0\);/);
  assert.match(src, /async \(id: string, fn: \(\) => Promise<GitOpResult>\): Promise<boolean>/);
  assert.match(src, /const handlePush = useCallback\(\(\) => \{[\s\S]*?const startedIn = cwdRef\.current;[\s\S]*?if \(ran && cwdRef\.current === startedIn\)/);
  assert.match(src, /const handleGenerateMessage = useCallback\(async \(\): Promise<void> => \{[\s\S]*?const startedIn = cwdRef\.current;[\s\S]*?if \(cwdRef\.current !== startedIn\) return;/);
  assert.match(src, /const handleCommit = useCallback\([\s\S]*?const startedIn = cwdRef\.current;[\s\S]*?if \(cwdRef\.current !== startedIn\) return;/);
  assert.match(src, /const canCommit = message\.trim\(\)\.length > 0 && \(amend \|\| changeCount > 0\);/);
  assert.match(src, /\{repoCount === 0 && \(\s*<button[\s\S]*?Initialize Repository/);
  console.log("PASS GitPanel: cwd reset, cross-workspace race guards, amend reword, nested repo init guard");
}

function testSettingsDialogDraftPreservation() {
  const src = read("src/renderer/src/components/SettingsDialog.tsx");
  assert.match(src, /const dirtyKeysRef = useRef<Set<keyof AppSettings>>\(new Set\(\)\);/);
  assert.match(src, /const updateDraft: React\.Dispatch<React\.SetStateAction<AppSettings>> = useCallback/);
  assert.match(src, /if \(dirtyKeysRef\.current\.size === 0\) return settings;[\s\S]*?for \(const key of dirtyKeysRef\.current\)/);
  assert.match(src, /dirtyKeysRef\.current\.clear\(\);/);
  assert.match(src, /<ApiSettings draft=\{draft\} onChange=\{updateDraft\} \/>/);
  assert.doesNotMatch(src, /<ApiSettings draft=\{draft\} onChange=\{setDraft\} \/>/);
  console.log("PASS SettingsDialog: dirtyKeysRef preserves unsaved Terminal/API drafts across external refreshes");
}

function testWindowChromeOverlapPrevention() {
  const src = read("src/renderer/src/components/WindowChrome.tsx");
  assert.match(src, /const leadingRef = useRef<HTMLDivElement>\(null\);/);
  assert.match(src, /const crowdedRight = trailingRect\.left < brandRect\.right \+ BRAND_CLEARANCE_PX;/);
  assert.match(src, /const crowdedLeft = leadingRect[\s\S]*?leadingRect\.right \+ BRAND_CLEARANCE_PX > brandRect\.left/);
  assert.match(src, /setBrandCrowded\(crowdedRight \|\| crowdedLeft\);/);
  assert.match(src, /ref=\{leadingRef\}\s*style=\{\{\s*flex: "0 0 auto"/);
  assert.match(src, /ref=\{trailingRef\}\s*data-titlebar-trailing\s*style=\{\{\s*flex: "0 0 auto"/);
  console.log("PASS WindowChrome: leading/trailing flex flow prevents overlap + left/right brand clearance");
}

function main() {
  testRailTabCountExcludesHibernatedPane();
  testNodeContextPanelHooksOrder();
  testGitPanelGuards();
  testSettingsDialogDraftPreservation();
  testWindowChromeOverlapPrevention();
}

main();
