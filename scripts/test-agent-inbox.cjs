// Unit tests for the Agents tab as an inbox (src/shared/agent-inbox.ts):
//
//   1. Grouping: the sections in their order (Needs you, Working, Done,
//      Settled), pinned first, the status word and the age, read titles,
//      +/- only on a finished pull
//      request, Merge only when ready. Done groups follow the first row
//      from each workspace and keep pin order within the workspace.
//   2. Sections over time: a settled agent comes back when it acts.
//   3. Snooze is gone: nothing exports it, and stored prefs that still carry
//      a `snoozed` map load, show those agents in their normal section and
//      drop the map on the next save.
//   4. A merged pull request settles finished agents once, never twice, and
//      never a pinned or working one.
//   5. Undo puts a key back as it was, and an undone auto-settle stays put.
//   6. Stored prefs are cleaned on load; merge asks first into main.
//   7. Subagents: a background agent whose parent is on the board sits behind
//      a count chip on the parent's row, not as a row; an orphan stays a row,
//      and every section counts main agents only.
//   8. Numbered pins: a pin is a number 1 to 9; a taken number swaps, both
//      ways; unpin; never a tenth; old timestamp pins convert in their order;
//      the number follows the conversation into a new pane; pinned rows lead
//      their section or Done workspace by number; Alt+N opens its holder, never wakes a
//      sleeper, and does nothing for a number nobody holds.
//  10. A folded row (Done, Settled) keeps in its tooltip and spoken name
//      what its hidden line said: a sleeper's last report, not only its
//      fixed "stopped to save memory" text; a run's tool or detail when it
//      said nothing; the branch. A seen row in Done still says "done".
//   9. A session waiting in the saved layout of a workspace not opened since
//      Studio started still holds its number: the grid shows it, choosing
//      its number swaps instead of dropping its pin, and Alt+N opens its
//      workspace on its pane (agentPins.ts in the renderer). A Cora chat or
//      a worktree's background agent off the board holds its number too.
//  10. The store saves old pins as numbers as soon as it loads them, so
//      they are converted once (agentInboxStore.ts).
//
//   node scripts/test-agent-inbox.cjs

process.env.TZ = "UTC";

const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const OUT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "codara-agent-inbox-test-"));

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) {
    pass += 1;
    console.log(`  ok   ${name}`);
  } else {
    fail += 1;
    console.log(`  FAIL ${name}${detail !== undefined ? `\n       ${JSON.stringify(detail)}` : ""}`);
  }
}

