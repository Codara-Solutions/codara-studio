// The tab group a session gets when its start names none
// (src/main/session-tab-group.ts). The call itself, through the real app, is
// tests/e2e/session-tab-group.spec.ts.
//
//   node scripts/test-session-tab-group.cjs
const assert = require("node:assert/strict");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const { outputFiles } = require("esbuild").buildSync({
  entryPoints: [path.join(ROOT, "src", "main", "session-tab-group.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
  alias: { "@shared": path.join(ROOT, "src", "shared") },
});
const loaded = { exports: {} };
new Function("module", "exports", "require", outputFiles[0].text)(loaded, loaded.exports, require);
const { inheritedTabGroup } = loaded.exports;

const pane = (paneId, workspaceId, group, sessionId) => ({
  paneId,
  workspaceId,
  ...(group ? { group } : {}),
  ...(sessionId ? { agentOwner: { workspaceId: "ws-a", sessionId } } : {}),
});
const inherit = (caller, workspaceId, others = [], callerSessionId = "me") =>
  inheritedTabGroup({ caller, callerSessionId, workspaceId, terminals: [...(caller ? [caller] : []), ...others] });

const loose = pane("p", "ws-a");
const grouped = pane("p", "ws-a", "Login flow");
const cases = [
  ["beside its caller, it joins the caller's group", inherit(grouped, "ws-a"), "Login flow"],
  ["no workspace means the caller's", inherit(grouped, null), "Login flow"],
  ["the caller's group wins over one it gave other tabs", inherit(grouped, "ws-a", [pane("x", "ws-a", "Other", "me")]), "Login flow"],
  ["the caller's group is not started in another workspace", inherit(grouped, "ws-b"), null],
  ["a loose caller's session joins the one group its other tabs share", inherit(loose, "ws-a", [pane("x", "ws-a", "Fixes", "me"), pane("y", "ws-a", "Fixes", "me")]), "Fixes"],
  ["also in another workspace", inherit(grouped, "ws-b", [pane("x", "ws-b", "Fixes", "me")]), "Fixes"],
  ["several groups say nothing", inherit(loose, "ws-a", [pane("x", "ws-a", "One", "me"), pane("y", "ws-a", "Two", "me")]), null],
  ["another agent's or the user's group is not joined", inherit(loose, "ws-a", [pane("x", "ws-a", "Theirs", "them"), pane("y", "ws-a", "User")]), null],
  ["its group in one workspace is not used in another", inherit(loose, "ws-a", [pane("x", "ws-b", "Fixes", "me")]), null],
  ["a caller whose session is unknown owns no tabs", inherit(loose, "ws-a", [pane("x", "ws-a", "Fixes", "me")], null), null],
  ["no group anywhere stays loose", inherit(loose, "ws-a"), null],
  ["no caller pane, no group", inherit(undefined, "ws-a", [pane("x", "ws-a", "Fixes", "me")]), null],
];
for (const [name, got, want] of cases) {
  assert.equal(got, want, name);
  console.log(`ok - ${name}`);
}
console.log(`\n${cases.length} passed`);
