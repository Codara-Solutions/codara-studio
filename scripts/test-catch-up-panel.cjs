#!/usr/bin/env node
// test-runner: heavy (launches Chromium through Playwright)
"use strict";

// The Catch-up panel in a browser, with the real component and its hooks
// (src/renderer/src/components/catch-up/CatchUpPanel.tsx):
//   - closed summary lines run no Markdown parser; an open one does;
//   - a live line changing does not build the summary again;
//   - an open line stays in sight, open and focused, when a sixth subject
//     pushes it past the five lines;
//   - an open line keeps its focus when the list sorts again under it;
//   - a closed row is only a press to open: no Got it or Explain more on
//     it, hovered or focused, and a double click on it presses neither, also
//     when it moves up as it opens (the open row above closes, or the list
//     narrows to its session), nor a second press there within a second;
//   - a note's own Got it by mouse and keyboard, and where focus goes after;
//   - Explain more by mouse and keyboard, its mark, and a refusal;
//   - the focused pane's session alone, the other sessions' asks behind one
//     line, and every session (each row named) with no agent in front.
// The app's bridge (window.spark) and the rail's agent lines are fakes the
// test drives. Every report here is invented. Temporary files only.
//
//   node scripts/test-catch-up-panel.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");
const { chromium } = require("@playwright/test");

const ROOT = path.resolve(__dirname, "..");
const SHARED = path.join(ROOT, "src", "shared");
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

