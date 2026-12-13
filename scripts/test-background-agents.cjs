#!/usr/bin/env node
"use strict";

// Unit tests for src/shared/background-agents.ts: which worktrees get a
// background-agent card (a coordinator's subagent working in another
// workspace's repository), its state from the note, the creator and the
// worktree's activity, and how the card reaches the worktree's rail row
// (buildAgentLines, buildRailFamily) and the Agents tab's shelves.
//
//   node scripts/test-background-agents.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");

async function load() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "codara-background-agents-"));
  const entry = path.join(temp, "entry.ts");
  fs.writeFileSync(
    entry,
    [
      `export * from ${JSON.stringify(path.join(ROOT, "src", "shared", "background-agents.ts"))};`,
      `export { buildAgentLines } from ${JSON.stringify(path.join(ROOT, "src", "shared", "agent-status.ts"))};`,
      `export { buildRailFamily } from ${JSON.stringify(path.join(ROOT, "src", "shared", "rail-tree.ts"))};`,
      `export { buildAgentInbox, emptyAgentInboxPrefs, parseAgentInboxPrefs, reconcileAgentInbox } from ${JSON.stringify(path.join(ROOT, "src", "shared", "agent-inbox.ts"))};`,
    ].join("\n"),
  );
  const outfile = path.join(temp, "background-agents.cjs");
  await esbuild.build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: "node",
    format: "cjs",
    alias: { "@shared": path.join(ROOT, "src", "shared") },
    logLevel: "silent",
  });
  return { mod: require(outfile), cleanup: () => fs.rmSync(temp, { recursive: true, force: true }) };
}

const MIN = 60_000;
const NOW = Date.UTC(2026, 9, 29, 12, 0, 0);

const WORKSPACES = [
  { id: "ws-ai", name: "AI Continous Improvment" },
  { id: "ws-cloud", name: "Cloud platform" },
  { id: "wt-cloud", name: "fix/mcp-node-path", icon: "branch" },
];

// A Claude Code pane in AI Continous Improvment, the coordinator.
function creatorCard(bucket = "working") {
  return {
    key: "pane:p-coord",
    source: "terminal",
    bucket,
    status: bucket === "working" ? "Working" : "Ready",
    tone: bucket === "working" ? "info" : "ok",
    workspaceId: "ws-ai",
    workspaceName: "AI Continous Improvment",
    workspaceColor: "#888",
    workspaceOwnColor: "#888",
    workspaceIcon: null,
    runtime: "claude",
    agentLabel: "Claude Code",
    account: null,
    title: "Coordinate",
    tabTitle: "Claude Code",
    message: null,
    tool: null,
    detail: null,
    since: NOW - 30 * MIN,
    unseen: false,
    sleeping: false,
    target: { type: "terminal", workspaceId: "ws-ai", tabId: "t1", paneId: "p-coord" },
    reply: null,
  };
}

function worktree(overrides = {}) {
  return {
    workspaceId: "wt-cloud",
    projectId: "ws-cloud",
    createdAt: NOW - 12 * MIN,
    creator: {
      paneId: "p-coord",
      client: "claude-code",
      purpose: "Fix the MCP node path",
      fromWorkspaceId: "ws-ai",
      fromWorkspaceName: "AI Continous Improvment",
    },
    merged: false,
    ...overrides,
  };
}

function note(text, overrides = {}) {
  return {
    "worktree:wt-cloud": {
      key: "worktree:wt-cloud",
      workspaceId: "wt-cloud",
      entry: {
        status: overrides.status ?? null,
        note: text,
        updatedAt: overrides.updatedAt ?? NOW - 2 * MIN,
        by: { kind: "agent", label: "Claude Code" },
        checkpoints: [],
      },
      worktreePath: "/wt/cloud",
      from: { workspaceId: "ws-ai", workspaceName: "AI Continous Improvment" },
    },
  };
}

function cards(mod, input) {
  return mod.backgroundAgentCards({
    now: NOW,
    notes: {},
    cards: [creatorCard()],
    workspaces: new Map(WORKSPACES.map((workspace) => [workspace.id, workspace])),
    ...input,
  });
}

const TESTS = [];
function test(name, fn) {
  TESTS.push({ name, fn });
}

test("a worktree made from another workspace gets a working background card under its project", ({ mod }) => {
  const [card] = cards(mod, { worktrees: [worktree()] });
  assert.equal(card.key, "worktree:wt-cloud");
  assert.equal(card.source, "background");
  assert.equal(card.bucket, "working");
  assert.equal(card.workspaceId, "wt-cloud", "the card sits in the worktree's own workspace");
  assert.equal(card.workspaceName, "Cloud platform", "the Agents tab names the project");
  assert.equal(card.agentLabel, "Claude subagent");
  assert.equal(card.tabTitle, "from AI Continous Improvment", "the creator tab is the default title, so it is not repeated");
  assert.equal(card.title, "Fix the MCP node path");
  assert.equal(card.since, NOW - 12 * MIN, "working since the worktree was made");
  assert.deepEqual(card.target, { type: "workspace", workspaceId: "wt-cloud" });
});

