#!/usr/bin/env node
"use strict";

// Unit tests for the notification-center panel's view model
// (src/renderer/src/notifications/center-view.ts) and the click routing it
// relies on (routing.ts): display text, relative times, the pinned "Needs
// you" section, day and workspace sections, stacks, filter counts, and what a
// click on a closed pane, deleted run or removed workspace does.
//
//   node scripts/test-notify-center-view.cjs

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const SHARED_DIR = path.join(ROOT, "src", "shared");
const NOTIFY_DIR = path.join(ROOT, "src", "renderer", "src", "notifications");

async function load(entry) {
  const out = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    format: "cjs",
    platform: "node",
    write: false,
    logLevel: "silent",
    plugins: [
      {
        name: "view-test-harness",
        setup(build) {
          build.onResolve({ filter: /^@shared\// }, (args) => ({
            path: path.join(SHARED_DIR, `${args.path.slice("@shared/".length)}.ts`),
          }));
          // routing.ts imports useEffect for its focus listener only; the
          // stub runs the effect at once so the listener can be driven.
          build.onResolve({ filter: /^react$/ }, () => ({ path: "react", namespace: "stub" }));
          build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
            contents: "export function useEffect(effect) { effect(); }",
            loader: "js",
          }));
        },
      },
    ],
  });
  const mod = { exports: {} };
  new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}

const HOUR = 3_600_000;
// Local noon, so day buckets do not depend on the machine's time zone.
const NOW = new Date(2026, 9, 12, 12, 0, 0).getTime();
const iso = (ms) => new Date(ms).toISOString();

let seq = 0;
function row(fields) {
  seq += 1;
  return {
    id: `n${seq}`,
    kind: "terminal.agent.done",
    sourceKey: `pane:p${seq}`,
    title: "Claude Code finished · server",
    body: "",
    tone: "success",
    target: { type: "terminal", workspaceId: "w1", tabId: "t1", paneId: `p${seq}` },
    createdAt: iso(NOW - seq * 60_000),
    read: false,
    ...fields,
  };
}
const question = (fields) =>
  row({ kind: "run.blocked", title: "Codara Studio \u2014 needs you", target: { type: "run", runId: `r${seq + 1}`, workspaceId: "w1" }, ...fields });

const WORKSPACES = new Map([
  ["w1", { id: "w1", name: "api", color: "#f00" }],
  ["w2", { id: "w2", name: "web" }],
]);

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

let V;
let R;
let S;

test("the relay prompt keeps the oldest live request under the pointer and uses only its live text", () => {
  const pending = new Map(["first", "next", "expired"].map((id) =>
    [id, { id, text: "full message", expiresAt: id === "expired" ? NOW : NOW + HOUR }]));
  const relay = (id, fields) => row({ kind: "session.relay", sourceKey: `relay:${id}`, body: "preview", ...fields });
  const entries = [relay("old"), relay("expired"), relay("next", { suppressed: "grouped" }), relay("first")];
  const queue = (rows, later = [], mutes = [], gone = false) =>
    V.relayPromptQueue(pending, rows, mutes, NOW, () => gone, new Set(later));
  assert.deepEqual(queue(entries), [pending.get("first"), pending.get("next")]);
  assert.deepEqual(queue(entries, ["first"]), [pending.get("next")]);
  assert.deepEqual(queue(entries, [], [{ key: "workspace:w1", until: NOW + 1 }]), []);
  assert.deepEqual(queue(entries, [], [], true), []);
  for (const fields of [{ read: true }, { settled: true }, { suppressed: "dnd" }, { suppressed: "muted" }]) {
    assert.deepEqual(queue([relay("first", fields)]), []);
  }
  pending.delete("first");
  assert.deepEqual(queue(entries), [pending.get("next")], "a stale row alone cannot bring a decision back");
});

test("only blocked automations offer an answer, archived runs are read-only", () => {
  assert.equal(V.questionRunId(question()), null);
  assert.equal(V.questionRunId(row({ kind: "automation.blocked", target: { type: "automation", jobId: "j", runId: "r" } })), "r");
  assert.equal(V.questionRunId(row({ kind: "automation.blocked", target: { type: "automation", jobId: "j" } })), null);
});

const build = (entries, extra = {}) =>
  V.buildSections(entries, { filter: "all", grouping: "time", now: NOW, mutes: [], workspaces: WORKSPACES, ...extra });

