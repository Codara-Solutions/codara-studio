// Tab groups (src/renderer/src/tabs/tabGroups.ts) and the layout helpers in
// useTabs.ts that put an agent's tab into a named group. What matters past a
// relaunch: every member carries the same record, members stay adjacent, a
// saved blob round-trips, and a name only ever matches within its workspace.
//
//   node scripts/test-tab-groups.cjs

const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const SHARED_DIR = path.join(ROOT, "src", "shared");
const TABS_DIR = path.join(ROOT, "src", "renderer", "src", "tabs");

const harnessPlugin = {
  name: "tab-groups-harness",
  setup(build) {
    build.onResolve({ filter: /^@shared\// }, (args) => ({
      path: path.join(SHARED_DIR, `${args.path.slice("@shared/".length)}.ts`),
    }));
    build.onResolve({ filter: /^react$/ }, (args) => ({ path: args.path, namespace: "stub" }));
    build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
      contents:
        "export const useCallback = (fn) => fn;\n" +
        "export const useEffect = () => {};\n" +
        "export const useLayoutEffect = () => {};\n" +
        "export const useMemo = (fn) => fn();\n" +
        "export const useRef = (v) => ({ current: v });\n" +
        "export function useState(v) {\n" +
        "  let value = typeof v === 'function' ? v() : v;\n" +
        "  return [value, update => {\n" +
        "    const previous = value;\n" +
        "    value = typeof update === 'function' ? update(value) : update;\n" +
        "    if (previous === globalThis.strip) globalThis.strip = value;\n" +
        "  }];\n" +
        "}\n",
      loader: "js",
    }));
  },
};

let failures = 0;
function check(name, condition) {
  if (condition) {
    console.log(`PASS ${name}`);
  } else {
    failures += 1;
    console.error(`FAIL ${name}`);
  }
}

const previewTab = (id, extra = {}) => ({ id, kind: "preview", title: id, url: "http://localhost:3000", ...extra });
const terminalTab = (id, extra = {}) => ({
  id,
  kind: "terminal",
  title: "terminals",
  root: { kind: "leaf", paneId: `${id}-pane` },
  activePaneId: `${id}-pane`,
  ...extra,
});
const ids = (tabs) => tabs.map((tab) => tab.id).join(",");
const groupOf = (tabs, id) => tabs.find((tab) => tab.id === id)?.group ?? null;

