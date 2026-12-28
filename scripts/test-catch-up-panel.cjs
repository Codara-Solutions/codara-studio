#!/usr/bin/env node
// test-runner: heavy (launches Chromium through Playwright)
"use strict";

// The Catch-up panel in a browser, with the real component and its hooks
// (src/renderer/src/components/catch-up/CatchUpPanel.tsx):
//   - the focused tab alone: its name and state, what it needs, does now, has
//     done and has next, its pull requests and what the user asked, each a
//     short line that goes to its source, the full thread one press away;
//   - an agent can leave one copyable pin. The user replies in the session.
//   - switching tabs or splits follows the session. A file gets an overview.
//   - within one session, the thread stays put while the pointer is in it.
// The app's bridge (window.spark) and the rail's agent lines are fakes the
// test drives. Every text here is invented. Temporary files only.
//
//   node scripts/test-catch-up-panel.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");
const { chromium } = require("@playwright/test");

const ROOT = path.resolve(__dirname, "..");
const MIN = 60_000;

async function launchBrowser() {
  try {
    return await chromium.launch();
  } catch (error) {
    const cache = path.join(os.homedir(), process.platform === "darwin" ? "Library/Caches/ms-playwright" : ".cache/ms-playwright");
    const candidates = [];
    for (const directory of fs.existsSync(cache) ? fs.readdirSync(cache) : []) {
      for (const binary of ["chrome-headless-shell-mac-arm64/chrome-headless-shell", "chrome-headless-shell-mac-x64/chrome-headless-shell", "chrome-headless-shell-linux64/chrome-headless-shell", "chrome-linux/headless_shell"]) {
        const candidate = path.join(cache, directory, binary);
        if (fs.existsSync(candidate)) candidates.push(candidate);
      }
    }
    if (!candidates.length) throw error;
    return chromium.launch({ executablePath: candidates.sort().pop() });
  }
}

// The rail's agent lines come from window.__setLines, and each draw of an
// answer's Markdown (a parse by react-markdown) counts on window.__parses.
const seams = {
  name: "catch-up-seams",
  setup(build) {
    build.onResolve({ filter: /\/CatchUpMarkdown$/ }, () => ({ path: "catch-up-markdown", namespace: "counted" }));
    build.onLoad({ filter: /.*/, namespace: "counted" }, () => ({
      contents: `import { jsx } from "react/jsx-runtime";
        import Real from ${JSON.stringify(path.join(ROOT, "src/renderer/src/components/catch-up/CatchUpMarkdown.tsx"))};
        export default function Counted(props) { window.__parses = (window.__parses ?? 0) + 1; return jsx(Real, props); }`,
      loader: "js",
      resolveDir: ROOT,
    }));
    build.onResolve({ filter: /\/agentLinesStore$/ }, () => ({ path: "agent-lines", namespace: "fake" }));
    build.onLoad({ filter: /.*/, namespace: "fake" }, () => ({
      contents: `import { useSyncExternalStore } from "react";
        let lines = [];
        const listeners = new Set();
        window.__setLines = (next) => { lines = next; for (const listener of listeners) listener(); };
        const subscribe = (listener) => { listeners.add(listener); return () => listeners.delete(listener); };
        export function useWorkspaceAgentLines() { return useSyncExternalStore(subscribe, () => lines); }
        export const useWorkspaceAgentLinesWithSteps = useWorkspaceAgentLines;`,
      loader: "js",
      resolveDir: ROOT,
    }));
  },
};