test("a row offers a link only for an http or https page", () => {
  assert.equal(V.entryLink(row({ url: "https://github.com/acme/api/pull/7" })), "https://github.com/acme/api/pull/7");
  assert.equal(V.entryLink(row({ url: "http://127.0.0.1:4000/x" })), "http://127.0.0.1:4000/x");
  assert.equal(V.entryLink(row({})), null);
  for (const url of [
    "javascript:alert(1)",
    "JAVASCRIPT:alert(1)",
    " javascript:alert(1)",
    "file:///etc/passwd",
    "data:text/html,x",
    "mailto:a@example.com",
    "codara://tab/abc",
    "ssh://git@github.com/acme/api",
    "//github.com/acme/api",
    "/acme/api/pull/7",
    "https://",
    "",
    null,
    42,
  ]) {
    assert.equal(V.entryLink(row({ url })), null, String(url));
    assert.equal(S.notificationLink(url), null, String(url));
  }
});

test("display text drops the brand prefix and moves the tab to the context", () => {
  assert.deepEqual(V.displayText(row({})), { title: "Claude Code finished", context: "server" });
  assert.deepEqual(V.displayText(question({})), { title: "Run blocked", context: null });
  assert.deepEqual(V.displayText(row({ title: "" })), { title: "Agent finished", context: null });
  assert.deepEqual(V.displayText(row({ title: "Deploy done" })), { title: "Deploy done", context: null });
  assert.deepEqual(V.displayText(row({ title: "Claude Code \u2014 finished" })), { title: "Claude Code finished", context: null });
});

test("a terminal body drops the filler its title already says", () => {
  assert.equal(V.displayBody(row({ body: "Finished its turn. · took 15m" })), "Took 15m");
  assert.equal(V.displayBody(row({ body: "Finished its turn." })), null);
  assert.equal(V.displayBody(row({ body: "Refactored the parser · took 3m" })), "Refactored the parser · took 3m");
  assert.equal(
    V.displayBody(row({ body: "Finished after 9m in “terminals”. Click to jump to the terminal." })),
    "Finished after 9m in “terminals”.",
  );
  assert.equal(V.displayBody(row({ kind: "terminal.agent.needs-input", body: "Waiting for your answer." })), null);
  assert.equal(V.displayBody(question({ body: "Finished its turn." })), "Finished its turn.");
  assert.equal(V.displayBody(question({ body: "Updated 14 tests \u2014 ran 18m" })), "Updated 14 tests · ran 18m");
  assert.equal(V.displayBody(question({ body: "well-known pre-release" })), "well-known pre-release");
});

test("relative times: now, minutes, hours, then a day or a clock time", () => {
  assert.equal(V.rowTime(iso(NOW - 10_000), NOW, true), "now");
  assert.equal(V.rowTime(iso(NOW - 5 * 60_000), NOW, true), "5m");
  assert.equal(V.rowTime(iso(NOW - 3 * HOUR), NOW, true), "3h");
  assert.equal(V.rowTime(iso(NOW - 24 * HOUR), NOW, true), "Yesterday");
  assert.match(V.rowTime(iso(NOW - 24 * HOUR), NOW, false), /\d/);
  assert.equal(V.rowTime("garbage", NOW, true), "");
});

test("only unseen open questions are pinned; seen ones stay in their day", () => {
  const seen = question({ read: true });
  const entries = [row({}), seen, question({}), row({ kind: "terminal.agent.failed", createdAt: iso(NOW - 30 * HOUR) })];
  const sections = build(entries);
  assert.deepEqual(sections.map((s) => s.key), ["needs-you", "d0", "d1"]);
  assert.equal(sections[0].rows, 1);
  assert.equal(sections[0].note, "1 seen");
  assert.ok(sections[1].items.some((item) => item.type === "row" && item.entry.id === seen.id));
});

test("a muted question is not pinned and the header says so", () => {
  const muted = question({ target: { type: "run", runId: "rm", workspaceId: "w2" } });
  const sections = build([question({}), muted], { mutes: [{ key: "workspace:w2", label: "web", until: NOW + HOUR }] });
  assert.equal(sections[0].key, "needs-you");
  assert.equal(sections[0].rows, 1);
  assert.equal(sections[0].note, "1 muted");
});

test("a settled question or one whose target is gone is not pinned", () => {
  const settled = question({ settled: true });
  const gone = question({});
  const isGone = (e) => e.id === gone.id;
  const sections = build([settled, gone], { isGone });
  assert.deepEqual(sections.map((s) => s.key), ["history"]);
  assert.deepEqual(V.filterCounts([settled, gone], { now: NOW, mutes: [], isGone }), { "needs-you": 0, unread: 0, failed: 0 });
});