// The seams: the summary and the Markdown parsers count their calls on
// window, and the rail's agent lines come from window.__setLines.
const seams = {
  name: "catch-up-seams",
  setup(build) {
    build.onResolve({ filter: /^@shared\// }, (args) => {
      const rest = args.path.slice("@shared/".length);
      if (rest === "catch-up-summary" || rest === "catch-up-body") return { path: rest, namespace: "counted" };
      for (const candidate of [`${rest}.ts`, `${rest}.tsx`, path.join(rest, "index.ts")]) {
        const file = path.join(SHARED, candidate);
        if (fs.existsSync(file)) return { path: file };
      }
      return undefined;
    });
    build.onResolve({ filter: /\/agentLinesStore$/ }, () => ({ path: "agent-lines", namespace: "fake" }));
    build.onLoad({ filter: /.*/, namespace: "counted" }, (args) => {
      const real = JSON.stringify(path.join(SHARED, `${args.path}.ts`));
      const counted =
        args.path === "catch-up-summary"
          ? { catchUpFinishedSummary: "__summaryBuilds" }
          : { splitCatchUpMarkdown: "__parses", parseCatchUpInline: "__parses" };
      const lines = [`import * as real from ${real};`, `export * from ${real};`];
      for (const [fn, counter] of Object.entries(counted)) {
        lines.push(`export function ${fn}(...args) { window.${counter} = (window.${counter} ?? 0) + 1; return real.${fn}(...args); }`);
      }
      return { contents: lines.join("\n"), loader: "js", resolveDir: SHARED };
    });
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
        import { publishAgentBoardSources } from "./src/renderer/src/components/agent-board/agentBoardSources";
        // The pane in front, as App publishes it; null is a file or a shell.
        window.__focus = (paneId) => publishAgentBoardSources({ workspaces: [], runs: [], layouts: [], attention: {}, activeWorkspaceId: "ws-1", activePaneId: paneId, navigate: (target) => { window.__went = [...(window.__went ?? []), target]; window.__focus(target.paneId); }, branches: {}, closePane: null, worktreeStates: {} });
        window.__focus(window.__initialFocus === undefined ? "pane-a" : window.__initialFocus);
        createRoot(document.getElementById("root")).render(
          <CatchUpPanel workspaceId="ws-1" workspaceName="Garden" collapsed={false} onToggleCollapse={() => {}} headerDrag={{}} onEmptyChange={() => {}} />,
        );`,
      resolveDir: ROOT,
      sourcefile: "harness.tsx",
      loader: "tsx",
    },
    bundle: true,
    platform: "browser",
    format: "iife",
    outfile: path.join(directory, "harness.js"),
    jsx: "automatic",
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
  window.__panes = [];
  window.__listeners = [];
  window.__push = (panes) => {
    window.__panes = panes;
    for (const listener of window.__listeners) listener("ws-1");
  };
  window.spark = {
    catchUp: {
      list: async () => window.__panes,
      onChanged: (listener) => {
        window.__listeners.push(listener);
        return () => {};
      },
      gotIt: async (_workspaceId, seen) => {
        window.__calls = [...(window.__calls ?? []), ["gotIt", seen]];
        return window.__panes;
      },
      // Main's side of a note's own Got it, on the fake list.
      noteGotIt: async (_workspaceId, notes) => {
        window.__calls = [...(window.__calls ?? []), ["noteGotIt", notes]];
        const keys = new Set(notes.map((note) => note.key));
        window.__panes = window.__panes.map((entry) => ({
          ...entry,
          questions: entry.questions.map((question) => (keys.has(question.key) ? { ...question, gotItAt: 1 } : question)),
          finished: entry.finished.filter((item) => !keys.has(item.key)),
        }));
        return window.__panes;
      },
      // Main's side of Explain more: sent, the note marked; or refused.
      explainMore: async (_workspaceId, note) => {
        window.__calls = [...(window.__calls ?? []), ["explainMore", note]];
        if (window.__ipcDown) throw new Error("no handler");
        if (window.__refuse) return { sent: false, reason: window.__refuse, panes: window.__panes };
        const mark = (entry) => (entry.key === note.key ? { ...entry, explainAt: Date.now() } : entry);
        window.__panes = window.__panes.map((entry) =>
          entry.paneId === note.paneId ? { ...entry, questions: entry.questions.map(mark), finished: entry.finished.map(mark) } : entry,
        );
        return { sent: true, panes: window.__panes };
      },
    },
    openExternal: async () => {},
  };
}

function report(text, at, items) {
  return { key: `${text}@${at}`, text, at, ...(items ? { items } : {}) };
}

function pane(id, finished) {
  return {
    paneId: `pane-${id}`,
    workspaceId: "ws-1",
    tabId: `tab-${id}`,
    title: `Agent ${id}`,
    sessionId: `session-${id}`,
    questions: [],
    finished,
    running: [],
    answered: false,
    updatedAt: 0,
    gotItAt: null,
  };
}

function working(id, text, since) {
  return {
    key: `pane:pane-${id}`,
    workspaceId: "ws-1",
    name: `Agent ${id}`,
    state: "working",
    text,
    fromNote: true,
    since,
    target: { type: "terminal", workspaceId: "ws-1", tabId: `tab-${id}`, paneId: `pane-${id}` },
  };
}

async function openPage(browser, directory, panes, ready = '[data-testid="catch-up-subject"]') {
  const page = await browser.newPage({ viewport: { width: 900, height: 800 } });
  await page.addInitScript(fakeSpark);
  await page.addInitScript((initial) => {
    window.__panes = initial;
  }, panes);
  await page.goto("file://" + path.join(directory, "harness.html"));
  await page.locator(ready).first().waitFor({ timeout: 10_000 });
  await page.mouse.move(800, 700);
  return page;
}

const lineButton = (page, text) => page.locator('[data-testid="catch-up-subject"]', { hasText: text }).locator("> button");
// The text of the focused line's own button, or null when focus is elsewhere (the page's body, once its element went).
const focusedText = (page) =>
  page.evaluate(() => {
    const active = document.activeElement;
    return active instanceof HTMLButtonElement && active.parentElement?.matches('[data-testid="catch-up-subject"]') ? active.textContent : null;
  });

const TESTS = [];
function test(name, fn) {
  TESTS.push({ name, fn });
}

test("closed summary lines run no Markdown parser; an open one does", async (browser, directory) => {
  const now = Date.now();
  const page = await openPage(browser, directory, [
    pane("a", [
      report("Seed export writes one file per bed", now - 30 * MIN, ["**Seed export** writes one file per bed, see [#48](https://example.com/pull/48)", "Two **slow** tests are `pinned`"]),
      report("Seed export reads the old format too", now - 20 * MIN, ["**Seed export** reads the old format too", "- a list\n- of **things**"]),
      report("Frost alerts go out at six", now - 10 * MIN, ["**Frost alerts** go out at six"]),
    ]),
  ]);
  await page.locator('[data-testid="catch-up-subject"]').nth(1).waitFor();
  assert.equal(await page.evaluate(() => window.__parses ?? 0), 0, "closed lines are not parsed");
  await lineButton(page, "Seed export reads").click();
  await page.locator(".catch-up__detail").first().waitFor();
  assert.ok((await page.evaluate(() => window.__parses ?? 0)) > 0, "the seam sees the open line's parse");
  await page.close();
});

test("a live line changing does not build the summary again", async (browser, directory) => {
  const now = Date.now();
  const page = await openPage(browser, directory, [pane("a", [report("#3 opened", now - 30 * MIN), report("#3 merged", now - 20 * MIN), report("Sorted the seed list.", now - 10 * MIN)])]);
  // Every session listed (a shell in front), so the other agents' live lines show.
  await page.evaluate(() => window.__focus("pane-shell"));
  await page.getByTestId("catch-up-scope").filter({ hasText: "All sessions" }).waitFor({ timeout: 5_000 });
  const builds = await page.evaluate(() => window.__summaryBuilds);
  assert.ok(builds >= 1);
  await page.evaluate((line) => window.__setLines([line]), working("b", "Sorting the beds", now - 5 * MIN));
  await page.getByRole("region", { name: "Running" }).getByText("Sorting the beds").waitFor({ timeout: 5_000 });
  await page.evaluate((lines) => window.__setLines(lines), [working("b", "Sorting the beds", now - 5 * MIN), working("c", "Raking the paths", now - 2 * MIN)]);
  await page.getByRole("region", { name: "Running" }).getByText("Raking the paths").waitFor({ timeout: 5_000 });
  assert.equal(await page.evaluate(() => window.__summaryBuilds), builds, "the summary is built from the reports only");
  // A new report does build it again.
  await page.evaluate((panes) => window.__push(panes), [pane("a", [report("#3 opened", now - 30 * MIN), report("#3 merged", now - 20 * MIN), report("Sorted the seed list.", now - 10 * MIN), report("Watered the roses.", now - MIN)])]);
  await page.locator('[data-testid="catch-up-subject"]', { hasText: "Watered the roses." }).waitFor({ timeout: 5_000 });
  assert.ok((await page.evaluate(() => window.__summaryBuilds)) > builds);
  await page.close();
});

test("an open line stays in sight, open and focused, when a sixth subject pushes it past five", async (browser, directory) => {
  const now = Date.now();
  const five = [1, 2, 3, 4, 5].map((n) => report(`#${n} bed ${n} is planted`, now - (10 - n) * MIN));
  const page = await openPage(browser, directory, [pane("a", five)]);
  await page.locator('[data-testid="catch-up-subject"]').nth(4).waitFor();
  assert.equal(await page.locator('[data-testid="catch-up-subject"]').count(), 5);
  // The fifth line, the oldest, opened with the mouse; then the pointer leaves.
  const oldest = lineButton(page, "#1 bed 1");
  await oldest.click();
  assert.equal(await oldest.getAttribute("aria-expanded"), "true");
  await page.mouse.move(800, 700);
  await page.evaluate((panes) => window.__push(panes), [pane("a", [...five, report("#6 bed 6 is planted", now - MIN)])]);
  await page.locator('[data-testid="catch-up-subject"]', { hasText: "#6 bed 6" }).waitFor({ timeout: 5_000 });
  assert.equal(await oldest.count(), 1, "the open line is still on screen");
  assert.ok(await oldest.isVisible(), "and visible");
  assert.equal(await oldest.getAttribute("aria-expanded"), "true", "still open");
  assert.match((await focusedText(page)) ?? "", /#1 bed 1/, "still focused");
  await page.close();
});

test("an open line keeps its focus when the list sorts again under it", async (browser, directory) => {
  const now = Date.now();
  const reports = [report("#1 the paths are raked", now - 9 * MIN), report("#2 the roses are pruned", now - 8 * MIN), report("#3 the seeds are sorted", now - 7 * MIN)];
  const page = await openPage(browser, directory, [pane("a", reports)]);
  const middle = lineButton(page, "#2 the roses");
  await middle.click();
  await page.mouse.move(800, 700);
  // The oldest subject gets a newer report and goes to the top, over the open line.
  await page.evaluate((panes) => window.__push(panes), [pane("a", [...reports, report("#1 the paths are gravelled", now - MIN)])]);
  await page.locator('[data-testid="catch-up-subject"]').first().filter({ hasText: "#1 the paths are gravelled" }).waitFor({ timeout: 5_000 });
  assert.equal(await middle.getAttribute("aria-expanded"), "true");
  assert.match((await focusedText(page)) ?? "", /#2 the roses/, "focus stays on the open line");
  // And when the open line itself moves to the top.
  await page.evaluate((panes) => window.__push(panes), [pane("a", [...reports, report("#1 the paths are gravelled", now - MIN), report("#2 the roses are tied", now - 30_000)])]);
  await page.locator('[data-testid="catch-up-subject"]').first().filter({ hasText: "#2 the roses" }).waitFor({ timeout: 5_000 });
  assert.match((await focusedText(page)) ?? "", /#2 the roses/, "focus stays when it moves up");
  await page.close();
});

function asks(entry, texts) {
  return { ...entry, questions: texts.map((text, n) => ({ key: `${entry.paneId}-q${n}`, text, asked: 1, firstAt: 0, lastAt: 0, seenAt: null })) };
}

const row = (page, text) => page.locator(".catch-up__row", { hasText: text }).last();
// A note's own actions are in its open row alone.
const actions = (page, text) => row(page, text).locator('> .catch-up__detail > [data-testid="catch-up-note-actions"]');
// In the page at all, not only on screen: a hidden one is what a hover shows.
const closedActions = (page) => page.locator(".catch-up__row:not(.is-open)").getByRole("button", { name: /^(Got it|Explain more)$/, includeHidden: true });
async function openRow(page, text) {
  await row(page, text).locator("> button").click();
  await row(page, text).locator("> .catch-up__detail").waitFor({ timeout: 5_000 });
}

test("a note's own Got it by mouse: that note goes, the rest stay, and only its key goes to main", async (browser, directory) => {
  const now = Date.now();
  const page = await openPage(browser, directory, [
    asks(pane("a", [report("#4 the seed list sorts by week", now - 9 * MIN), report("Frost alerts go out at six.", now - 5 * MIN)]), ["Approve the archive move?", "Which disk gets it, A or B?"]),
  ]);
  await row(page, "Approve the archive move?").hover();
  assert.equal(await closedActions(page).count(), 0, "a closed row has none, hovered");
  await openRow(page, "Approve the archive move?");
  await actions(page, "Approve the archive move?").getByRole("button", { name: "Got it" }).click();
  await page.locator(".catch-up__row", { hasText: "Approve the archive move?" }).waitFor({ state: "detached", timeout: 5_000 });
  assert.equal(await page.locator(".catch-up__row", { hasText: "Which disk gets it, A or B?" }).count(), 1, "the other ask stays");
  assert.equal(await page.locator('[data-testid="catch-up-subject"]').count(), 2, "the reports stay");
  assert.equal(await page.getByTestId("catch-up-count").textContent(), "1");
  assert.deepEqual(await page.evaluate(() => window.__calls), [["noteGotIt", [{ paneId: "pane-a", key: "pane-a-q0" }]]]);
  // A summary line's own Got it takes its reports together.
  await openRow(page, "Frost alerts");
  await actions(page, "Frost alerts").getByRole("button", { name: "Got it" }).click();
  await page.locator('[data-testid="catch-up-subject"]', { hasText: "Frost alerts" }).waitFor({ state: "detached", timeout: 5_000 });
  assert.equal(await page.locator('[data-testid="catch-up-subject"]').count(), 1);
  await page.close();
});

test("a closed row is only a press to open: no Got it or Explain more on it, hovered or focused, and a double click presses neither", async (browser, directory) => {
  const now = Date.now();
  const long = "Approve the move of the seed archive to the shed by the gate before the frost, or keep it where the path crew left it last spring?";
  const page = await openPage(browser, directory, [
    asks(pane("a", [report("#4 the seed list sorts by week", now - 9 * MIN), report("Frost alerts go out at six every morning for each of the beds by the shed.", now - 5 * MIN)]), ["Which disk gets it, A or B?", long]),
  ]);
  const rows = page.locator(".catch-up__row > button.catch-up__open");
  const count = await rows.count();
  assert.ok(count >= 4, "two asks and two summary lines");
  assert.equal(await closedActions(page).count(), 0, "no closed row carries them");
  for (let n = 0; n < count; n += 1) {
    await rows.nth(n).hover();
    assert.equal(await closedActions(page).count(), 0, `none on row ${n}, hovered`);
  }
  // Keyboard: Tab goes from one closed row to the next, nothing between.
  await rows.first().focus();
  for (let n = 1; n < count; n += 1) {
    await page.keyboard.press("Tab");
    assert.equal(await rows.nth(n).evaluate((node) => node === document.activeElement), true, `Tab ${n} lands on the next row`);
    assert.equal(await closedActions(page).count(), 0, `none on row ${n}, focused`);
  }
  await page.evaluate(() => document.activeElement?.blur());
  // A double click at either end of a closed row opens it and closes it
  // again; neither press lands on the open note's Got it or Explain more.
  for (let n = 0; n < count; n += 1) {
    const box = await rows.nth(n).boundingBox();
    for (const at of [{ x: box.x + 30, y: box.y + box.height - 2 }, { x: box.x + box.width - 10, y: box.y + box.height / 2 }]) {
      await page.mouse.click(at.x, at.y);
      const open = page.locator(".catch-up__row.is-open > .catch-up__detail > [data-testid='catch-up-note-actions']");
      await open.waitFor({ timeout: 5_000 });
      assert.ok((await open.boundingBox()).y > at.y, `row ${n}: the open note's actions are below the press`);
      assert.equal(await page.evaluate(({ x, y }) => Boolean(document.elementFromPoint(x, y)?.closest("[data-testid='catch-up-note-actions']")), at), false);
      await rows.nth(n).click();
      await page.locator(".catch-up__row.is-open").waitFor({ state: "detached", timeout: 5_000 });
      await page.mouse.dblclick(at.x, at.y);
      await page.waitForTimeout(100);
      if (await page.locator(".catch-up__row.is-open").count()) await rows.nth(n).click();
      await page.locator(".catch-up__row.is-open").waitFor({ state: "detached", timeout: 5_000 });
    }
  }
  assert.deepEqual(await page.evaluate(() => window.__calls ?? []), [], "nothing was taken or asked");
  assert.equal(await rows.count(), count, "every row is still listed");
  await page.close();
});

test("a note's own Got it by keyboard, in its open row; focus goes to the row in its place", async (browser, directory) => {
  const now = Date.now();
  const page = await openPage(browser, directory, [
    asks(pane("a", [report("#4 the seed list sorts by week", now - 9 * MIN), report("#5 frost alerts go out at six", now - 5 * MIN)]), ["Approve the archive move?", "Which disk gets it, A or B?"]),
  ]);
  const first = row(page, "Approve the archive move?").locator("> button");
  await first.focus();
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement?.closest(".catch-up__row")?.textContent?.includes("Which disk gets it")), true, "closed, Tab goes to the next row");
  await first.focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Got it", "open, Tab from the row reaches its Got it");
  await page.keyboard.press("Enter");
  await page.locator(".catch-up__row", { hasText: "Approve the archive move?" }).waitFor({ state: "detached", timeout: 5_000 });
  assert.equal(await page.evaluate(() => document.activeElement?.closest(".catch-up__row")?.textContent?.includes("Which disk gets it")), true, "focus is on the next ask");
  // Space opens it too, and its Got it takes it.
  await page.keyboard.press("Space");
  const open = page.locator(".catch-up__row.is-open");
  await open.waitFor({ timeout: 5_000 });
  await open.locator(".catch-up__detail").getByRole("button", { name: "Got it" }).focus();
  await page.keyboard.press("Space");
  await page.locator(".catch-up__row", { hasText: "Which disk gets it" }).waitFor({ state: "detached", timeout: 5_000 });
  assert.match(await page.evaluate(() => document.activeElement?.textContent ?? ""), /#5 frost alerts/, "then on the first line of Finished");
  await page.close();
});

test("the last note's Got it by keyboard: focus goes to the others line, and the panel itself holds nothing", async (browser, directory) => {
  const now = Date.now();
  const page = await openPage(
    browser,
    directory,
    [asks(pane("a", []), ["Approve the archive move?"]), asks(pane("b", [report("Raked the paths.", now - 8 * MIN)]), ["Gravel or bark on the paths?"])],
    ".catch-up__row",
  );
  await row(page, "Approve the archive move?").locator("> button").focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await page.locator(".catch-up__row", { hasText: "Approve the archive move?" }).waitFor({ state: "detached", timeout: 5_000 });
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "catch-up-others", "focus lands on the others line");
  // With no others either, focus falls to the panel; it must not keep the list still.
  await page.evaluate(() => document.activeElement.blur());
  await page.evaluate((panes) => window.__push(panes), [asks(pane("a", []), ["Keep the old edging?"]), pane("b", [])]);
  await row(page, "Keep the old edging?").waitFor({ timeout: 5_000 });
  await row(page, "Keep the old edging?").locator("> button").focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await page.locator(".catch-up__row", { hasText: "Keep the old edging?" }).waitFor({ state: "detached", timeout: 5_000 });
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "catch-up-panel");
  await page.evaluate((panes) => window.__push(panes), [pane("a", [report("Sorted the seed list.", now - MIN)])]);
  await page.locator('[data-testid="catch-up-subject"]', { hasText: "Sorted the seed list." }).waitFor({ timeout: 5_000 });
  await page.close();
});

