#!/usr/bin/env node
"use strict";

// An agent a chat starts may never do more without asking than the chat
// (src/shared/agent-permission.ts). Proven here:
//   1. Every mode of every agent in Chat gives the right limit: none only for
//      full access, reading only for plans and for any mode this build does
//      not know.
//   2. Each child's launch line carries that limit instead of Studio's usual
//      flag, main's own parsers accept it, and its resume keeps it. Without a
//      limit the line is what it always was.
//   3. The pane carries it through the bridge, a save and a relaunch, and
//      from there an agent it starts gets the same limit.
//   4. A child whose CLI cannot ask, or whose flags in Settings stop it
//      asking, needs the user's Allow once each time. A Deny holds for a while.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { build } = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const OUT = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "codara-child-permission-"));
process.on("exit", () => fs.rmSync(OUT, { recursive: true, force: true }));
const ID = "00000000-0000-4000-8000-000000000001";
const RUNTIMES = ["claude", "codex", "grok", "pi", "omp", "antigravity"];

async function load(name, contents) {
  const outfile = path.join(OUT, `${name}.cjs`);
  await build({
    stdin: { resolveDir: ROOT, contents: contents.map((file) => `export * from "./src/${file}";`).join("\n") },
    outfile, bundle: true, platform: "node", format: "cjs", logLevel: "silent", external: ["electron", "node-pty"],
    alias: { "@shared": path.join(ROOT, "src/shared") }, loader: { ".css": "empty" }, jsx: "automatic",
  });
  return require(outfile);
}

// launch-args.ts reaches Electron only through paths this suite does not run.
const Module = require("node:module");
const resolve = Module._load;
Module._load = (name, ...rest) => (name === "electron" ? { app: { getPath: () => OUT } } : resolve(name, ...rest));