test("the badge, the Needs you tab and the pinned header always agree", () => {
  const mutes = [{ key: "workspace:w2", label: "web", until: NOW + HOUR }];
  const goneId = "gone-q";
  const entries = [
    question({}),
    question({}),
    question({ read: true }),
    question({ target: { type: "run", runId: "rm", workspaceId: "w2" } }),
    question({ id: goneId }),
    question({ settled: true }),
    row({ kind: "terminal.agent.needs-input", title: "Codex needs you · tests" }),
    row({}),
    row({ kind: "git.teammate-push", title: "bot pushed" }),
  ];
  const isGone = (e) => e.id === goneId;
  const badge = S.countCenter(entries, mutes, NOW, isGone).needsYou;
  const tab = V.filterCounts(entries, { now: NOW, mutes, isGone })["needs-you"];
  for (const filter of ["all", "needs-you", "unread"]) {
    for (const grouping of ["time", "workspace"]) {
      const pinned = build(entries, { filter, grouping, mutes, isGone }).find((s) => s.key === "needs-you");
      assert.equal(pinned.rows, badge, `${filter}/${grouping}`);
    }
  }
  assert.equal(badge, 3);
  assert.equal(tab, badge);
  // Main has no view of panes; without the gone row it counts the same.
  assert.equal(S.summarizeCenter(entries.filter((e) => !isGone(e)), mutes, NOW).needsYou, badge);
});

test("an answered question keeps its pinned place while the panel is open", () => {
  const answered = question({ read: true });
  const waiting = question({});
  const entries = [row({}), answered, waiting];
  const sections = build(entries, { held: new Set([answered.id]) });
  assert.equal(sections[0].key, "needs-you");
  assert.deepEqual(sections[0].items.map((i) => i.entry.id), [answered.id, waiting.id]);
  // It does not count: the header says how many still need the user.
  assert.equal(sections[0].rows, 1);
  assert.ok(!sections[1].items.some((i) => i.type === "row" && i.entry.id === answered.id));
  const settled = { ...answered, settled: true };
  const alone = build([settled], { held: new Set([settled.id]) });
  assert.deepEqual(alone.map((s) => [s.key, s.rows, s.showCount, s.note]), [["needs-you", 0, false, "All answered"]]);
  const filtered = build([settled, question({ read: true })], { filter: "needs-you", held: new Set([settled.id]) });
  assert.deepEqual(filtered.map((s) => [s.key, s.items.length]), [["needs-you", 1], ["seen", 1]]);
});

test("a pinned list shows whole unless at least three would hide", () => {
  const five = Array.from({ length: 5 }, () => question({}));
  assert.equal(build(five)[0].limit, undefined);
  const six = Array.from({ length: 6 }, () => question({}));
  assert.equal(build(six)[0].limit, 3);
});

test("the Needs you filter lists unseen questions, then the seen ones", () => {
  const entries = [row({}), question({}), question({ read: true }), question({ settled: true })];
  const sections = build(entries, { filter: "needs-you" });
  assert.deepEqual(sections.map((s) => [s.key, s.rows]), [["needs-you", 1], ["seen", 1]]);
});

test("the Unread filter hides read rows", () => {
  const entries = [row({ read: true }), row({})];
  const sections = build(entries, { filter: "unread" });
  assert.equal(sections[0].rows, 1);
});

test("one login per account keeps every plugin searchable and leaves approvals separate", () => {
  const prompt = { kind: "terminal.agent.needs-input", title: "Codex needs you", signInAccount: "codex:one" };
  const other = { type: "terminal", workspaceId: "w2", tabId: "t", paneId: "plugin" };
  const entries = [
    row({ ...prompt, body: "Mail" }),
    row({ ...prompt, body: "Calendar", target: other }),
    row({ ...prompt, body: "Mail", signInAccount: "codex:two" }),
    row({ ...prompt, body: "Allow sign in?", approval: true }),
    row({ ...prompt, body: "Allow sign in?", approval: true }),
  ];
  const [pinned] = build(entries);
  assert.equal(pinned.items.length, 4);
  assert.deepEqual(pinned.items[0].entries, entries.slice(0, 2));
  assert.equal(V.stackTitle(pinned.items[0].entries, "api"), "Sign in to Codex");
  assert.equal(pinned.rows, 4);
  assert.equal(S.countCenter(entries, [], NOW).needsYou, 4);
  assert.equal(V.filterCounts(entries, { now: NOW, mutes: [] })["needs-you"], 4);
  assert.deepEqual(V.searchEntries(entries, WORKSPACES, "login web calendar"), [entries[1]]);
  assert.deepEqual(V.clearableIds(entries), []);
  const [history] = build(entries.slice(3).map(e => ({ ...e, settled: true })));
  assert.equal(history.items.length, 2);
});