test("the foot's Got it takes only the listed session's notes; the others' are not sent", async (browser, directory) => {
  const now = Date.now();
  const page = await openPage(browser, directory, [
    asks(pane("a", [report("Sorted the seed list.", now - 9 * MIN)]), ["Approve the archive move?"]),
    asks(pane("b", [report("Raked the paths.", now - 8 * MIN)]), ["Gravel or bark on the paths?"]),
  ]);
  await page.locator(".catch-up__ack").click();
  const calls = await page.evaluate(() => window.__calls.filter((call) => call[0] === "gotIt"));
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0][1].map((entry) => entry.paneId), ["pane-a"], "only the session in front");
  assert.equal(await page.getByTestId("catch-up-others").textContent(), "1 ask in other sessions", "b's ask is still open");
  await page.close();
});

test("the other sessions' asks: one quiet line that opens to list them; a press goes to that pane", async (browser, directory) => {
  const now = Date.now();
  const page = await openPage(browser, directory, [
    pane("a", [report("Sorted the seed list.", now - 9 * MIN)]),
    asks(pane("b", [report("Raked the paths.", now - 8 * MIN)]), ["Gravel or bark on the paths?", "Keep the old edging?"]),
  ]);
  assert.equal(await page.getByTestId("catch-up-scope").textContent(), "Agent a");
  assert.equal(await page.getByTestId("catch-up-count").count(), 0, "the count is the asks listed, none here");
  assert.equal(await page.getByText("Raked the paths.").count(), 0, "another session's report is not listed");
  const others = page.getByTestId("catch-up-others");
  assert.equal(await others.textContent(), "2 asks in other sessions");
  assert.equal(await others.getAttribute("aria-expanded"), "false");
  await others.focus();
  await page.keyboard.press("Enter");
  assert.equal(await others.getAttribute("aria-expanded"), "true");
  const listed = page.getByRole("region", { name: "Other sessions" }).locator(".catch-up__row");
  assert.equal(await listed.count(), 2);
  assert.match(await listed.first().textContent(), /Agent b/, "each names its session");
  await listed.first().locator("> button").click();
  assert.deepEqual(await page.evaluate(() => window.__went), [{ type: "terminal", workspaceId: "ws-1", tabId: "tab-b", paneId: "pane-b" }]);
  // Now b is in front: its notes are listed, the ask pressed open, and a's are gone.
  await page.getByTestId("catch-up-scope").filter({ hasText: "Agent b" }).waitFor({ timeout: 5_000 });
  assert.equal(await page.locator(".catch-up__row.is-open", { hasText: "Gravel or bark" }).count(), 1);
  assert.equal(await page.getByText("Sorted the seed list.").count(), 0);
  assert.equal(await page.getByTestId("catch-up-others").count(), 0, "a has no ask");
  await page.close();
});