async function load() {
  const outfile = path.join(OUT_DIR, "agent-inbox.cjs");
  await esbuild.build({
    entryPoints: [path.join(ROOT, "src", "shared", "agent-inbox.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    logLevel: "silent",
  });
  return require(outfile);
}

// Thursday 2026-10-29 15:00 UTC.
const NOW = Date.parse("2026-10-29T15:00:00.000Z");
const MIN = 60_000;
const HOUR = 60 * MIN;

function card(key, overrides = {}) {
  return {
    key,
    source: key.startsWith("run:") ? "cora" : "terminal",
    bucket: "done",
    status: "Ready",
    tone: "ok",
    workspaceId: "ws-a",
    workspaceName: "alpha",
    workspaceColor: "#34D3C3",
    workspaceIcon: null,
    runtime: "claude",
    agentLabel: "Claude Code",
    account: null,
    title: `title ${key}`,
    tabTitle: null,
    message: null,
    tool: null,
    detail: null,
    since: NOW - 10 * MIN,
    unseen: false,
    sleeping: false,
    target: { type: "terminal", workspaceId: "ws-a", tabId: "t", paneId: key },
    reply: null,
    ...overrides,
  };
}

function model(cards) {
  return {
    needsYou: cards.filter((c) => c.bucket === "needs-you"),
    working: cards.filter((c) => c.bucket === "working"),
    done: cards.filter((c) => c.bucket === "done"),
    total: cards.length,
  };
}

function pr(overrides = {}) {
  return {
    workspaceId: "ws-a",
    repository: "codara-solutions/codara-studio",
    number: 61,
    url: "https://github.com/Codara-Solutions/codara-studio/pull/61",
    title: "Usage panel",
    phase: "open",
    checks: "passing",
    failed: [],
    headOid: "abc",
    ...overrides,
  };
}

const keys = (rows) => rows.map((row) => row.key);
const SECTIONS = ["needs", "working", "done", "settled"];
// What sat in the old unlabelled list on top, now two headed sections.
const top = (view) => [...view.needs, ...view.done];

function testGrouping(I) {
  console.log("grouping");
  const cards = [
    card("pane:ask", { bucket: "needs-you", status: "Needs you", tone: "warn", since: NOW - 2 * MIN }),
    card("pane:stopped", { bucket: "needs-you", status: "Stopped", tone: "danger", since: NOW - 5 * MIN, workspaceId: "ws-b" }),
    card("pane:fresh", { unseen: true, status: "Finished", since: NOW - 6 * MIN }),
    card("pane:old", { since: NOW - 3 * HOUR - 20 * MIN, runtime: "codex", workspaceId: "ws-c" }),
    card("pane:busy", { bucket: "working", status: "Working", tone: "info", since: NOW - 18 * MIN }),
    card("run:plan", { bucket: "working", status: "Planning", tone: "info", since: NOW - MIN / 2, runtime: "cora" }),
    card("pane:settled", {}),
  ];
  const prefs = I.emptyAgentInboxPrefs();
  prefs.settled["pane:settled"] = { at: NOW - MIN };
  prefs.pins["pane:old"] = 2;
  const context = {
    now: NOW,
    pullRequests: { "ws-a": pr(), "ws-b": pr({ number: 30, checks: "failing", workspaceId: "ws-b" }) },
    branches: { "ws-a": "usage-panel-hairlines", "ws-b": "fix/model", "ws-c": null },
  };
  const view = I.buildAgentInbox(model(cards), prefs, context);
  check("the sections run Needs you, Working, Done, Settled", JSON.stringify(I.AGENT_INBOX_SECTIONS.map((section) => section.id)) === JSON.stringify(SECTIONS), I.AGENT_INBOX_SECTIONS);
  check("their headings read so", JSON.stringify(I.AGENT_INBOX_SECTIONS.map((section) => section.label)) === JSON.stringify(["Needs you", "Working", "Done", "Settled"]));
  check("the view lists its sections in that order", JSON.stringify(Object.keys(view).filter((field) => Array.isArray(view[field]))) === JSON.stringify(SECTIONS), Object.keys(view));
  check("Needs you holds the agents that ask or stopped", JSON.stringify(keys(view.needs)) === JSON.stringify(["pane:ask", "pane:stopped"]), keys(view.needs));
  check("Done holds the finished agents, pinned first", JSON.stringify(keys(view.done)) === JSON.stringify(["pane:old", "pane:fresh"]), keys(view.done));
  const placed = SECTIONS.flatMap((section) => keys(view[section]));
  check("every agent sits in exactly one headed section", placed.length === cards.length && new Set(placed).size === cards.length && cards.every((c) => placed.includes(c.key)), placed);
  check("the sections hold nothing outside a heading", Object.keys(view).every((field) => SECTIONS.includes(field) || !Array.isArray(view[field])), Object.keys(view));
  check("working agents sit on the Working shelf", JSON.stringify(keys(view.working)) === JSON.stringify(["pane:busy", "run:plan"]), keys(view.working));
  check("a settled agent sits on the Settled shelf", JSON.stringify(keys(view.settled)) === JSON.stringify(["pane:settled"]));
  check("the badge counts the agents that wait on you, the Needs you heading's count", view.needsYou === 2 && view.needsYou === view.needs.length, view.needsYou);
  const by = Object.fromEntries([...top(view), ...view.working].map((row) => [row.key, row]));
  check("a question reads Input", by["pane:ask"].statusWord === "Input" && by["pane:ask"].status === "input");
  check("an agent stopped by an error reads Failed", by["pane:stopped"].statusWord === "Failed");
  check("an unseen finish reads Done", by["pane:fresh"].statusWord === "Done" && !by["pane:fresh"].read);
  check("a seen finish shows its age and a dimmed title", by["pane:old"].statusWord === null && by["pane:old"].time === "3h" && by["pane:old"].read, by["pane:old"]);
  check("working shows a live timer", by["pane:busy"].statusWord === "Working" && by["pane:busy"].time === "18m");
  check("under a minute reads now", by["run:plan"].time === "now");
  check("the row carries its workspace branch", by["pane:fresh"].branch === "usage-panel-hairlines" && by["pane:old"].branch === null);
  check("+/- only on a finished agent's pull request", by["pane:fresh"].showDiff && !by["pane:ask"].showDiff && !by["pane:busy"].showDiff);
  check("Merge only for an open pull request whose checks pass", by["pane:fresh"].mergeReady && !by["pane:stopped"].mergeReady);
  check("a draft or pending pull request is not ready", !I.isMergeReady(pr({ phase: "draft" })) && !I.isMergeReady(pr({ checks: "pending" })) && !I.isMergeReady(null));
  check("a pinned row says its number", by["pane:old"].pin === 2 && by["pane:ask"].pin === null, by["pane:old"].pin);

  const renamed = I.renameAgent(prefs, "pane:fresh", "  Usage\npanel ");
  const again = I.buildAgentInbox(model(cards), renamed, context);
  const fresh = top(again).find((row) => row.key === "pane:fresh");
  check("a rename is one clean line", fresh.title === "Usage panel" && fresh.renamed, fresh.title);
  check("an empty rename restores the agent's title", I.renameAgent(renamed, "pane:fresh", "  ").names["pane:fresh"] === undefined);

  const unread = I.setAgentUnread(prefs, "pane:old", true, NOW);
  const old = top(I.buildAgentInbox(model(cards), unread, context)).find((row) => row.key === "pane:old");
  check("mark unread brightens the title and says Done", !old.read && old.statusWord === "Done");
  check("mark read on a row that is not unread changes nothing", I.setAgentUnread(prefs, "pane:old", false, NOW) === prefs);
}

function testDoneWorkspaceGroups(I) {
  const cards = [
    card("pane:a"),
    card("pane:b", { workspaceId: "ws-b" }),
    card("pane:c", { workspaceId: "ws-c", workspaceName: "gamma" }),
    card("pane:b-pin", { workspaceId: "ws-b" }),
    card("pane:a-pin"),
    card("pane:a-next"),
    card("pane:a-other-pin"),
  ];
  const prefs = I.emptyAgentInboxPrefs();
  prefs.pins = { "pane:a-pin": 2, "pane:b-pin": 1, "pane:a-other-pin": 3 };
  const view = I.buildAgentInbox(model(cards), prefs, { now: NOW, pullRequests: {} });
  const groups = I.groupInboxByWorkspace(view.done);
  const actual = groups.map(({ workspaceId, label, rows }) => [workspaceId, label, keys(rows)]);
  const expected = [
    ["ws-b", "alpha", ["pane:b-pin", "pane:b"]],
    ["ws-a", "alpha", ["pane:a-pin", "pane:a-other-pin", "pane:a", "pane:a-next"]],
    ["ws-c", "gamma", ["pane:c"]],
  ];
  check("Done groups by workspace ID in first-seen order and preserves pin and board order within each group",
    JSON.stringify(actual) === JSON.stringify(expected), actual);
  check("empty sections have no workspace headings", I.groupInboxByWorkspace([]).length === 0);
}

function testOnlyOpenAgents(I) {
  console.log("only open agents");
  const asleep = { sleeping: true, status: "Sleeping", tone: "muted" };
  const prefs = I.settleAgent(I.emptyAgentInboxPrefs(), "pane:settled", NOW);
  const view = I.buildAgentInbox(
    model([
      card("pane:open"),
      card("pane:asleep", asleep),
      card("pane:settled", asleep),
      card("pane:parent", asleep),
      card("kid:asks", { source: "background", parentKey: "pane:parent", bucket: "needs-you", tone: "warn" }),
      card("kid:asleep", { parentKey: "pane:parent", ...asleep }),
      card("pane:quiet-parent", asleep),
      card("kid:works", { source: "background", parentKey: "pane:quiet-parent", bucket: "working", tone: "info" }),
      card("worktree:left", { source: "background", status: "Draft" }),
      card("worktree:orphan", { source: "background", parentKey: "pane:gone", bucket: "working", tone: "info" }),
    ]),
    prefs,
    { now: NOW, pullRequests: {} },
  );
  check("no sleeping agent and no worktree without a session is in a section, settled or not",
    JSON.stringify(SECTIONS.flatMap((section) => keys(view[section])).sort()) === JSON.stringify(["pane:open", "pane:parent"]), view);
  check("a sleeping parent shows while a subagent waits for the user", JSON.stringify(keys(view.needs.find((row) => row.card.key === "pane:parent").subagents)) === JSON.stringify(["kid:asks"]));
  check("only sleeping agents leave the list empty", I.buildAgentInbox(model([card("pane:asleep", asleep)]), I.emptyAgentInboxPrefs(), { now: NOW, pullRequests: {} }).total === 0);
}

function testShelvesOverTime(I) {
  console.log("sections over time");
  const empty = { now: NOW, pullRequests: {} };
  let prefs = I.settleAgent(I.emptyAgentInboxPrefs(), "pane:a", NOW);
  const same = I.reconcileAgentInbox(model([card("pane:a", { since: NOW - MIN })]), prefs, empty);
  check("a settled agent that did nothing new stays settled", !same.changed && same.prefs === prefs);
  const flip = I.reconcileAgentInbox(model([card("pane:a", { since: NOW + MIN })]), prefs, { ...empty, now: NOW + 2 * MIN });
  check("a quiet move between ready and idle does not bring it back", !flip.changed);
  const back = I.reconcileAgentInbox(model([card("pane:a", { since: NOW + MIN, unseen: true })]), prefs, { ...empty, now: NOW + 2 * MIN });
  check("a new finished turn brings it back", back.changed && !back.prefs.settled["pane:a"]);
  const working = I.reconcileAgentInbox(model([card("pane:a", { bucket: "working", tone: "info", since: NOW + MIN })]), prefs, { ...empty, now: NOW + 2 * MIN });
  check("starting work again brings it back", working.changed && !working.prefs.settled["pane:a"]);
  const asks = I.settleAgent(I.emptyAgentInboxPrefs(), "pane:q", NOW);
  const stillAsks = I.reconcileAgentInbox(model([card("pane:q", { bucket: "needs-you", tone: "warn", since: NOW - MIN })]), asks, empty);
  check("a question it already asked when settled keeps it settled", !stillAsks.changed);
}

function testNoSnooze(I) {
  console.log("no snooze");
  const gone = Object.keys(I).filter((name) => /snooz|wake/i.test(name));
  check("nothing about snooze is exported", gone.length === 0, gone);
  check("fresh prefs have no snoozed map", !("snoozed" in I.emptyAgentInboxPrefs()));
  const stored = {
    settled: { "pane:s": { at: NOW - HOUR } },
    snoozed: { "pane:z": { at: NOW - HOUR, until: NOW + HOUR }, "pane:s": { at: NOW - 2 * HOUR, until: NOW + HOUR } },
    pins: {},
    names: {},
    unread: {},
    autoSettled: {},
  };
  let prefs;
  let threw = null;
  try {
    prefs = I.parseAgentInboxPrefs(JSON.parse(JSON.stringify(stored)), NOW);
  } catch (err) {
    threw = String(err);
  }
  check("prefs saved with a snoozed map load without error", threw === null && Boolean(prefs), threw);
  check("the snoozed map is not loaded", !("snoozed" in prefs), Object.keys(prefs));
  check("the rest of what was saved still loads", Boolean(prefs.settled["pane:s"]));
  const saved = JSON.parse(JSON.stringify(I.pinAgentAs(prefs, "pane:p", 1)));
  check("the next save drops the snoozed map", !("snoozed" in saved), Object.keys(saved));
  const reconciled = I.reconcileAgentInbox(model([card("pane:z", { unseen: true })]), prefs, { now: NOW, pullRequests: {} });
  check("a reconcile never brings it back", !("snoozed" in reconciled.prefs));
  const view = I.buildAgentInbox(
    model([card("pane:z", { unseen: true }), card("pane:w", { bucket: "working", tone: "info" }), card("pane:s")]),
    prefs,
    { now: NOW, pullRequests: {} },
  );
  check("a card that was snoozed shows again in its normal section", keys(view.done).includes("pane:z"), keys(view.done));
  check("a card that was settled and snoozed stays settled", keys(view.settled).includes("pane:s"), keys(view.settled));
  check("no row carries a snooze time", SECTIONS.flatMap((section) => view[section]).every((row) => !("snoozedUntil" in row)));
}

function testAutoSettle(I) {
  console.log("auto-settle on merge");
  const merged = { now: NOW, pullRequests: { "ws-a": pr({ phase: "merged" }) } };
  const cards = [
    card("pane:done"),
    card("pane:busy", { bucket: "working", tone: "info" }),
    card("pane:pinned"),
    card("pane:asks", { bucket: "needs-you", tone: "warn" }),
    card("pane:elsewhere", { workspaceId: "ws-b" }),
  ];
  const prefs = I.pinAgentAs(I.emptyAgentInboxPrefs(), "pane:pinned", 4);
  const r = I.reconcileAgentInbox(model(cards), prefs, merged);
  const settled = Object.keys(r.prefs.settled).sort();
  check("a merged pull request settles its finished agents", JSON.stringify(settled) === JSON.stringify(["pane:done"]), settled);
  check("the settle says which pull request", r.prefs.settled["pane:done"].auto === "codara-solutions/codara-studio#61");
  check("it reports what it settled for the undo line", r.autoSettled.length === 1 && r.autoSettled[0].number === 61);
  check("a working, waiting, pinned or other agent is left alone", !r.prefs.settled["pane:busy"] && !r.prefs.settled["pane:asks"] && !r.prefs.settled["pane:pinned"] && !r.prefs.settled["pane:elsewhere"]);
  check("an open pull request settles nothing", !I.reconcileAgentInbox(model(cards), I.emptyAgentInboxPrefs(), { now: NOW, pullRequests: { "ws-a": pr() } }).changed);
  const view = I.buildAgentInbox(model(cards), r.prefs, merged);
  check("the settled agents leave the inbox", !keys(top(view)).includes("pane:done") && keys(view.settled).includes("pane:done"));

  const failed = I.reconcileAgentInbox(model([card("run:failed", { tone: "danger", status: "Failed" })]), I.emptyAgentInboxPrefs(), merged);
  check("a failure is never auto-settled", !failed.changed);

  const twice = I.reconcileAgentInbox(model(cards), r.prefs, { ...merged, now: NOW + MIN });
  check("a second look settles nothing new", !twice.changed);

  // New work after the merge brings it back, and the same merge does not hide it again.
  const later = [card("pane:done", { since: NOW + 5 * MIN, unseen: true })];
  const backAgain = I.reconcileAgentInbox(model(later), r.prefs, { ...merged, now: NOW + 6 * MIN });
  check("a new finish after the merge comes back", !backAgain.prefs.settled["pane:done"]);
  const stays = I.reconcileAgentInbox(model(later), backAgain.prefs, { ...merged, now: NOW + 7 * MIN });
  check("and the same merge never settles it again", !stays.prefs.settled["pane:done"] && !stays.changed);
  const nextPr = I.reconcileAgentInbox(model(later), backAgain.prefs, { now: NOW + 8 * MIN, pullRequests: { "ws-a": pr({ phase: "merged", number: 62 }) } });
  check("a later merged pull request settles it again", Boolean(nextPr.prefs.settled["pane:done"]));
}

function testUndo(I) {
  console.log("undo");
  const merged = { now: NOW, pullRequests: { "ws-a": pr({ phase: "merged" }) } };
  const cards = [card("pane:done")];
  const before = I.emptyAgentInboxPrefs();
  const r = I.reconcileAgentInbox(model(cards), before, merged);
  const snap = I.snapshotAgentInbox(before, ["pane:done"]);
  const undone = I.restoreAgentInbox(r.prefs, snap);
  check("undo brings an auto-settled agent back", !undone.settled["pane:done"]);
  const after = I.reconcileAgentInbox(model(cards), undone, { ...merged, now: NOW + MIN });
  check("an undone auto-settle is not settled again by the same merge", !after.changed && !after.prefs.settled["pane:done"]);

  // Merged from the inbox, then the watcher says merged, then the user undoes.
  const mergedHere = I.settleMergedAgent(before, "pane:done", "codara-solutions/codara-studio#61", NOW);
  check("a merge from the inbox settles the row for that merge", mergedHere.settled["pane:done"].auto === "codara-solutions/codara-studio#61" && mergedHere.autoSettled["pane:done"] === "codara-solutions/codara-studio#61");
  const watcher = I.reconcileAgentInbox(model(cards), mergedHere, { ...merged, now: NOW + MIN });
  const undoMerge = I.restoreAgentInbox(watcher.prefs, I.snapshotAgentInbox(before, ["pane:done"]));
  const afterUndo = I.reconcileAgentInbox(model(cards), undoMerge, { ...merged, now: NOW + 2 * MIN });
  check("undoing it is not followed by the watcher settling it again", !afterUndo.prefs.settled["pane:done"]);

  // The watcher sees the merge before the inbox's merge call returns.
  const watcherFirst = I.reconcileAgentInbox(model(cards), before, merged).prefs;
  check("the watcher settles the row first", !!watcherFirst.settled["pane:done"]);
  check("the inbox's merge then changes nothing", I.settleMergedAgent(watcherFirst, "pane:done", "codara-solutions/codara-studio#61", NOW + MIN) === watcherFirst);
  const undoneWatcher = I.restoreAgentInbox(watcherFirst, I.snapshotAgentInbox(before, ["pane:done"]));
  const lateMerge = I.settleMergedAgent(undoneWatcher, "pane:done", "codara-solutions/codara-studio#61", NOW + MIN);
  check("undoing the watcher while the merge runs is not taken back by it", !lateMerge.settled["pane:done"]);

  // What a merge from the inbox may settle once GitHub answers.
  check("a finished agent settles on its merge", I.settlesOnMerge(card("pane:ok", { bucket: "done" })));
  check("one that failed while the merge ran does not", !I.settlesOnMerge(card("pane:bad", { bucket: "done", tone: "danger", status: "Failed" })));
  check("one asking for input does not", !I.settlesOnMerge(card("pane:ask", { bucket: "needs-you" })));
  check("one back at work does not", !I.settlesOnMerge(card("pane:busy", { bucket: "working" })));
  check(
    "a sleeper whose question is still open does not, though it sits with the finished ones",
    !I.settlesOnMerge(card("pane:asleep-asks", { bucket: "done", sleeping: true, fromOpenQuestion: true })),
  );
  check("a sleeper that finished does", I.settlesOnMerge(card("pane:asleep-done", { bucket: "done", sleeping: true })));

  const pinned = I.pinAgentAs(I.emptyAgentInboxPrefs(), "pane:a", 3);
  const restored = I.restoreAgentInbox(I.settleAgent(pinned, "pane:a", NOW), I.snapshotAgentInbox(pinned, ["pane:a"]));
  check("undo of a settle leaves the rest of the row as it was", !restored.settled["pane:a"] && restored.pins["pane:a"] === 3);
  // A pin moved meanwhile (here onto its conversation) is never put back
  // under the old key by an undo: that would hand one number to two keys.
  const moved = { ...I.settleAgent(pinned, "pane:a", NOW), pins: { "session:claude:c1": 3 } };
  const undoMoved = I.restoreAgentInbox(moved, I.snapshotAgentInbox(pinned, ["pane:a"]));
  check("undo never touches pins", JSON.stringify(undoMoved.pins) === JSON.stringify({ "session:claude:c1": 3 }), undoMoved.pins);
  const unread = I.setAgentUnread(I.emptyAgentInboxPrefs(), "pane:b", true, NOW);
  const settledUnread = I.settleAgent(unread, "pane:b", NOW);
  check("settling clears a manual unread", settledUnread.unread["pane:b"] === undefined);
  check("and undo restores it", I.restoreAgentInbox(settledUnread, I.snapshotAgentInbox(unread, ["pane:b"])).unread["pane:b"] === NOW);
  const many = I.restoreAgentInbox(
    I.settleAgent(I.settleAgent(I.emptyAgentInboxPrefs(), "pane:c", NOW), "pane:d", NOW),
    I.snapshotAgentInbox(I.emptyAgentInboxPrefs(), ["pane:c", "pane:d"]),
  );
  check("one undo covers every key of the action", Object.keys(many.settled).length === 0);
}

function testStoredAndMerge(I) {
  console.log("stored prefs and merge");
  const raw = {
    settled: { "pane:a": { at: NOW - HOUR, auto: "x#1" }, "pane:old": { at: NOW - 40 * 24 * HOUR }, "bad key": { at: NOW }, "pane:nan": { at: "x" } },
    pins: { "pane:p": 1, "pane:q": -1, "pane:r": 10, "pane:s": 2.5, "session:claude:abc-1": 2, "session:claude:bad key": 3, "pane:dup": 1 },
    names: { "pane:n": " Named\n", "pane:e": "   " },
    unread: { "pane:u": NOW },
    autoSettled: { "pane:a": "x#1", "pane:z": 5 },
  };
  const prefs = I.parseAgentInboxPrefs(raw, NOW);
  check("valid records load", prefs.settled["pane:a"].auto === "x#1" && prefs.pins["pane:p"] === 1 && prefs.pins["session:claude:abc-1"] === 2 && prefs.unread["pane:u"] === NOW && prefs.autoSettled["pane:a"] === "x#1", prefs.pins);
  check("records older than the TTL are dropped", !prefs.settled["pane:old"]);
  check("malformed keys and values are dropped", !prefs.settled["bad key"] && !prefs.settled["pane:nan"] && prefs.autoSettled["pane:z"] === undefined);
  check("a pin outside 1 to 9, a fraction or a bad key is dropped", JSON.stringify(Object.keys(prefs.pins).sort()) === JSON.stringify(["pane:p", "session:claude:abc-1"]), prefs.pins);
  check("a number held twice keeps its first holder", prefs.pins["pane:dup"] === undefined);
  check("names are cleaned, empty ones dropped", prefs.names["pane:n"] === "Named" && prefs.names["pane:e"] === undefined);
  check("garbage loads as empty", JSON.stringify(I.parseAgentInboxPrefs("nope", NOW)) === JSON.stringify(I.emptyAgentInboxPrefs()));
  const big = { settled: {} };
  for (let i = 0; i < 700; i += 1) big.settled[`pane:p${i}`] = { at: NOW - i * MIN };
  const capped = I.parseAgentInboxPrefs(big, NOW);
  check("at most 500 records, the newest kept", Object.keys(capped.settled).length === 500 && capped.settled["pane:p0"] && !capped.settled["pane:p699"]);

  check("merging into main asks first", I.mergeNeedsConfirmation("main") && I.mergeNeedsConfirmation("master"));
  check("merging into the default branch asks first", I.mergeNeedsConfirmation("trunk", "trunk"));
  check("merging into another base does not", !I.mergeNeedsConfirmation("Cora", "main"));
  check("an unknown base asks first", I.mergeNeedsConfirmation(""));
}

function testPinNumbers(I) {
  console.log("numbered pins");
  const empty = I.emptyAgentInboxPrefs();
  let prefs = I.pinAgentAs(empty, "pane:a", 3);
  check("pin as a free number", prefs.pins["pane:a"] === 3 && I.agentPinOf(prefs, "pane:a") === 3);
  check("pinning leaves the old prefs alone", Object.keys(empty.pins).length === 0);
  check("pinning as its own number changes nothing", I.pinAgentAs(prefs, "pane:a", 3) === prefs);
  check("only 1 to 9 can be chosen", I.pinAgentAs(prefs, "pane:b", 0) === prefs && I.pinAgentAs(prefs, "pane:b", 10) === prefs && I.pinAgentAs(prefs, "pane:b", 1.5) === prefs);
  prefs = I.pinAgentAs(prefs, "pane:b", 5);
  const swapped = I.pinAgentAs(prefs, "pane:b", 3);
  check("a taken number swaps: the chooser takes it, the holder takes the chooser's old one", swapped.pins["pane:b"] === 3 && swapped.pins["pane:a"] === 5, swapped.pins);
  const taken = I.pinAgentAs(prefs, "pane:c", 3);
  check("a chooser with no number takes it and the holder loses its pin", taken.pins["pane:c"] === 3 && taken.pins["pane:a"] === undefined && taken.pins["pane:b"] === 5, taken.pins);
  const gone = I.pinAgentAs(prefs, "pane:b", 3, { onBoard: (key) => key !== "pane:a" });
  check("a holder no longer on the board gives the number up instead of swapping", gone.pins["pane:b"] === 3 && gone.pins["pane:a"] === undefined, gone.pins);
  const unpinned = I.unpinAgent(prefs, "pane:a");
  check("unpin frees the number", unpinned.pins["pane:a"] === undefined && unpinned.pins["pane:b"] === 5 && I.agentPinHolder(unpinned, 3) === null);
  check("unpin on a row without a pin changes nothing", I.unpinAgent(prefs, "pane:z") === prefs);

  // Nine pins fill every number; a tenth can only take one by swapping.
  let full = empty;
  for (let n = 1; n <= 9; n += 1) full = I.pinAgentAs(full, `pane:n${n}`, n);
  check("nine pins hold the numbers 1 to 9", Object.keys(full.pins).length === 9);
  const tenth = I.pinAgentAs(full, "pane:ten", 4);
  check("a tenth pin is impossible: it takes a number from someone", Object.keys(tenth.pins).length === 9 && tenth.pins["pane:ten"] === 4 && tenth.pins["pane:n4"] === undefined);
  const numbers = Object.values(tenth.pins).sort((a, b) => a - b);
  check("every number is held once", JSON.stringify(numbers) === JSON.stringify([1, 2, 3, 4, 5, 6, 7, 8, 9]), numbers);

  // Pins from before numbers convert once, in the order they were pinned.
  const old = {};
  for (let i = 0; i < 11; i += 1) old[`pane:o${i}`] = NOW - (20 - i) * MIN;
  old["pane:stale"] = NOW - 40 * 24 * HOUR;
  const converted = I.parseAgentInboxPrefs({ pinned: old }, NOW);
  check("the nine most recent old pins take 1, 2, 3 in the order they were pinned", converted.pins["pane:o2"] === 1 && converted.pins["pane:o3"] === 2 && converted.pins["pane:o10"] === 9, converted.pins);
  check("old pins older than the nine most recent are unpinned (their panes likely closed)", converted.pins["pane:o0"] === undefined && converted.pins["pane:o1"] === undefined && Object.keys(converted.pins).length === 9);
  const few = I.parseAgentInboxPrefs({ pinned: { "pane:late": NOW - MIN, "pane:early": NOW - 5 * MIN } }, NOW);
  check("fewer than nine old pins all convert, the earliest first", few.pins["pane:early"] === 1 && few.pins["pane:late"] === 2, few.pins);
  check("an expired old pin is not converted", converted.pins["pane:stale"] === undefined);
  check("the old map is not kept", !("pinned" in converted));
  const already = I.parseAgentInboxPrefs({ pins: { "pane:x": 7 }, pinned: { "pane:y": NOW } }, NOW);
  check("conversion runs once: saved numbers win over an old map", JSON.stringify(already.pins) === JSON.stringify({ "pane:x": 7 }), already.pins);

  // The number belongs to the conversation, not the pane.
  check("a conversation key is made only from an id the CLIs mint", I.agentConversationKey("claude", "1b2c-3d") === "session:claude:1b2c-3d" && I.agentConversationKey("claude", "") === null && I.agentConversationKey("claude", "a b") === null);
  const conv = "session:claude:c-42";
  const known = { "pane:p1": conv };
  const pinnedConv = I.pinAgentAs(empty, "pane:p1", 6, { conversations: known });
  check("a pane whose conversation is known keeps the pin on the conversation", pinnedConv.pins[conv] === 6 && pinnedConv.pins["pane:p1"] === undefined, pinnedConv.pins);
  check("the same conversation in a new pane has the number", I.agentPinOf(pinnedConv, "pane:p2", { "pane:p2": conv }) === 6);
  check("the old pane, now running something else, has no number", I.agentPinOf(pinnedConv, "pane:p1", { "pane:p1": "session:claude:other" }) === null);
  const ctx = (conversations) => ({ now: NOW, pullRequests: {}, conversations });
  const resumed = I.buildAgentInbox(model([card("pane:p2")]), pinnedConv, ctx({ "pane:p2": conv }));
  check("a resumed session shows its number on its new row", resumed.done[0].pin === 6 && resumed.done[0].pinKey === conv, resumed.done[0]);
  // Pinned before Studio knew the conversation: the pin moves onto it once
  // it is known, then follows it.
  const paneOnly = I.pinAgentAs(empty, "pane:p1", 2);
  const learn = I.reconcileAgentInbox(model([card("pane:p1")]), paneOnly, ctx(known));
  check("a pane pin moves onto the conversation once it is known", learn.changed && learn.prefs.pins[conv] === 2 && learn.prefs.pins["pane:p1"] === undefined, learn.prefs.pins);
  check("and the conversation's next pane has it", I.agentPinOf(learn.prefs, "pane:p9", { "pane:p9": conv }) === 2);
  const steady = I.reconcileAgentInbox(model([card("pane:p1")]), learn.prefs, ctx(known));
  check("a second look moves nothing", !steady.changed && steady.prefs === learn.prefs);
  // Pinned on the pane as 2 before its id was known, and that conversation
  // already held 5 from an older pane: the newer choice wins, 5 frees.
  const older = I.pinAgentAs(I.pinAgentAs(empty, conv, 5), "pane:p1", 2);
  const newer = I.reconcileAgentInbox(model([card("pane:p1")]), older, ctx(known));
  check("the pane's newer number wins over the conversation's older one", newer.prefs.pins[conv] === 2 && newer.prefs.pins["pane:p1"] === undefined && I.agentPinHolder(newer.prefs, 5) === null, newer.prefs.pins);
  const noConv = I.reconcileAgentInbox(model([card("pane:p1")]), paneOnly, ctx({}));
  check("a pane with no known conversation keeps the pin on the pane", !noConv.changed && noConv.prefs.pins["pane:p1"] === 2);
  const merged = I.reconcileAgentInbox(model([card("pane:p1")]), pinnedConv, { now: NOW, pullRequests: { "ws-a": pr({ phase: "merged" }) }, conversations: known });
  check("a pin on the conversation keeps the row from auto-settling", !merged.prefs.settled["pane:p1"]);

  // Ordering in a section: pinned first, by number, then the board's order.
  let order = I.pinAgentAs(empty, "pane:late", 1);
  order = I.pinAgentAs(order, "pane:mid", 7);
  const cards = [card("pane:first"), card("pane:mid"), card("pane:second"), card("pane:late")];
  const done = I.buildAgentInbox(model(cards), order, ctx({})).done;
  check("pinned rows lead their section by number, the rest keep the board's order", JSON.stringify(keys(done)) === JSON.stringify(["pane:late", "pane:mid", "pane:first", "pane:second"]), keys(done));

  // Where Alt+N goes.
  const places = [
    { key: "pane:p2", conversation: conv, target: { type: "terminal", workspaceId: "ws-b", tabId: "t2", paneId: "p2", resume: true } },
    { key: "run:r1", conversation: null, target: { type: "run", runId: "r1", workspaceId: "ws-c" } },
  ];
  const jump = I.pinAgentAs(pinnedConv, "run:r1", 1);
  check("Alt+N opens the pane that runs the pinned conversation", JSON.stringify(I.agentPinTarget(jump, 6, places)) === JSON.stringify({ type: "terminal", workspaceId: "ws-b", tabId: "t2", paneId: "p2" }));
  check("it never wakes a sleeping one: the sleeping card shows", !("resume" in I.agentPinTarget(jump, 6, places)));
  check("a pinned Cora chat opens its run", I.agentPinTarget(jump, 1, places).type === "run");
  check("Alt+N with no holder does nothing", I.agentPinTarget(jump, 4, places) === null);
  check("a holder not on screen does nothing either", I.agentPinTarget(I.pinAgentAs(empty, "pane:closed", 8), 8, places) === null);
  // One set of nine numbers, shared by sessions and workspaces.
  const ws = I.workspacePinKey("ws-b");
  check("a workspace has a pin key of its own", ws === "workspace:ws-b");
  const session5 = I.pinAgentAs(empty, "pane:s", 5);
  const wsTakes = I.pinAgentAs(I.pinAgentAs(session5, ws, 2), ws, 5);
  check("a workspace takes a session's number, and the session takes the workspace's old one", wsTakes.pins[ws] === 5 && wsTakes.pins["pane:s"] === 2, wsTakes.pins);
  const sessionTakes = I.pinAgentAs(I.pinAgentAs(empty, ws, 7), "pane:s", 7, { conversations: { "pane:s": conv } });
  check("a session takes a workspace's number; the workspace, which had it alone, loses its pin", sessionTakes.pins[conv] === 7 && sessionTakes.pins[ws] === undefined, sessionTakes.pins);
  let mixed = empty;
  for (let n = 1; n <= 9; n += 1) mixed = I.pinAgentAs(mixed, n % 2 ? I.workspacePinKey(`ws-${n}`) : `pane:m${n}`, n);
  const tenthMixed = I.pinAgentAs(mixed, I.workspacePinKey("ws-new"), 2);
  check("nine in all across both kinds", Object.keys(tenthMixed.pins).length === 9 && tenthMixed.pins["pane:m2"] === undefined, tenthMixed.pins);
  check("a workspace's pin survives a reload", I.parseAgentInboxPrefs(JSON.parse(JSON.stringify(wsTakes)), NOW).pins[ws] === 5);
  check("a workspace unpins", I.unpinAgent(wsTakes, ws).pins[ws] === undefined);
  const wsPlaces = [...places, { key: ws, target: { type: "workspace", workspaceId: "ws-b" } }];
  check("the chord opens a pinned workspace", JSON.stringify(I.agentPinTarget(wsTakes, 5, wsPlaces)) === JSON.stringify({ type: "workspace", workspaceId: "ws-b" }));
  check("a pinned workspace that was deleted does nothing", I.agentPinTarget(I.pinAgentAs(empty, I.workspacePinKey("ws-gone"), 3), 3, wsPlaces) === null);
  // With the board off screen (rail hidden, Workspaces folded) the jump
  // still reaches Cora chats, background agents and workspaces.
  const runs = [
    { id: "r1", workspaceId: "ws-c", status: "complete" },
  ];
  const standing = I.standingPinPlaces([{ id: "ws-c" }], runs);
  const offBoard = I.pinAgentAs(I.pinAgentAs(empty, "run:r1", 1), "worktree:ws-c", 3);
  check("with no board, a pinned Cora chat opens as its row does", JSON.stringify(I.agentPinTarget(offBoard, 1, standing)) === JSON.stringify({ type: "run", runId: "r1", workspaceId: "ws-c" }));
  check("with no board, a pinned background agent selects its worktree", JSON.stringify(I.agentPinTarget(offBoard, 3, standing)) === JSON.stringify({ type: "workspace", workspaceId: "ws-c" }));
  const creatorFirst = [{ key: "worktree:ws-c", target: { type: "terminal", workspaceId: "ws-a", tabId: "t", paneId: "p" } }, ...standing];
  check("with the board on screen, its own target wins", I.agentPinTarget(offBoard, 3, creatorFirst).type === "terminal");
  check("the first place listed wins", I.agentPinTarget(jump, 1, [{ key: "run:r1", target: { type: "workspace", workspaceId: "ws-x" } }, ...places]).type === "workspace");
}

function testSubagents(I) {
  console.log("subagents");
  const kid = (key, parentKey, overrides = {}) =>
    card(key, { source: "background", workspaceId: `wt-${key}`, parentKey, ...overrides });
  const working = { bucket: "working", status: "Working", tone: "info" };
  const cards = [
    card("pane:alone", { ...working, since: NOW - 3 * MIN }),
    card("pane:one", { ...working, since: NOW - 18 * MIN }),
    card("pane:three", { since: NOW - 40 * MIN }),
    kid("worktree:a", "pane:one", { ...working, since: NOW - 4 * MIN }),
    kid("worktree:b", "pane:three", { ...working, since: NOW - 9 * MIN }),
    kid("worktree:c", "pane:three", { bucket: "needs-you", status: "Blocked", tone: "warn" }),
    kid("worktree:d", "pane:three", { status: "In review" }),
    kid("worktree:orphan", "pane:closed", { ...working, since: NOW - 7 * MIN }),
  ];
  const context = { now: NOW, pullRequests: {}, branches: { "wt-worktree:a": "feat/zoom-viewers" } };
  const view = I.buildAgentInbox(model(cards), I.emptyAgentInboxPrefs(), context);
  const rowOf = (key) => SECTIONS.flatMap((section) => view[section]).find((entry) => entry.key === key);
  const placed = SECTIONS.flatMap((section) => keys(view[section]));
  check("a subagent with its parent on the board is not a row", !placed.includes("worktree:a") && !placed.includes("worktree:b"), placed);
  check("a subagent whose parent is closed is not a row", !placed.includes("worktree:orphan"), placed);
  check("a parent with no subagents has none", rowOf("pane:alone").subagents.length === 0);
  check("a parent with one subagent carries it", JSON.stringify(keys(rowOf("pane:one").subagents)) === JSON.stringify(["worktree:a"]));
  check("a parent with three carries all three, in board order", JSON.stringify(keys(rowOf("pane:three").subagents)) === JSON.stringify(["worktree:c", "worktree:b", "worktree:d"]), keys(rowOf("pane:three").subagents));
  const a = rowOf("pane:one").subagents[0];
  check("a subagent row has its title, time and branch", a.title === "title worktree:a" && a.time === "4m" && a.branch === "feat/zoom-viewers", a);
  check("Working counts main agents only", view.working.length === 2, keys(view.working));
  check("a subagent waiting on the user lifts its finished parent into Needs you", JSON.stringify(keys(view.needs)) === JSON.stringify(["pane:three"]), keys(view.needs));
  check("the badge counts that parent once", view.needsYou === 1, view.needsYou);
  check("the lifted parent keeps its own status word", rowOf("pane:three").status === "age", rowOf("pane:three").status);
  check("Done no longer holds it", view.done.length === 0, keys(view.done));
  check("total counts main agents only", view.total === 3, view.total);

  check("no chip without subagents", I.agentInboxSubagentChip([]) === null);
  const one = I.agentInboxSubagentChip(rowOf("pane:one").subagents);
  check("one working subagent: '1 subagent' with a working dot", one.label === "1 subagent" && one.tone === "info", one);
  const three = I.agentInboxSubagentChip(rowOf("pane:three").subagents);
  check("three, one waiting: '3 subagents' with a warn dot", three.label === "3 subagents" && three.tone === "warn", three);
  check("the chip says what its dot means", three.spoken === "3 subagents, 1 waiting for you, 1 working" && one.spoken === "1 subagent, 1 working", [three.spoken, one.spoken]);
  const quiet = I.agentInboxSubagentChip([rowOf("pane:three").subagents[2]]);
  check("nothing running: no dot", quiet.tone === null, quiet);

  const prefs = I.emptyAgentInboxPrefs();
  prefs.settled["pane:one"] = { at: NOW };
  prefs.settled["worktree:b"] = { at: NOW };
  const later = I.buildAgentInbox(model(cards), prefs, context);
  check("a subagent follows its settled parent", JSON.stringify(keys(later.settled[0].subagents)) === JSON.stringify(["worktree:a"]));
  const three2 = SECTIONS.flatMap((section) => later[section]).find((entry) => entry.key === "pane:three");
  check("settling a subagent itself does not move it off its parent", keys(three2.subagents).includes("worktree:b"));

  const settledAt = NOW - 30 * MIN;
  const quietPrefs = I.emptyAgentInboxPrefs();
  quietPrefs.settled["pane:three"] = { at: settledAt };
  const quiet2 = I.reconcileAgentInbox(model(cards), quietPrefs, { now: NOW, pullRequests: {} });
  check("a subagent that starts work brings its settled parent back", !quiet2.prefs.settled["pane:three"], quiet2.prefs.settled);
  const stillPrefs = I.emptyAgentInboxPrefs();
  stillPrefs.settled["pane:three"] = { at: NOW };
  const still = I.reconcileAgentInbox(model(cards), stillPrefs, { now: NOW, pullRequests: {} });
  check("subagents with nothing new keep their parent settled", Boolean(still.prefs.settled["pane:three"]));
  const settledView = I.buildAgentInbox(model(cards), stillPrefs, context);
  const settledThree = settledView.settled.find((entry) => entry.key === "pane:three");
  check(
    "settled parent, subagent already waiting: the parent stays settled, the subagent is its own Needs you row",
    Boolean(settledThree) && JSON.stringify(keys(settledView.needs)) === JSON.stringify(["worktree:c"]) &&
      !keys(settledThree.subagents).includes("worktree:c") && keys(settledThree.subagents).includes("worktree:b") &&
      settledView.needsYou === 1,
    { needs: keys(settledView.needs), kids: settledThree && keys(settledThree.subagents) },
  );

  const chained = I.buildAgentInbox(
    model([card("pane:p", working), kid("worktree:x", "pane:p"), kid("worktree:y", "worktree:x"), kid("worktree:self", "worktree:self")]),
    I.emptyAgentInboxPrefs(),
    context,
  );
  const all = SECTIONS.flatMap((section) => chained[section]);
  const listed = [...keys(all), ...all.flatMap((entry) => keys(entry.subagents))].sort();
  check("one under a subagent, or under itself, is not a row either", JSON.stringify(listed) === JSON.stringify(["pane:p", "worktree:x"]), listed);
}

async function loadPins() {
  const entry = path.join(OUT_DIR, "pins-entry.ts");
  const dir = path.join(ROOT, "src", "renderer", "src", "components", "agent-board");
  fs.writeFileSync(
    entry,
    [
      `export * from ${JSON.stringify(path.join(dir, "agentPins.ts"))};`,
      `export { publishAgentBoardSources } from ${JSON.stringify(path.join(dir, "agentBoardSources.ts"))};`,
      `export { updateAgentInbox, getAgentInboxPrefs } from ${JSON.stringify(path.join(dir, "agentInboxStore.ts"))};`,
      "",
    ].join("\n"),
  );
  const outfile = path.join(OUT_DIR, "agent-pins.cjs");
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    logLevel: "silent",
    alias: { "@shared": path.join(ROOT, "src", "shared") },
    nodePaths: [path.join(ROOT, "node_modules")],
  });
  const toasts = [];
  const store = new Map();
  globalThis.window = {
    localStorage: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => store.set(key, String(value)),
    },
    addEventListener() {},
    dispatchEvent: (event) => toasts.push(event.detail),
    setTimeout: () => 0,
    clearTimeout() {},
  };
  return { P: require(outfile), toasts };
}