test("the label names the runtime and, when the creator's tab has a name, that tab", ({ mod }) => {
  const named = { ...creatorCard(), tabTitle: "Cloud coordinator" };
  const claude = cards(mod, { worktrees: [worktree()], cards: [named] })[0];
  assert.equal(claude.agentLabel, "Claude subagent");
  assert.equal(claude.tabTitle, "from AI Continous Improvment \u203a Cloud coordinator");
  const lines = mod.buildAgentLines({ board: { needsYou: [], working: [named, claude], done: [], total: 2 }, notes: {} });
  assert.equal(lines["wt-cloud"][0].name, "Claude subagent \u00b7 from AI Continous Improvment \u203a Cloud coordinator");
  const codexCreator = { ...named, runtime: "codex", agentLabel: "Codex" };
  const codex = cards(mod, { worktrees: [worktree({ creator: { ...worktree().creator, client: "codex" } })], cards: [codexCreator] })[0];
  assert.equal(codex.agentLabel, "Codex subagent");
  assert.equal(codex.tabTitle, "from AI Continous Improvment \u203a Cloud coordinator");
  // Creator tab not found: runtime from the client, no tab name, no ids.
  const codexLost = cards(mod, { worktrees: [worktree({ creator: { paneId: "p-gone", client: "codex", fromWorkspaceId: "ws-gone", fromWorkspaceName: "PIOS" } })], cards: [] })[0];
  assert.equal(codexLost.agentLabel, "Codex subagent");
  assert.equal(codexLost.tabTitle, "from PIOS");
  const claudeLost = cards(mod, { worktrees: [worktree({ creator: { paneId: "p-gone", client: "claude-code", fromWorkspaceId: "ws-gone", fromWorkspaceName: "PIOS" } })], cards: [] })[0];
  assert.equal(claudeLost.agentLabel, "Claude subagent");
  assert.equal(claudeLost.tabTitle, "from PIOS");
});

test("default tab titles are never shown as the starting tab's name", ({ mod }) => {
  for (const title of ["terminals", "terminals 2", "split", "split 12"]) {
    const [card] = cards(mod, { worktrees: [worktree()], cards: [{ ...creatorCard(), tabTitle: title }] });
    assert.equal(card.tabTitle, "from AI Continous Improvment", title);
  }
  const [real] = cards(mod, { worktrees: [worktree()], cards: [{ ...creatorCard(), tabTitle: "terminals for PIOS" }] });
  assert.equal(real.tabTitle, "from AI Continous Improvment \u203a terminals for PIOS");
});

test("an unknown or missing client is not called Claude; a Pi coordinator reads the same live or gone", ({ mod }) => {
  const label = (creator, extra = {}) =>
    cards(mod, { worktrees: [worktree({ creator: { fromWorkspaceId: "ws-ai", ...creator } })], cards: [], ...extra })[0].agentLabel;
  assert.equal(label({}), "Background agent");
  assert.equal(label({ client: "gemini-cli" }), "Background agent");
  assert.equal(label({ client: "cursor" }), "Background agent");
  assert.equal(label({ client: "pilot" }), "Background agent");
  assert.equal(label({ client: "antigravity-cli" }), "Antigravity subagent");
  assert.equal(label({ client: "agy" }), "Antigravity subagent");
  assert.equal(label({ client: "grok" }), "Grok subagent");
  assert.equal(label({ client: "codex" }), "Codex subagent");
  assert.equal(label({ client: "pi-coding-agent" }), "Pi subagent");
  assert.equal(label({ client: "claude-code" }), "Claude subagent");
  const pi = { ...creatorCard(), runtime: "pi", agentLabel: "Pi" };
  assert.equal(cards(mod, { worktrees: [worktree()], cards: [pi] })[0].agentLabel, "Pi subagent");
  assert.equal(label({ paneId: "p-gone", client: "pi" }), "Pi subagent");
});

test("a background card wears its project's own colour, or none when the project has none", ({ mod }) => {
  const [plain] = cards(mod, { worktrees: [worktree()] });
  assert.equal(plain.workspaceOwnColor, null, "a project with no colour keeps the muted tile");
  const coloured = new Map(WORKSPACES.map((workspace) => [workspace.id, workspace.id === "ws-cloud" ? { ...workspace, color: "#7FB3FF" } : workspace]));
  const [card] = cards(mod, { worktrees: [worktree()], workspaces: coloured });
  assert.equal(card.workspaceOwnColor, "#7FB3FF", "the project's colour, as its rail tile wears it");
});