test("a pane with no agent in front: every session listed, each row named, a press goes to its pane", async (browser, directory) => {
  const now = Date.now();
  const page = await openPage(browser, directory, [
    pane("a", [report("Sorted the seed list.", now - 9 * MIN)]),
    asks(pane("b", [report("Raked the paths.", now - 8 * MIN)]), ["Gravel or bark on the paths?"]),
  ]);
  await page.evaluate(() => window.__focus("pane-shell"));
  await page.getByTestId("catch-up-scope").filter({ hasText: "All sessions" }).waitFor({ timeout: 5_000 });
  assert.equal(await page.locator('[data-testid="catch-up-subject"]').count(), 2);
  assert.equal(await page.getByTestId("catch-up-count").textContent(), "1");
  assert.equal(await page.getByTestId("catch-up-others").count(), 0, "nothing is left out");
  assert.match(await page.locator('[data-testid="catch-up-subject"]', { hasText: "Raked the paths." }).textContent(), /Agent b/);
  const ask = row(page, "Gravel or bark").locator("> button");
  assert.match(await ask.textContent(), /Agent b/);
  await ask.click();
  assert.deepEqual(await page.evaluate(() => window.__went.map((target) => target.paneId)), ["pane-b"]);
  await page.getByTestId("catch-up-scope").filter({ hasText: "Agent b" }).waitFor({ timeout: 5_000 });
  assert.equal(await page.locator(".catch-up__row.is-open", { hasText: "Gravel or bark" }).count(), 1, "it opens there");
  await page.close();
});