async function testPinsInSavedLayouts(I) {
  console.log("pins waiting in a workspace not opened yet");
  const { P, toasts } = await loadPins();
  const conv = "session:claude:c-7";
  const leaf = (paneId, sessionId) => ({
    kind: "leaf",
    paneId,
    ...(sessionId ? { agentSession: { runtime: "claude", sessionId, cwd: "/tmp/fake-home/project", capturedAt: "2026-01-01T00:00:00Z" } } : {}),
  });
  const terminal = (id, title, root) => ({ id, kind: "terminal", title, root, activePaneId: root.paneId });
  let reads = 0;
  const saved = {
    "ws-b": [terminal("t-b", "Backtest", leaf("p-b", "c-7")), terminal("t-plain", "Shell", leaf("p-plain"))],
  };
  const sources = {
    workspaces: [
      { id: "ws-a", name: "Alpha", color: "var(--accent)" },
      { id: "ws-b", name: "Beta", color: "var(--warn)" },
    ],
    runs: [],
    layouts: [{ workspaceId: "ws-a", tabs: [terminal("t-a", "Main", leaf("p-a"))] }],
    savedLayout: (workspaceId) => {
      reads += 1;
      return saved[workspaceId] ?? [];
    },
    attention: {},
    activeWorkspaceId: "ws-a",
    activePaneId: "p-a",
    navigate: null,
    branches: {},
    closePane: null,
    worktreeStates: {},
  };
  const row = (key, pin) => ({ key, pinKey: key, pin, title: "Row", card: { workspaceOwnColor: null } });
  const empty = I.emptyAgentInboxPrefs();
  const prefs = I.pinAgentAs(I.pinAgentAs(empty, conv, 3), "pane:p-a", 5);
  const rows = [row("pane:p-a", 5)];

  const holders = P.pinHolders(prefs, rows, sources);
  check("the grid shows a session waiting in a saved layout as its number's holder", holders.get(3)?.title === "Backtest" && holders.get(3)?.color === "var(--warn)", [...holders]);
  check("a row's own number is still its own", holders.get(5)?.title === "Row");
  const standing = P.standingPinKeys(prefs, rows, sources);
  check("a waiting session counts as standing", standing.has(conv));
  const swapped = I.pinAgentAs(prefs, "pane:p-a", 3, { onBoard: (key) => standing.has(key) });
  check("choosing its number swaps: the waiting session takes the chooser's old number", swapped.pins["pane:p-a"] === 3 && swapped.pins[conv] === 5, swapped.pins);
  const blind = P.standingPinKeys(prefs, rows, { ...sources, savedLayout: null });
  check("without the saved layouts it would have been dropped", !blind.has(conv));
  const closed = I.pinAgentAs(I.pinAgentAs(prefs, "pane:p-gone", 7), "pane:p-a", 7, { onBoard: (key) => P.standingPinKeys(prefs, rows, sources).has(key) });
  check("a holder whose pane is in no layout still gives its number up", closed.pins["pane:p-gone"] === undefined && closed.pins["pane:p-a"] === 7, closed.pins);

  reads = 0;
  P.pinHolders(I.pinAgentAs(empty, "pane:p-a", 5), rows, sources);
  check("storage is not read when every pin is on the board", reads === 0, reads);

  // A Cora chat and a worktree's background agent hold their numbers even
  // when they are not a row on the board.
  const standingSources = { ...sources, runs: [{ id: "r-1", workspaceId: "ws-b", title: "Release notes", status: "done" }] };
  const chatPrefs = I.pinAgentAs(I.pinAgentAs(prefs, "run:r-1", 7), "worktree:ws-a", 9);
  const chatHolders = P.pinHolders(chatPrefs, rows, standingSources);
  check("the grid shows a Cora chat off the board as its number's holder", chatHolders.get(7)?.title === "Release notes" && chatHolders.get(7)?.color === "var(--warn)", [...chatHolders]);
  check("and a worktree's background agent, by its worktree's name", chatHolders.get(9)?.title === "Alpha", [...chatHolders]);
  const chatStanding = P.standingPinKeys(chatPrefs, rows, standingSources);
  check("both count as standing", chatStanding.has("run:r-1") && chatStanding.has("worktree:ws-a"));
  const chatSwap = I.pinAgentAs(chatPrefs, "pane:p-a", 7, { onBoard: (key) => chatStanding.has(key) });
  check("choosing the chat's number swaps: the chat takes the chooser's old number", chatSwap.pins["pane:p-a"] === 7 && chatSwap.pins["run:r-1"] === 5, chatSwap.pins);
  const noChatHolders = P.pinHolders(chatPrefs, rows, sources);
  check("a chat that no longer exists leaves its number free", !noChatHolders.has(7), [...noChatHolders]);

  // Alt+N.
  const went = [];
  P.publishAgentBoardSources({ ...sources, navigate: (target) => went.push(target) });
  P.updateAgentInbox(() => I.pinAgentAs(prefs, "pane:p-gone", 4));
  check("Alt+N opens the waiting session's workspace on its pane", P.openPinnedAgent(3) && JSON.stringify(went[0]) === JSON.stringify({ type: "terminal", workspaceId: "ws-b", tabId: "t-b", paneId: "p-b" }), went);
  toasts.length = 0;
  check("Alt+N on a number nobody holds opens nothing", !P.openPinnedAgent(6) && went.length === 1);
  check("and says how to give one", toasts[0]?.title === "Nothing pinned as 6", toasts);
  toasts.length = 0;
  check("Alt+N on a holder that has closed opens nothing", !P.openPinnedAgent(4) && went.length === 1);
  check("and says it is not open, not that nothing is pinned", toasts[0]?.title === "Pin 4 is not open here", toasts);
  check("and that its session has closed", toasts[0]?.body === "Its session has closed.", toasts);
  P.updateAgentInbox((current) => I.pinAgentAs(current, I.workspacePinKey("ws-deleted"), 8));
  toasts.length = 0;
  check("Alt+N on a workspace that is gone opens nothing", !P.openPinnedAgent(8) && went.length === 1);
  check("and says its workspace is gone, not a session", toasts[0]?.body === "Its workspace is gone.", toasts);
  P.publishAgentBoardSources(null);
}

