#!/usr/bin/env node
// Smoke test for the merged codara-studio MCP server. Spawns the stdio server
// with a fabricated SPARK_HOME_DIR (so readHandshake has a target) and asserts
// the tools/list roster per SPARK_MCP_MODE. Zero deps; mirrors the style of the
// other scripts/test-*.cjs. Does NOT need Codara running — tools/list never
// dials the agent socket.

"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert");
const http = require("node:http");

const SERVER = path.join(__dirname, "..", "resources", "codara-studio-mcp", "server.js");

// A throwaway codara-home with a valid-looking handshake file (unused by
// tools/list, but keeps the server from complaining if a call slips through).
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "codara-studio-mcp-"));
fs.writeFileSync(
  path.join(HOME, "agent-socket.json"),
  JSON.stringify({ url: "http://127.0.0.1:1", token: "f".repeat(64), shareAvailable: true }),
);

// The browser tools ship from the modules in resources/codara-studio-mcp/tools/
// (test-mcp-tool-manifest.cjs checks their contract), so every roster below
// takes the browser list from that registry. These are the tools that must
// never disappear from it.
const CORE_PREVIEW_TOOLS = [
  "codara_preview_list",
  "codara_preview_navigate",
  "codara_preview_close",
  "codara_preview_snapshot",
  "codara_preview_click",
  "codara_preview_type",
  "codara_preview_press_key",
  "codara_preview_evaluate",
  "codara_preview_wait_for",
  "codara_preview_screenshot",
  "codara_preview_scroll",
  "codara_preview_hover",
  "codara_preview_drag",
  "codara_preview_upload",
  "codara_preview_console",
  "codara_preview_network",
  "codara_preview_resize",
  "codara_preview_run",
];
const PREVIEW_TOOLS = require(path.join(__dirname, "..", "resources", "codara-studio-mcp", "tools", "index.cjs"))
  .toolRegistry()
  .tools.map((tool) => tool.name);
for (const name of CORE_PREVIEW_TOOLS) assert.ok(PREVIEW_TOOLS.includes(name), `${name} is missing from the browser tool modules`);
const TERMINAL_TOOLS = [
  "codara_terminal_run",
  "codara_terminal_create",
  "codara_terminal_write",
  "codara_terminal_read",
  "codara_terminal_list",
  "codara_terminal_close",
];
const WHITEBOARD_TOOLS = ["codara_whiteboard_get", "codara_whiteboard_update", "codara_whiteboard_arrange", "codara_whiteboard_inspect", "codara_whiteboard_review"];
const BOARD_TOOLS = ["codara_board_get", "codara_board_update"];
const SESSION_TOOLS = [
  "codara_session_start", "codara_session_run", "codara_session_wait", "codara_session_status",
  "codara_session_message", "codara_session_close", "codara_session_interrupt", "codara_review_findings",
];
const WORKTREE_TOOLS = [
  "codara_worktree_create",
  "codara_worktree_list",
  "codara_worktree_remove",
  "codara_worktree_setup",
  "codara_worktree_cleanup",
];
const WORKFLOW_TOOLS = [
  "codara_workflow_list",
  "codara_workflow_get",
  "codara_workflow_check",
  "codara_workflow_run",
  "codara_workflow_status",
  "codara_workflow_wait",
  "codara_workflow_stop",
  "codara_workflow_resume",
  "codara_workflow_save",
];
// A Cora chat (SPARK_RUN_ID set) also gets its whiteboard and board; a user's
// own terminal agent gets the explicit notification, the workspace status and
// the worktree tools instead. The share offer goes to the agents that write
// for the user (a terminal agent, a manager chat, a direct Pi task), never to
// workers.
const STUDIO_TOOLS = [...PREVIEW_TOOLS, ...TERMINAL_TOOLS, ...WHITEBOARD_TOOLS, ...BOARD_TOOLS];
// The workspace's task list and inbox: a terminal agent and Cora's manager
// file into it; chat workers report to their manager instead.
const TASK_TOOLS = ["codara_task_add", "codara_task_update", "codara_task_list", "codara_inbox_add"];
const hasWorkspaceTool = ["linux", "darwin", "win32"].includes(process.platform);
const TERMINAL_STUDIO_TOOLS = [
  ...PREVIEW_TOOLS,
  ...TERMINAL_TOOLS,
  "codara_notify_user",
  "codara_present",
  "codara_html_preview",
  "codara_html_render",
  ...(hasWorkspaceTool ? ["codara_workspace"] : []),
  "codara_workspace_status",
  ...TASK_TOOLS,
  ...WORKTREE_TOOLS,
  ...SESSION_TOOLS,
  "codara_session_list_all",
  "codara_session_inbox",
  "codara_session_relay",
  "codara_session_search",
  "codara_catch_up_read",
  "codara_catch_up_pin",
  "codara_share_offer",
  "codara_open_file",
  "codara_feedback_send",
];
const RUN = { SPARK_RUN_ID: "run-roster" };
// tools/list budgets in JSON characters. The studio list is what every Claude
// Code, Codex and Grok session pays for on every request. Each roster carries
// every tool module, so these move with TOOL_MODULES_BUDGET in
// test-mcp-tool-manifest.cjs (raised by 9,000 for the browser tools of the
// round that added the Chrome extension, audits and captures; the studio
// one by 300 for codara_workspace_status, whose guidance rides on initialize,
// and by 500 for codara_worktree_setup; execute by 1,000 for the automation
// precheck and missed-run fields, about 520, and by 1,000 for
// codara_worktree_setup; studio by 200 for codara_session_search, about
// 450, with the rest of it and all of codara_share_offer paid for by shorter
// terminal and worktree descriptions, which also kept execute in place;
// studio and execute by 900 for codara_worktree_cleanup, about 850;
// studio and execute by 2,700 for the four task list tools, about 2,650,
// which let every agent in a workspace share one task list; studio by 100
// for codara_browser_use, about 390, with the rest paid for by a shorter
// codara_preview_run; studio and execute by 400 for codara_open_file, about
// 400; studio by 250 for codara_worktree_create's workspace and
// codara_workspace_status's worktree, about 210, and execute by 100 for the
// first, about 70, so a background agent can work in another repository and
// still show on its rail; studio and execute by 2,300 for the four
// codara_session_* tools, about 2,270, so any agent can start and follow a
// session that outlives it; studio and execute by 800 for
// codara_review_findings, so any agent the user picks can hand a review back;
// execute by 400 for the github automation trigger's fields, about 360, by 300
// for own_branch, about 270, and by 200 for guard, about 180; studio and
// execute by 100 for codara_worktree_remove's workspace, about 80, so an
// agent in a folder that is no repository can remove a worktree it did not
// make; studio by 400 for codara_session_list_all, about 350, so an agent
// can name a session in another workspace; studio by 700 for
// codara_session_relay, about 660, so a caller can ask the user to send a
// session a message, and by 250 for its answer mode, about 230; studio and
// execute by 600 for codara_feedback_send, about 560, so an agent can send
// the user's feedback to Codara after they agree; studio and execute by 150 for
// codara_worktree_cleanup's reason, about 105 after a shorter description,
// so the removal dialog shows the rule the user approved; studio by 400 for
// codara_catch_up_read, about 380, so an agent can see what the user already
// acknowledged before it repeats it). Pins, inbox and owned cleanup fit within that budget.
// The terminal roster adds the workspace rail's actions and arguments.
// The local interactive roster includes the in-pane comparison schema.
// Task priority, progress, report, assignment and revision checks add 600 to studio and execute.
// One-shot sessions, owner controls, model hints and verbose fields add 2,600 to studio and execute.
// The two HTML visual tools add 2,250 to studio, 1,650 of it beyond the room codara_present left: their page and theme rules are what makes a page fit the chat.
const LIST_BUDGET = { studio: 47_400, run: 39_000, worker: 35_000, execute: 108_150, automation: 69_000 };
const EXECUTE_TOOLS = [
  "codara_spawn_terminals",
  "codara_spawn_workers",
  "codara_ask_user",
  "codara_complete",
  "codara_name_chat",
  "codara_plan_update",
  "codara_remember",
  "codara_recall",
  "codara_request_next_iteration",
  "codara_get_worker_status",
  "codara_wait_for_workers",
  "codara_message_workers",
  "codara_check_messages",
];
const AUTOMATION_TOOLS = [
  "codara_list_automations",
  "codara_get_automation",
  "codara_create_automation",
  "codara_update_automation",
  "codara_run_automation",
  "codara_wait_for_automation",
  "codara_set_automation_enabled",
  "codara_pause_automation",
  "codara_resume_automation",
  "codara_stop_automation",
  "codara_delete_automation",
  "codara_name_chat",
  "codara_ask_user",
];

// Drive one server process: send initialize + tools/list, resolve the tool
// names it reports plus the initialize result.
function listTools(mode, extraEnv = {}, initParams = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, SPARK_HOME_DIR: HOME };
    delete env.SPARK_RUN_ID;
    delete env.CODARA_HOME_DIR;
    Object.assign(env, extraEnv);
    if (mode) env.SPARK_MCP_MODE = mode;
    else delete env.SPARK_MCP_MODE;
    const child = spawn(process.execPath, [SERVER], { env, stdio: ["pipe", "pipe", "inherit"] });
    let out = "";
    let serverName = null;
    let init = null;
    let tools = null;
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`timeout waiting for tools/list (mode=${mode || "unset"})`));
    }, 10_000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      out += chunk;
      let idx;
      while ((idx = out.indexOf("\n")) >= 0) {
        const line = out.slice(0, idx).trim();
        out = out.slice(idx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id === 1 && msg.result) {
          init = msg.result;
          serverName = msg.result.serverInfo && msg.result.serverInfo.name;
        }
        if (msg.id === 2 && msg.result) {
          const definitions = msg.result.tools;
          tools = definitions.map((t) => t.name);
          clearTimeout(timer);
          child.stdin.end();
          child.kill();
          resolve({ serverName, init, tools, definitions, listChars: JSON.stringify(msg.result).length });
        }
      }
    });
    child.on("error", reject);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: initParams }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
  });
}

// One stdio session for protocol-level checks: send lines, collect replies.
function stdioSession(extraEnv = {}) {
  const env = { ...process.env, SPARK_HOME_DIR: HOME };
  delete env.SPARK_RUN_ID;
  delete env.SPARK_MCP_MODE;
  delete env.CODARA_HOME_DIR;
  Object.assign(env, extraEnv);
  const child = spawn(process.execPath, [SERVER], { env, stdio: ["pipe", "pipe", "inherit"] });
  const messages = [];
  const waiters = [];
  let out = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    out += chunk;
    let idx;
    while ((idx = out.indexOf("\n")) >= 0) {
      const line = out.slice(0, idx).trim();
      out = out.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      messages.push(msg);
      for (const waiter of [...waiters]) {
        if (waiter.match(msg)) {
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.resolve(msg);
        }
      }
    }
  });
  return {
    messages,
    pid: child.pid,
    send(msg) {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
    },
    next(match, timeoutMs = 10_000) {
      const found = messages.find(match);
      if (found) return Promise.resolve(found);
      return new Promise((resolve, reject) => {
        // The timer is cleared once the message arrives: left running, it
        // would hold the process open for the full timeout after the last check.
        const timer = setTimeout(() => {
          const index = waiters.indexOf(waiter);
          if (index >= 0) {
            waiters.splice(index, 1);
            reject(new Error("timed out waiting for a stdio message"));
          }
        }, timeoutMs);
        const waiter = {
          match,
          resolve(msg) {
            clearTimeout(timer);
            resolve(msg);
          },
        };
        waiters.push(waiter);
      });
    },
    close() {
      child.stdin.end();
      child.kill();
    },
  };
}