test("a second press on a row that moved up as it opened presses nothing: the open row above closes, or the list narrows to its session", async (browser, directory) => {
  const now = Date.now();
  // The result's own steps, indented under it as the parser keeps them: one result, not four.
  const steps = ["  - Sorted the seed list by week", "  - Moved the archive to the shed", "  - Raked the east path"];
  const spots = [0.2, 0.5, 0.8].flatMap((fx) => [0.1, 0.5, 0.9].map((fy) => ({ fx, fy })));
  const onActions = (page, at) => page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest("[data-testid='catch-up-note-actions'] button")?.textContent ?? "", at);
  // The open line above holds 0 to 3 steps: one of them closes by about the
  // height that brings the line below's actions under the press.
  const finishedPage = (held) =>
    openPage(browser, directory, [
      pane("a", [report("#4 frost alerts go out at six", now - 9 * MIN), report("#5 seed export writes one file per bed", now - 5 * MIN, [["#5 seed export writes one file per bed", ...steps.slice(0, held)].join("\n")])]),
    ]);
  const hits = { double: 0, twice: 0 };
  let hit = null;
  for (let held = 0; held <= steps.length; held += 1) {
    const page = await finishedPage(held);
    for (const { fx, fy } of spots) {
      // A double click, then two single presses 100 ms apart.
      for (const how of ["double", "twice"]) {
        await lineButton(page, "seed export").click();
        await page.locator(".catch-up__row.is-open", { hasText: "seed export" }).waitFor({ timeout: 5_000 });
        const box = await lineButton(page, "frost alerts").boundingBox();
        const press = { x: box.x + box.width * fx, y: box.y + box.height * fy };
        if (how === "double") {
          await page.mouse.dblclick(press.x, press.y);
          await page.waitForTimeout(150);
          if (await onActions(page, press)) hits.double += 1;
        } else {
          await page.mouse.click(press.x, press.y);
          await page.waitForTimeout(100);
          if (await onActions(page, press)) {
            hits.twice += 1;
            hit = { held, fx, fy };
          }
          await page.mouse.click(press.x, press.y);
          await page.waitForTimeout(150);
        }
        assert.deepEqual(await page.evaluate(() => window.__calls ?? []), [], `${held} steps above, ${how} at ${Math.round(press.x)},${Math.round(press.y)}: nothing taken or asked`);
        assert.equal(await page.locator('[data-testid="catch-up-subject"]').count(), 2, "both lines are still listed");
        if (await page.locator(".catch-up__row.is-open").count()) await page.locator(".catch-up__row.is-open > button").click();
        await page.mouse.move(800, 700);
      }
    }
    await page.close();
  }
  assert.ok(hits.double > 0 && hits.twice > 0, `the line below moved up under the pointer (double ${hits.double}, twice ${hits.twice}), so the case was met`);

  // Over a second later, a press at that same point is meant: the button under it acts.
  const later = await finishedPage(hit.held);
  await lineButton(later, "seed export").click();
  await later.locator(".catch-up__row.is-open", { hasText: "seed export" }).waitFor({ timeout: 5_000 });
  const box = await lineButton(later, "frost alerts").boundingBox();
  const press = { x: box.x + box.width * hit.fx, y: box.y + box.height * hit.fy };
  await later.mouse.click(press.x, press.y);
  await later.waitForTimeout(1_100);
  const under = await onActions(later, press);
  assert.ok(under === "Got it" || under === "Explain more", `a button is under the press (${under})`);
  await later.mouse.click(press.x, press.y);
  await later.waitForFunction(() => (window.__calls ?? []).length === 1, null, { timeout: 5_000 });
  // And a quick press elsewhere on an action is meant too.
  if (under === "Explain more") await actions(later, "frost alerts").getByRole("button", { name: "Got it" }).click();
  else {
    await lineButton(later, "seed export").click();
    await actions(later, "seed export").getByRole("button", { name: "Got it" }).click();
  }
  await later.waitForFunction(() => (window.__calls ?? []).length === 2, null, { timeout: 5_000 });
  assert.deepEqual((await later.evaluate(() => window.__calls)).map((call) => call[0]), [under === "Got it" ? "noteGotIt" : "explainMore", "noteGotIt"]);
  await later.close();

  // Every session listed: opening b's ask goes to b, and the list narrows to
  // it. a's asks above it (1 to 3) set how far it moves up.
  let narrowed = 0;
  for (let above = 1; above <= 3; above += 1) {
    for (const fy of [0.1, 0.5, 0.9]) {
      const many = await openPage(
        browser,
        directory,
        [asks(pane("a", []), ["Approve the archive move?", "Keep the old edging?", "Water the beds tonight?"].slice(0, above)), asks(pane("b", []), ["Gravel or bark on the paths?"])],
        ".catch-up__row",
      );
      await many.evaluate(() => window.__focus("pane-shell"));
      await many.getByTestId("catch-up-scope").filter({ hasText: "All sessions" }).waitFor({ timeout: 5_000 });
      const box = await row(many, "Gravel or bark").locator("> button").boundingBox();
      const press = { x: box.x + box.width * 0.3, y: box.y + box.height * fy };
      await many.mouse.click(press.x, press.y);
      await many.getByTestId("catch-up-scope").filter({ hasText: "Agent b" }).waitFor({ timeout: 5_000 });
      if (await onActions(many, press)) narrowed += 1;
      await many.mouse.click(press.x, press.y);
      await many.waitForTimeout(150);
      assert.deepEqual(await many.evaluate(() => (window.__calls ?? []).filter((call) => call[0] !== "gotIt")), [], `${above} asks above, at ${fy}: nothing taken or asked`);
      assert.equal(await many.locator(".catch-up__row", { hasText: "Gravel or bark" }).count(), 1, "b's ask is still listed");
      await many.close();
    }
  }
  assert.ok(narrowed > 0, "b's ask moved up under the pointer at least once, so the case was met");
});