function testFoldedRows(I) {
  console.log("folded rows");
  const SLEEP = "Stopped to save memory. Opening it resumes the conversation.";
  const cards = [
    card("pane:sleeper", { sleeping: true, status: "Sleeping", tone: "muted", message: SLEEP, says: { kind: "said", text: "Parser fixed, 14 tests pass." }, since: NOW - 2 * HOUR }),
    // Its waiting subagent keeps the sleeper in the list.
    card("kid:open", { parentKey: "pane:sleeper", bucket: "needs-you" }),
    card("pane:noted", { message: null, says: { kind: "said", text: "Wrote the rail note." } }),
    card("run:quiet", { source: "cora", runtime: "cora", message: null, detail: "Paused", says: null, workspaceId: "ws-c" }),
    card("pane:seen", { since: NOW - 3 * HOUR, message: "Done.", says: { kind: "said", text: "Done." } }),
  ];
  const context = { now: NOW, pullRequests: {}, branches: { "ws-a": "fix/zebra", "ws-c": null } };
  const view = I.buildAgentInbox(model(cards), I.emptyAgentInboxPrefs(), context);
  const by = Object.fromEntries([...view.needs, ...view.done].map((row) => [row.key, row]));
  const sleeperTip = I.agentInboxRowTip(by["pane:sleeper"], true);
  check("a sleeping row's tooltip leads with its last report", sleeperTip.startsWith("Parser fixed, 14 tests pass."), sleeperTip);
  check("a sleeping row's tooltip keeps its own message and the branch", sleeperTip.includes(SLEEP) && sleeperTip.endsWith("Branch: fix/zebra"), sleeperTip);
  const notedTip = I.agentInboxRowTip(by["pane:noted"], true);
  check("a row whose report is only its note shows the note", notedTip === "Wrote the rail note.\nBranch: fix/zebra", notedTip);
  const quietTip = I.agentInboxRowTip(by["run:quiet"], true);
  check("a run that said nothing keeps its detail in the tooltip", quietTip.includes("Paused"), quietTip);
  check("and in its spoken extra", I.agentInboxFoldedExtra(by["run:quiet"]) === "Paused" && I.agentInboxFoldedExtra(by["pane:noted"]) === null);
  check("a two-line row's tooltip stays its message", I.agentInboxRowTip(by["pane:sleeper"], false) === `${SLEEP}\nBranch: fix/zebra`);
  check("a seen row in Done says done before its age", I.agentInboxSpokenStatus(by["pane:seen"], "inbox") === "done 3h ago", I.agentInboxSpokenStatus(by["pane:seen"], "inbox"));
  check("a sleeper in Done says asleep", I.agentInboxSpokenStatus(by["pane:sleeper"], "inbox") === "asleep 2h");
  check("a settled row says settled", I.agentInboxSpokenStatus(by["pane:seen"], "settled") === "settled");
}