test("failure stacks keep distinct diagnoses and every source", () => {
  const fail = body => row({ kind: "terminal.agent.failed", title: "Codex stopped", body });
  const entries = [fail("Offline"), fail("Offline"), fail("Out of quota")];
  const [today] = build(entries, { filter: "failed" });
  assert.deepEqual(today.items[0].entries, entries.slice(0, 2));
  assert.equal(today.items[1].entry, entries[2]);
});

test("the same agent finishing in several panes stacks under the newest", () => {
  const entries = [row({ count: 4 }), row({}), row({ count: 2 }), row({ title: "Codex finished" })];
  const [today] = build(entries);
  assert.equal(today.items.length, 2);
  assert.equal(today.items[0].type, "stack");
  assert.equal(today.items[0].entries.length, 3);
  assert.equal(today.rows, 4);
  assert.equal(V.stackTitle(today.items[0].entries, "api"), "Claude Code finished 7× in api");
  assert.equal(V.stackTitle(today.items[0].entries, null), "Claude Code finished 7×");
  // The control counts rows in their own unit, so "7×" and "3 panes" agree.
  assert.equal(V.stackMoreLabel(today.items[0].entries), "Show 3 panes");
  assert.equal(V.stackMoreLabel(today.items[0].entries.slice(0, 2)), "Show both panes");
  const samePane = [row({ sourceKey: "pane:x" }), row({ sourceKey: "pane:x" }), row({})];
  assert.equal(V.stackMoreLabel(samePane), "Show 3 notifications");
});

test("a stack of pull requests names them", () => {
  const pr = (n) => row({ kind: "git.pull-request", sourceKey: `github-pr:acme/api#${n}`, title: `sam opened PR #${n}` });
  assert.equal(V.stackTitle([pr(42), pr(41)], "api"), "Pull requests #41, #42 in api");
  assert.equal(V.stackTitle([pr(5), pr(4), pr(3), pr(2), pr(1)], null), "Pull requests #1, #2, #3 +2");
  assert.equal(V.stackMoreLabel([pr(42), pr(41)]), "Show both pull requests");
});

test("pushes from different people or repositories do not stack under one title", () => {
  const pushRow = (title, sourceKey) =>
    row({ kind: "git.teammate-push", title, sourceKey, target: { type: "workspace", workspaceId: "w1", panel: "git" } });
  const [today] = build([
    pushRow("alice pushed to api", "github-push:acme/api"),
    pushRow("bob pushed to web", "github-push:acme/web"),
    pushRow("alice pushed to api", "github-push:acme/api"),
  ]);
  assert.deepEqual(
    today.items.map((item) => (item.type === "stack" ? item.entries.length : 1)),
    [2, 1],
  );
  assert.equal(V.stackTitle(today.items[0].entries, "api"), "alice pushed to api 2× in api");
});

test("a folded push names its branches", () => {
  const pushRow = row({
    kind: "git.teammate-push",
    count: 52,
    body: "1 commit to feature/sync \u2014 Retry once",
    earlier: ["10 commits to main \u2014 Merge #65", "New commits to memory/review", "3 commits to main \u2014 Bump"],
  });
  assert.equal(V.foldSummary(pushRow), "52 pushes to feature/sync, main, memory/review");
  assert.equal(V.foldSummary({ ...pushRow, count: undefined }), null);
  assert.equal(V.foldSummary(row({ count: 3 })), null);
});

test("an unseen failure past six days sits open under Older", () => {
  const entries = [row({}), row({ kind: "run.failed", createdAt: iso(NOW - 9 * 24 * HOUR) })];
  const sections = build(entries);
  assert.deepEqual(sections.map((s) => [s.key, Boolean(s.collapsed)]), [["d0", false], ["older", false]]);
});

const sectionIds = (sections) =>
  sections.map((s) => [s.key, s.items.flatMap((i) => (i.type === "row" ? [i.entry.id] : i.entries.map((e) => e.id)))]);