test("a worktree made from its own project gets no card: its creator shows on the row already", ({ mod }) => {
  const own = worktree({ creator: { paneId: "p-coord", fromWorkspaceId: "ws-cloud" } });
  const ownCreator = { ...creatorCard(), workspaceId: "ws-cloud" };
  assert.equal(cards(mod, { worktrees: [own], cards: [ownCreator] }).length, 0);
});

test("a user's worktree, a merged one and one with an agent inside get no card", ({ mod }) => {
  assert.equal(cards(mod, { worktrees: [worktree({ creator: undefined })] }).length, 0, "user-made");
  assert.equal(cards(mod, { worktrees: [worktree({ merged: true })], notes: note("PR up") }).length, 0, "merged");
  const inside = { ...creatorCard(), key: "pane:p-in", workspaceId: "wt-cloud" };
  assert.equal(cards(mod, { worktrees: [worktree()], cards: [creatorCard(), inside] }).length, 0, "agent inside");
});

test("a legacy worktree whose creator is gone and never said where it came from gets no card", ({ mod }) => {
  const legacy = worktree({ creator: { paneId: "p-gone", client: "claude-code" } });
  assert.equal(cards(mod, { worktrees: [legacy] }).length, 0);
});

test("a note on the worktree shows a card even for a worktree of the caller's own project", ({ mod }) => {
  const own = worktree({ creator: { paneId: "p-coord", fromWorkspaceId: "ws-cloud" } });
  const [card] = cards(mod, { worktrees: [own], notes: note("Tests pass, opening PR"), cards: [{ ...creatorCard(), workspaceId: "ws-cloud" }] });
  assert.equal(card.message, "Tests pass, opening PR");
});

test("state: blocked note needs you, in_review is done, quiet with the creator gone is idle", ({ mod }) => {
  const blocked = cards(mod, { worktrees: [worktree()], notes: note("Need the API key", { status: "blocked" }) })[0];
  assert.equal(blocked.bucket, "needs-you");
  assert.equal(blocked.status, "Blocked");
  const review = cards(mod, { worktrees: [worktree()], notes: note("PR #12 up", { status: "in_review" }) })[0];
  assert.equal(review.bucket, "done");
  assert.equal(review.unseen, true, "a finished background agent reads as done, not idle");
  const gone = cards(mod, { worktrees: [worktree({ createdAt: NOW - 3 * 60 * MIN })], cards: [] })[0];
  assert.equal(gone.bucket, "done");
  assert.equal(gone.unseen, false, "idle");
  assert.equal(gone.status, "Idle");
});

test("state: working while the creator works or the worktree moved recently, idle once quiet", ({ mod }) => {
  const old = NOW - 3 * 60 * MIN;
  // The creator is open but idle; a commit five minutes ago is recent work.
  const recentCommit = cards(mod, { worktrees: [worktree({ createdAt: old, headAt: NOW - 5 * MIN })], cards: [creatorCard("done")] })[0];
  assert.equal(recentCommit.bucket, "working");
  // The creator works (or runs background tasks) and the last sign of work is under two hours old.
  const creatorBusy = cards(mod, { worktrees: [worktree({ createdAt: NOW - 90 * MIN })] })[0];
  assert.equal(creatorBusy.bucket, "working");
  // Creator idle, nothing for an hour.
  const quiet = cards(mod, { worktrees: [worktree({ createdAt: NOW - 60 * MIN })], cards: [creatorCard("done")] })[0];
  assert.equal(quiet.bucket, "done");
  assert.equal(quiet.unseen, false);
  // A note a minute ago is work going on, whatever Codara sees of the creator.
  const noted = cards(mod, { worktrees: [worktree({ createdAt: old })], cards: [], notes: note("Running the tests", { updatedAt: NOW - MIN }) })[0];
  assert.equal(noted.bucket, "working");
});