// The store converts old timestamp pins when it loads; it saves the numbers
// at once, so the next load reads them as they are.
async function testOldPinsSavedOnce() {
  console.log("old pins are saved as numbers when the store loads");
  const outfile = path.join(OUT_DIR, "agent-inbox-store.cjs");
  await esbuild.build({
    entryPoints: [path.join(ROOT, "src", "renderer", "src", "components", "agent-board", "agentInboxStore.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    logLevel: "silent",
    alias: { "@shared": path.join(ROOT, "src", "shared") },
    nodePaths: [path.join(ROOT, "node_modules")],
  });
  const savedWindow = globalThis.window;
  const store = new Map();
  globalThis.window = {
    localStorage: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => store.set(key, String(value)),
    },
    addEventListener() {},
    dispatchEvent() {},
    setTimeout: () => 0,
    clearTimeout() {},
  };
  const KEY = "codara.rail.agents.inbox";
  const now = Date.now();
  const MIN = 60_000;
  store.set(KEY, JSON.stringify({ pinned: { "pane:late": now - MIN, "pane:early": now - 5 * MIN } }));
  try {
    const S = require(outfile);
    const loaded = S.getAgentInboxPrefs().pins;
    check("the store loads old pins as numbers", loaded["pane:early"] === 1 && loaded["pane:late"] === 2, loaded);
    const stored = JSON.parse(store.get(KEY));
    check("and saves them at once, without the old map", JSON.stringify(stored.pins) === JSON.stringify(loaded) && !("pinned" in stored), stored);
    delete require.cache[outfile];
    store.set(KEY, JSON.stringify({ pins: { "pane:x": 4 }, names: {} }));
    const before = store.get(KEY);
    require(outfile);
    check("prefs already in numbers are not written on load", store.get(KEY) === before);
  } finally {
    delete require.cache[outfile];
    globalThis.window = savedWindow;
  }
}

function testPlainWords() {
  console.log("plain words");
  const files = [path.join(ROOT, "src", "shared", "agent-inbox.ts")];
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    check(`${path.relative(ROOT, file)} has no em or en dash`, !/[\u2013\u2014]/.test(text));
  }
}

async function main() {
  const I = await load();
  testGrouping(I);
  testDoneWorkspaceGroups(I);
  testOnlyOpenAgents(I);
  testShelvesOverTime(I);
  testNoSnooze(I);
  testAutoSettle(I);
  testUndo(I);
  testStoredAndMerge(I);
  testSubagents(I);
  testPinNumbers(I);
  await testPinsInSavedLayouts(I);
  testFoldedRows(I);
  await testOldPinsSavedOnce();
  testPlainWords();
  console.log(`\n${pass} passed, ${fail} failed`);
  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