test("Explain more by mouse and keyboard: one call per press, the note stays, marked; a refusal says why", async (browser, directory) => {
  const now = Date.now();
  const page = await openPage(browser, directory, [
    asks(pane("a", [report("#4 the seed list sorts by week", now - 9 * MIN)]), ["Approve the archive move?", "Which disk gets it, A or B?"]),
  ]);
  const ask = row(page, "Approve the archive move?");
  await openRow(page, "Approve the archive move?");
  await actions(page, "Approve the archive move?").getByRole("button", { name: "Explain more" }).click();
  await ask.filter({ hasText: "asked to explain" }).waitFor({ timeout: 5_000 });
  assert.deepEqual(await page.evaluate(() => window.__calls), [["explainMore", { paneId: "pane-a", key: "pane-a-q0" }]], "Got it is not pressed with it");
  assert.equal(await page.locator(".catch-up__row", { hasText: "Approve the archive move?" }).count(), 1, "the ask stays");
  // Keyboard: Enter opens a row, Tab passes its Got it and reaches Explain more.
  const second = row(page, "Which disk gets it");
  await second.locator("> button").focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Explain more");
  await page.keyboard.press("Enter");
  await second.filter({ hasText: "asked to explain" }).waitFor({ timeout: 5_000 });
  assert.equal((await page.evaluate(() => window.__calls)).length, 2);
  // A summary line asks about its newest report.
  await page.locator('[data-testid="catch-up-subject"] > button').click();
  const open = page.locator('[data-testid="catch-up-subject"].is-open .catch-up__detail');
  await open.getByRole("button", { name: "Explain more" }).click();
  await page.locator('[data-testid="catch-up-subject"]', { hasText: "asked to explain" }).waitFor({ timeout: 5_000 });
  assert.deepEqual((await page.evaluate(() => window.__calls)).map((call) => call[0]), ["explainMore", "explainMore", "explainMore"]);
  // Refused: nothing is marked and the row says why.
  await page.evaluate(() => (window.__refuse = "It is waiting on a question in its tab."));
  await open.getByRole("button", { name: "Explain more" }).click();
  await page.getByRole("status").filter({ hasText: "Not sent: It is waiting on a question in its tab." }).waitFor({ timeout: 5_000 });
  // Main out of reach: the row says so, and nothing is left unhandled.
  const unhandled = [];
  page.on("pageerror", (error) => unhandled.push(error.message));
  await page.evaluate(() => (window.__ipcDown = true));
  await open.getByRole("button", { name: "Explain more" }).click();
  await page.getByRole("status").filter({ hasText: "Not sent: Codara could not reach that session." }).waitFor({ timeout: 5_000 });
  assert.deepEqual(unhandled, []);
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