test("the card puts a background line on the worktree's row and keeps the creator on its own workspace", ({ mod }) => {
  const model = mod.withBackgroundAgents(
    { needsYou: [], working: [creatorCard()], done: [], total: 1 },
    { now: NOW, worktrees: [worktree()], notes: note("Running the e2e"), workspaces: WORKSPACES },
  );
  assert.equal(model.total, 2);
  const lines = mod.buildAgentLines({ board: model, notes: note("Running the e2e") });
  const [line] = lines["wt-cloud"];
  assert.equal(line.name, "Claude subagent · from AI Continous Improvment");
  assert.equal(line.state, "working");
  assert.equal(line.text, "Running the e2e");
  assert.equal(line.fromNote, true);
  assert.deepEqual(lines["ws-ai"].map((entry) => entry.key), ["pane:p-coord"]);
  const family = mod.buildRailFamily({
    projectLines: lines["ws-cloud"] ?? [],
    children: [{ workspaceId: "wt-cloud", lines: lines["wt-cloud"], creatorPaneId: "p-coord", merged: false }],
  });
  assert.deepEqual(family.active[0].agents.map((entry) => entry.key), ["worktree:wt-cloud"]);
});

test("the Agents tab lists the background agent, and its settle survives a reload", ({ mod }) => {
  const model = mod.withBackgroundAgents(
    { needsYou: [], working: [], done: [], total: 0 },
    { now: NOW, worktrees: [worktree()], notes: note("PR #12 up", { status: "in_review" }), workspaces: WORKSPACES },
  );
  const inbox = mod.buildAgentInbox(model, mod.emptyAgentInboxPrefs(), { now: NOW, pullRequests: {}, branches: {} });
  const rows = JSON.stringify(inbox);
  assert.ok(rows.includes("worktree:wt-cloud"), "the row is in the inbox view");
  const prefs = mod.parseAgentInboxPrefs({ settled: { "worktree:wt-cloud": { at: NOW } } }, NOW);
  assert.ok(prefs.settled["worktree:wt-cloud"], "a worktree key is a valid inbox key");
});

test("a card names its parent only while the starting session is on the board", ({ mod }) => {
  const [found] = cards(mod, { worktrees: [worktree()] });
  assert.equal(found.parentKey, "pane:p-coord");
  const [lost] = cards(mod, { worktrees: [worktree()], cards: [] });
  assert.equal(lost.parentKey, undefined, "an orphan has no parent to sit under");
});

test("the Agents tab lists the subagent behind its coordinator's chip, not as a row", ({ mod }) => {
  const coord = creatorCard();
  const model = mod.withBackgroundAgents(
    { needsYou: [], working: [coord], done: [], total: 1 },
    { now: NOW, worktrees: [worktree()], notes: {}, workspaces: WORKSPACES },
  );
  assert.equal(model.working.length, 2, "the board itself still has both cards");
  const inbox = mod.buildAgentInbox(model, mod.emptyAgentInboxPrefs(), { now: NOW, pullRequests: {}, branches: {} });
  assert.deepEqual(inbox.working.map((row) => row.key), ["pane:p-coord"]);
  assert.deepEqual(inbox.working[0].subagents.map((row) => row.key), ["worktree:wt-cloud"]);
  assert.equal(inbox.total, 1);
});

test("a subagent that writes a note after its coordinator was settled brings the coordinator back", ({ mod }) => {
  const coord = creatorCard();
  const settledAt = NOW - 10 * MIN;
  const build = (noteAt) =>
    mod.withBackgroundAgents(
      { needsYou: [], working: [coord], done: [], total: 1 },
      {
        now: NOW,
        worktrees: [worktree({ createdAt: NOW - 50 * MIN })],
        notes: note("Back on it", { status: "in_progress", updatedAt: noteAt }),
        workspaces: WORKSPACES,
      },
    );
  const prefs = mod.emptyAgentInboxPrefs();
  prefs.settled["pane:p-coord"] = { at: settledAt };
  // The coordinator itself started before the settle: only the subagent moved.
  const fresh = build(NOW - MIN);
  const kid = fresh.working.find((card) => card.key === "worktree:wt-cloud");
  assert.equal(kid.since, NOW - 50 * MIN, "its timer still counts from the start of its work");
  assert.equal(kid.parentKey, "pane:p-coord");
  const woken = mod.reconcileAgentInbox(fresh, prefs, { now: NOW, pullRequests: {} });
  assert.equal(woken.prefs.settled["pane:p-coord"], undefined, "a fresh note wakes the settled coordinator");
  const quiet = mod.reconcileAgentInbox(build(NOW - 20 * MIN), prefs, { now: NOW, pullRequests: {} });
  assert.ok(quiet.prefs.settled["pane:p-coord"], "a note from before the settle does not");
});

(async () => {
  const { mod, cleanup } = await load();
  let failed = 0;
  for (const { name, fn } of TESTS) {
    try {
      await fn({ mod });
      console.log(`PASS ${name}`);
    } catch (err) {
      failed += 1;
      console.error(`FAIL ${name}`);
      console.error(err && err.stack ? err.stack : err);
    }
  }
  cleanup();
  console.log(`\n${TESTS.length - failed}/${TESTS.length} background-agents tests passed`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