async function main() {
  const permission = await load("permission", ["shared/agent-permission"]);
  const { chatLimit, permissionLimit, permissionUnder, exceedsLimit, terminalKeepsPermission } = permission;

  // 1. The limit of a chat.
  const chat = (runtime, permissionMode, modes = [{ id: permissionMode }]) => ({ runtime, settings: { permissionMode }, capabilities: { permissionModes: modes } });
  for (const [runtime, asks, reads, full] of [
    ["claude", ["default", "acceptEdits", "auto"], ["plan", "dontAsk"], "bypassPermissions"],
    ["codex", ["auto", "auto-review"], ["read-only", "plan", "custom"], "full-access"],
    ["grok", ["default"], ["plan"], "always-approve"],
    ["pi", ["ask", "edits"], [], "full"],
    ["omp", ["default"], ["plan"], null],
    ["antigravity", ["default", "accept-edits", "auto"], ["plan"], "bypassPermissions"],
  ]) {
    for (const mode of asks) assert.equal(chatLimit(chat(runtime, mode)), "asks", `${runtime} ${mode}`);
    for (const mode of [...reads, "newer"]) assert.equal(chatLimit(chat(runtime, mode)), "reads", `${runtime} ${mode}`);
    assert.equal(chatLimit(chat(runtime, "gone", [])), "reads", "a mode the agent does not list");
    if (full) assert.equal(chatLimit(chat(runtime, full, [{ id: full, dangerous: true }])), null, `${runtime} ${full}`);
  }
  assert.equal(permissionLimit(undefined), null, "a terminal that never was in Chat has no limit");
  assert.equal(permissionLimit({ runtime: "claude", mode: "bypassPermissions" }), null);
  for (const limit of ["asks", "reads"]) {
    for (const runtime of RUNTIMES) assert.equal(permissionLimit(permissionUnder(limit, runtime)), limit, `${runtime} passes "${limit}" on`);
  }
  assert.ok(exceedsLimit(null, "asks") && exceedsLimit("asks", "reads") && exceedsLimit(null, "reads"));
  assert.ok(!exceedsLimit(null, null) && !exceedsLimit("asks", "asks") && !exceedsLimit("reads", null));
  console.log("ok 1 a chat's mode gives the limit, and an unknown one the tightest");

  // 2. The launch lines.
  const launch = await load("launch", ["main/agent-session-launch", "main/manual-agent-startup", "renderer/src/workers/launch-commands"]);
  const briefPath = path.join(OUT, "agent-session-briefs", `as-${ID}.md`);
  const line = (runtime, limit) => launch.agentSessionCommand({
    runtime, model: "m-1", effort: "high", briefPath, codexTrust: null, platform: "linux",
    ...(limit ? { permission: permissionUnder(limit, runtime) } : {}),
  });
  const SKIPS = /dangerously|yolo|always-approve/;
  for (const [runtime, asks, reads] of [
    ["claude", "--permission-mode default", "--permission-mode plan"],
    ["codex", "--ask-for-approval on-request --sandbox workspace-write", "--ask-for-approval on-request --sandbox read-only"],
    ["grok", "--permission-mode default", "--permission-mode plan"],
    ["antigravity", null, "--mode plan"],
  ]) {
    for (const [limit, flags] of [["asks", asks], ["reads", reads]]) {
      const command = line(runtime, limit);
      assert.doesNotMatch(command, SKIPS, `${runtime} ${limit}`);
      if (flags) assert.ok(command.includes(` ${flags} `), command);
      else assert.equal(command, line(runtime));
      if (runtime === "grok" || runtime === "antigravity") assert.equal(launch.parseDelegatedStartup(command)?.runtime, runtime, command);
      if (runtime === "grok") assert.equal(launch.parseManualAgentStartupCommand(command)?.runtime, "grok");
      const resume = launch.buildAgentResumeCommand({ runtime, sessionId: ID }, permissionUnder(limit, runtime));
      assert.doesNotMatch(resume, SKIPS);
      if (flags) assert.ok(resume.includes(flags), resume);
    }
  }
  assert.match(line("claude"), /^claude --dangerously-skip-permissions /);
  assert.match(line("codex"), /^codex --yolo /);
  assert.equal(launch.parseDelegatedStartup(line("grok", "asks").replace("default", "bypassPermissions")), null);
  assert.equal(launch.parseDelegatedStartup(line("antigravity", "reads").replace("plan", "yolo")), null);
  for (const [command, runtime] of [["claude --x", "claude"], ["/opt/bin/codex exec", "codex"], ["agy", "antigravity"], ["npm test", undefined], [undefined, undefined]]) {
    assert.equal(launch.startupRuntime(command), runtime);
  }
  console.log("ok 2 each child starts and resumes with the limit, and as before without one");

  // 3. The pane.
  const tabs = await load("tabs", ["renderer/src/tabs/useTabs"]);
  const limited = permissionUnder("asks", "codex");
  const { layout, tabId } = tabs.appendAgentTerminalToWorkspaceLayout({ workspaceId: "ws", tabs: [], activeId: null }, { cwd: "/p", delegated: true, agentPermission: limited });
  const { root } = layout.tabs.find((tab) => tab.id === tabId);
  assert.deepEqual(root.agentPermission, limited);
  for (const keepAgentState of [true, false]) {
    const saved = JSON.parse(JSON.stringify(tabs.stripTransientPaneState(root, keepAgentState)));
    tabs.cleanupTransientTerminalState(saved);
    assert.equal(permissionLimit(saved.agentPermission), "asks", "after a relaunch");
  }
  const registry = path.join(ROOT, "src/renderer/src/components/Terminal");
  assert.match(fs.readFileSync(path.join(registry, "terminalRpc.ts"), "utf8"), /savedAgentPermission\(params\.agentPermission/);
  assert.match(fs.readFileSync(path.join(ROOT, "src/renderer/src/App.tsx"), "utf8"), /agentPermission: leaf\.agentPermission/, "main reads it from the list of panes");
  console.log("ok 3 the pane keeps the limit across a relaunch");

  // 4. A child that will not ask.
  for (const runtime of RUNTIMES) assert.equal(terminalKeepsPermission(permissionUnder("asks", runtime)), runtime !== "pi" && runtime !== "omp", runtime);
  const flags = await load("flags", ["main/servers/launch-args"]);
  const skip = (runtime, text) => flags.launchArgsSkipPermissions(runtime, { args: { [runtime]: text }, claudeChrome: false });
  for (const [runtime, text] of [
    ["claude", "--dangerously-skip-permissions"], ["claude", "--permission-mode bypassPermissions"], ["claude", "--permission-mode=bypassPermissions"],
    ["codex", "--yolo"], ["codex", "--dangerously-bypass-approvals-and-sandbox"], ["codex", "--sandbox danger-full-access"], ["codex", "--approve-for-me"],
    ["grok", "--always-approve"], ["antigravity", "--dangerously-skip-permissions"], ["antigravity", "-dangerously-skip-permissions"], ["antigravity", "--mode=newer"],
  ]) assert.equal(skip(runtime, text), true, `${runtime} ${text}`);
  for (const [runtime, text] of [["claude", "--verbose --model opus"], ["claude", ""], ["codex", "--search"], ["antigravity", "--mode=plan --sandbox"]]) {
    assert.equal(skip(runtime, text), false, `${runtime} ${text}`);
  }

  const { createUnaskedAgentApprover, CROSS_WORKSPACE_DENY_COOLDOWN_MS } = await load("approver", ["main/cross-workspace-terminals"]);
  let now = 1_000;
  let answer = "once";
  const asked = [];
  const approve = createUnaskedAgentApprover({ now: () => now, ask: async (input) => { asked.push(input); return answer; } });
  const request = { caller: { id: "ws", name: "App" }, agent: "Claude", child: { id: "pi", name: "Pi" }, requester: "pane:p1" };
  assert.equal(await approve(request), null);
  assert.equal(await approve(request), null);
  assert.equal(asked.length, 2, "Allow once covers one start");
  assert.equal(asked[0].action, "unasked-agent");
  for (const other of [null, "all", "always"]) {
    answer = other;
    assert.match(await approve(request), /did not answer/, "only Allow once starts it");
  }
  answer = "deny";
  assert.match(await approve(request), /declined/);
  const count = asked.length;
  answer = "once";
  assert.match(await approve(request), /Do not retry/);
  assert.equal(asked.length, count, "a denied agent cannot keep putting the card up");
  assert.equal(await approve({ ...request, fromUser: true }), null, "the user's own click asks again");
  assert.equal(await approve({ ...request, child: { id: "omp", name: "Oh My Pi" } }), null);
  now += CROSS_WORKSPACE_DENY_COOLDOWN_MS;
  assert.equal(await approve(request), null);
  console.log("ok 4 an agent that cannot ask starts only on the user's Allow once");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