async function bundle(directory) {
  await esbuild.build({
    stdin: {
      contents: `import React from "react";
        import { createRoot } from "react-dom/client";
        import CatchUpPanel from "./src/renderer/src/components/catch-up/CatchUpPanel";
        import { saveWorkspaceView } from "./src/renderer/src/components/catch-up/workspace-views";
        import { publishPaneAgents } from "./src/renderer/src/components/Terminal/paneAgentsStore";
        window.__agents = publishPaneAgents;
        window.__view = view => saveWorkspaceView("ws-1", view);
        import { tabPicked } from "./src/renderer/src/tabs/tabPick";
        window.__pick = tabPicked;
        import { publishAgentBoardSources } from "./src/renderer/src/components/agent-board/agentBoardSources";
        // The pane in front, as App publishes it; null is a file or a page.
        window.__focus = (paneId, tabs) => publishAgentBoardSources({ workspaces: [{ id: "ws-1", name: "Release", cwd: "/tmp/fake-home/demo" }], runs: [], layouts: tabs ? [{workspaceId: "ws-1", tabs}] : [], attention: {}, activeWorkspaceId: "ws-1", activePaneId: paneId, navigate: (target) => { window.__target = target; window.__focus(target.paneId); }, branches: { "ws-1": "topic" }, closePane: null, worktreeStates: {} });
        window.__focus("pane-a");
        const root = createRoot(document.getElementById("root"));
        window.__workspace = id => root.render(
          <CatchUpPanel key={id} workspaceId={id} workspaceName="Release" collapsed={false} onToggleCollapse={() => {}} headerDrag={{}} onEmptyChange={empty => { window.__empty = empty; }} />,
        );
        window.__workspace("ws-1");`,
      resolveDir: ROOT,
      sourcefile: "harness.tsx",
      loader: "tsx",
    },
    bundle: true,
    platform: "browser",
    format: "iife",
    outfile: path.join(directory, "harness.js"),
    jsx: "automatic",
    alias: { "@shared": path.join(ROOT, "src", "shared") },
    plugins: [seams],
    loader: { ".svg": "dataurl", ".png": "dataurl", ".woff2": "dataurl" },
    logLevel: "silent",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  const css = fs.existsSync(path.join(directory, "harness.css")) ? '<link rel="stylesheet" href="harness.css">' : "";
  fs.writeFileSync(
    path.join(directory, "harness.html"),
    `<!doctype html><html><head>${css}</head><body><div id="root" style="width:320px;height:700px;display:flex;flex-direction:column"></div><script src="harness.js"></script></body></html>`,
  );
}

// The app's bridge: the list main would send, and its change signal.
function fakeSpark() {
  window.__panes = window.__panes ?? [];
  window.__listeners = [];
  window.__push = (panes) => {
    window.__panes = panes;
    for (const listener of window.__listeners) listener("ws-1");
  };
  window.spark = {
    cosTasks: {
      board: async id => { window.__boardRead = id; return { tasks: window.__tasks ?? [], inbox: [] }; },
      changeBoard: async (id, change) => { window.__saved = [id, change]; },
      onChanged: fn => { window.__boardChanged = fn; return () => { window.__boardChanged = null; }; },
    },
    // What the pull request watcher last said about each workspace's branch.
    pullRequestWatch: {
      list: async () => window.__watched ?? [],
      onChanged: fn => { window.__watch = entry => fn({ workspaceId: entry.workspaceId, entry }); },
    },
    workspaceStatus: {
      agentNotes: async () => window.__notes ?? {},
      onAgentNoteChanged: fn => { window.__note = (key, entry) => fn({ key, note: entry && { key, workspaceId: "ws-1", entry } }); },
    },
    clipboard: { writeText: async (literal) => { window.__copied = literal; } },
    catchUp: {
      noteGotIt: async (workspace, notes) => {
        const [note] = notes;
        window.__dismissed = [workspace, note];
        window.__push(window.__panes.map(pane => {
          const keys = notes.filter(n => n.paneId === pane.paneId).map(n => n.key);
          return { ...pane, pin: keys.includes(pane.pin?.key) ? undefined : pane.pin,
            questions: pane.questions.filter(q => !keys.includes(q.key)) };
        }));
      },
      list: async () => window.__panes,
      onChanged: (listener) => {
        window.__listeners.push(listener);
        return () => {};
      },
    },
    openExternal: async () => {},
  };
}

function pane(id, asked, questions = []) {
  return {
    paneId: `pane-${id}`,
    workspaceId: "ws-1",
    tabId: `tab-${id}`,
    title: `Agent ${id}`,
    sessionId: `session-${id}`,
    questions,
    finished: [],
    running: [],
    answered: false,
    updatedAt: 0,
    gotItAt: null,
    asked,
  };
}

function exchange(key, prompt, answer, at, extra = {}) {
  return { key, text: prompt, headline: prompt, at, lastAt: at, prompts: prompt ? 1 : 0, state: "answered", answer, answerLine: answer.split(". ")[0], doneAt: at + MIN, ...extra };
}

function line(id, state, text, since) {
  return {
    key: `pane:pane-${id}`,
    workspaceId: "ws-1",
    name: `Claude Code · ${id}`,
    state,
    text,
    fromNote: true,
    since,
    target: { type: "terminal", workspaceId: "ws-1", tabId: `tab-${id}`, paneId: `pane-${id}` },
  };
}

async function openPage(browser, directory, panes, seen = null) {
  const page = await browser.newPage({ viewport: { width: 900, height: 800 } });
  await page.addInitScript((initial) => {
    window.__panes = initial;
  }, panes);
  // When he last looked at each pane, as the panel saves it.
  if (seen) await page.addInitScript((value) => localStorage.setItem("codara.catchUp.seen:v1", JSON.stringify(value)), seen);
  // A terminal for every pane: it records what it is asked to show, and finds it unless told otherwise.
  await page.addInitScript(() => {
    window.__reveals = [];
    window.__revealFound = "shown";
    window.addEventListener("codara:terminal-reveal", (event) => {
      window.__reveals.push([event.detail.paneId, event.detail.needles]);
      event.detail.reply(window.__revealFound);
    });
  });
  await page.addInitScript(fakeSpark);
  await page.goto("file://" + path.join(directory, "harness.html"));
  await page.locator('[data-testid="catch-up-panel"]').waitFor({ timeout: 10_000 });
  await page.mouse.move(800, 700);
  return page;
}

/** The whole conversation, from the foot of the summary. */
async function openThread(page) {
  await page.getByRole("button", { name: /^What you asked/ }).click();
  await page.getByRole("button", { name: "Full thread" }).click();
  await page.getByTestId("catch-up-exchange").first().waitFor({ timeout: 5_000 });
  await page.mouse.move(800, 700, { steps: 8 });
}

const TESTS = [];
function test(name, fn) {
  TESTS.push({ name, fn });
}

const now = Date.now();

test("the header stays simple while workspace shortcuts change views and remember tasks", async (browser, directory) => {
  const page = await openPage(browser, directory, []);
  page.setDefaultTimeout(5000);
  await page.getByText("Nothing new").waitFor();
  assert.equal(await page.getByRole("button", { name: "Workspace view" }).count(), 0);
  await page.evaluate(() => window.__view("board"));
  await page.getByText("+ New task").click();
  assert.equal(await page.evaluate(() => window.__empty), false);
  await page.getByLabel("Task title").fill("Review files");
  await page.getByLabel("Done when").fill("Report available");
  await page.getByText("Add to ready").click();
  assert.deepEqual(await page.evaluate(() => window.__saved), ["ws-1",
    { action: "add", title: "Review files", doneWhen: "Report available", fromInbox: undefined }]);
  await page.evaluate(() => {
    document.getElementById("root").style.width = "200px";
    window.__tasks = [{
      id: "T9", state: "ready", title: "Review files", doneWhen: ["Report available"], kind: "code",
      assignee: { cli: "codex", branch: "feature" }, source: { ref: "https://example.com/report" },
      evidence: [{ checkId: "lint", ok: false }], attempts: [],
    }];
    window.__boardChanged({ workspaceId: "ws-1" });
  });
  await page.getByText("Review files").click();
  const board = page.getByTestId("workspace-board");
  assert.match(await board.innerText(), /Failed · lint/);
  assert.match(await board.innerText(), /Codex/);
  assert.equal(await board.evaluate(el => el.scrollWidth <= el.clientWidth), true);
  await page.getByText("Move to inbox").click();
  assert.deepEqual(await page.evaluate(() => window.__saved), ["ws-1", { action: "move", id: "T9", from: "ready", to: "inbox", updatedAt: undefined }]);
  await page.evaluate(() => window.__workspace("ws-2"));
  await page.getByText("Nothing new").waitFor();
  assert.equal(await page.evaluate(() => window.__boardChanged), null);
  await page.evaluate(() => window.__workspace("ws-1"));
  await board.waitFor();
  await page.reload();
  await board.waitFor();
  await page.close();
});

test("Board keeps decisions and evidence distinct and refuses a stale draft", async (browser, directory) => {
  const page = await openPage(browser, directory, []);
  page.setDefaultTimeout(5000);
  await page.evaluate(() => {
    document.getElementById("root").style.width = "1160px";
    const task = { workspaceId: "ws-1", kind: "code", doneWhen: ["All tests pass"], source: {}, updatedAt: "1",
      attempts: [], evidence: [] };
    window.__tasks = [
      { ...task, id: "T1", state: "needs_you", title: "Review extension update",
        needsYouReason: "Publish the new upload permission?", assignee: { cli: "claude" } },
      { ...task, id: "T2", state: "ready", title: "Polish notebook cells", priority: "low" },
      { ...task, id: "T3", state: "ready", title: "Improve chat search", priority: "high" },
      { ...task, id: "T4", state: "dispatched", title: "Test split panes", assignee: { cli: "codex" },
        progress: "Checking drag and drop", report: "https://example.com/report" },
      { ...task, id: "T5", state: "done", title: "Keep replies in order", evidence: [{ checkId: "lint", ok: true }] },
    ];
    window.__view("board");
  });
  const board = page.getByTestId("workspace-board");
  const ready = board.locator('[data-lane="ready"]');
  await board.getByText("Checking drag and drop").waitFor();
  assert.match(await board.innerText(), /Publish the new upload permission/);
  assert.deepEqual(await ready.locator("summary strong").allTextContents(), ["Improve chat search", "Polish notebook cells"]);
  await board.getByText("Test split panes").click();
  assert.match(await board.innerText(), /Agent report\s+https:\/\/example.com\/report/);
  assert.equal(await board.locator(".is-passed:visible").count(), 0);
  await board.getByText("Keep replies in order").click();
  assert.equal(await board.locator(".is-passed:visible").count(), 1);
  await board.getByText("Improve chat search").click();
  await ready.getByRole("button", { name: "Edit", exact: true }).click();
  await ready.getByLabel("Task title").fill("My edit");
  await page.evaluate(() => {
    window.__tasks[2] = { ...window.__tasks[2], title: "Updated from another pane", updatedAt: "2" };
    window.__boardChanged({ workspaceId: "ws-1" });
  });
  await ready.getByText("Updated from another pane").waitFor();
  assert.match(await ready.innerText(), /This task changed/);
  assert.equal(await ready.getByLabel("Task title").inputValue(), "My edit");
  assert.equal(await ready.getByRole("button", { name: "Save changes" }).count(), 0);
  assert.equal(await page.evaluate(() => window.__saved), undefined);
  await page.close();
});

test("Results reuses the viewer, scopes to the workspace and follows a rollback", async (browser, directory) => {
  const initial = [
    pane("a", [exchange("a", "Check release", "See `release.md`", now)]),
    pane("b", [exchange("b", "Show chart", "See `chart.png`", now + MIN)]),
    { ...pane("c", [exchange("c", "Unrelated", "See `other.md`", now)]), workspaceId: "ws-2" },
  ];
  const page = await openPage(browser, directory, initial);
  page.setDefaultTimeout(5000);
  await page.evaluate(() => {
    window.spark.catchUp.resultFile = async (id, cwd, name, preview, paneId) => {
      window.__file = [id, name, paneId];
      return { path: name, excerpt: "Example text" };
    };
  });
  await page.evaluate(() => window.__view("results"));
  const results = page.getByTestId("workspace-results");
  await results.getByText("release.md").waitFor();
  assert.deepEqual(await results.locator("h3").allTextContents(), ["Agent b", "Agent a"]);
  await results.getByText("release.md").click();
  await page.getByRole("dialog").getByText("Example text").waitFor();
  assert.deepEqual(await page.evaluate(() => window.__file), ["ws-1", "release.md", "pane-a"]);
  await page.keyboard.press("Escape");
  await page.evaluate(() => window.__push([]));
  await results.getByText(/open agent sessions/).waitFor();
  assert.equal(await results.locator("h3").count(), 0);
  await page.close();
});
const A = [
  exchange("ask@1", "Did the release work?", "Releasing now. The new version is rolling out.", now - 30 * MIN, { updates: [{ at: now - 10 * MIN, line: "It's live and healthy: three checks pass." }], quiet: 2 }),
  exchange("ask@2", "Is the cache per user?", "**No, it is shared.** One cache serves every user of the server.", now - 8 * MIN),
];
const B = [exchange("ask@3", "Rename parseRow to readRow.", "Renamed parseRow to readRow in four files.", now - 5 * MIN)];
const ASK = { key: "q1", text: "Approve the release of 2.5? It restarts the service once.", asked: 1, firstAt: now - 3 * MIN, lastAt: now - 3 * MIN, seenAt: null };

test("the full thread: his words right, one answer left with its verdict and updates, then the open ask", async (browser, directory) => {
  const page = await openPage(browser, directory, [pane("a", A, [ASK]), pane("b", B)]);
  page.setDefaultTimeout(5000);
  const moves = page.getByTestId("catch-up-move");
  assert.deepEqual(await moves.locator(".catch-up__move-title").allTextContents(), ["Approve the release of 2.5?"]);
  assert.deepEqual(await moves.locator(".catch-up__move-line").allTextContents(), ["It restarts the service once."]);
  assert.equal(await page.getByTestId("catch-up-count").textContent(), "1");
  assert.equal(await page.getByTestId("catch-up-exchange").count(), 0, "it opens on the summary");
  await openThread(page);
  assert.deepEqual(await page.getByTestId("catch-up-prompt").allTextContents(), ["Did the release work?", "Is the cache per user?"]);
  const states = () => page.getByTestId("catch-up-answer").evaluateAll((nodes) => nodes.map((node) => node.dataset.state));
  assert.deepEqual(await states(), ["done", "answered"]);
  assert.deepEqual(await page.locator(".catch-up__verdict strong").allTextContents(), ["Releasing now.", "No, it is shared."]);
  assert.deepEqual(await page.getByTestId("catch-up-new").allTextContents(), ["UpdateIt's live and healthy: three checks pass."]);
  const [me, ai] = await Promise.all([page.locator(".catch-up__me").first().boundingBox(), page.locator(".catch-up__ai").first().boundingBox()]);
  assert.ok(me.x + me.width > ai.x + ai.width - 1 && me.x > ai.x, "his words hug the right edge, the answer the left");
  assert.equal(await moves.count(), 1, "the answer leaves its ask out: the card follows it");
  // A reminder may be dismissed, never answered here.
  assert.equal(await page.locator(".catch-up__scroll button:not(.catch-up__dismiss), .catch-up__body textarea, .catch-up__body input").count(), 0);
  assert.equal(await page.getByText("Rename parseRow").count(), 0, "another tab's thread is nowhere");
  await page.evaluate(([entry]) => window.__setLines([entry]), [line("a", "working", "Checking the rollout", now - 6 * MIN)]);
  await page.locator('[data-testid="catch-up-answer"][data-state="working"]').waitFor();
  assert.deepEqual(await states(), ["done", "working"]);
  await page.getByRole("button", { name: "Back to the summary" }).click();
  await page.getByTestId("catch-up-status").waitFor();
  await page.close();
});

test("one scroll: the cards are at its top, and the thread opens at its end", async (browser, directory) => {
  const asks = [1, 2, 3, 4].map((n) => ({ ...ASK, key: `q${n}`, text: `Approve step ${n} of the release? ${"It restarts the service once. ".repeat(6)}` }));
  const long = Array.from({ length: 8 }, (_, n) => exchange(`ask@l${n}`, `Question ${n}?`, `Answer ${n}. ${"More words about it. ".repeat(8)}`, now - (20 - n) * MIN));
  const page = await openPage(browser, directory, [pane("a", long, asks)]);
  page.setDefaultTimeout(5000);
  const card = page.getByTestId("catch-up-needs");
  await card.waitFor();
  assert.equal(await card.count(), 1, "one card, however many things are in it");
  assert.equal(await card.getByTestId("catch-up-move").count(), 4);
  await page.evaluate(() => { document.getElementById("root").style.height = "300px"; });
  const scrollers = () => page.locator(".catch-up__body, .catch-up__body *")
    .evaluateAll((nodes) => nodes.filter((node) => /auto|scroll/.test(getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight + 1).map((node) => node.dataset.testid ?? node.className));
  assert.deepEqual(await scrollers(), ["catch-up-thread"]);
  const thread = page.getByTestId("catch-up-thread");
  assert.equal(await thread.evaluate((node) => node.scrollTop), 0);
  await openThread(page);
  assert.deepEqual(await scrollers(), ["catch-up-thread"]);
  const [view, last] = await Promise.all([thread.boundingBox(), thread.getByTestId("catch-up-move").last().boundingBox()]);
  assert.ok(last.y + last.height <= view.y + view.height + 1, "the last card is in view");
  await page.close();
});

test("a Failed answer: only the failing update has a danger marker", async (browser, directory) => {
  const updates = [
    { at: now - 6 * MIN, line: "The search index is built too." },
    { at: now - 4 * MIN, line: "The link check failed on two pages." },
  ];
  const page = await openPage(browser, directory, [pane("a", [exchange("ask@9", "Deploy the docs site.", "Deployed the docs site; the pages load.", now - 9 * MIN, { updates })])]);
  await page.addStyleTag({ content: ":root { --rule: rgb(90, 90, 90); --danger: rgb(220, 0, 0); }" });
  await openThread(page);
  await page.locator('[data-testid="catch-up-new"]').first().waitFor({ timeout: 5_000 });
  assert.equal(await page.locator('[data-testid="catch-up-answer"]').getAttribute("data-state"), "failed");
  const colours = await page.locator('[data-testid="catch-up-new"]').evaluateAll((nodes) =>
    nodes.map((node) => getComputedStyle(node).borderLeftColor),
  );
  assert.deepEqual(colours, [
    "rgb(90, 90, 90)",
    "rgb(220, 0, 0)",
  ]);
  await page.close();
});

test("switching tabs follows focus, an editor gets the workspace overview, pressing a row returns to its pane", async (browser, directory) => {
  const page = await openPage(browser, directory, [pane("a", A), pane("b", B)]);
  await page.evaluate(([a, b]) => window.__setLines([a, b]), [line("a", "done", "", now), line("b", "done", "", now)]);
  await page.getByRole("heading", { name: "Agent a" }).waitFor({ timeout: 5_000 });
  assert.equal(await page.locator('[data-testid="catch-up-scope"]').count(), 0, "the focused tab is not named");
  await page.evaluate(() => window.__focus("pane-b"));
  await page.getByRole("heading", { name: "Agent b" }).waitFor({ timeout: 5_000 });
  assert.equal(await page.getByText("Agent a").count(), 0);
  await page.evaluate(() => window.__focus(null));
  await page.locator('[data-testid="catch-up-scope"]', { hasText: "All sessions" }).waitFor({ timeout: 5_000 });
  assert.equal(await page.getByTestId("catch-up-asked").count(), 0);
  assert.equal(await page.locator(".catch-up__session").count(), 2);
  await page.locator(".catch-up__session", { hasText: "Claude Code · a" }).click();
  assert.deepEqual(await page.evaluate(() => window.__target), { type: "terminal", workspaceId: "ws-1", tabId: "tab-a", paneId: "pane-a" });
  await page.getByRole("heading", { name: "Agent a" }).waitFor({ timeout: 5_000 });
  await page.close();
});

const outcomes = Array.from({ length: 9 }, (_, i) => ({ kind: "update", text: `Fixed screen ${i + 1}. It fits now.`, at: now - (20 - i) * MIN }));

test("the lines of one session, in order, each going to its source", async (browser, directory) => {
  const highlights = [{ kind: "request", text: "Make every screen fit on a small phone", at: now - 30 * MIN }, ...outcomes,
    { kind: "update", text: "The Safari check failed.", at: now - 5 * MIN }];
  const plan = { at: now - 2 * MIN, items: [{ text: "Fix the login page", active: "Fixing the login page", state: "active" }, { text: "Open the pull request", state: "open" }] };
  const page = await openPage(browser, directory, [{ ...pane("a", [], [ASK]), runtime: "claude", title: "claude", highlights, plan }]);
  page.setDefaultTimeout(5000);
  await page.evaluate(([entry]) => {
    window.__setLines([entry]);
    window.__agents("pane-a", [{ id: "x", title: "Review the styles", status: "working", parent: null, startedAt: 1, endedAt: null, workspaceId: "ws-1", tabId: "tab-b", paneId: "pane-b" }]);
  }, [{ ...line("a", "working", null, now - 6 * MIN), fromNote: false }]);
  const panel = page.getByTestId("catch-up-panel");
  await panel.getByText("Review the styles").waitFor();
  assert.equal(await panel.locator("h2").textContent(), "Make every screen fit on a small\u2026");
  assert.deepEqual(await panel.locator("h3").allTextContents(), ["Now", "Done", "Next"]);
  const top = (id) => page.getByTestId(id).evaluate((node) => node.getBoundingClientRect().top);
  const order = [];
  for (const id of ["catch-up-needs", "catch-up-now", "catch-up-done", "catch-up-next", "catch-up-asked"]) order.push(await top(id));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  const done = page.getByTestId("catch-up-done");
  assert.equal(await done.locator("li").count(), 5);
  assert.equal(await done.getByRole("img", { name: "Failed" }).count(), 1);
  assert.match(await done.locator("li").first().innerText(), /^!\s+The Safari check failed/);
  const more = done.getByRole("button", { name: "5 more from earlier" });
  await more.press("Enter");
  assert.equal(await done.locator("li").count(), 10);
  await done.locator(".catch-up__line").last().click();
  assert.deepEqual((await page.evaluate(() => window.__reveals)).at(-1)[1][0], "Fixed screen 1.");
  // Neither an update nor a look at another tab moves the scroll or closes a fold.
  await page.evaluate(() => { document.getElementById("root").style.height = "260px"; });
  const scroll = page.getByTestId("catch-up-thread");
  await scroll.evaluate((node) => { node.scrollTop = 120; });
  await page.mouse.move(800, 700);
  await page.evaluate(() => document.activeElement.blur());
  await page.evaluate(([panes]) => window.__push(panes), [[{ ...pane("a", [], [ASK]), runtime: "claude", title: "claude", plan, highlights: [...highlights, { kind: "update", text: "Fixed the Safari check.", at: now }] }]]);
  await done.getByText("Fixed the Safari check").waitFor();
  assert.equal(await scroll.evaluate((node) => node.scrollTop), 120);
  assert.equal(await done.locator("li").count(), 11);
  assert.equal(await scroll.evaluate((node) => node.scrollWidth <= node.clientWidth), true);
  await panel.getByText("Review the styles").click();
  assert.equal((await page.evaluate(() => window.__target)).paneId, "pane-b", "a session started from it opens its tab");
  await page.close();
});

test("a split follows focus even while held, including same-pane replacement and a moved session's visit", async (browser, directory) => {
  const leaf = (id, session) => ({ kind: "leaf", paneId: id, agentSession: { runtime: "pi", sessionId: session, active: true } });
  const tab = (a, b) => [{ kind: "terminal", id: "split", title: "Work", root: { kind: "split", a, b } }];
  const first = leaf("pane-a", "session-a");
  const second = leaf("pane-b", "session-b");
  const page = await openPage(browser, directory, [{ ...pane("a", A), runtime: "pi" }, { ...pane("b", B), runtime: "pi" }],
    { [JSON.stringify(["ws-1", "pi", "session-b"])]: now - 30 * MIN });
  await page.evaluate((tabs) => window.__focus("pane-a", tabs), tab(first, second));
  await page.locator('[data-testid="catch-up-thread"]').hover();
  await page.evaluate((tabs) => window.__focus("pane-b", tabs), tab(first, second));
  await page.getByTestId("catch-up-done").getByText("Renamed parseRow to readRow in four files").waitFor({ timeout: 5_000 });
  await page.getByText("Done since you looked").waitFor({ timeout: 5_000 });
  assert.equal(await page.getByText("Agent a").count(), 0);
  await page.evaluate((tabs) => window.__focus("pane-b", tabs), tab(first, leaf("pane-b", "fresh")));
  await page.locator('[data-testid="catch-up-calm"]').waitFor({ timeout: 5_000 });
  assert.equal(await page.getByTestId("catch-up-done").count(), 0);
  const shell = { ...second, autorun: "pi", agentSession: { ...second.agentSession, active: false } };
  await page.evaluate((tabs) => window.__focus("pane-b", tabs), tab(first, shell));
  await page.getByTestId("catch-up-overview").waitFor({ timeout: 5_000 });
  assert.equal(await page.locator(".catch-up__session").count(), 1, "an exited CLI is a shell even with the original autorun");
  await page.close();
});

test("Links ask for a browser each time and restore focus on cancel", async (browser, directory) => {
  const url = "https://github.com/test/example/pull/42";
  const page = await openPage(browser, directory, [{ ...pane("a", A), runtime: "codex",
    results: [{ index: 0, at: now, items: [{ kind: "pull-request", text: url }], request: "Check it" }] }]);
  page.setDefaultTimeout(5000);
  await page.evaluate(() => {
    window.__opens = [];
    window.spark.openExternal = async href => { window.__opens.push(["automatic", href]); };
    window.spark.openInSystemBrowser = async href => { window.__opens.push(["system", href]); };
    window.addEventListener("spark:open-browser-url", event => { window.__opens.push(["studio", event.detail.url]); });
  });
  const open = page.getByRole("button", { name: "#42", exact: true });
  const menu = page.getByRole("menu", { name: "Link actions" });
  assert.equal(await page.getByRole("button", { name: /Results/ }).count(), 0);
  await open.press("Enter");
  await menu.waitFor();
  assert.deepEqual(await page.evaluate(() => window.__opens), []);
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });
  assert.ok(await open.evaluate(node => node === document.activeElement));
  await open.click();
  await menu.getByRole("menuitem", { name: "Copy link" }).click();
  assert.equal(await page.evaluate(() => window.__copied), url);
  assert.deepEqual(await page.evaluate(() => window.__opens), []);
  await open.click({ modifiers: ["ControlOrMeta"] });
  await menu.getByRole("menuitem", { name: "Open in Codara browser" }).click();
  await menu.waitFor({ state: "hidden" });
  assert.deepEqual(await page.evaluate(() => window.__opens), [["studio", url]]);
  await open.click();
  await menu.getByRole("menuitem", { name: "Open in default browser" }).click();
  await menu.waitFor({ state: "hidden" });
  assert.deepEqual(await page.evaluate(() => window.__opens), [["studio", url], ["system", url]]);
  await page.close();
});

test("Results compares local images, copies the checked path and follows the original request", async (browser, directory) => {
  const turns = [
    exchange("old", "Show the old layout.", "Saved `old.png`.", now - 7 * MIN),
    exchange("new", "Align the logo.", "Updated ![logo](new.png). Live https://preview.example.org/\nSee `missing.md`.", now - 4 * MIN),
  ];
  const page = await openPage(browser, directory, [{ ...pane("a", turns), runtime: "codex" }, pane("b", B)],
    { [JSON.stringify(["ws-1", "codex", "session-a"])]: now - 30 * MIN });
  page.setDefaultTimeout(5000);
  await page.evaluate(() => {
    window.__requests = [];
    window.spark.catchUp.resultFile = async (id, cwd, target, preview) => {
      window.__requests.push([id, cwd, target, preview]);
      if (target === "missing.md") return null;
      return { path: "/tmp/fake-home/demo/" + target, image: document.createElement("canvas").toDataURL() };
    };
    window.spark.openExternal = async href => { window.__external = href; };
    window.addEventListener("spark:open-file", event => { window.__file = event.detail.path; });
  });
  await page.getByRole("button", { name: /1 image · 1 report/ }).waitFor();
  // Only the previews were read, never the report.
  assert.deepEqual(await page.evaluate(() => window.__requests.filter(row => row[2] === "missing.md")), []);
  await page.getByRole("button", { name: /1 image · 1 report/ }).click();
  const drawer = page.getByRole("dialog", { name: "Results" });
  await drawer.getByText("Unavailable paths · 1").waitFor();
  assert.equal(await drawer.getByText("missing.md", { exact: true }).first().isVisible(), false);
  await drawer.locator("summary").click();
  assert.equal(await drawer.locator("details").getByRole("button", { name: "Open" }).count(), 0);
  assert.equal(await drawer.locator("details").getByRole("button", { name: "Copy path" }).count(), 1);
  assert.match(await drawer.getAttribute("class"), /spark-glass--strong spark-overlay-surface/);
  const request = drawer.getByRole("button", { name: "Request", exact: true });
  assert.equal(await request.textContent(), "Align the logo.");
  await request.click();
  const selected = drawer.getByRole("option", { selected: true });
  assert.match(await selected.textContent(), /^Align the logo\./);
  await selected.press("Escape");
  assert.equal(await request.getAttribute("aria-expanded"), "false");
  assert.equal(await request.evaluate(element => element === document.activeElement), true);
  assert.equal(await page.evaluate(() => window.__external), undefined);
  await drawer.getByRole("button", { name: "Compare" }).click();
  await drawer.locator("img").nth(1).waitFor();
  assert.deepEqual(await drawer.locator("img").evaluateAll(nodes => nodes.map(node => node.alt)), ["old.png", "new.png"]);
  const cards = await drawer.locator("article").evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect()));
  assert.ok(cards[0].right < cards[1].left);
  await drawer.getByRole("button", { name: "Copy path" }).last().click();
  assert.equal(await page.evaluate(() => window.__copied), "/tmp/fake-home/demo/new.png");
  await drawer.getByRole("button", { name: "Open" }).first().click();
  await drawer.waitFor({ state: "hidden" });
  assert.equal(await page.evaluate(() => window.__file), "/tmp/fake-home/demo/old.png");
  assert.deepEqual(await page.evaluate(() => window.__requests.at(-1)), ["ws-1", null, "old.png", false]);
  await page.getByRole("button", { name: /1 image · 1 report/ }).click();
  await drawer.getByRole("button", { name: "Compare" }).waitFor();
  await page.evaluate(() => window.__focus("pane-b"));
  await drawer.waitFor({ state: "detached" });
  assert.equal(await page.getByRole("button", { name: /1 image · 1 report/ }).count(), 0);
  await page.close();
});