test("rows that left the main list are in History, folded at the bottom with a count", () => {
  const q = question({ id: "q" });
  const failed = row({ id: "failed", kind: "terminal.agent.failed" });
  const opened = row({ id: "opened", read: true });
  const answered = question({ id: "answered", read: true, settled: true });
  const gone = row({ id: "gone" });
  const aged = row({ id: "aged", createdAt: iso(NOW - 25 * HOUR) });
  const entries = [q, failed, opened, answered, gone, aged];
  const isGone = (e) => e.id === "gone";
  const sections = build(entries, { isGone });
  assert.deepEqual(sectionIds(sections), [
    ["needs-you", ["q"]],
    ["d0", ["failed"]],
    // The three finished notices stack in History as they would in a day.
    ["history", ["opened", "gone", "aged", "answered"]],
  ]);
  const history = sections.at(-1);
  assert.equal(history.label, "History");
  assert.equal(history.collapsed, true);
  assert.equal(history.rows, 4);
  assert.equal(history.showCount, true);
  // Grouped by workspace, History is still last; the other filters leave it out.
  assert.equal(build(entries, { isGone, grouping: "workspace" }).at(-1).key, "history");
  for (const filter of ["needs-you", "unread"]) {
    assert.ok(!build(entries, { isGone, filter }).some((s) => s.key === "history"), filter);
  }
  // Only the main list counts.
  assert.deepEqual(V.filterCounts(entries, { now: NOW, mutes: [], isGone }), { "needs-you": 1, unread: 2, failed: 1 });
  assert.deepEqual(S.countCenter(entries, [], NOW, isGone), { unread: 2, needsYou: 1, notable: 1 });
});

test("search reaches stack children, past messages, renamed workspaces and History", () => {
  const first = row({ body: "Cleanup" });
  const child = row({ title: "Claude Code finished · client", earlier: ["Fixed [cache]"] });
  const history = row({ read: true, body: "Fixed parser", workspaceName: "old name" });
  const entries = [first, child, history];
  const search = (value) => V.searchEntries(entries, WORKSPACES, value);
  assert.equal(search("  "), entries);
  assert.deepEqual(search(" client   API  [cache] "), [child]);
  assert.deepEqual(search("api parser"), [history]);
  assert.deepEqual(search("old name"), []);
  assert.deepEqual(search("cleanup parser"), []);
  assert.deepEqual(sectionIds(build(search("fixed"))), [["d0", [child.id]], ["history", [history.id]]]);
});

test("Failed counts current failures and keeps prior ones in History for both groupings", () => {
  const failures = ["git.ci-failed", "run.failed", "terminal.agent.failed", "automation.failed"].map((kind) => row({ kind }));
  const seen = row({ kind: "automation.failed", read: true });
  const entries = [...failures, seen, question({}), row({})];
  assert.equal(V.filterCounts(entries, { now: NOW, mutes: [] }).failed, 4);
  for (const grouping of ["workspace", "time"]) {
    const sections = build(entries, { filter: "failed", grouping });
    assert.deepEqual(sectionIds(sections), [
      [grouping === "workspace" ? "ws:w1" : "d0", failures.map((entry) => entry.id)],
      ["history", [seen.id]],
    ]);
  }
});

test("the read toggle is offered only where it changes what the list shows", () => {
  const isGone = (e) => e.id === "gone";
  const toggle = (fields) => V.readToggle(row(fields), NOW, isGone);
  assert.equal(toggle({}), "read", "an unread row of the main list can go to History");
  assert.equal(toggle({ read: true }), "unread", "a row that left by being opened comes back");
  assert.equal(toggle({ read: true, kind: "terminal.agent.failed" }), "unread");
  // These stay in History whatever the read flag says: no toggle.
  assert.equal(toggle({ createdAt: iso(NOW - 25 * HOUR) }), null, "left by age, unread");
  assert.equal(toggle({ read: true, createdAt: iso(NOW - 25 * HOUR) }), null, "left by age, read");
  assert.equal(toggle({ read: true, settled: true }), null, "settled");
  assert.equal(toggle({ settled: true }), null, "settled, unread");
  assert.equal(toggle({ id: "gone", read: true }), null, "target gone");
  // An open question stays in the list either way; the toggle only moves its dot.
  assert.equal(V.readToggle(question({}), NOW, isGone), "read");
  assert.equal(V.readToggle(question({ read: true }), NOW, isGone), "unread");
  // Whatever it offers really moves the row (or its dot), and back.
  for (const entry of [row({}), row({ read: true })]) {
    const before = V.readToggle(entry, NOW, isGone);
    const after = { ...entry, read: before === "read" };
    const inHistory = (e) => build([e], { isGone }).at(-1).key === "history";
    assert.notEqual(inHistory(entry), inHistory(after), entry.read ? "Mark unread" : "Mark read");
  }
});

test("before the workspace list arrives, no target is gone and nothing drops into History", () => {
  const entries = [question({ id: "q" }), row({ id: "done" })];
  const everythingGone = () => ({ state: "gone", reason: "pane-closed" });
  const goneWith = (known) => {
    const statusOf = V.targetStatusOf(everythingGone, known);
    return (e) => statusOf(e).state === "gone";
  };
  assert.deepEqual(sectionIds(build(entries, { isGone: goneWith(false) })), [
    ["needs-you", ["q"]],
    ["d0", ["done"]],
  ]);
  assert.deepEqual(S.countCenter(entries, [], NOW, goneWith(false)).needsYou, 1);
  // Once it has arrived, a target that is really gone counts as gone.
  assert.deepEqual(sectionIds(build(entries, { isGone: goneWith(true) })), [["history", ["q", "done"]]]);
  assert.deepEqual(V.targetStatusOf(undefined, true)(entries[0]), { state: "live" });
});

