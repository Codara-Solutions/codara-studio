#!/usr/bin/env node
// test-runner: heavy (launches Chromium through Playwright)
"use strict";

// The Catch-up panel's Finished summary in a browser, with the real
// component and its hooks (src/renderer/src/components/catch-up/CatchUpPanel.tsx):
//   - closed summary lines run no Markdown parser; an open one does;
//   - a live line changing does not build the summary again;
//   - an open line stays in sight, open and focused, when a sixth subject
//     pushes it past the five lines;
//   - an open line keeps its focus when the list sorts again under it.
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
          : { parseCatchUpBody: "__parses", parseCatchUpInline: "__parses" };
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
      gotIt: async () => window.__panes,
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

async function openPage(browser, directory, panes) {
  const page = await browser.newPage({ viewport: { width: 900, height: 800 } });
  await page.addInitScript(fakeSpark);
  await page.addInitScript((initial) => {
    window.__panes = initial;
  }, panes);
  await page.goto("file://" + path.join(directory, "harness.html"));
  await page.locator('[data-testid="catch-up-subject"]').first().waitFor({ timeout: 10_000 });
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