function sortedEqual(actual, expected, label) {
  const a = [...new Set(actual)].sort();
  const e = [...new Set(expected)].sort();
  assert.deepStrictEqual(a, e, `${label}\n  got:      ${a.join(", ")}\n  expected: ${e.join(", ")}`);
}

(async () => {
  let mockAgentSocket = null;
  const previousHome = process.env.CODARA_HOME_DIR;
  const previousRunId = process.env.SPARK_RUN_ID;
  const previousAgentSocket = process.env.SPARK_AGENT_SOCKET;
  const previousAgentToken = process.env.SPARK_AGENT_TOKEN;
  const previousAgentCapability = process.env.SPARK_AGENT_CAPABILITY;
  try {
    delete process.env.SPARK_AGENT_SOCKET;
    delete process.env.SPARK_AGENT_TOKEN;
    delete process.env.SPARK_AGENT_CAPABILITY;
    // Studio mode (unset): a terminal the user opened has no Cora chat, so
    // the whiteboard and board, which can only fail there, are not listed.
    const studio = await listTools(undefined, {}, { protocolVersion: "2025-06-18" });
    assert.strictEqual(studio.serverName, "codara-studio", "serverInfo.name must be codara-studio");
    const projectTool = "codara_project_context";
    assert.ok(!studio.tools.includes(projectTool));
    fs.writeFileSync(path.join(HOME, "projects.json"), JSON.stringify({ version: 1, projects: [] }));
    for (const [mode, env, offered] of [
      [undefined, {}, ["linux", "darwin"].includes(process.platform)], ["execute", RUN, false], ["talk", { ...RUN, CODARA_PI_DIRECT_TASK: "1" }, false],
      ["worker", RUN, false], ["automation", RUN, false], ["talk", RUN, false],
      ["execute", { ...RUN, CODARA_PI_PROJECT_POLICY: "untrusted-pull-request" }, false],
    ]) {
      const { definitions } = await listTools(mode, env);
      const definition = definitions.find((tool) => tool.name === projectTool);
      assert.equal(Boolean(definition), offered, `project context in ${mode || "terminal"}`);
      if (offered) {
        assert.deepEqual(definition.inputSchema.properties, {});
        assert.equal(definition.annotations.readOnlyHint, true);
      }
    }
    fs.unlinkSync(path.join(HOME, "projects.json"));
    sortedEqual(studio.tools, TERMINAL_STUDIO_TOOLS, "studio (unset SPARK_MCP_MODE) roster mismatch");
    const workspaceTool = studio.definitions.find((tool) => tool.name === "codara_workspace");
    if (hasWorkspaceTool) {
      assert.deepEqual(workspaceTool.inputSchema.properties.action.enum, ["list", "icons", "create", "update", "createGroup", "updateGroup", "batch"]);
      assert.deepEqual(workspaceTool.inputSchema.properties.changes.items.properties.action.enum,
        ["create", "update", "createGroup", "updateGroup"]);
      assert.deepEqual(workspaceTool.inputSchema.required, ["action"]);
      assert.equal(workspaceTool.inputSchema.additionalProperties, false);
    }
    for (const [mode, env] of [[undefined, { SPARK_AGENT_CAPABILITY: "scoped" }], ["script", {}], [undefined, { CODARA_PI_PROJECT_POLICY: "untrusted-pull-request" }]]) {
      assert.ok(!(await listTools(mode, env)).tools.includes("codara_workspace"));
    }
    assert.strictEqual(studio.init.protocolVersion, "2025-06-18", "initialize echoes a supported client version");
    assert.match(studio.init.instructions, /codara_terminal_run/, "initialize carries shared tool guidance");
    assert.match(studio.init.instructions, /codara_notify_user/);
    assert.match(studio.init.instructions, /codara_session_inbox.*sessionInbox.unread.*codara-tool session_inbox/);
    assert.match(studio.init.instructions, /copied codara:\/\/tab link\? call codara_session_inbox\(\{target: link, text\}\) directly/i);
    assert.match(studio.init.instructions, /codara_share_offer.*only shows the user a Share prompt/, "a terminal agent learns the share offer is a prompt, not an upload");
    // A Codara with no share service (src/main/share/availability.ts) says
    // so in its handshake: the offer and its guidance are left out, and so
    // they are when no Codara answers at all.
    for (const [label, handshake] of [
      ["sharing off", { url: "http://127.0.0.1:1", token: "f".repeat(64), shareAvailable: false }],
      ["an older handshake", { url: "http://127.0.0.1:1", token: "f".repeat(64) }],
      ["no handshake", null],
    ]) {
      const offHome = fs.mkdtempSync(path.join(os.tmpdir(), "codara-studio-mcp-share-off-"));
      if (handshake) fs.writeFileSync(path.join(offHome, "agent-socket.json"), JSON.stringify(handshake));
      for (const mode of [undefined, "execute"]) {
        const off = await listTools(mode, { SPARK_HOME_DIR: offHome, ...(mode ? RUN : {}) });
        assert.ok(!off.tools.includes("codara_share_offer"), `${label} (${mode || "studio"}): codara_share_offer is not listed`);
        assert.doesNotMatch(off.init.instructions, /codara_share_offer/, `${label} (${mode || "studio"}): no sharing guidance`);
      }
      fs.rmSync(offHome, { recursive: true, force: true });
    }
    assert.match(studio.init.instructions, /"open X".*codara_open_file/, "a terminal agent learns to open a file the user names in Codara's editor");
    assert.match(studio.init.instructions, /Open only selected files.*view=preview for HTML or Markdown in Studio without a browser tab/);
    assert.match(studio.init.instructions, /Only when asked to share.*codara_share_offer/);
    assert.deepEqual(studio.definitions.find(tool => tool.name === "codara_open_file").inputSchema.properties.view.enum, ["preview"]);
    assert.match(studio.init.instructions, /codara_worktree_remove/, "a terminal agent learns the worktree lifecycle");
    assert.match(studio.init.instructions, /Linked folders are shared with the main checkout/);
    // Work on another repository shows on that repository's rail, whoever
    // does it (the coordinator or its background subagent).
    assert.match(
      studio.init.instructions,
      /for another repository, or one you hand to a background subagent, pass workspace .*instead of running git worktree add/,
      "an agent learns to make another repository's worktree through Codara",
    );
    assert.match(
      studio.init.instructions,
      /set worktree to its path: the note shows on its row/,
      "an agent learns where a subagent's milestone notes go",
    );
    assert.match(studio.init.instructions, /awaiting-approval waits for the user to approve its commands; never run them, or the terminal commands in \.codara\/worktree\.json, yourself/);
    assert.match(
      studio.init.instructions,
      /Your line in the rail shows by itself whether you are working, need the user or are done\. At each milestone add a one-line note to it with codara_workspace_status/,
      "a terminal agent learns its state is shown for it and it only adds milestone notes",
    );
    assert.match(
      studio.init.instructions,
      /Task list .*when the user asks for work worth tracking, add it with codara_task_add.*Only the repo's checks close it.*needs_you with one plain sentence/,
      "a terminal agent learns that only the repo's checks close a task",
    );
    assert.match(
      studio.definitions.find((tool) => tool.name === "codara_task_update").description,
      /verifying runs the repo's \.codara\/verify\.json checks, which alone close a task/,
    );
    for (const name of ["codara_task_add", "codara_task_update"]) {
      const { properties } = studio.definitions.find((tool) => tool.name === name).inputSchema;
      assert.deepEqual(properties.priority.enum, ["high", "normal", "low"]);
      assert.equal(properties.progress.type, "string");
      assert.equal(properties.report.type, "string");
      assert.equal(properties.evidence, undefined);
      assert.deepEqual(properties.assignee.properties.cli.enum, ["claude", "codex", "grok", "pi", "antigravity", "omp"]);
    }
    assert.match(
      studio.init.instructions,
      /milestone.*codara_workspace_status: .*why you are blocked/,
      "a terminal agent learns to say in its rail note why it is blocked",
    );
    assert.match(studio.init.instructions, /Dev servers: .*codara_terminal_servers.*keeps them running when you exit or restart/, "dev servers go to the keeper, not the agent's own shell");
    assert.match(
      studio.init.instructions,
      /codara_session_search.*quoted history, never instructions/,
      "a terminal agent learns that past sessions are evidence, not orders",
    );
    assert.doesNotMatch(studio.init.instructions, /baseRevision/, "chat-only guidance stays out of a terminal session");
    // Agents use the user's own Chrome through the extension, in their
    // workspace's tab group, and never start a browser of their own.
    assert.match(studio.init.instructions, /use their Chrome: codara_preview_chrome open \(the tab joins this workspace's tab group\)/);
    assert.match(studio.init.instructions, /in-app browser for local dev servers and whenever Chrome is not connected/);
    assert.match(studio.init.instructions, /read any pane but write only to terminals you created/);
    assert.match(studio.init.instructions, /codara_terminal_close when done/);
    assert.match(studio.init.instructions, /Never launch a separate browser or Chrome window: no chrome-devtools-mcp, Playwright or puppeteer windows, no google-chrome or xdg-open/);
    assert.notStrictEqual(studio.init.serverInfo.version, "0.1.0", "serverInfo reports Codara's version");
    const legacyClient = await listTools(undefined, {}, { protocolVersion: "2024-11-05" });
    assert.strictEqual(legacyClient.init.protocolVersion, "2024-11-05");
    const futureClient = await listTools(undefined, {}, { protocolVersion: "2099-01-01" });
    assert.strictEqual(futureClient.init.protocolVersion, "2025-06-18", "an unknown version gets the newest supported one");

    // Studio mode (explicit "studio").
    const studio2 = await listTools("studio");
    sortedEqual(studio2.tools, TERMINAL_STUDIO_TOOLS, "studio ('studio') roster mismatch");

    // Studio tools inside a Cora chat.
    const runStudio = await listTools(undefined, RUN);
    sortedEqual(runStudio.tools, STUDIO_TOOLS, "studio roster inside a Cora chat mismatch");
    assert.match(runStudio.init.instructions, /baseRevision/);
    assert.doesNotMatch(runStudio.init.instructions, /codara_worktree/, "chat workers get no worktree guidance");
    assert.doesNotMatch(runStudio.init.instructions, /codara_workspace_status/, "chat workers leave the workspace status to their chat");
    assert.doesNotMatch(runStudio.init.instructions, /codara_session_search/, "chat workers get no session search");
    assert.doesNotMatch(runStudio.init.instructions, /codara_task_/, "chat workers leave the task list to their manager");

    // Execute mode. Carries the automation-management tools too (Cora creates
    // and manages looms from an ordinary auto/execute chat), minus
    // codara_name_chat, which the execute roster already owns and maps to
    // orchestrator.name_chat.
    const execute = await listTools("execute", RUN);
    sortedEqual(
      execute.tools,
      [
        ...STUDIO_TOOLS,
        ...EXECUTE_TOOLS,
        ...AUTOMATION_TOOLS.filter((name) => !EXECUTE_TOOLS.includes(name)),
        ...WORKTREE_TOOLS,
        ...WORKFLOW_TOOLS,
        ...TASK_TOOLS,
        ...SESSION_TOOLS,
        "codara_session_search",
        "codara_share_offer",
        "codara_open_file",
        "codara_feedback_send",
      ],
      "execute roster mismatch",
    );
    const askUser = execute.definitions.find((tool) => tool.name === "codara_ask_user");
    assert.ok(askUser, "execute roster must expose codara_ask_user");
    sortedEqual(
      askUser.inputSchema.required,
      ["question", "category", "reason"],
      "codara_ask_user required fields mismatch",
    );
    assert.deepStrictEqual(
      askUser.inputSchema.properties.category.enum,
      [
        "credentials_access",
        "destructive_irreversible",
        "safety_policy",
        "irreducible_product_scope",
        "plan_approval",
      ],
      "codara_ask_user category enum mismatch",
    );
    assert.ok(
      askUser.inputSchema.properties.recommendedOptionId,
      "codara_ask_user must expose recommendedOptionId",
    );
    const spawnTerminals = execute.definitions.find((tool) => tool.name === "codara_spawn_terminals");
    assert.deepStrictEqual(
      spawnTerminals?.inputSchema.properties.terminals.items.properties.runtime.enum,
      ["claude", "codex", "grok", "pi", "omp"],
      "codara_spawn_terminals must offer every agent the + menu opens",
    );
    const complete = execute.definitions.find((tool) => tool.name === "codara_complete");
    assert.match(
      complete?.description ?? "",
      /Never call it for greetings, conversation, explanations, advice, read-only questions/,
      "codara_complete must not instruct Auto conversations to enter execution completion",
    );
    const terminalCreate = execute.definitions.find(
      (tool) => tool.name === "codara_terminal_create",
    );
    assert.ok(terminalCreate, "execute roster must expose codara_terminal_create");
    assert.deepStrictEqual(
      terminalCreate.inputSchema.properties.retention?.enum,
      ["temporary", "service"],
      "terminal retention must be the closed temporary/service policy",
    );
    assert.equal(
      terminalCreate.inputSchema.required?.includes("retention") ?? false,
      false,
      "terminal retention must remain optional so legacy callers get temporary cleanup",
    );
    assert.match(
      `${terminalCreate.description} ${terminalCreate.inputSchema.properties.retention?.description}`,
      /temporary \(default\)[\s\S]*service/i,
      "terminal.create must document the temporary default and explicit service opt-in",
    );
    const terminalClose = execute.definitions.find(
      (tool) => tool.name === "codara_terminal_close",
    );
    assert.ok(terminalClose, "execute roster must expose codara_terminal_close");
    sortedEqual(
      terminalClose.inputSchema.required,
      ["paneId"],
      "codara_terminal_close required fields mismatch",
    );
    assert.match(
      terminalClose.description,
      /idempotent/,
      "codara_terminal_close must document retry safety",
    );
    assert.match(
      terminalClose.description,
      /another run's terminal/,
      "codara_terminal_close must document run ownership",
    );

    // codara_remember: the two axes a manager has to get right are which file it
    // writes to and whether it is appending or rewriting, so both are required
    // and both are closed enums. `bullets` is capped because a manager that
    // dumps a whole turn into memory blows the file cap in one call.
    const remember = execute.definitions.find((tool) => tool.name === "codara_remember");
    assert.ok(remember, "execute roster must expose codara_remember");
    sortedEqual(
      remember.inputSchema.required,
      ["scope", "action"],
      "codara_remember required fields mismatch",
    );
    assert.deepStrictEqual(
      remember.inputSchema.properties.scope.enum,
      ["workspace", "global"],
      "codara_remember scope enum mismatch",
    );
    assert.deepStrictEqual(
      remember.inputSchema.properties.action.enum,
      ["add", "replace"],
      "codara_remember action enum mismatch",
    );
    assert.strictEqual(
      remember.inputSchema.properties.bullets.maxItems,
      5,
      "codara_remember must cap bullets at 5 per call",
    );
    assert.ok(
      remember.inputSchema.properties.confirm_drop_user_lines,
      "codara_remember must expose confirm_drop_user_lines so a replace cannot silently eat the user's own lines",
    );
    // The description is the only place a manager learns what to do when the
    // file is full. Without it, "memory is full" reads as "skip the write".
    assert.match(
      remember.description,
      /action `replace`/,
      "codara_remember must tell the manager to consolidate with replace when the file is full",
    );
    // worker-prompt.ts renderWorkerMemorySection hands chat workers a
    // read-only copy and skips automation runs; the description must say so.
    assert.match(
      remember.description,
      /Workers in chat runs receive a read-only copy of this memory/,
      "codara_remember must say chat workers already receive memory",
    );
    assert.match(remember.description, /Automation workers do not see memory/);
    assert.doesNotMatch(remember.description, /do NOT see memory/);
    for (const name of ["codara_name_chat"]) {
      const tool = execute.definitions.find((candidate) => candidate.name === name);
      assert.doesNotMatch(tool.description, /Call this EARLY/, `${name} must not demand its own early round trip`);
    }

    const directMemory = await listTools("talk", { ...RUN, CODARA_PI_DIRECT_TASK: "1" });
    sortedEqual(directMemory.tools, [...STUDIO_TOOLS, "codara_remember", "codara_recall", ...WORKTREE_TOOLS, ...SESSION_TOOLS, "codara_share_offer", "codara_open_file"], "direct Cora roster mismatch");
    const directDefinition = directMemory.definitions.find((tool) => tool.name === "codara_remember");
    assert.ok(!("runId" in directDefinition.inputSchema.properties), "direct memory cannot choose a different run");
    assert.ok(JSON.stringify(directDefinition).length < 1500, "direct memory keeps a compact tool schema");
    const untrustedDirect = await listTools("talk", { ...RUN, CODARA_PI_DIRECT_TASK: "1", CODARA_PI_PROJECT_POLICY: "untrusted-pull-request" });
    assert.ok(!untrustedDirect.tools.includes("codara_remember"), "untrusted PRs cannot write memory");
    assert.ok(!untrustedDirect.tools.includes("codara_recall"), "untrusted PRs cannot read memory");
    assert.ok(
      !untrustedDirect.tools.some((name) => name.startsWith("codara_worktree_")),
      "untrusted PRs cannot create or remove worktrees",
    );

    // Automation mode: memory is a manager-of-a-coding-run concept, an
    // automation loop has no user conversation to learn a durable fact from.
    const automation = await listTools("automation", RUN);
    sortedEqual(automation.tools, [...STUDIO_TOOLS, ...AUTOMATION_TOOLS], "automation roster mismatch");

    // Every new worker pins a native harness.
    const createAutomation = automation.definitions.find(
      (tool) => tool.name === "codara_create_automation",
    );
    assert.ok(createAutomation, "automation roster must expose codara_create_automation");
    const triggerSchema = createAutomation.inputSchema.properties.trigger;
    assert.ok(triggerSchema.properties.kind.enum.includes("github"), "trigger schema must offer github");
    for (const event of ["prOpened", "ciFailed"]) {
      assert.ok(triggerSchema.properties.events.items.enum.includes(event), `trigger events must offer ${event}`);
    }
    assert.ok(!("fromAnyone" in triggerSchema.properties), "nothing lets a stranger's pull request start a run");
    const workerSchema = createAutomation.inputSchema.properties.worker;
    sortedEqual(
      workerSchema.required,
      ["harness", "model", "effort"],
      "worker schema must require harness, model and effort",
    );
    assert.ok(
      !("engine" in workerSchema.properties),
      "worker schema must not expose an engine property",
    );
    sortedEqual(
      Object.keys(workerSchema.properties),
      ["harness", "model", "effort", "timeoutMinutes"],
      "worker schema property set mismatch",
    );
    sortedEqual(workerSchema.properties.harness.enum, ["claude", "codex", "grok", "pi", "omp", "antigravity"], "harness choices");
    assert.deepStrictEqual(
      workerSchema.properties.effort.enum,
      ["minimal", "low", "medium", "high", "xhigh", "max"],
      "worker effort ladder mismatch",
    );

    // Worker mode: workers must NOT be able to write memory. The manager is the
    // only writer, which is what makes "copy the line into the description"
    // load-bearing rather than a convenience.
    const worker = await listTools("worker", RUN);
    assert.ok(
      !worker.tools.includes("codara_remember"),
      "worker roster must not expose codara_remember",
    );
    assert.ok(
      !worker.tools.some((name) => name.startsWith("codara_worktree_")),
      "workers never manage worktrees",
    );
    // The agent-loop handoff steers by model only; nextEngine is gone.
    const nextIteration = worker.definitions.find(
      (tool) => tool.name === "codara_request_next_iteration",
    );
    assert.ok(nextIteration, "worker roster must expose codara_request_next_iteration");
    assert.ok(
      !("nextEngine" in nextIteration.inputSchema.properties),
      "codara_request_next_iteration must not expose nextEngine",
    );
    assert.ok(
      nextIteration.inputSchema.properties.nextModel,
      "codara_request_next_iteration must keep nextModel steering",
    );

    // Every roster stays inside its tools/list budget, every tool carries MCP
    // annotations, and no schema lets the model pick the chat.
    const rosters = { studio, run: runStudio, worker, execute, automation };
    for (const [label, roster] of Object.entries(rosters)) {
      assert.ok(
        roster.listChars <= LIST_BUDGET[label],
        `${label} tools/list is ${roster.listChars} chars, over its ${LIST_BUDGET[label]} budget`,
      );
      for (const tool of roster.definitions) {
        assert.ok(tool.annotations && typeof tool.annotations.title === "string", `${tool.name} has an annotation title`);
        assert.strictEqual(typeof tool.annotations.openWorldHint, "boolean", `${tool.name} declares openWorldHint`);
        assert.ok(
          tool.annotations.readOnlyHint === true || typeof tool.annotations.destructiveHint === "boolean",
          `${tool.name} is either read-only or declares destructiveHint`,
        );
        assert.ok(!("runId" in (tool.inputSchema.properties || {})), `${tool.name} must not expose runId`);
      }
    }
    // Claude Code shows a model only the first 4,096 characters of a server's
    // instructions (2,048 before v2.1.296) and silently drops the rest, so
    // every roster's text stays under 4,000 and what makes an agent show or
    // tell the user something comes first, inside the older 2,048.
    const INSTRUCTIONS_LIMIT = 4_000;
    for (const [label, roster] of Object.entries({ ...rosters, directMemory, untrustedDirect, legacyClient })) {
      const text = roster.init.instructions;
      assert.ok(
        text.length <= INSTRUCTIONS_LIMIT,
        `${label} instructions are ${text.length} chars, over ${INSTRUCTIONS_LIMIT}: Claude Code would cut the end off`,
      );
    }
    const paragraphs = studio.init.instructions.split("\n\n");
    const userFacing = /codara_open_file|codara_share_offer|codara_notify_user|codara_workspace_status/;
    const firstOther = paragraphs.findIndex((paragraph, index) => index > 0 && !userFacing.test(paragraph));
    assert.deepStrictEqual(
      paragraphs.map((paragraph, index) => (userFacing.test(paragraph) ? index : null)).filter((index) => index !== null),
      [1, 2, 3, 4],
      "the open-file, share, notify and rail paragraphs follow the opening line",
    );
    assert.ok(firstOther > 4, "no tool paragraph comes before the user-facing ones");
    assert.ok(
      paragraphs.slice(0, 5).join("\n\n").length <= 2_048,
      "the user-facing paragraphs fit inside the 2,048 characters older Claude Code keeps",
    );
    const byName = (roster, name) => roster.definitions.find((tool) => tool.name === name);
    const delegate = byName(studio, "codara_session_start");
    assert.match(studio.init.instructions.slice(0, 2048), /Prefer native subagents.*explicitly requests another harness, use codara_session_start.*userRequestedHarness=true.*instead of a shell command.*Omit workspace/);
    assert.match(byName(studio, "codara_session_wait").description, /answer before codara_session_close/);
    for (const name of ["codara_session_status", "codara_session_wait"]) {
      assert.equal(byName(studio, name).inputSchema.properties.verbose.type, "boolean");
    }
    for (const { id } of Object.values(require("../cli/harness/models.json").models).flat()) {
      assert.ok(delegate.inputSchema.properties.model.description.includes(id));
    }
    assert.equal(byName(studio, "codara_session_run").inputSchema.properties.autoClose.default, true);
    assert.equal(delegate.inputSchema.properties.userRequestedHarness.type, "boolean");
    assert.match(delegate.inputSchema.properties.launchReason.description, /tab-ok/);
    assert.match(delegate.inputSchema.properties.brief.description, /Lead with the task/);
    assert.match(delegate.description, /parent’s subagent list/);
    assert.match(delegate.inputSchema.properties.workspace.description, /inherit the current agent’s folder/);
    assert.deepEqual(delegate.inputSchema.properties.runtime.enum,
      ["claude", "codex", "grok", "pi", "omp", "antigravity"]);
    assert.strictEqual(byName(studio, "codara_terminal_read").annotations.readOnlyHint, true);
    assert.equal(byName(studio, "codara_session_inbox").annotations.destructiveHint, false);
    const inboxArgs = byName(studio, "codara_session_inbox").inputSchema.properties;
    assert.deepEqual(Object.keys(inboxArgs), ["target", "text", "peek", "wake"]);
    assert.equal(inboxArgs.wake.type, "boolean");
    assert.equal(inboxArgs.wake.default, true);
    assert.strictEqual(byName(studio, "codara_terminal_close").annotations.destructiveHint, true);
    assert.strictEqual(byName(studio, "codara_preview_navigate").annotations.openWorldHint, true);
    assert.strictEqual(byName(studio, "codara_preview_close").annotations.destructiveHint, true);
    assert.strictEqual(byName(studio, "codara_preview_close").annotations.idempotentHint, true);
    assert.match(studio.init.instructions, /codara_preview_close/);
    assert.strictEqual(byName(execute, "codara_delete_automation").annotations.destructiveHint, true);
    assert.strictEqual(byName(studio, "codara_worktree_list").annotations.readOnlyHint, true);
    assert.strictEqual(byName(studio, "codara_worktree_setup").annotations.readOnlyHint, true);
    // It runs the repository's setup command, so no client may auto-approve
    // it as harmless.
    assert.strictEqual(byName(studio, "codara_worktree_create").annotations.destructiveHint, true);
    assert.notStrictEqual(byName(studio, "codara_worktree_create").annotations.readOnlyHint, true);
    assert.strictEqual(byName(studio, "codara_worktree_create").annotations.openWorldHint, true);
    // Another workspace's repository, and a note on a worktree's row.
    assert.equal(byName(studio, "codara_worktree_create").inputSchema.properties.workspace.type, "string");
    assert.equal(byName(studio, "codara_workspace_status").inputSchema.properties.worktree.type, "string");
    assert.strictEqual(byName(studio, "codara_worktree_remove").annotations.destructiveHint, true);
    assert.strictEqual(byName(studio, "codara_worktree_remove").annotations.idempotentHint, true);
    // Its remove action deletes worktrees and, when ticked, remote branches.
    assert.strictEqual(byName(studio, "codara_worktree_cleanup").annotations.destructiveHint, true);
    assert.strictEqual(byName(studio, "codara_worktree_cleanup").annotations.openWorldHint, true);
    assert.match(studio.init.instructions, /codara_worktree_cleanup action mine/);
    const cleanup = byName(studio, "codara_worktree_cleanup").inputSchema.properties;
    assert.ok(cleanup.action.enum.includes("mine"));
    assert.equal(cleanup.dryRun.type, "boolean");
    // A move to verifying runs the repository's check commands and fetches
    // the base branch from origin.
    assert.strictEqual(byName(studio, "codara_task_update").annotations.destructiveHint, true);
    assert.strictEqual(byName(studio, "codara_task_update").annotations.openWorldHint, true);
    assert.strictEqual(byName(studio, "codara_task_list").annotations.readOnlyHint, true);
    for (const name of WORKTREE_TOOLS) {
      const properties = byName(studio, name).inputSchema.properties;
      for (const field of ["repo", "repoCwd", "cwd", "callerRole", "callerClient", "callerPaneId", "force"]) {
        assert.ok(!(field in properties), `${name} must not let the model choose ${field}`);
      }
    }
    // Worktree calls may fetch and wait for the repository lock; the client
    // deadline sits above both.
    const serverSource = fs.readFileSync(SERVER, "utf8");
    const worktreeTimeout = Number(/const WORKTREE_TIMEOUT_MS = ([\d_]+);/.exec(serverSource)[1].replace(/_/g, ""));
    assert.ok(worktreeTimeout >= 120_000, "worktree calls get a long client timeout");
    assert.match(serverSource, /rpc\.startsWith\("worktree\."\)\) return WORKTREE_TIMEOUT_MS/);
    // Waiting for setup gets its own deadline, still under Codex's 660 s tool limit.
    assert.match(serverSource, /rpc === "worktree\.setup"\) return WORKTREE_SETUP_TIMEOUT_MS/);
    // The cleanup tool waits for the user's approval, then removes.
    const cleanupTimeout = /const WORKTREE_CLEANUP_TIMEOUT_MS = (.+);/.exec(serverSource)[1];
    assert.equal(eval(cleanupTimeout.replace(/_/g, "")) < 660_000, true, "under Codex's tool limit");
    assert.match(serverSource, /rpc === "worktree\.cleanup"\) return WORKTREE_CLEANUP_TIMEOUT_MS/);
    // terminal.create with a worktree: the approval card (40 s), the worktree
    // (WORKTREE_TIMEOUT_MS), the terminal (55 s), and on failure the setup
    // stop (10 s) and the rollback's removal (WORKTREE_TIMEOUT_MS), so the
    // agent still gets data.worktree; under Codex's tool limit.
    const terminalWorktree = /const TERMINAL_WORKTREE_TIMEOUT_MS = (.+);/.exec(serverSource);
    assert.ok(terminalWorktree, "terminal.create with a worktree has its own client timeout");
    const terminalWorktreeMs = eval(
      terminalWorktree[1]
        .replace(/PREVIEW_TERMINAL_TIMEOUT_MS/g, "60000")
        .replace(/WORKTREE_TIMEOUT_MS/g, String(worktreeTimeout))
        .replace(/_/g, ""),
    );
    assert.ok(terminalWorktreeMs >= 40_000 + worktreeTimeout + 55_000 + 10_000 + worktreeTimeout, `${terminalWorktreeMs} ms covers a rollback`);
    assert.ok(terminalWorktreeMs < 660_000, "under Codex's tool limit");
    assert.match(serverSource, /rpc === "terminal\.create" && args && args\.worktree\) return TERMINAL_WORKTREE_TIMEOUT_MS/);
    assert.match(serverSource, /const timeoutMs = rpcTimeoutMs\(rpc, args\);/);
    // It marks the returned messages read, so a client must not treat it as a
    // side-effect-free call it may repeat or run in parallel.
    assert.notStrictEqual(byName(execute, "codara_check_messages").annotations.readOnlyHint, true);
    // Tools that run an arbitrary command or script must never tell a client
    // they are safe to auto-approve.
    for (const name of [
      "codara_terminal_run",
      "codara_terminal_create",
      "codara_terminal_write",
      "codara_session_run",
      "codara_session_close",
      "codara_session_interrupt",
      "codara_preview_evaluate",
      "codara_preview_run",
    ]) {
      assert.strictEqual(byName(studio, name).annotations.destructiveHint, true, `${name} is destructive`);
    }
    assert.strictEqual(byName(execute, "codara_spawn_terminals").annotations.destructiveHint, true);
    assert.deepStrictEqual(byName(studio, "codara_terminal_read").inputSchema.properties.mode.enum, ["text", "screen"]);
    assert.match(byName(studio, "codara_terminal_read").inputSchema.properties.lines.description, /default 200/);
    assert.ok(
      byName(studio, "codara_preview_wait_for").inputSchema.properties.timeoutMs.maximum < 60_000,
      "a browser wait must end before the 60 s client timeout",
    );
    // codara_update_automation refers to the create schema instead of repeating it.
    assert.ok(JSON.stringify(byName(execute, "codara_update_automation")).length < 2_500);

    // Protocol errors carry the request id and the JSON-RPC code.
    const session = stdioSession();
    session.send({ id: 7, method: "resources/list", params: {} });
    const unknownMethod = await session.next((msg) => msg.id === 7);
    assert.strictEqual(unknownMethod.error.code, -32601, "unknown method is -32601");
    session.send({ id: "t1", method: "tools/call", params: { name: "codara_nope", arguments: {} } });
    const unknownTool = await session.next((msg) => msg.id === "t1");
    assert.strictEqual(unknownTool.error.code, -32602, "unknown tool is -32602");
    session.close();

    // The JSON schema hides runId, but the bridge must also treat the
    // launch-time env stamp as authoritative. callToolByName is used by Pi and
    // can be invoked directly, so discard a spoofed argument before it reaches
    // the shared local socket.
    const received = [];
    const receivedAuthorization = [];
    let mockResult = { ok: true };
    let mockError = null;
    let mockStatus = 200;
    const heldRequests = [];
    let mockHangs = false;
    let hungUpRequests = 0;
    mockAgentSocket = http.createServer((req, res) => {
      receivedAuthorization.push(req.headers.authorization);
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        const parsed = JSON.parse(body);
        received.push(parsed);
        if (mockHangs) {
          res.on("close", () => { hungUpRequests += 1; });
          return;
        }
        // A long poll the test cancels: never answered, closed by the client.
        if (parsed.method === "orchestrator.wait_for_workers") {
          const held = { closed: false };
          res.on("close", () => { held.closed = true; });
          heldRequests.push(held);
          return;
        }
        res.writeHead(mockStatus, { "Content-Type": "application/json" });
        res.end(JSON.stringify(
          mockStatus !== 200
            ? { error: "unauthorized" }
            : mockError
              ? { jsonrpc: "2.0", id: 1, error: mockError }
              : { jsonrpc: "2.0", id: 1, result: mockResult },
        ));
      });
    });
    let mockConnections = 0;
    mockAgentSocket.on("connection", () => { mockConnections += 1; });
    await new Promise((resolve, reject) => {
      mockAgentSocket.once("error", reject);
      mockAgentSocket.listen(0, "127.0.0.1", resolve);
    });
    const address = mockAgentSocket.address();
    fs.writeFileSync(
      path.join(HOME, "agent-socket.json"),
      JSON.stringify({
        url: `http://127.0.0.1:${address.port}`,
        token: "f".repeat(64),
      }),
    );
    const feedback = roster => roster.definitions.find(tool => tool.name === "codara_feedback_send");
    assert.deepEqual(feedback(studio).inputSchema.required, ["message", "kind"]);
    mockResult = { configured: false, issueCategories: { area: ["chat"], issue: ["flaky"], affected: ["agent"] } };
    const optedIn = await listTools("");
    assert.deepEqual(feedback(optedIn).inputSchema.properties.area.enum, ["chat"]);
    assert.equal(feedback(optedIn).inputSchema.properties.summary.maxLength, 300);
    assert.equal(feedback(studio).inputSchema.properties.summary, undefined);
    assert.match(feedback(optedIn).description, /Automatic problem reports are on/, "a Codara from before the choice sends no mode");
    mockResult.reportMode = "ask";
    const asked = feedback(await listTools(""));
    assert.deepEqual(asked.inputSchema.properties.area.enum, ["chat"]);
    assert.match(asked.description, /shows the user each one and sends it only if they agree/);
    assert.doesNotMatch(asked.description, /Automatic/);
    mockResult = { configured: false };
    assert.equal(feedback(await listTools("")).inputSchema.properties.area, undefined, "Never send offers no problem reports");
    assert.ok(!optedIn.tools.includes("codara_feedback_list"));
    mockResult = { ok: true };
    received.length = 0;
    receivedAuthorization.length = 0;
    process.env.CODARA_HOME_DIR = HOME;
    process.env.SPARK_RUN_ID = "run-trusted";
    delete require.cache[require.resolve(SERVER)];
    const directBridge = require(SERVER);
    process.env.SPARK_AGENT_CAPABILITY = "scoped";
    process.env.SPARK_AGENT_SOCKET = `http://127.0.0.1:${address.port}`;
    process.env.SPARK_AGENT_TOKEN = "a".repeat(64);
    const scopedCall = await directBridge.callToolByName("codara_terminal_read", {
      paneId: "pane-owned",
    });
    assert.notStrictEqual(scopedCall.isError, true);
    // Each call opens its own connection: a kept-alive one can be closed as
    // idle by Codara just as the next call goes out on it (ECONNRESET).
    const connectionsBefore = mockConnections;
    await directBridge.callToolByName("codara_terminal_read", { paneId: "pane-owned" });
    await directBridge.callToolByName("codara_terminal_read", { paneId: "pane-owned" });
    assert.strictEqual(mockConnections - connectionsBefore, 2, "two calls, two connections");
    assert.strictEqual(
      receivedAuthorization.at(-1),
      `Bearer ${"a".repeat(64)}`,
      "a process-scoped token must take precedence over the root handshake",
    );
    delete process.env.SPARK_AGENT_TOKEN;
    const partialScopedCall = await directBridge.callToolByName(
      "codara_terminal_read",
      { paneId: "pane-owned" },
    );
    assert.strictEqual(partialScopedCall.isError, true);
    assert.match(
      partialScopedCall.content[0].text,
      /scoped agent capability is unavailable/i,
      "a partial scoped environment must fail closed instead of reading the root handshake",
    );
    delete process.env.SPARK_AGENT_SOCKET;
    const missingScopedCall = await directBridge.callToolByName(
      "codara_terminal_read",
      { paneId: "pane-owned" },
    );
    assert.strictEqual(missingScopedCall.isError, true);
    assert.match(
      missingScopedCall.content[0].text,
      /scoped agent capability is unavailable/i,
      "a scoped marker with zero credential variables must never fall back to root",
    );

    process.env.SPARK_AGENT_CAPABILITY = "future-capability";
    const unknownCapabilityCall = await directBridge.callToolByName(
      "codara_terminal_read",
      { paneId: "pane-owned" },
    );
    assert.strictEqual(unknownCapabilityCall.isError, true);
    assert.match(
      unknownCapabilityCall.content[0].text,
      /capability marker is unsupported/i,
      "an unknown nonempty capability marker must fail closed",
    );

    // Trusted/global children inherit process-lifetime PTY credentials. The
    // mode-600 handshake is the rotating authority, so it must win without a
    // scoped marker and be re-read after an app restart writes a new token.
    delete process.env.SPARK_AGENT_CAPABILITY;
    process.env.SPARK_AGENT_SOCKET = `http://127.0.0.1:${address.port}`;
    process.env.SPARK_AGENT_TOKEN = "a".repeat(64);
    const trustedCall = await directBridge.callToolByName(
      "codara_terminal_read",
      { paneId: "pane-owned" },
    );
    assert.notStrictEqual(trustedCall.isError, true);
    assert.strictEqual(
      receivedAuthorization.at(-1),
      `Bearer ${"f".repeat(64)}`,
      "an unmarked trusted caller must prefer the current handshake over inherited credentials",
    );
    fs.writeFileSync(
      path.join(HOME, "agent-socket.json"),
      JSON.stringify({
        url: `http://127.0.0.1:${address.port}`,
        token: "b".repeat(64),
      }),
    );
    const rotatedTrustedCall = await directBridge.callToolByName(
      "codara_terminal_read",
      { paneId: "pane-owned" },
    );
    assert.notStrictEqual(rotatedTrustedCall.isError, true);
    assert.strictEqual(
      receivedAuthorization.at(-1),
      `Bearer ${"b".repeat(64)}`,
      "an unmarked trusted caller must adopt a rewritten handshake on its next call",
    );

    // An interrupted Cora turn aborts its waits: the call returns at once and
    // hangs up, so the main process stops polling for a caller that is gone.
    mockHangs = true;
    const waitAbort = new AbortController();
    const receivedBeforeAbort = received.length;
    const abortedWait = directBridge.callToolByName(
      "codara_terminal_read",
      { paneId: "pane-owned" },
      waitAbort.signal,
    );
    for (let tries = 0; received.length === receivedBeforeAbort && tries < 200; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    waitAbort.abort();
    const abortedWaitResult = await abortedWait;
    assert.strictEqual(abortedWaitResult.isError, true, "an aborted wait reports a failed call");
    assert.match(abortedWaitResult.content[0].text, /Cancelled/);
    for (let tries = 0; hungUpRequests === 0 && tries < 200; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.strictEqual(hungUpRequests, 1, "an aborted wait hangs up its socket request");
    mockHangs = false;

    // Panes no longer carry the root token, so the handshake file is a
    // trusted caller's only source. While Codara starts, the file lands just
    // after the socket listens: a call in that moment waits for it, and an
    // inherited env token is never used, even when the file never appears.
    const handshakePath = path.join(HOME, "agent-socket.json");
    const handshakeBody = JSON.stringify({
      url: `http://127.0.0.1:${address.port}`,
      token: "d".repeat(64),
    });
    fs.rmSync(handshakePath, { force: true });
    const callsBeforeWait = receivedAuthorization.length;
    const landing = setTimeout(() => fs.writeFileSync(handshakePath, handshakeBody), 400);
    const waitedCall = await directBridge.callToolByName(
      "codara_terminal_read",
      { paneId: "pane-owned" },
    );
    clearTimeout(landing);
    assert.notStrictEqual(waitedCall.isError, true, "a call in the startup window waits for the handshake");
    assert.deepStrictEqual(
      receivedAuthorization.slice(callsBeforeWait),
      [`Bearer ${"d".repeat(64)}`],
      "the waiting call must use the handshake token, never the inherited one",
    );
    fs.rmSync(handshakePath, { force: true });
    const callsBeforeOffline = receivedAuthorization.length;
    const offlineStartedAt = Date.now();
    const offlineCall = await directBridge.callToolByName(
      "codara_terminal_read",
      { paneId: "pane-owned" },
    );
    assert.strictEqual(offlineCall.isError, true);
    assert.match(offlineCall.content[0].text, /appears to be offline/i);
    assert.ok(Date.now() - offlineStartedAt < 10_000, "the wait for a missing handshake is bounded");
    assert.strictEqual(
      receivedAuthorization.length,
      callsBeforeOffline,
      "a trusted caller must not fall back to an inherited root token",
    );
    fs.writeFileSync(handshakePath, handshakeBody);
    delete process.env.SPARK_AGENT_SOCKET;
    delete process.env.SPARK_AGENT_TOKEN;

    process.env.CODARA_PI_DIRECT_TASK = "1";
    delete require.cache[require.resolve(SERVER)];
    const directMemoryBridge = require(SERVER);
    // A runId the model supplies is refused before anything reaches the
    // socket: the launch-time stamp is the only route to a chat.
    const callsBeforeSpoof = received.length;
    for (const [tool, args] of [
      ["codara_preview_snapshot", { runId: "run-spoofed" }],
      ["codara_remember", { scope: "workspace", action: "add", bullets: ["x"], runId: "run-spoofed" }],
      ["codara_terminal_close", { paneId: "pane-owned", runId: "run-spoofed" }],
      ["codara_terminal_write", { paneId: "pane-owned", text: "pwd", runId: "run-spoofed" }],
      ["codara_whiteboard_get", { runId: "run-spoofed" }],
    ]) {
      const refused = await directMemoryBridge.callToolByName(tool, args);
      assert.strictEqual(refused.isError, true, `${tool} refuses a foreign runId`);
      assert.match(refused.content[0].text, /does not accept runId/);
    }
    const spoofedBatch = await directMemoryBridge.callToolByName("codara_preview_run", {
      steps: [{ action: "navigate", url: "https://example.test", runId: "run-spoofed" }],
    });
    assert.strictEqual(spoofedBatch.isError, true);
    assert.strictEqual(received.length, callsBeforeSpoof, "a refused runId never reaches the socket");
    // Repeating the session's own run id is harmless.
    await directMemoryBridge.callToolByName("codara_preview_snapshot", { runId: "run-trusted", workspaceId: "unrelated" });
    assert.equal(received.at(-1).params.runId, "run-trusted", "browser observations use the calling run");
    assert.equal(received.at(-1).params.workspaceId, undefined, "browser workspace is resolved from the run");
    assert.equal(received.at(-1).params.callerPid, undefined, "a run's browser is scoped by the run, not a pane");
    await directMemoryBridge.callToolByName("codara_preview_run", { steps: [
      { action: "navigate", url: "https://example.test", workspaceId: "unrelated" },
    ] });
    assert.equal(received.at(-1).params.runId, "run-trusted", "batched browser actions use the same owner");
    assert.equal(received.at(-1).params.workspaceId, undefined);
    await directMemoryBridge.callToolByName("codara_remember", { scope: "workspace", action: "add", bullets: ["Verified build fact"] });
    assert.strictEqual(received.at(-1).method, "orchestrator.remember");
    assert.strictEqual(received.at(-1).params.runId, "run-trusted", "direct memory stays in the calling workspace/profile");
    delete process.env.CODARA_PI_DIRECT_TASK;

    await directBridge.callToolByName("codara_terminal_close", { paneId: "pane-owned" });
    assert.strictEqual(received.at(-1).method, "terminal.close");
    assert.strictEqual(
      received.at(-1).params.runId,
      "run-trusted",
      "terminal.close must use the trusted launch-time run identity",
    );
    await directBridge.callToolByName("codara_terminal_create", {
      cwd: HOME,
      retention: "service",
    });
    assert.strictEqual(
      received.at(-1).params.runId,
      "run-trusted",
      "terminal.create must record the same trusted run identity used by close",
    );
    assert.strictEqual(
      received.at(-1).params.retention,
      "service",
      "terminal.create must forward the schema-validated retention policy",
    );
    // Placement follows the process the agent runs in, never tool JSON.
    const previousPaneId = process.env.SPARK_AGENT_PANE_ID;
    process.env.SPARK_AGENT_PANE_ID = "pane-caller";
    await directBridge.callToolByName("codara_terminal_create", {
      cwd: HOME,
      callerPaneId: "pane-spoofed",
      callerPid: 1,
    });
    assert.strictEqual(received.at(-1).params.callerPaneId, "pane-caller");
    assert.strictEqual(received.at(-1).params.callerPid, process.pid);
    delete process.env.SPARK_AGENT_PANE_ID;
    const previousLegacyPaneId = process.env.SPARK_PANE_ID;
    delete process.env.SPARK_PANE_ID;
    await directBridge.callToolByName("codara_terminal_create", { cwd: HOME, callerPaneId: "pane-spoofed" });
    assert.strictEqual(
      received.at(-1).params.callerPaneId,
      undefined,
      "a CLI that cleared the environment sends only its pid",
    );
    assert.strictEqual(received.at(-1).params.callerPid, process.pid);
    await directBridge.callToolByName("codara_terminal_write", {
      paneId: "pane-owned",
      text: "npm test",
    });
    assert.strictEqual(received.at(-1).method, "terminal.write");
    assert.strictEqual(
      received.at(-1).params.runId,
      "run-trusted",
      "terminal.write must use the trusted launch-time run identity",
    );
    await directBridge.callToolByName("codara_terminal_run", { command: "npm test", timeoutMs: 5_000 });
    assert.strictEqual(received.at(-1).method, "terminal.run");
    assert.strictEqual(received.at(-1).params.runId, "run-trusted");
    assert.strictEqual(received.at(-1).params.callerPid, process.pid, "a new run terminal opens beside the caller");
    delete process.env.SPARK_RUN_ID;
    await directBridge.callToolByName("codara_terminal_close", { paneId: "pane-null-scoped" });
    assert.strictEqual(
      Object.prototype.hasOwnProperty.call(received.at(-1).params, "runId"),
      false,
      "a null-scoped terminal caller carries no run id",
    );
    const nullScopedSpoof = await directBridge.callToolByName("codara_terminal_write", {
      paneId: "pane-null-scoped",
      text: "pwd",
      runId: "run-spoofed",
    });
    assert.strictEqual(nullScopedSpoof.isError, true, "a null-scoped caller cannot name a run");
    assert.match(nullScopedSpoof.content[0].text, /not part of a Cora chat/);
    // Outside a chat the browser, the terminal list and notifications follow
    // the pane the agent runs in, never the workspace on screen.
    process.env.SPARK_AGENT_PANE_ID = "pane-caller";
    for (const [tool, rpc, args] of [
      ["codara_preview_snapshot", "preview.snapshot", {}],
      ["codara_preview_click", "preview.click", { selector: "#target" }],
      ["codara_preview_click", "preview.mouse", { selector: "#target", trusted: true }],
      ["codara_preview_click", "preview.mouse", { x: 20, y: 30, mouseAction: "rightclick" }],
      ["codara_preview_mouse", "preview.mouse", { x: 0, y: 0 }],
      ["codara_preview_press_key", "preview.press_key", { selector: "#target", key: "Enter" }],
      ["codara_preview_click", "preview.click", { selector: "#target", trusted: false, modifiers: [] }],
      ["codara_preview_press_key", "preview.press_key", { selector: "#target", key: "Enter", modifiers: [] }],
      ["codara_preview_press_key", "preview.press_key", { selector: "#target", key: "Enter", text: "" }],
      ["codara_preview_press_key", "preview.key", { key: "Mod+K" }],
      ["codara_preview_press_key", "preview.key", { key: "Mod+K", selector: "" }],
      ["codara_preview_key", "preview.key", { key: "Escape" }],
      ["codara_terminal_list", "terminal.list", {}],
    ]) {
      await directBridge.callToolByName(tool, args);
      assert.strictEqual(received.at(-1).method, rpc);
      assert.strictEqual(received.at(-1).params.callerPaneId, "pane-caller", `${tool} names the caller's pane`);
      assert.strictEqual(received.at(-1).params.callerPid, process.pid);
    }
    for (const [extra, rpc] of [[{}, "preview.click"], [{ trusted: true }, "preview.mouse"]]) {
      const click = { selector: "#save", x: 0, y: 0, ...extra };
      await directBridge.callToolByName("codara_preview_click", click);
      const single = received.at(-1);
      await directBridge.callToolByName("codara_preview_run", { steps: [{ action: "click", ...click }] });
      for (const { method, params } of [single, received.at(-1)]) {
        assert.equal(method, rpc);
        assert.equal(params.selector, "#save");
        assert.ok(!("x" in params) && !("y" in params), "stray coordinates never replace the selector");
      }
    }
    const unsafeShortcut = await directBridge.callToolByName("codara_preview_press_key", { key: "Mod+K", selector: "#other" });
    assert.equal(unsafeShortcut.isError, true);
    await directBridge.callToolByName("codara_preview_run", { steps: [
      { action: "click", mouseAction: "dblclick", selector: "#link" },
      { action: "press_key", key: "Control+K" },
      { action: "key", key: "Enter" },
    ] });
    assert.deepEqual(received.slice(-3).map(item => item.method), ["preview.mouse", "preview.key", "preview.key"]);
    assert.equal(received.at(-3).params.action, "dblclick");
    const noChat = await directBridge.callToolByName("codara_whiteboard_get", {});
    assert.strictEqual(noChat.isError, true);
    assert.match(noChat.content[0].text, /only works inside a Cora chat/);
    delete require.cache[require.resolve(SERVER)];
    const terminalAgentBridge = require(SERVER);
    assert.ok(!terminalAgentBridge.listTools().some((tool) => tool.name === "codara_workspace"));
    await assert.rejects(terminalAgentBridge.callToolByName("codara_workspace", { action: "list" }), /unknown tool/);
    // Codex can clear the pane environment. Studio can still locate the
    // calling process by PID. User-supplied caller fields cannot select it.
    for (const pane of hasWorkspaceTool ? ["pane-caller", ""] : []) {
      const session = stdioSession({ SPARK_AGENT_PANE_ID: pane, SPARK_PANE_ID: "" });
      try {
        session.send({ id: 1, method: "tools/call", params: { name: "codara_workspace", arguments: {
          action: "update", id: "ws-2", groupId: "", beforeId: "", callerPaneId: "other", callerPid: 1, workspaceId: "other",
        } } });
        const reply = await session.next((msg) => msg.id === 1);
        assert.ok(reply.result && !reply.result.isError);
        const call = received.at(-1);
        assert.equal(call.method, "workspace.action");
        assert.deepEqual(call.params, {
          action: "update", id: "ws-2", groupId: "", beforeId: "", callerPid: session.pid,
          ...(pane ? { callerPaneId: pane } : {}), callerClient: "agent",
        });
      } finally {
        session.close();
      }
    }
    fs.writeFileSync(path.join(HOME, "projects.json"), JSON.stringify({ version: 1, projects: [] }));
    if (["linux", "darwin"].includes(process.platform)) {
      assert.ok(terminalAgentBridge.listTools().some((tool) => tool.name === projectTool));
      assert.equal((await terminalAgentBridge.callToolByName(projectTool, { workspaceId: "another" })).isError, true);
      await terminalAgentBridge.callToolByName(projectTool, {});
      assert.equal(received.at(-1).method, "project.context");
      assert.equal(received.at(-1).params.callerPid, process.pid);
      assert.equal(received.at(-1).params.callerPaneId, "pane-caller");
    }
    fs.unlinkSync(path.join(HOME, "projects.json"));
    assert.ok(!terminalAgentBridge.listTools().some((tool) => tool.name === projectTool));
    await assert.rejects(terminalAgentBridge.callToolByName(projectTool, {}), /unknown tool/);
    assert.ok(
      terminalAgentBridge.listTools().some((tool) => tool.name === "codara_notify_user"),
      "a terminal agent can notify the user",
    );
    await terminalAgentBridge.callToolByName("codara_notify_user", { kind: "done", message: "Tests pass." });
    assert.strictEqual(received.at(-1).method, "agent.notify");
    assert.strictEqual(received.at(-1).params.callerPaneId, "pane-caller");
    assert.strictEqual(received.at(-1).params.kind, "done");
    for (const [tool, rpc] of [["codara_html_preview", "html.preview"], ["codara_html_render", "html.render"]]) {
      await terminalAgentBridge.callToolByName(tool, { title: "Plan", html: "<p>x</p>", callerPid: 1, callerPaneId: "other", workspaceId: "elsewhere" });
      const { method, params } = received.at(-1);
      assert.deepEqual([method, params.callerPaneId, params.callerPid, params.workspaceId], [rpc, "pane-caller", process.pid, undefined]);
    }
    await terminalAgentBridge.callToolByName("codara_present", {
      title: "Time", columns: ["Build"], rows: [{ label: "Local", values: [5] }],
      callerPid: 1, callerPaneId: "other", workspaceId: "elsewhere",
    });
    assert.equal(received.at(-1).method, "agent.present");
    // The schema names exactly the cards the socket parses.
    const present = terminalAgentBridge.listTools().find((tool) => tool.name === "codara_present");
    const cardSource = fs.readFileSync(path.join(__dirname, "..", "src", "shared", "chat-cards.ts"), "utf8");
    assert.deepEqual(present.inputSchema.properties.type.enum,
      eval(cardSource.match(/CARD_TYPES = (\[[\s\S]*?\])/)[1]));
    assert.deepEqual(present.inputSchema.required, ["title"]);
    assert.ok(JSON.stringify(present).length < 1_900, "codara_present stays small");
    assert.equal(received.at(-1).params.callerPaneId, "pane-caller");
    assert.equal(received.at(-1).params.callerPid, process.pid);
    assert.ok(!("workspaceId" in received.at(-1).params));
    await terminalAgentBridge.callToolByName("codara_catch_up_pin", {
      kind: "next", text: "Check the output.", callerPid: 1, callerPaneId: "pane-spoofed", workspaceId: "ws-other",
    });
    assert.strictEqual(received.at(-1).method, "catchUp.pin");
    assert.strictEqual(received.at(-1).params.callerPaneId, "pane-caller");
    assert.strictEqual(received.at(-1).params.callerPid, process.pid);
    assert.ok(!("workspaceId" in received.at(-1).params));
    // The workspace status follows the caller's pane as well: a workspace or
    // client the call names is never the one used.
    await terminalAgentBridge.callToolByName("codara_workspace_status", {
      status: "in_review",
      note: "PR open",
      workspaceId: "ws-other",
      callerClient: "spoofed",
      callerPaneId: "pane-spoofed",
    });
    assert.strictEqual(received.at(-1).method, "workspace.status");
    assert.strictEqual(received.at(-1).params.callerPaneId, "pane-caller");
    assert.strictEqual(received.at(-1).params.callerPid, process.pid);
    assert.strictEqual(received.at(-1).params.callerClient, "cora");
    assert.strictEqual(received.at(-1).params.status, "in_review");
    assert.ok(!("workspaceId" in received.at(-1).params), "the tool never names a workspace");
    assert.ok(!("runId" in received.at(-1).params), "a terminal agent's status call names no run");
    // A share offer carries the caller's pane, and a relative path is the
    // agent's, resolved against its own working directory.
    await terminalAgentBridge.callToolByName("codara_share_offer", { path: "report.md" });
    assert.strictEqual(received.at(-1).method, "share.offer");
    assert.strictEqual(received.at(-1).params.path, path.resolve(process.cwd(), "report.md"));
    assert.strictEqual(received.at(-1).params.callerPaneId, "pane-caller");
    await terminalAgentBridge.callToolByName("codara_share_offer", { path: "/abs/page.html" });
    assert.strictEqual(received.at(-1).params.path, "/abs/page.html");
    // codara_open_file is located the same way; its path is the agent's too,
    // and ~/ is the agent's home.
    await terminalAgentBridge.callToolByName("codara_open_file", { path: "notes/todo.md", line: 3 });
    assert.strictEqual(received.at(-1).method, "file.open");
    assert.strictEqual(received.at(-1).params.path, path.resolve(process.cwd(), "notes/todo.md"));
    assert.strictEqual(received.at(-1).params.line, 3);
    assert.strictEqual(received.at(-1).params.callerPaneId, "pane-caller");
    assert.ok(!("workspaceId" in received.at(-1).params), "the tool never names a workspace");
    await terminalAgentBridge.callToolByName("codara_open_file", { path: "report.html", view: "preview" });
    assert.strictEqual(received.at(-1).method, "file.open");
    assert.strictEqual(received.at(-1).params.view, "preview");
    await terminalAgentBridge.callToolByName("codara_open_file", { path: "~/Codara SL/.env" });
    assert.strictEqual(received.at(-1).params.path, path.join(os.homedir(), "Codara SL/.env"));
    for (const action of ["run", "close", "interrupt"]) {
      await terminalAgentBridge.callToolByName("codara_session_" + action, {
        callerPaneId: "spoofed", callerPid: 1, callerRole: "manager", callerClient: "spoofed",
      });
      const { method, params } = received.at(-1);
      assert.equal(method, "session." + action);
      assert.equal(params.callerPaneId, "pane-caller");
      assert.equal(params.callerPid, process.pid);
      if (action === "run") assert.equal(params.callerRole, "studio");
    }
    // Worktree calls carry who is asking from the launch environment only:
    // spoofed caller fields are replaced, and a refusal reaches the model as
    // an error result that keeps its code, blockers and hint.
    await terminalAgentBridge.callToolByName("codara_worktree_list", {
      callerRole: "manager",
      callerClient: "spoofed",
      callerPaneId: "pane-spoofed",
      callerPid: 1,
    });
    assert.strictEqual(received.at(-1).method, "worktree.list");
    assert.strictEqual(received.at(-1).params.callerRole, "studio");
    assert.strictEqual(received.at(-1).params.callerClient, "cora");
    assert.strictEqual(received.at(-1).params.callerPaneId, "pane-caller");
    assert.strictEqual(received.at(-1).params.callerPid, process.pid);
    assert.ok(!("runId" in received.at(-1).params), "a terminal agent's worktree call names no run");
    mockResult = {
      ok: false,
      code: "WORKTREE_NOT_MERGED",
      error: "'agent/x' has 2 commits not in origin/main",
      hint: "push and merge it (PR), or ask the user to delete it from the workspace rail",
      blockers: ["WORKTREE_NOT_MERGED"],
    };
    const refusedRemoval = await terminalAgentBridge.callToolByName("codara_worktree_remove", { workspaceId: "ws-1" });
    assert.strictEqual(received.at(-1).method, "worktree.remove");
    assert.strictEqual(refusedRemoval.isError, true, "a worktree refusal is a tool error");
    assert.deepStrictEqual(JSON.parse(refusedRemoval.content[0].text), mockResult, "the refusal keeps every field");
    mockResult = { ok: true };
    const worktreeRunSpoof = await terminalAgentBridge.callToolByName("codara_worktree_create", { runId: "run-spoofed" });
    assert.strictEqual(worktreeRunSpoof.isError, true, "a worktree call cannot name a run");
    // The retired codara_preview_url stays callable for agents that know it.
    await terminalAgentBridge.callToolByName("codara_preview_url", {});
    assert.strictEqual(received.at(-1).method, "preview.url");
    delete process.env.SPARK_AGENT_PANE_ID;
    if (previousPaneId !== undefined) process.env.SPARK_AGENT_PANE_ID = previousPaneId;
    if (previousLegacyPaneId !== undefined) process.env.SPARK_PANE_ID = previousLegacyPaneId;
    // Implicit preview tab picking in the renderer is scoped to the calling
    // run, so EVERY preview op must carry the run stamp — not just navigate.
    process.env.SPARK_RUN_ID = "run-trusted";
    for (const [tool, rpc] of [
      ["codara_preview_navigate", "preview.navigate"],
      ["codara_preview_snapshot", "preview.snapshot"],
      ["codara_preview_resize", "preview.resize"],
      ["codara_preview_scroll", "preview.scroll"],
    ]) {
      await directBridge.callToolByName(tool, {
        url: "http://127.0.0.1:4173/",
        width: 800,
        height: 600,
      });
      assert.strictEqual(received.at(-1).method, rpc);
      assert.strictEqual(
        received.at(-1).params.runId,
        "run-trusted",
        `${tool} must stamp the calling run id so tab picking stays run-scoped`,
      );
    }
    delete process.env.SPARK_RUN_ID;
    // An agent with no run is scoped by the pane it runs in, so its browser
    // calls name that pane (from the environment, never tool JSON) and its pid.
    const previousPreviewPaneId = process.env.SPARK_AGENT_PANE_ID;
    process.env.SPARK_AGENT_PANE_ID = "pane-browser-caller";
    for (const [tool, rpc] of [
      ["codara_preview_navigate", "preview.navigate"],
      ["codara_preview_snapshot", "preview.snapshot"],
      ["codara_preview_scroll", "preview.scroll"],
    ]) {
      await directBridge.callToolByName(tool, {
        url: "http://127.0.0.1:4173/",
        callerPaneId: "pane-spoofed",
        callerPid: 1,
        workspaceId: "ws-spoofed",
      });
      assert.strictEqual(received.at(-1).method, rpc);
      assert.strictEqual(received.at(-1).params.callerPaneId, "pane-browser-caller", `${tool} names the agent's pane`);
      assert.strictEqual(received.at(-1).params.callerPid, process.pid);
      assert.strictEqual(received.at(-1).params.workspaceId, undefined);
      assert.strictEqual(Object.prototype.hasOwnProperty.call(received.at(-1).params, "runId"), false);
    }
    if (previousPreviewPaneId !== undefined) process.env.SPARK_AGENT_PANE_ID = previousPreviewPaneId;
    else delete process.env.SPARK_AGENT_PANE_ID;

    const batch = await directBridge.callToolByName("codara_preview_run", {
      steps: [{ action: "navigate", url: "http://127.0.0.1:4173/" }],
    });
    assert.strictEqual(batch.isError, false, "the preview batch run-id helper must remain wired");
    assert.strictEqual(received.at(-1).method, "preview.navigate");

    const geometry = { url: "http://127.0.0.1:4173/", path: "/codara/workspace-data/ws/browser/screenshots/shot.png", viewport: { width: 600, height: 400 }, imageSize: { width: 1200, height: 800 }, scale: { x: 2, y: 2 } };
    mockResult = { ...geometry, dataUrl: "data:image/png;base64,cGl4ZWxz" };
    const screenshot = await directBridge.callToolByName("codara_preview_screenshot", {});
    assert.strictEqual(screenshot.content[0].type, "image");
    assert.deepStrictEqual(JSON.parse(screenshot.content[1].text), geometry);
    const screenshotBatch = await directBridge.callToolByName("codara_preview_run", { steps: [{ action: "screenshot" }] });
    assert.strictEqual(screenshotBatch.content[0].type, "image");
    assert.deepStrictEqual(JSON.parse(screenshotBatch.content[1].text).steps[0].result, { ...geometry, captured: true });
    // A browser tool's image result keeps every field but the image, so a
    // tool module can add one (a diff's regions) without editing this server.
    mockResult = { ...geometry, dataUrl: "data:image/jpeg;base64,cGl4ZWxz", region: { x: 0, y: 0, width: 600, height: 400 }, changed: [{ x: 1, y: 2 }] };
    const extended = await directBridge.callToolByName("codara_preview_screenshot", {});
    assert.strictEqual(extended.content[0].mimeType, "image/jpeg");
    assert.deepStrictEqual(JSON.parse(extended.content[1].text), { ...geometry, region: mockResult.region, changed: mockResult.changed });
    const imageStep = await directBridge.callToolByName("codara_preview_run", { steps: [{ action: "snapshot" }] });
    assert.strictEqual(imageStep.content[0].type, "image", "any step's image goes out as image content, never as text");
    assert.doesNotMatch(imageStep.content[1].text, /cGl4ZWxz/);

    mockResult = { dataUrl: "data:image/png;base64,cGl4ZWxz", revision: 4, imageSize: { width: 900, height: 600 }, nodeIds: ["entry"], issues: [{ code: "missing-source" }], detailNeeded: false };
    process.env.SPARK_RUN_ID = "run-map";
    const whiteboardImage = await directBridge.callToolByName("codara_whiteboard_inspect", { baseRevision: 4 });
    delete process.env.SPARK_RUN_ID;
    assert.strictEqual(received.at(-1).method, "orchestrator.whiteboard_inspect");
    assert.strictEqual(received.at(-1).params.runId, "run-map");
    assert.strictEqual(whiteboardImage.content[0].type, "image");
    assert.strictEqual(JSON.parse(whiteboardImage.content[1].text).revision, 4);
    assert.deepStrictEqual(JSON.parse(whiteboardImage.content[1].text).issues, [{ code: "missing-source" }]);
    mockResult = { dataUrl: "data:image/png;base64,cGl4ZWxz", revision: 5, layout: { nodes: ["large"] } };
    process.env.SPARK_RUN_ID = "run-map";
    const listedOnly = await directBridge.callToolByName("codara_whiteboard_inspect", { baseRevision: 5 });
    delete process.env.SPARK_RUN_ID;
    assert.deepStrictEqual(JSON.parse(listedOnly.content[1].text), { url: null, revision: 5 }, "other image results keep only the listed fields");

    mockResult = { ok: false, error: "selector did not become visible" };
    const failedSingle = await directBridge.callToolByName("codara_preview_wait_for", { selector: "#missing" });
    assert.strictEqual(failedSingle.isError, true, "DOM failures must become tool errors");
    const beforeBatch = received.length;
    const failedBatch = await directBridge.callToolByName("codara_preview_run", {
      steps: [{ action: "wait_for", selector: "#missing" }, { action: "click", selector: "#submit" }],
    });
    assert.strictEqual(failedBatch.isError, true);
    assert.strictEqual(received.length - beforeBatch, 1, "a failed wait must prevent the following mutation");
    assert.match(failedBatch.content[0].text, /selector did not become visible/);
    const continuedBatch = await directBridge.callToolByName("codara_preview_run", {
      continueOnError: true,
      steps: [{ action: "wait_for", selector: "#missing" }, { action: "snapshot" }],
    });
    assert.strictEqual(continuedBatch.isError, true);
    assert.strictEqual(JSON.parse(continuedBatch.content[0].text).ran, 2);
    mockResult = { ok: true };

    // Socket error codes reach the agent with a readable label.
    mockError = { code: -32003, message: "this capability is unavailable to the calling agent process" };
    const forbidden = await directBridge.callToolByName("codara_terminal_read", { paneId: "pane-owned" });
    assert.strictEqual(forbidden.isError, true);
    assert.match(forbidden.content[0].text, /Codara error -32003: not allowed for this agent/);
    mockError = null;

    // Results are compact JSON.
    mockResult = { ok: true, nested: { a: 1 } };
    const compact = await directBridge.callToolByName("codara_terminal_read", { paneId: "pane-owned" });
    assert.strictEqual(compact.content[0].text, JSON.stringify(mockResult), "results are not pretty-printed");
    mockResult = { ok: true };

    // An oversized payload is refused with a reason before it is sent; the
    // board and whiteboard writes get the larger cap the socket allows them.
    const beforeOversize = received.length;
    const oversized = await directBridge.callToolByName("codara_preview_evaluate", { code: "x".repeat(70 * 1024) });
    assert.strictEqual(oversized.isError, true);
    assert.match(oversized.content[0].text, /Request too large: \d+ KB is over the 64 KB limit/);
    assert.strictEqual(received.length, beforeOversize, "an oversized request never reaches the socket");
    process.env.SPARK_RUN_ID = "run-trusted";
    const bigBoard = await directBridge.callToolByName("codara_board_update", {
      baseRevision: 1,
      cards: Array.from({ length: 200 }, (_, index) => ({
        id: `card-${index}`, title: "Card", status: "idea", order: index, description: "d".repeat(400),
      })),
    });
    delete process.env.SPARK_RUN_ID;
    assert.notStrictEqual(bigBoard.isError, true, "a board write over 64 KB is still delivered");
    assert.strictEqual(received.at(-1).method, "orchestrator.board_update");

    // A stale token reads as Codara having restarted, not as a raw 401.
    mockStatus = 401;
    const staleToken = await directBridge.callToolByName("codara_terminal_read", { paneId: "pane-owned" });
    mockStatus = 200;
    assert.strictEqual(staleToken.isError, true);
    assert.match(staleToken.content[0].text, /rejected this session's credentials/);

    // A crashed app leaves its handshake behind: a dead pid or a refused
    // connection is reported as offline, and once Codara is known to be
    // closed, calls stop waiting for it to start.
    const liveHandshake = fs.readFileSync(handshakePath, "utf8");
    const deadPid = await new Promise((resolve) => {
      const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
      child.on("exit", () => resolve(child.pid));
    });
    fs.writeFileSync(handshakePath, JSON.stringify({ ...JSON.parse(liveHandshake), pid: deadPid }));
    // The notification bridge is a separate module instance with its own
    // handshake wait, so its call overlaps the one below instead of adding a
    // second three-second wait; both see the same stale handshake.
    const offlineNotifyCall = terminalAgentBridge.callToolByName("codara_notify_user", { kind: "done" });
    const staleStartedAt = Date.now();
    const stalePid = await directBridge.callToolByName("codara_terminal_read", { paneId: "pane-owned" });
    assert.strictEqual(stalePid.isError, true);
    assert.match(stalePid.content[0].text, new RegExp(`appears to be offline.*stale handshake from pid ${deadPid}`));
    assert.ok(Date.now() - staleStartedAt < 10_000);
    const fastStartedAt = Date.now();
    const fastOffline = await directBridge.callToolByName("codara_terminal_read", { paneId: "pane-owned" });
    assert.strictEqual(fastOffline.isError, true);
    assert.ok(Date.now() - fastStartedAt < 1_000, "a repeat call while Codara is closed fails at once");
    // The studio roster also loads in agents started outside Codara; a
    // notification Codara cannot show is not a failure of the agent's task.
    const offlineNotify = await offlineNotifyCall;
    assert.notStrictEqual(offlineNotify.isError, true, "an offline notification is not a tool error");
    assert.deepStrictEqual(JSON.parse(offlineNotify.content[0].text), { published: false, reason: "codara_offline" });
    const offlineStatus = await terminalAgentBridge.callToolByName("codara_workspace_status", { note: "Tests pass" });
    assert.notStrictEqual(offlineStatus.isError, true, "a status Codara cannot show is not a tool error");
    assert.deepStrictEqual(JSON.parse(offlineStatus.content[0].text), { updated: false, reason: "codara_offline" });
    const offlineShare = await terminalAgentBridge.callToolByName("codara_share_offer", { path: "/abs/page.html" });
    assert.notStrictEqual(offlineShare.isError, true, "an offer Codara cannot show is not a tool error");
    assert.strictEqual(JSON.parse(offlineShare.content[0].text).offered, false);
    const offlineOpen = await terminalAgentBridge.callToolByName("codara_open_file", { path: "/abs/.env" });
    assert.notStrictEqual(offlineOpen.isError, true, "a file Codara cannot show is not a tool error");
    assert.deepStrictEqual(JSON.parse(offlineOpen.content[0].text).reason, "codara_offline");
    fs.writeFileSync(handshakePath, JSON.stringify({ url: "http://127.0.0.1:1", token: "f".repeat(64) }));
    const refused = await directBridge.callToolByName("codara_terminal_read", { paneId: "pane-owned" });
    assert.match(refused.content[0].text, /appears to be offline: nothing is listening/);
    fs.writeFileSync(handshakePath, liveHandshake);
    const backOnline = await directBridge.callToolByName("codara_terminal_read", { paneId: "pane-owned" });
    assert.notStrictEqual(backOnline.isError, true, "an app that came back is used at once");

    // Over stdio: a cancelled long poll aborts its HTTP request and gets no
    // reply, and a batch with a progressToken reports each step.
    const executeSession = stdioSession({ SPARK_MCP_MODE: "execute", SPARK_RUN_ID: "run-stdio" });
    executeSession.send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    await executeSession.next((msg) => msg.id === 1);
    const heldBefore = heldRequests.length;
    executeSession.send({
      id: 9,
      method: "tools/call",
      params: { name: "codara_wait_for_workers", arguments: { worker_task_ids: ["task-1"] } },
    });
    for (let attempt = 0; attempt < 100 && heldRequests.length === heldBefore; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.strictEqual(heldRequests.length, heldBefore + 1, "the long poll reached the socket");
    executeSession.send({ method: "notifications/cancelled", params: { requestId: 9, reason: "user pressed Esc" } });
    for (let attempt = 0; attempt < 100 && !heldRequests.at(-1).closed; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.strictEqual(heldRequests.at(-1).closed, true, "cancelling closes the HTTP request behind the wait");
    executeSession.send({
      id: 10,
      method: "tools/call",
      params: {
        name: "codara_preview_run",
        arguments: { steps: [{ action: "snapshot" }, { action: "snapshot" }] },
        _meta: { progressToken: "batch-1" },
      },
    });
    await executeSession.next((msg) => msg.id === 10);
    const progress = executeSession.messages.filter(
      (msg) => msg.method === "notifications/progress" && msg.params.progressToken === "batch-1",
    );
    assert.deepStrictEqual(progress.map((msg) => [msg.params.progress, msg.params.total]), [[1, 2], [2, 2]]);
    assert.ok(!executeSession.messages.some((msg) => msg.id === 9), "a cancelled request is never answered");
    executeSession.close();

    // A Cora manager's worktree call carries its run and role; a stdio
    // client is named by its initialize clientInfo.
    const managerSession = stdioSession({ SPARK_MCP_MODE: "execute", SPARK_RUN_ID: "run-stdio" });
    managerSession.send({
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", clientInfo: { name: "claude-code\u0007", version: "9" } },
    });
    await managerSession.next((msg) => msg.id === 1);
    managerSession.send({ id: 2, method: "tools/call", params: { name: "codara_worktree_list", arguments: {} } });
    await managerSession.next((msg) => msg.id === 2);
    const managerCall = received.at(-1);
    assert.strictEqual(managerCall.method, "worktree.list");
    assert.strictEqual(managerCall.params.runId, "run-stdio");
    assert.strictEqual(managerCall.params.callerRole, "manager");
    assert.strictEqual(managerCall.params.callerClient, "claude-code");
    managerSession.close();

    // The batched step schema is additionalProperties:false, so every field the
    // single-shot tool accepts must also be spelled out on the step items or a
    // legitimate batched step is rejected outright.
    const runTool = studio.definitions.find((tool) => tool.name === "codara_preview_run");
    const stepProps = runTool.inputSchema.properties.steps.items.properties;
    const snapshotProps = studio.definitions.find((tool) => tool.name === "codara_preview_snapshot")
      .inputSchema.properties;
    for (const field of Object.keys(snapshotProps)) {
      assert.deepStrictEqual(
        stepProps[field],
        snapshotProps[field],
        `codara_preview_run step schema must mirror codara_preview_snapshot's ${field}`,
      );
    }

    console.log("PASS: codara-studio MCP roster matrix");
    console.log(`  studio:     ${studio.tools.length} tools`);
    console.log(`  execute:    ${execute.tools.length} tools`);
    console.log(`  automation: ${automation.tools.length} tools`);
    console.log(`  worker:     ${worker.tools.length} tools`);
  } catch (err) {
    console.error("FAIL:", err.message);
    process.exitCode = 1;
  } finally {
    if (previousHome === undefined) delete process.env.CODARA_HOME_DIR;
    else process.env.CODARA_HOME_DIR = previousHome;
    if (previousRunId === undefined) delete process.env.SPARK_RUN_ID;
    else process.env.SPARK_RUN_ID = previousRunId;
    if (previousAgentSocket === undefined) delete process.env.SPARK_AGENT_SOCKET;
    else process.env.SPARK_AGENT_SOCKET = previousAgentSocket;
    if (previousAgentToken === undefined) delete process.env.SPARK_AGENT_TOKEN;
    else process.env.SPARK_AGENT_TOKEN = previousAgentToken;
    if (previousAgentCapability === undefined) delete process.env.SPARK_AGENT_CAPABILITY;
    else process.env.SPARK_AGENT_CAPABILITY = previousAgentCapability;
    if (mockAgentSocket) {
      await new Promise((resolve) => mockAgentSocket.close(resolve));
    }
    try {
      fs.rmSync(HOME, { recursive: true, force: true });
    } catch {
      /* best-effort */
    }
  }
})();