test("the next age-out: the soonest unread notice of the main list turning 24 h old", () => {
  const older = row({ id: "older", createdAt: iso(NOW - 23 * HOUR) });
  const newer = row({ id: "newer", createdAt: iso(NOW - 1 * HOUR) });
  const at = NOW - 23 * HOUR + 24 * HOUR + 1;
  assert.equal(V.nextAgeOut([newer, older], NOW), at);
  // At that moment the badge drops it.
  assert.equal(S.countCenter([newer, older], [], at - 2).unread, 2);
  assert.equal(S.countCenter([newer, older], [], at).unread, 1);
  // Rows that never leave by age, or have already left, wake nothing.
  const never = [
    question({ createdAt: iso(NOW - 23 * HOUR) }),
    row({ kind: "terminal.agent.failed", createdAt: iso(NOW - 23 * HOUR) }),
    row({ read: true, createdAt: iso(NOW - 23 * HOUR) }),
    row({ createdAt: iso(NOW - 25 * HOUR) }),
    row({ id: "gone", createdAt: iso(NOW - 23 * HOUR) }),
  ];
  assert.equal(V.nextAgeOut(never, NOW, (e) => e.id === "gone"), null);
  assert.equal(V.nextAgeOut([], NOW), null);
});

test("the question answered: its row leaves for History and the badge drops", () => {
  const q = question({ id: "q", sourceKey: "run:rq" });
  const failed = row({ id: "failed", kind: "run.failed" });
  assert.equal(S.countCenter([q, failed], [], NOW).needsYou, 1);
  const after = [{ ...q, read: true, settled: true }, failed];
  assert.deepEqual(sectionIds(build(after)), [["d0", ["failed"]], ["history", ["q"]]]);
  assert.equal(S.countCenter(after, [], NOW).needsYou, 0);
});

test("an empty main list leaves only History, and a long History shows 20 first", () => {
  const many = Array.from({ length: 25 }, (_, i) => row({ read: true, title: `Agent ${i} finished` }));
  const sections = build(many);
  assert.deepEqual(sections.map((s) => s.key), ["history"]);
  assert.equal(sections[0].limit, 20);
  assert.deepEqual(build([]), []);
});

test("grouping by workspace makes one section per workspace with its name", () => {
  const entries = [
    row({}),
    row({ target: { type: "workspace", workspaceId: "w2" }, kind: "git.teammate-push", title: "bob pushed" }),
    row({ target: { type: "automation", jobId: "j" }, kind: "automation.finished", title: "Nightly", workspaceName: "ops" }),
  ];
  const sections = build(entries, { grouping: "workspace" });
  assert.deepEqual(sections.map((s) => s.label), ["api", "web", "ops"]);
  assert.equal(sections[0].color, "#f00");
  const many = Array.from({ length: 7 }, (_, i) => row({ title: `Agent ${i} finished` }));
  assert.equal(build(many, { grouping: "workspace" })[0].limit, 4);
});

test("clear all keeps open questions unless their target is gone", () => {
  const open = question({});
  const seen = question({ read: true });
  const goneQ = question({});
  const done = row({});
  const ids = V.clearableIds([open, seen, goneQ, done], (e) => e.id === goneQ.id);
  assert.deepEqual(ids, [goneQ.id, done.id]);
});

test("undo labels count what one Undo puts back", () => {
  assert.equal(V.undoLabel("Dismissed", 1), "Dismissed");
  assert.equal(V.undoLabel("Dismissed", 2), "Dismissed 2 notifications");
  assert.equal(V.undoLabel("Removed", 5), "Removed 5 notifications");
});

test("mute labels name what would go quiet", () => {
  assert.equal(V.sourceLabel(row({})), "Claude Code in server");
  assert.equal(V.sourceLabel(row({ kind: "git.teammate-push", sourceKey: "github-push:acme/api" })), "Pushes to api");
  assert.equal(V.sourceLabel(row({ kind: "git.pull-request", sourceKey: "github-pr:acme/api#12" })), "Pull request #12");
  assert.equal(V.sourceLabel(question({})), "This run");
  assert.equal(
    V.sourceLabel(row({ kind: "automation.finished", body: "\u201cNightly sweep\u201d finished after 3 iterations." })),
    "Nightly sweep",
  );
});