test("picking a page clears only its open request, and dismissing another sends no reply", async (browser, directory) => {
  const url = "https://example.test/preview?run=1";
  const page = await openPage(browser, directory, [pane("a", [], [
    { ...ASK, key: "visit", text: "Open " + url },
    { ...ASK, key: "review", text: "Open " + url + " and approve the release." },
  ])]);
  const moves = page.getByTestId("catch-up-move");
  await moves.last().waitFor();
  await page.evaluate(url => {
    window.__pick("other", { kind: "preview", url });
    window.__pick("ws-1", { kind: "preview", url: url + "2" });
  }, url);
  assert.equal(await page.evaluate(() => window.__dismissed), undefined);
  await moves.first().hover();
  await page.evaluate(url => window.__pick("ws-1", { kind: "preview", url }), url);
  await moves.filter({ hasText: "approve" }).waitFor();
  await page.waitForFunction(() => document.querySelectorAll(".catch-up__move").length === 1);
  assert.deepEqual(await page.evaluate(() => window.__dismissed), ["ws-1", { paneId: "pane-a", key: "visit" }]);
  await page.getByRole("button", { name: "Dismiss reminder" }).click();
  await moves.waitFor({ state: "hidden" });
  assert.deepEqual(await page.evaluate(() => window.__reveals), []);
  await page.close();
});