async function main() {
  const outdir = fs.mkdtempSync(path.join(os.tmpdir(), "spark-tab-groups-test-"));
  const groupsOut = path.join(outdir, "tabGroups.cjs");
  const useTabsOut = path.join(outdir, "useTabs.cjs");
  const nameOut = path.join(outdir, "tab-group-name.cjs");
  const registryOut = path.join(outdir, "registry.cjs");
  for (const [entry, outfile] of [
    [path.join(ROOT, "src/main/agent-terminal-registry.ts"), registryOut],
    [path.join(TABS_DIR, "tabGroups.ts"), groupsOut],
    [path.join(TABS_DIR, "useTabs.ts"), useTabsOut],
    [path.join(SHARED_DIR, "tab-group-name.ts"), nameOut],
  ]) {
    await esbuild.build({
      entryPoints: [entry],
      bundle: true,
      platform: "node",
      format: "cjs",
      outfile,
      plugins: [harnessPlugin],
      logLevel: "silent",
    });
  }
  const groups = require(groupsOut);
  const {
    appendAgentTerminalToWorkspaceLayout,
    mergeDeferredWorkspaceTerminalLayout,
    migratePersisted,
    useTabs,
  } = require(useTabsOut);
  const { normalizeTabGroupName, tabGroupNameKey, TAB_GROUP_NAME_MAX } = require(nameOut);

  // --- names ---------------------------------------------------------------
  check("a name is trimmed and its spaces collapsed", normalizeTabGroupName("  Fix \t login\nflow ") === "Fix login flow");
  check("control characters never reach a name", normalizeTabGroupName("a\u0007b\u009bc") === "a b c");
  check("a numeric name from the CLI reads as its digits", normalizeTabGroupName(2024) === "2024");
  check("a non-name is empty", normalizeTabGroupName({}) === "" && normalizeTabGroupName(NaN) === "");
  check("a long name is cut", normalizeTabGroupName("x".repeat(200)).length === TAB_GROUP_NAME_MAX);
  check("names match ignoring case and spacing", tabGroupNameKey(" Login  Flow") === tabGroupNameKey("login flow"));

  // --- create, join by name ------------------------------------------------
  let tabs = [previewTab("a"), previewTab("b"), terminalTab("c"), previewTab("d")];
  const first = groups.placeTabInNamedGroup(tabs, "b", "Login flow");
  check("a new name starts a group", first !== null && first.group.name === "Login flow");
  check("the first group takes the first color", first.group.color === "blue");
  check("the tab keeps its place when it starts a group", ids(first.tabs) === "a,b,c,d");
  tabs = first.tabs;
  const joined = groups.placeTabInNamedGroup(tabs, "d", "  LOGIN   flow ");
  check("the same name joins the group, case and spacing aside", joined.group.id === first.group.id);
  check("the joined group keeps its own spelling", joined.group.name === "Login flow");
  check("a joining tab moves to the end of the group", ids(joined.tabs) === "a,b,d,c");
  tabs = joined.tabs;
  check(
    "every member carries the same record",
    JSON.stringify(groupOf(tabs, "b")) === JSON.stringify(groupOf(tabs, "d")),
  );
  const second = groups.placeTabInNamedGroup(tabs, "c", "Docs");
  check("another name starts another group with the next free color", second.group.id !== first.group.id && second.group.color === "red");
  check("an empty name groups nothing", groups.placeTabInNamedGroup(tabs, "a", "   ") === null);
  check(
    "colors cycle back to the least used",
    groups.nextTabGroupColor([
      { id: "1", name: "", color: "blue" },
      { id: "2", name: "", color: "red" },
    ]) === "yellow",
  );
  const inserted = groups.insertTabInNamedGroup(tabs, previewTab("e"), "login FLOW");
  check("a new tab is inserted straight into the existing group", ids(inserted.tabs) === "a,b,d,e,c");
  check("a new tab without a name is appended ungrouped", groups.insertTabInNamedGroup(tabs, previewTab("e"), undefined).group === null);
  tabs = groups.placeTabInNamedGroup(inserted.tabs, "c", "Docs").tabs;

  // --- rename, recolor, collapse, ungroup ----------------------------------
  const gid = first.group.id;
  tabs = groups.renameTabGroup(tabs, gid, " Sign in ");
  check("rename updates every member", ["b", "d", "e"].every((id) => groupOf(tabs, id).name === "Sign in"));
  tabs = groups.recolorTabGroup(tabs, gid, "green");
  check("recolor updates every member", ["b", "d", "e"].every((id) => groupOf(tabs, id).color === "green"));
  check("an unknown color is refused", groups.recolorTabGroup(tabs, gid, "chartreuse") === tabs);
  const collapsed = groups.setTabGroupCollapsed(tabs, gid, true);
  const strip = groups.tabStripEntries(collapsed);
  check("a collapsed group shows its chip only", strip.filter((entry) => entry.kind === "tab").map((entry) => entry.tab.id).join(",") === "a,c");
  const chip = strip.find((entry) => entry.kind === "group" && entry.group.id === gid);
  check("the chip counts the hidden members", chip && chip.memberIds.join(",") === "b,d,e");
  const expandedStrip = groups.tabStripEntries(groups.setTabGroupCollapsed(collapsed, gid, false));
  check("expanding shows the members again", expandedStrip.filter((entry) => entry.kind === "tab").length === 5);
  check("the last member is marked", expandedStrip.find((entry) => entry.kind === "tab" && entry.tab.id === "e").lastInGroup === true);
  const ungrouped = groups.ungroupTabGroup(tabs, gid);
  check("ungroup keeps the tabs in place", ids(ungrouped) === ids(tabs));
  check("ungroup removes the membership", ungrouped.every((tab) => tab.group?.id !== gid));

  // --- remove one tab, close ------------------------------------------------
  const removed = groups.moveTabToGroup(tabs, "d", null);
  check("a removed tab leaves right after the group", ids(removed) === "a,b,e,d,c" && !groupOf(removed, "d"));
  const closed = tabs.filter((tab) => tab.group?.id !== gid);
  check("closing a group closes its members only", ids(closed) === "a,c");
  check("the other group survives a close", groups.tabGroupsIn(closed).length === 1);

  // Two children of the same process, with renderer teardown delayed past
  // the first PTY exit. Exercise the real ownership and tab state updaters.
  const { AgentTerminalRegistry } = require(registryOut);
  const registry = new AgentTerminalRegistry();
  const disposed = [];
  global.window = {
    localStorage: { getItem: () => null },
    spark: { pty: { dispose: async (id) => disposed.push(id) } },
  };
  const api = useTabs("ws");
  global.strip = api.tabs;
  const child = api.newAgentTerminalTab({ group: "pair" });
  const sibling = api.newAgentTerminalTab({ group: "pair" });
  const pairId = groupOf(global.strip, child.tabId).id;
  const caller = { paneId: "parent", process: "10@20" };
  for (const { paneId, tabId } of [child, sibling]) {
    registry.register({ paneId, tabId, ownerProcess: caller.process, ownerPaneId: caller.paneId, runId: null });
  }
  const stopped = [];
  let release;
  const wait = new Promise((resolve) => { release = resolve; });
  const closeChild = () => registry.close({
    paneId: child.paneId, caller, runId: null,
    stop: () => stopped.push(child.paneId),
    destroyTab: async ({ tabId, paneId }) => {
      await wait;
      api.closeTerminalPaneInWorkspace("ws", tabId, paneId);
    },
  });
  const pending = closeChild();
  registry.markExited(child);
  const retry = closeChild();
  release();
  await Promise.all([pending, retry]);
  check("only the requested child stops and disposes once", stopped.join() === child.paneId && disposed.join() === child.paneId);
  check("the running sibling stays in the same group after asynchronous close",
    ids(global.strip) === sibling.tabId && groupOf(global.strip, sibling.tabId)?.id === pairId &&
    registry.isActiveOwnedBy(sibling.paneId, null, caller));
  delete global.strip;
  delete global.window;

  const agent = (id, runtimeState, extra = {}) => terminalTab(id, {
    group: first.group,
    root: { kind: "leaf", paneId: id, worker: { source: "manual", runtime: "codex", agentRunning: true, runtimeState }, ...extra },
  });
  const ready = agent("ready", "idle");
  const mixed = [
    ready, agent("selected", "idle"), agent("fresh", "idle"), agent("unknown", undefined),
    ...["working", "background", "launching", "blocked", "stalled", "error"].map((state) => agent(state, state)),
    agent("asleep", "idle", { hibernation: {} }), agent("draft", "idle", { chatDraft: "text" }),
    agent("shell", "idle", { worker: null }), agent("dock", "idle", { content: { type: "tab" } }),
    { ...agent("other", "idle"), group: undefined }, previewTab("browser", { group: first.group }),
    { ...agent("split", "idle"), root: { kind: "split", a: ready.root, b: agent("busy", "working").root } },
  ];
  const snapshot = () => ({ tabs: mixed, activeId: "selected" });
  const confirmed = async () => mixed.filter((tab) => tab.id !== "fresh").map((tab) => tab.id);
  const picked = await groups.finishedGroupPanes(gid, snapshot, confirmed);
  check("only a confirmed, single, unselected finished agent qualifies", picked.length === 1 && picked[0].paneId === "ready");
  const checking = groups.finishedGroupPanes(gid, snapshot, confirmed);
  mixed[0] = agent("ready", "working");
  mixed.push(agent("late", "idle"));
  check("a resumed turn and a late member survive the state check", (await checking).length === 0);

  // --- normalization ---------------------------------------------------------
  const scattered = [
    previewTab("x", { group: { id: "g1", name: "One", color: "blue" } }),
    previewTab("y"),
    previewTab("z", { group: { id: "g1", name: "Other", color: "pink" } }),
    previewTab("w", { group: { id: "bad id!", name: "Bad", color: "blue" } }),
    previewTab("v", { group: { id: "g2", name: "Two", color: "mauve" } }),
  ];
  const normalized = groups.normalizeTabGroups(scattered);
  check("members are gathered at the first member", ids(normalized) === "x,z,y,w,v");
  check("the first member's record wins", groupOf(normalized, "z").name === "One" && groupOf(normalized, "z").color === "blue");
  check("an unreadable record leaves its tab ungrouped", !groupOf(normalized, "w"));
  check("an unknown color falls back to grey", groupOf(normalized, "v").color === "grey");
  check("normalizing a clean list returns the same array", groups.normalizeTabGroups(normalized) === normalized);

  // --- dragging into and out of a group -------------------------------------
  const dragTabs = groups.normalizeTabGroups([
    previewTab("a"),
    previewTab("b", { group: { id: "g1", name: "G", color: "blue" } }),
    previewTab("c", { group: { id: "g1", name: "G", color: "blue" } }),
    previewTab("d"),
  ]);
  const slots = [
    { id: "a", start: 0, end: 100, chip: false, groupId: null, collapsed: false },
    { id: "chip:g1", start: 100, end: 140, chip: true, groupId: "g1", collapsed: false },
    { id: "b", start: 140, end: 240, chip: false, groupId: "g1", collapsed: false },
    { id: "c", start: 240, end: 340, chip: false, groupId: "g1", collapsed: false },
    { id: "d", start: 340, end: 440, chip: false, groupId: null, collapsed: false },
  ];
  const membersOf = (groupId) => dragTabs.filter((tab) => tab.group?.id === groupId).map((tab) => tab.id);
  const intoGroup = groups.resolveStripDrop({ slots, draggedId: "d", insertIndex: 3, pull: 0, membersOf });
  check("dropping between members joins the group", intoGroup && intoGroup.groupId === "g1");
  const intoApplied = groups.applyStripDrop(dragTabs, "d", intoGroup);
  check("the dropped tab lands inside the group", ids(intoApplied) === "a,b,d,c" && groupOf(intoApplied, "d")?.id === "g1");
  const outOfGroup = groups.resolveStripDrop({ slots, draggedId: "b", insertIndex: 0, pull: 0, membersOf });
  check("dropping before the chip leaves the group", outOfGroup && outOfGroup.groupId === null);
  const outApplied = groups.applyStripDrop(dragTabs, "b", outOfGroup);
  check("the tab dragged out is ungrouped in front", ids(outApplied) === "b,a,c,d" && !groupOf(outApplied, "b"));
  const pastEdge = groups.resolveStripDrop({ slots, draggedId: "c", insertIndex: 3, pull: 30, membersOf });
  check("pulling the last member past its own edge leaves the group", pastEdge && pastEdge.groupId === null && pastEdge.anchor === null);
  const stay = groups.resolveStripDrop({ slots, draggedId: "c", insertIndex: 3, pull: 20, membersOf });
  check("a drop that changes nothing is null", stay === null);

  // A group's only tab: in front of its own chip is still its own place.
  const loneTabs = groups.normalizeTabGroups([
    previewTab("a"),
    previewTab("b", { group: { id: "g2", name: "Solo", color: "red" } }),
    previewTab("c"),
  ]);
  const loneSlots = [
    { id: "a", start: 0, end: 100, chip: false, groupId: null, collapsed: false },
    { id: "chip:g2", start: 110, end: 150, chip: true, groupId: "g2", collapsed: false },
    { id: "b", start: 150, end: 250, chip: false, groupId: "g2", collapsed: false },
    { id: "c", start: 260, end: 360, chip: false, groupId: null, collapsed: false },
  ];
  const loneMembersOf = (groupId) => loneTabs.filter((tab) => tab.group?.id === groupId).map((tab) => tab.id);
  const lone = (insertIndex, pull) =>
    groups.resolveStripDrop({ slots: loneSlots, draggedId: "b", insertIndex, pull, membersOf: loneMembersOf });
  check("the only tab dropped on its own chip keeps its group", lone(1, 10) === null);
  check("the only tab dropped in the gap before its chip keeps its group", lone(1, -10) === null);
  check("the only tab dropped on itself keeps its group", lone(2, 0) === null);
  check("the only tab pulled past its own edge keeps its group", lone(2, 40) === null);
  const loneOutLeft = lone(0, 0);
  const loneOutLeftApplied = loneOutLeft && groups.applyStripDrop(loneTabs, "b", loneOutLeft);
  check(
    "the only tab dragged past the tab before it leaves, and the group goes",
    loneOutLeft?.groupId === null && ids(loneOutLeftApplied) === "b,a,c" && !groupOf(loneOutLeftApplied, "b"),
  );
  const loneOutRight = lone(3, 0);
  const loneOutRightApplied = loneOutRight && groups.applyStripDrop(loneTabs, "b", loneOutRight);
  check(
    "the only tab dragged past the tab after it leaves, and the group goes",
    loneOutRight?.groupId === null && ids(loneOutRightApplied) === "a,c,b" && !groupOf(loneOutRightApplied, "b"),
  );
  check("Remove from group still takes the only tab out", !groupOf(groups.moveTabToGroup(loneTabs, "b", null), "b"));
  // Next to another group, the only tab still joins that group's end while
  // it is held over its last tab.
  const pairTabs = groups.normalizeTabGroups([
    previewTab("x", { group: { id: "h", name: "H", color: "green" } }),
    previewTab("y", { group: { id: "g3", name: "Solo", color: "red" } }),
  ]);
  const pairSlots = [
    { id: "chip:h", start: 0, end: 40, chip: true, groupId: "h", collapsed: false },
    { id: "x", start: 40, end: 140, chip: false, groupId: "h", collapsed: false },
    { id: "chip:g3", start: 150, end: 190, chip: true, groupId: "g3", collapsed: false },
    { id: "y", start: 190, end: 290, chip: false, groupId: "g3", collapsed: false },
  ];
  const pairMembersOf = (groupId) => pairTabs.filter((tab) => tab.group?.id === groupId).map((tab) => tab.id);
  const pair = (insertIndex, pull) =>
    groups.resolveStripDrop({ slots: pairSlots, draggedId: "y", insertIndex, pull, membersOf: pairMembersOf });
  const joinsPrevious = pair(2, -30);
  check(
    "the only tab dropped over the last tab of the group before joins that group",
    joinsPrevious?.groupId === "h" && groupOf(groups.applyStripDrop(pairTabs, "y", joinsPrevious), "y")?.id === "h",
  );
  check("the only tab dropped in the gap after that group keeps its own", pair(2, -5) === null);

  // With a second member, the same drop in front of the chip still leaves.
  const firstOut = groups.resolveStripDrop({ slots, draggedId: "b", insertIndex: 1, pull: 0, membersOf });
  check(
    "a group's first tab dropped on the chip of a two-tab group leaves it",
    firstOut?.groupId === null && !groupOf(groups.applyStripDrop(dragTabs, "b", firstOut), "b"),
  );

  // --- dragging a whole group by its chip -----------------------------------
  const blocks = groups.mergeGroupSlots(pairSlots.concat({ id: "z", start: 300, end: 400, chip: false, groupId: null, collapsed: false }));
  check("a dragged group and its neighbours move as whole boxes",
    blocks.map((slot) => `${slot.id}:${slot.start}-${slot.end}`).join() === "chip:h:0-140,chip:g3:150-290,z:300-400");
  const blockTabs = [...pairTabs, previewTab("z")];
  const blockDrop = (draggedId, insertIndex) => groups.resolveGroupDrop({
    slots: blocks, draggedId, insertIndex,
    membersOf: (groupId) => blockTabs.filter((tab) => tab.group?.id === groupId).map((tab) => tab.id),
  });
  check("a group at its own place changes nothing", blockDrop("chip:h", 0) === null);
  check("a group lands past another group, never inside it",
    ids(groups.applyGroupDrop(blockTabs, blockDrop("chip:h", 1))) === "y,x,z");
  check("a group lands at the end, and at the front",
    ids(groups.applyGroupDrop(blockTabs, blockDrop("chip:h", 2))) === "y,z,x" &&
      ids(groups.applyGroupDrop(blockTabs, blockDrop("chip:g3", 0))) === "y,x,z");

  // --- persistence round trip -----------------------------------------------
  const blob = JSON.parse(JSON.stringify({ v: 7, activeId: "a", tabs: inserted.tabs }));
  const restored = migratePersisted(blob);
  check("a saved layout with groups loads at the current version", restored !== null && restored.v === 7);
  const reloaded = groups.normalizeTabGroups(restored.tabs);
  check("groups survive a save and reload", JSON.stringify(reloaded) === JSON.stringify(inserted.tabs));
  check("collapse survives a reload", (() => {
    const saved = JSON.parse(JSON.stringify(groups.setTabGroupCollapsed(inserted.tabs, gid, true)));
    return groups.normalizeTabGroups(saved).find((tab) => tab.id === "b").group.collapsed === true;
  })());

  // --- workspace isolation --------------------------------------------------
  const workspaceA = { workspaceId: "ws-a", tabs: [terminalTab("ta")], activeId: "ta" };
  const workspaceB = { workspaceId: "ws-b", tabs: [terminalTab("tb")], activeId: "tb" };
  const inA = appendAgentTerminalToWorkspaceLayout(workspaceA, { group: "Build" });
  const againA = appendAgentTerminalToWorkspaceLayout(inA.layout, { group: "build" });
  const inB = appendAgentTerminalToWorkspaceLayout(workspaceB, { group: "Build" });
  check("an agent terminal starts the named group", inA.group?.name === "Build");
  check("a second call joins it in the same workspace", againA.group?.id === inA.group.id);
  check("the same name in another workspace is a group of its own", inB.group && inB.group.id !== inA.group.id);
  check("a background agent tab never takes focus", againA.layout.activeId === "ta" && inB.layout.activeId === "tb");
  check("the other workspace's layout is untouched", ids(workspaceB.tabs) === "tb" && ids(inB.layout.tabs).startsWith("tb,"));
  const noGroup = appendAgentTerminalToWorkspaceLayout(workspaceA, {});
  check("without a group the tab opens as before", noGroup.group === null && !groupOf(noGroup.layout.tabs, noGroup.tabId));

  // A workspace whose saved tabs are not loaded yet: the agent's tab joins
  // the saved group of that name, and the two lists merge into one group.
  const saved = groups.placeTabInNamedGroup([terminalTab("s1"), previewTab("s2")], "s1", "Deploy");
  const cold = { workspaceId: "ws-c", tabs: saved.tabs, activeId: "s2" };
  const deferred = appendAgentTerminalToWorkspaceLayout(
    { workspaceId: "ws-c", tabs: [], activeId: null },
    { group: "deploy" },
    groups.tabGroupsIn(cold.tabs),
  );
  check("an agent tab joins the saved group of an unloaded workspace", deferred.group?.id === saved.group.id);
  const merged = mergeDeferredWorkspaceTerminalLayout(cold, deferred.layout);
  check(
    "merging puts it beside the saved members",
    ids(merged.tabs) === `s1,${deferred.tabId},s2` && merged.activeId === "s2",
  );

  fs.rmSync(outdir, { recursive: true, force: true });
  if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log("\nall tab group checks passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