test("the mute menu offers the source, the agent everywhere, then the workspace", () => {
  const ws = { id: "w1", name: "api" };
  const keys = (entry, gone = false) => V.muteChoices(entry, ws, gone).map((c) => [c.key, c.label]);
  assert.deepEqual(keys(row({ sourceKey: "pane:p7" })), [
    ["source:pane:p7", "Claude Code in server"],
    ["agent:claude-code", "Claude Code everywhere"],
    ["workspace:w1", "Everything in api"],
  ]);
  // A closed pane will never notify again: nothing to mute at the source.
  assert.deepEqual(keys(row({ sourceKey: "pane:p7" }), true).map(([k]) => k), ["agent:claude-code", "workspace:w1"]);
  // A finished run will not either; a blocked one still can.
  const done = row({ kind: "run.complete", title: "Codara Studio \u2014 done", sourceKey: "run:r1", target: { type: "run", runId: "r1", workspaceId: "w1" } });
  assert.deepEqual(keys(done).map(([k]) => k), ["agent:cora", "workspace:w1"]);
  assert.deepEqual(keys(question({ sourceKey: "run:r2" })).map(([, l]) => l), ["This run", "All runs", "Everything in api"]);
  // An automation mutes by job, so every run it starts goes quiet.
  const loom = row({ kind: "automation.blocked", title: "Automation \u2014 needs you", sourceKey: "run:r3", target: { type: "automation", jobId: "j1", runId: "r3" } });
  assert.deepEqual(V.muteChoices(loom, { id: null, name: null }, false).map((c) => c.key), ["job:j1", "agent:automations"]);
});

test("until morning means the next 08:00", () => {
  const ms = V.untilMorningMs(NOW);
  const at = new Date(NOW + ms);
  assert.equal(at.getHours(), 8);
  assert.equal(at.getDate(), 13);
  // Muting at 01:30 means this morning, not a day and a half.
  const night = new Date(2026, 9, 13, 1, 30, 0).getTime();
  const wake = new Date(night + V.untilMorningMs(night));
  assert.equal(wake.getDate(), 13);
  assert.equal(wake.getHours(), 8);
  const eight = new Date(2026, 9, 13, 8, 0, 0).getTime();
  assert.equal(new Date(eight + V.untilMorningMs(eight)).getDate(), 14);
  assert.equal(V.remainingLabel(NOW + 30 * 60_000, NOW), "30m left");
  assert.equal(V.remainingLabel(NOW + 5 * HOUR, NOW), "5h left");
});

function harness(statusFor) {
  const calls = [];
  const navigate = R.createNavigateTo({
    selectRun: (runId, ws) => calls.push(["run", runId, ws]),
    focusTerminal: (t) => calls.push(["terminal", t.paneId]),
    resumePane: (paneId) => calls.push(["resume", paneId]),
    openAutomation: (t) => calls.push(["automation", t.jobId, t.runId, t.workspaceId]),
    openWorkspace: (ws, panel) => calls.push(["workspace", ws, panel]),
    describeTarget: statusFor,
    explain: (title) => calls.push(["explain", title]),
  });
  return { navigate, calls };
}

test("a live target opens exactly", () => {
  const { navigate, calls } = harness(() => ({ state: "live" }));
  assert.equal(navigate({ type: "terminal", workspaceId: "w1", tabId: "t", paneId: "p1" }), "opened");
  assert.deepEqual(calls, [["terminal", "p1"]]);
});

test("native Actions clicks open only a valid GitHub link", () => {
  const { navigate, calls } = harness(() => ({ state: "live" }));
  const url = "https://github.com/acme/api/actions/runs/99";
  globalThis.window = { spark: { openExternal: uri => calls.push(["link", uri]) } };
  try {
    const target = { type: "workspace", workspaceId: "w1", actionsUrl: url };
    navigate(target);
    navigate({ ...target, actionsUrl: "https://github.com@other.example/a" });
    assert.deepEqual(calls, [["link", url], ["workspace", "w1", undefined]]);
  } finally {
    delete globalThis.window;
  }
});

test("a reused pane never receives another conversation's alert", async () => {
  const { navigate, calls } = harness(() => ({ state: "live" }));
  const target = { type: "terminal", workspaceId: "w1", tabId: "t", paneId: "p1", conversationId: "chat" };
  const panes = [{ ...target, conversationId: "different" }, { ...target, workspaceId: "w2" }];
  globalThis.window = { spark: { agentBoard: { activity: async () => panes } } };
  try {
    navigate(target);
    await new Promise(setImmediate);
    assert.deepEqual(calls.map(c => c[0]), ["workspace", "explain"]);
    panes.push({ ...target, paneId: "p2" });
    navigate(target);
    await new Promise(setImmediate);
    assert.deepEqual(calls.at(-1), ["terminal", "p2"]);
  } finally {
    delete globalThis.window;
  }
});