test("a pin copies only the displayed literal on click and dismisses without sending input", async (browser, directory) => {
  const pin = { key: "pin:one", kind: "snippet", text: "Run the focused checks", copy: "npm test -- catch-up\n  # local only" };
  const page = await openPage(browser, directory, [{ ...pane("a", A, [ASK]), title: "Release checks", pin }, { ...pane("b", B), title: "Parser cleanup" }]);
  const card = page.getByTestId("catch-up-pin");
  await card.waitFor({ timeout: 5_000 });
  assert.equal(await card.locator("pre").textContent(), pin.copy);
  assert.equal(await page.evaluate(() => window.__copied), undefined);
  if (process.env.CATCH_UP_SHOTS) {
    await page.addStyleTag({ path: path.join(ROOT, "src/renderer/src/styles.css") });
    await page.addStyleTag({ content: "#root { background:var(--panel); }" });
    await page.locator("#root").screenshot({ path: path.join(process.env.CATCH_UP_SHOTS, "session.png") });
  }
  const height = await card.evaluate((node) => node.offsetHeight);
  await card.getByRole("button", { name: "Copy text", exact: true }).click();
  assert.equal(await page.evaluate(() => window.__copied), pin.copy);
  await card.getByRole("button", { name: "Copied", exact: true }).waitFor({ timeout: 5_000 });
  assert.equal(await card.evaluate((node) => node.offsetHeight), height, "copying must not push the pin under the status strip");
  await card.getByRole("button", { name: "Dismiss" }).click();
  await card.waitFor({ state: "detached", timeout: 5_000 });
  assert.deepEqual(await page.evaluate(() => window.__dismissed), ["ws-1", { paneId: "pane-a", key: pin.key }]);
  assert.deepEqual(await page.evaluate(() => window.__reveals), []);
  await page.evaluate(() => window.__focus(null));
  await page.getByTestId("catch-up-overview").waitFor({ timeout: 5_000 });
  if (process.env.CATCH_UP_SHOTS) await page.locator("#root").screenshot({ path: path.join(process.env.CATCH_UP_SHOTS, "overview.png") });
  await page.close();
});

