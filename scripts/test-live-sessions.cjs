"use strict";
// session.list_all (codara_session_list_all): every agent session in a
// terminal pane, across workspaces, read the way the rail's Agents view
// reads it (src/shared/live-sessions.ts).
//
//   1. Each runtime state lands in the rail's bucket: blocked and error are
//      needs_you, every working kind is working, a finished turn is done and a
//      quiet prompt is idle.
//   2. The list names the workspace, drops panes of a removed workspace, falls
//      back to the runtime's name for an untitled tab, and sorts needs_you,
//      working, done, idle, the latest first.
//   3. The socket dispatches the method, and an imported pull request cannot
//      call it.
//
//   node scripts/test-live-sessions.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const SHARED_DIR = path.join(ROOT, "src", "shared");

async function load() {
  const outfile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "codara-live-sessions-")), "live.cjs");
  await esbuild.build({
    entryPoints: [path.join(SHARED_DIR, "live-sessions.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    logLevel: "silent",
  });
  return require(outfile);
}

function pane(paneId, workspaceId, state, stateSince, extra = {}) {
  return {
    paneId,
    workspaceId,
    tabId: `tab-${paneId}`,
    tabTitle: `Tab ${paneId}`,
    runtime: "claude",
    state,
    stateSince,
    sessionSince: 1,
    turnStartedAt: null,
    tool: null,
    prompt: null,
    message: null,
    question: null,
    accountProfileId: null,
    ...extra,
  };
}

(async () => {
  const { liveSessionState, buildLiveSessions, resolveSessionTarget, resolveInboxTab } = await load();

  // 4. A target given as a codara://tab link or a tab id names the one agent
  //    session of that tab, or is refused with what the tab holds.
  {
    const tabs = [
      { paneId: "pane-solo", workspaceId: "ws-notes", tabId: "tab-solo", title: "Draft the notes", runtime: "antigravity" },
      { paneId: "pane-shell", workspaceId: "ws-notes", tabId: "tab-solo", title: "zsh", runtime: null },
      { paneId: "pane-empty", workspaceId: "ws-notes", tabId: "tab-empty", title: "build", runtime: null },
      { paneId: "pane-a", workspaceId: "ws-notes", tabId: "tab-pair", title: "Left", runtime: "claude" },
      { paneId: "pane-b", workspaceId: "ws-notes", tabId: "tab-pair", title: "Right", runtime: "codex" },
      { paneId: "pane-far", workspaceId: "ws-garden", tabId: "tab-far", title: "Elsewhere", runtime: "claude" },
    ];
    const resolve = (raw) => resolveSessionTarget(raw, tabs);
    const activity = tabs.filter(pane => pane.runtime).map(pane => ({ ...pane, tabTitle: pane.title }));
    const inboxPane = (link) => resolveInboxTab(link, "ws-notes", activity);
    assert.equal(inboxPane("codara://tab/ws-notes/tab-solo"), "pane-solo", "a tab with one agent and a shell");
    for (const link of [
      "", "tab-solo", "codara://tab/ws-notes", "codara://group/ws-notes/tab-solo", "codara://tab/ws-garden/tab-far",
      "codara://tab/ws-notes/tab-empty", "codara://tab/ws-notes/tab-closed", "codara://tab/ws-notes/tab-pair",
    ]) assert.equal(inboxPane(link), undefined, link);
    assert.deepEqual(resolve("codara://tab/ws-notes/tab-solo"), { kind: "pane", paneId: "pane-solo" }, "a tab link");
    assert.deepEqual(resolve("  codara://tab/ws-notes/tab-solo/ "), { kind: "pane", paneId: "pane-solo" }, "with a trailing slash and spaces");
    assert.deepEqual(resolve("[@Claude Code: Notes](codara://tab/ws-notes/tab-solo)"), { kind: "pane", paneId: "pane-solo" }, "a mention passed on whole");
    assert.deepEqual(resolve("codara://tab/ws-notes/tab-pair/pane-b"), { kind: "pane", paneId: "pane-b" }, "one agent of a split");
    assert.deepEqual(resolve("tab-solo"), { kind: "pane", paneId: "pane-solo" }, "a bare tab id");
    assert.deepEqual(resolve("codara://tab/ws-garden/tab-far"), { kind: "pane", paneId: "pane-far" }, "a tab of another workspace");
    // A pane id, a session id and an id nobody knows go to the tool as they are.
    assert.deepEqual(resolve("pane-solo"), { kind: "plain" });
    assert.deepEqual(resolve("as-0123456789"), { kind: "plain" });
    assert.deepEqual(resolve("pane-gone"), { kind: "plain" });
    assert.deepEqual(resolveSessionTarget("tab-solo", []), { kind: "plain" });

    const refused = (raw, why) => {
      const out = resolve(raw);
      assert.equal(out.kind, "refused", raw);
      assert.match(out.error, why, raw);
      return out.error;
    };
    const none = refused("codara://tab/ws-notes/tab-empty", /no agent session runs in that tab, which holds: pane-empty \(no agent, "build"\)/);
    assert.doesNotMatch(none, /pane-solo/);
    const several = refused("tab-pair", /that tab holds 2 agent sessions; pass the pane id of the one you mean/);
    assert.match(several, /pane-a \(Claude Code, "Left"\); pane-b \(Codex, "Right"\)/);
    // The link names its workspace: the same tab id elsewhere does not match.
    refused("codara://tab/ws-garden/tab-solo", /no open tab has that link; it may have closed \(codara_session_list_all/);
    refused("codara://tab/ws-notes/tab-closed", /no open tab has that link/);
    for (const bad of ["codara://tab/ws-notes", "codara://tab/%E0%A4%A/tab-solo", "codara://pane/ws-notes/x", "CODARA:tab-solo"]) {
      refused(bad, /not a codara:\/\/tab link Codara can read.*codara_session_list_all/);
    }
    refused("codara://group/ws-notes/grp-1", /a group link names several tabs/);
  }

  const expected = {
    blocked: "needs_you",
    error: "needs_you",
    working: "working",
    background: "working",
    stalled: "working",
    launching: "working",
    done: "done",
    idle: "idle",
  };
  for (const [state, want] of Object.entries(expected)) {
    assert.equal(liveSessionState(state), want, `${state} reads ${want}`);
  }

  const workspaces = [
    { id: "ws-a", name: "api" },
    { id: "ws-b", name: "web" },
  ];
  const t = Date.UTC(2026, 10, 6, 12, 0, 0);
  const list = buildLiveSessions(
    [
      pane("idle-old", "ws-a", "idle", t - 9_000),
      pane("work-old", "ws-b", "working", t - 5_000, { runtime: "codex" }),
      pane("gone", "ws-removed", "blocked", t),
      pane("done", "ws-a", "done", t - 1_000),
      pane("work-new", "ws-a", "working", t - 2_000, { tabTitle: "" }),
      pane("ask", "ws-b", "blocked", t - 8_000),
    ],
    workspaces,
  );
  assert.deepEqual(
    list.map((entry) => entry.id),
    ["ask", "work-new", "work-old", "done", "idle-old"],
    "needs_you, working, done, idle; latest first; a removed workspace's pane is left out",
  );
  const ask = list[0];
  assert.deepEqual(ask, {
    id: "ask",
    title: "Tab ask",
    workspaceId: "ws-b",
    workspace: "web",
    runtime: "claude",
    state: "needs_you",
    lastActivity: new Date(t - 8_000).toISOString(),
  });
  assert.equal(list[1].title, "Claude Code", "an untitled tab reads as its runtime");
  assert.equal(list[2].runtime, "codex");
  assert.equal(
    buildLiveSessions([pane("unknown", "ws-a", "idle", 0)], workspaces)[0].lastActivity,
    null,
    "an unknown time is null, not the epoch",
  );
  const many = Array.from({ length: 130 }, (_, i) => pane(`p${i}`, "ws-a", "idle", t - i));
  assert.equal(buildLiveSessions(many, workspaces).length, 100, "the list is capped");

  const socket = fs.readFileSync(path.join(ROOT, "src", "main", "agent-socket.ts"), "utf8");
  assert.match(socket, /case "session\.list_all":\s*\n\s*return await handleSessionListAll/, "the socket dispatches session.list_all");

  const handler = socket.slice(socket.indexOf("async function handleSessionListAll"));
  assert.match(handler.slice(0, 600), /agentSessionCallerRefusal/, "a caller in an imported pull request is refused even without a runId");

  // A tab link resolves across workspaces only for a caller list_all answers:
  // session.status checks the caller first, session.message never does.
  {
    const status = socket.slice(socket.indexOf("async function handleSessionStatus"));
    const body = status.slice(0, status.indexOf("\n}\n"));
    const check = body.indexOf("agentSessionCallerRefusal");
    assert.ok(check >= 0 && check < body.indexOf("sessionForTarget("), "the caller is checked before a link is resolved");
    assert.match(body, /sessionForTarget\(sessions, caller, sessionId, !!state && !caller.run && !refusal\)/,
      "a run cannot resolve arbitrary tabs even if the workspace is trusted");
    const message = socket.slice(socket.indexOf("async function handleSessionAction"));
    assert.match(message.slice(0, message.indexOf("\n}\n")), /sessionForTarget\(sessions, caller, sessionId, false\)/);
  }

  console.log("live-sessions: ok");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