test("a target that says resume also asks the sleeping pane for its agent back", () => {
  const { navigate, calls } = harness(() => ({ state: "live" }));
  assert.equal(navigate({ type: "terminal", workspaceId: "w1", tabId: "t", paneId: "p1", resume: true }), "opened");
  assert.deepEqual(calls, [["terminal", "p1"], ["resume", "p1"]]);
});

test("a closed pane opens its workspace and says so", () => {
  const { navigate, calls } = harness(() => ({ state: "gone", reason: "pane" }));
  assert.equal(navigate({ type: "terminal", workspaceId: "w1", tabId: "t", paneId: "p1" }), "fallback");
  assert.deepEqual(calls, [["workspace", "w1", undefined], ["explain", "That pane was closed"]]);
});

test("a deleted run opens its workspace", () => {
  const { navigate, calls } = harness(() => ({ state: "gone", reason: "run" }));
  assert.equal(navigate({ type: "run", runId: "r1", workspaceId: "w1" }), "fallback");
  assert.equal(calls[0][0], "workspace");
});

test("a removed workspace opens nothing and explains", () => {
  const { navigate, calls } = harness(() => ({ state: "gone", reason: "workspace" }));
  assert.equal(navigate({ type: "workspace", workspaceId: "w9" }), "gone");
  assert.deepEqual(calls, [["explain", "Can't open this notification"]]);
});

test("a malformed target is gone without calling anything", () => {
  const { navigate, calls } = harness(() => ({ state: "live" }));
  assert.equal(navigate(null), "gone");
  assert.deepEqual(calls, []);
});

test("an automation opens in its own workspace, with or without a run", () => {
  const { navigate, calls } = harness(() => ({ state: "live" }));
  assert.equal(navigate({ type: "automation", jobId: "j1", workspaceId: "w2" }), "opened");
  assert.equal(navigate({ type: "automation", jobId: "j1", runId: "r1", workspaceId: "w2" }), "opened");
  assert.deepEqual(calls, [
    ["automation", "j1", undefined, "w2"],
    ["automation", "j1", "r1", "w2"],
  ]);
});

test("every target type routes to its own handler", () => {
  const { navigate, calls } = harness(() => ({ state: "live" }));
  navigate({ type: "run", runId: "r1", workspaceId: "w1" });
  navigate({ type: "terminal", workspaceId: "w1", tabId: "t", paneId: "p1" });
  navigate({ type: "automation", jobId: "j1", workspaceId: "w1" });
  navigate({ type: "workspace", workspaceId: "w1", panel: "git" });
  navigate({ type: "workspace", workspaceId: "w1" });
  assert.deepEqual(
    calls.map((call) => call[0]),
    ["run", "terminal", "automation", "workspace", "workspace"],
  );
});

test("a native click opens through navigateTo and marks its row read unless nothing opened", () => {
  const read = [];
  let push = null;
  globalThis.window = {
    spark: {
      notifications: {
        onFocusTarget: (handler) => {
          push = handler;
          return () => {};
        },
        markRead: async (id) => {
          read.push(id);
        },
      },
    },
  };
  try {
    let outcome = "opened";
    const opened = [];
    R.useNotifyFocusRouting((target) => {
      opened.push(target.type);
      return outcome;
    });
    assert.equal(typeof push, "function");
    push({ type: "run", runId: "r1", workspaceId: "w1" }, "n-live");
    outcome = "fallback";
    push({ type: "terminal", workspaceId: "w1", tabId: "t", paneId: "p1" }, "n-fallback");
    outcome = "gone";
    push({ type: "workspace", workspaceId: "w9" }, "n-gone");
    outcome = "opened";
    push({ type: "workspace", workspaceId: "w1" });
    assert.deepEqual(opened, ["run", "terminal", "workspace", "workspace"]);
    assert.deepEqual(read, ["n-live", "n-fallback"]);
  } finally {
    delete globalThis.window;
  }
});

(async () => {
  V = await load(path.join(NOTIFY_DIR, "center-view.ts"));
  R = await load(path.join(NOTIFY_DIR, "routing.ts"));
  S = await load(path.join(SHARED_DIR, "notify-center.ts"));
  for (const { name, fn } of tests) {
    await fn();
    console.log(`  PASS ${name}`);
  }
  console.log(`notify-center-view: ${tests.length} checks passed`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