test("nothing on it changes while the pointer is in it; it catches up once the pointer leaves", async (browser, directory) => {
  const page = await openPage(browser, directory, [pane("a", A)]);
  await openThread(page);
  await page.locator('[data-testid="catch-up-thread"]').hover();
  const more = [...A, exchange("ask@9", "Ship it", "Shipped 2.5.", now)];
  await page.evaluate((panes) => window.__push(panes), [pane("a", more)]);
  await page.waitForTimeout(300);
  assert.equal(await page.locator('[data-testid="catch-up-exchange"]').count(), 2, "held");
  await page.mouse.move(800, 700);
  await page.locator('[data-testid="catch-up-prompt"]', { hasText: "Ship it" }).waitFor({ timeout: 5_000 });
  assert.equal(await page.locator('[data-testid="catch-up-exchange"]').count(), 3);
  await page.close();
});

test("a live line changing does not parse the answers again", async (browser, directory) => {
  const long = [
    exchange("ask@4", "What changed?", "Three files changed.\n\n- `a.ts` reads the rows\n- `b.ts` writes them", now - 20 * MIN),
    exchange("ask@5", "And the tests?", "They pass.\n\n| Suite | Result |\n| --- | --- |\n| rows | green |", now - 10 * MIN),
  ];
  const page = await openPage(browser, directory, [pane("a", long), pane("b", B)]);
  await openThread(page);
  await page.locator('[data-testid="catch-up-markdown"]').nth(1).waitFor({ timeout: 5_000 });
  const parses = await page.evaluate(() => window.__parses);
  assert.ok(parses >= 2, "the seam sees both answers drawn");
  // Its own agent starts working: the newest label changes, the answers do not.
  await page.evaluate(([entry]) => window.__setLines([entry]), [line("a", "working", "Checking the rollout", now - 6 * MIN)]);
  await page.locator('[data-testid="catch-up-answer"][data-state="working"]').waitFor({ timeout: 5_000 });
  // Another agent's steps tick.
  for (const text of ["Reading b.ts", "Editing b.ts", "Running the tests"]) {
    await page.evaluate(([a, b]) => window.__setLines([a, b]), [line("a", "working", "Checking the rollout", now - 6 * MIN), { ...line("b", "working", text, now - MIN), step: text }]);
    await page.waitForTimeout(50);
  }
  await page.waitForTimeout(200);
  assert.equal(await page.evaluate(() => window.__parses), parses, "no answer is parsed again");
  // A new answer is parsed, once.
  await page.evaluate((panes) => window.__push(panes), [pane("a", [...long, exchange("ask@6", "Ship it", "Shipped.\n\n- 2.5 is live", now)]), pane("b", B)]);
  await page.locator('[data-testid="catch-up-markdown"]').nth(2).waitFor({ timeout: 5_000 });
  assert.equal(await page.evaluate(() => window.__parses), parses + 1);
  await page.close();
});

test("nothing needs him: one calm line, and the header alone with no agent tab yet", async (browser, directory) => {
  const page = await openPage(browser, directory, [pane("a", [])]);
  await page.locator('[data-testid="catch-up-calm"]', { hasText: "Nothing needs you in this tab." }).waitFor({ timeout: 5_000 });
  await page.evaluate(() => window.__focus("pane-editor"));
  await page.getByText("Nothing new").waitFor({ timeout: 5_000 });
  // An agent just resumed, with no history read yet, is named with its state.
  await page.evaluate(entry => { window.__push([]); window.__focus("pane-a"); window.__setLines([entry]); }, named("working"));
  await page.locator(".catch-up__title", { hasText: "New Chat for Codara Studio" }).waitFor({ timeout: 5_000 });
  await page.close();
  const none = await browser.newPage();
  await none.addInitScript(fakeSpark);
  await none.goto("file://" + path.join(directory, "harness.html"));
  await none.getByText("Nothing new").waitFor({ timeout: 5_000 });
  assert.equal(await none.locator('[data-testid="catch-up-thread"]').count(), 0);
  await none.close();
});

test("back after 25 minutes: Done since you looked, and the thread marks what came after", async (browser, directory) => {
  const turns = [A[0], exchange("ask@2", "Fix the cache for every user.", "Fixed the cache. It is per user now.", now - 8 * MIN)];
  const page = await openPage(browser, directory, [pane("a", turns, [ASK])], { "pane-a": now - 25 * MIN });
  page.setDefaultTimeout(5000);
  await page.getByText("Done since you looked").waitFor();
  assert.match(await page.getByTestId("catch-up-done").innerText(), /Fixed the cache[\s\S]*It's live and healthy/);
  await openThread(page);
  // Inside the release answer, before its update: the answer itself is older.
  assert.equal(await page.getByTestId("catch-up-since").textContent(), "New since you looked");
  assert.equal(await page.getByTestId("catch-up-answer").first().getByTestId("catch-up-since").count(), 1);
  await page.close();
  const seen = await openPage(browser, directory, [pane("a", turns)], { "pane-a": now });
  await seen.getByRole("heading", { name: "Done", exact: true }).waitFor({ timeout: 5_000 });
  await openThread(seen);
  assert.equal(await seen.getByTestId("catch-up-since").count(), 0);
  await seen.close();
});

test("pressing a prompt, an answer, a + New line or an ask asks that pane's terminal to show it; gone, a quiet hint", async (browser, directory) => {
  const page = await openPage(browser, directory, [pane("a", A, [ASK]), pane("b", B)]);
  await openThread(page);
  await page.locator('[data-testid="catch-up-prompt"]', { hasText: "Is the cache per user?" }).click();
  await page.locator('[data-testid="catch-up-answer"]').nth(1).locator(".catch-up__state").click();
  await page.locator('[data-testid="catch-up-new"]').click();
  await page.locator('[data-testid="catch-up-move"]').click();
  // Enter on a focused line presses it too.
  await page.locator('[data-testid="catch-up-prompt"]').first().focus();
  await page.keyboard.press("Enter");
  assert.deepEqual(await page.evaluate(() => window.__reveals), [
    ["pane-a", ["Is the cache per user?"]],
    ["pane-a", ["No, it is shared.", "One cache serves every user of the server."]],
    ["pane-a", ["It's live and healthy: three checks pass."]],
    ["pane-a", ["Approve the release of 2.5?"]],
    ["pane-a", ["Did the release work?"]],
  ]);
  assert.equal(await page.locator('[data-testid="catch-up-hint"]').count(), 0);
  // Scrolled out of the scrollback: only a quiet hint under that line.
  await page.evaluate(() => (window.__revealFound = "gone"));
  await page.locator('[data-testid="catch-up-prompt"]', { hasText: "Is the cache per user?" }).click();
  const hint = page.locator('[data-testid="catch-up-hint"]');
  await hint.waitFor({ timeout: 5_000 });
  assert.equal(await hint.textContent(), "No unique match in this view. Search sessions");
  assert.equal(await page.locator('[data-testid="catch-up-exchange"]').nth(1).locator('[data-testid="catch-up-hint"]').count(), 1);
  await hint.waitFor({ state: "detached", timeout: 6_000 });
  // A full-screen agent (Claude Code) keeps what scrolled up inside itself: the hint says where to look.
  await page.evaluate(() => (window.__revealFound = "off-screen"));
  await page.locator('[data-testid="catch-up-prompt"]', { hasText: "Is the cache per user?" }).click();
  assert.equal(await hint.textContent(), "No unique match in this view. Search sessions");
  await hint.waitFor({ state: "detached", timeout: 6_000 });
  // The other tab: its own pane.
  await page.evaluate(() => window.__focus("pane-b"));
  await openThread(page);
  await page.locator('[data-testid="catch-up-prompt"]', { hasText: "Rename parseRow" }).click();
  assert.deepEqual((await page.evaluate(() => window.__reveals)).at(-1), ["pane-b", ["Rename parseRow to readRow."]]);
  await page.close();
});

test("the focused SSH pane shows its host, usage and request without approval controls", async (browser, directory) => {
  const page = await openPage(browser, directory, [pane("a", A)]);
  await page.evaluate(() => {
    window.spark.paneAgent = { remoteBrief: async t => t.paneId === "away" && t.runtime === "codex" && ({
      messages: [{ role: "assistant", text: "Ready to review." }], state: "blocked", stale: false,
      host: "devbox", usage: "100 input · 20 output tokens", question: "Allow edits?", updated: Date.now(),
    }) };
    window.__focus("away", [{ kind: "terminal", id: "remote", title: "Work", root: {
      kind: "leaf", paneId: "away", cwd: "ssh://devbox/tmp/fake-home/demo", worker: { source: "manual", runtime: "codex" },
    } }]);
  });
  const brief = page.locator(".remote-brief");
  await brief.getByText("Allow edits?", { exact: false }).waitFor({ timeout: 5000 });
  assert.match(await brief.innerText(), /devbox[\s\S]*Ready to review[\s\S]*20 output tokens/);
  assert.equal(await brief.locator("button, textarea, input").count(), 0);
  await page.close();
});

test("a link in an answer opens and does not scroll the terminal", async (browser, directory) => {
  const linked = [exchange("ask@7", "Where is the release log?", "It is [in the docs](https://example.com/release-log). Read it first.", now - 4 * MIN)];
  const page = await openPage(browser, directory, [pane("a", linked)]);
  await openThread(page);
  const link = page.locator('[data-testid="catch-up-answer"] a', { hasText: "in the docs" });
  await link.waitFor({ timeout: 5_000 });
  await link.click({ modifiers: ["ControlOrMeta"] });
  await page.getByRole("menuitem", { name: "Open in Codara browser" }).waitFor({ timeout: 5000 });
  await page.keyboard.press("Escape");
  assert.deepEqual(await page.evaluate(() => window.__reveals), []);
  await page.close();
});

const named = (state, extra = {}) => ({ ...line("a", state, null, now - 4 * MIN), fromNote: false, task: "New Chat for Codara Studio", taskSource: "program", ...extra });
const waiting = (prompt, at) => ({ key: "ask@w" + at, text: prompt, headline: prompt, at, lastAt: at, prompts: 1, state: "waiting" });
const RESUMED = {
  ...pane("a", [exchange("ask@1", "Finish the New Chat screen.", "New Chat finished.", now - 180 * MIN), waiting("resume!", now - 5 * MIN)]),
  runtime: "claude",
  highlights: [
    { kind: "request", text: "Finish the New Chat screen.", at: now - 180 * MIN },
    { kind: "update", text: "New Chat finished.", at: now - 179 * MIN },
    { kind: "request", text: "resume!", at: now - 5 * MIN },
    { kind: "update", text: "Resuming.", at: now - 4 * MIN },
  ],
  plan: { at: now - 3 * MIN, items: [
    { text: "Rerun tests", active: "Rerunning 2 tests that failed", state: "active" },
    ...["Full test suite", "Open the PR", "Clean up", "Write notes"].map(text => ({ text, state: "open" })),
  ] },
};

test("a resumed session: its name, what it does and what is next, with no line for nothing", async (browser, directory) => {
  const page = await openPage(browser, directory, [RESUMED]);
  page.setDefaultTimeout(5000);
  await page.evaluate(entry => window.__setLines([entry]), named("working"));
  const panel = page.getByTestId("catch-up-panel");
  await page.getByTestId("catch-up-now").getByText("Rerunning 2 tests that failed").waitFor();
  assert.equal(await panel.locator("h2").textContent(), "New Chat for Codara Studio");
  assert.deepEqual(await page.getByTestId("catch-up-next").locator("li").allTextContents(), ["Full test suite", "Open the PR", "Clean up", "Write notes"]);
  assert.match(await page.getByTestId("catch-up-status").textContent(), /^Working · 4m$/);
  assert.match(await page.getByTestId("catch-up-done").innerText(), /New Chat finished/);
  // "resume!" and "Resuming." are nowhere.
  assert.doesNotMatch(await panel.innerText(), /resum|Nothing/i);
  await page.evaluate(([panes, entry]) => { window.__push(panes); window.__setLines([entry]); }, [[{ ...RESUMED, questions: [ASK] }], named("needs-you", { fromOpenQuestion: true })]);
  await page.getByTestId("catch-up-move").waitFor();
  assert.equal(await page.getByTestId("catch-up-status").textContent(), "Needs you");
  await page.close();
});

test("pull requests show the state the watcher knows, a merge outlives its worktree, images show as previews", async (browser, directory) => {
  const link = n => ({ kind: "pull-request", text: `https://github.com/Test/example/pull/${n}` });
  const images = ["a.png", "b.png", "c.png", "d.png", "e.png"].map(text => ({ kind: "image", text }));
  const page = await openPage(browser, directory, []);
  page.setDefaultTimeout(5000);
  await page.evaluate(() => {
    window.__read = [];
    window.spark.catchUp.resultFile = async (id, cwd, name, preview) => {
      window.__read.push([name, preview]);
      return { path: "/tmp/" + name, image: document.createElement("canvas").toDataURL() };
    };
  });
  await page.evaluate(panes => window.__push(panes), [{ ...RESUMED, results: [{ index: 0, requestAt: now - 180 * MIN, at: now - 179 * MIN, request: "Finish", items: [1, 2, 3, 4].map(link).concat(images) }] }]);
  const row = page.getByTestId("catch-up-prs");
  const fold = row.locator("button[aria-expanded]");
  const lines = row.locator(".catch-up__line");
  await fold.waitFor();
  assert.equal(await fold.innerText().then(text => text.replace(/\s+/g, " ")), "› 4 linked", "unknown: no state");
  const watch = (n, phase, checks) => ({ workspaceId: "w" + n, watching: true, repository: "test/example",
    pullRequest: { number: n, url: `https://github.com/test/example/pull/${n}`, phase, checks, failed: [], title: "x" } });
  await page.evaluate(list => list.forEach(entry => window.__watch(entry)), [watch(1, "merged", "passing"), watch(2, "open", "failing"), watch(3, "draft", "pending")]);
  await row.getByText("1 draft · 1 checks failing · 1 merged · 1 more").waitFor();
  await fold.click();
  assert.deepEqual(await lines.allTextContents(), ["#4", "#3 · draft", "#2 · checks failing", "#1 · merged"]);
  await page.evaluate(() => { const spark = window.__watch; spark({ workspaceId: "w1", watching: false }); spark({ workspaceId: "w3", watching: false }); });
  await page.waitForFunction(() => !document.body.innerText.includes("draft"));
  assert.deepEqual(await lines.allTextContents(), ["#4", "#3", "#2 · checks failing", "#1 · merged"]);
  const previews = page.getByRole("button", { name: "5 images" });
  await previews.locator("img").nth(2).waitFor();
  assert.equal(await previews.locator("img").count(), 3);
  assert.equal(await previews.innerText(), "+2");
  assert.deepEqual(await page.evaluate(() => window.__read), [["a.png", true], ["b.png", true], ["c.png", true]]);
  await previews.press("Enter");
  await page.getByRole("dialog", { name: "Results" }).waitFor();
  await page.close();
});

(async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "catch-up-panel-"));
  let browser;
  let failed = 0;
  try {
    await bundle(directory);
    browser = await launchBrowser();
    for (const { name, fn } of TESTS) {
      try {
        await fn(browser, directory);
        console.log(`ok - ${name}`);
      } catch (err) {
        failed += 1;
        console.log(`not ok - ${name}`);
        console.log(err);
      }
    }
  } finally {
    await browser?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
  console.log(failed ? `${failed} of ${TESTS.length} failed` : `${TESTS.length} passed`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
