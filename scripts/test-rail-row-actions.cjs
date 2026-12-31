#!/usr/bin/env node
// test-runner: heavy (launches Chromium through Playwright)
"use strict";

// A rail row's "…" (DESIGN.md "Row actions on hover in the rail") shows only
// on the row under the pointer, the row holding keyboard focus and the row
// whose menu is open. The real WorkspaceRail renders fixture workspaces (a
// folder, a project with a worktree, plain workspaces, one selected) with the
// app's stylesheet, and each state is read from the computed style:
//   - at rest every "…" is hidden, the selected workspace's too, with opacity
//     only: it keeps its 18px slot and the counts beside it stay visible
//   - hovering a folder header, a workspace, the selected one or a worktree
//     shows that row's "…" and no other, and nothing in the row moves
//   - Tab reaches a hidden "…" and keyboard focus shows it
//   - an open menu keeps it shown after the pointer leaves; a mouse click
//     that leaves focus on it does not pin it once the menu is closed
//   - no hover (touch) shows them all; the fade is at most 100 ms and reduced
//     motion has none
//
//   node scripts/test-rail-row-actions.cjs
//   CODARA_RAIL_SHOTS=/some/dir node scripts/test-rail-row-actions.cjs   (also saves screenshots)

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");
const { chromium } = require("@playwright/test");

const ROOT = path.resolve(__dirname, "..");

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

const HARNESS = `import React from "react";
import { createRoot } from "react-dom/client";
import "./src/renderer/src/styles.css";
import WorkspaceRail from "./src/renderer/src/components/WorkspaceRail";
import { resolveWorkspaceIcon } from "./src/renderer/src/components/workspace-icons";
import { ThemeContext } from "./src/renderer/src/theme/theme-context";

// Every other bridge call answers nothing: a value that is a resolved promise
// and also an unsubscribe function, so reads find no data and listeners detach.
const answer = () => {
  const value = () => undefined;
  value.then = (ok, fail) => Promise.resolve(null).then(ok, fail);
  value.catch = () => Promise.resolve(null);
  value.finally = (done) => Promise.resolve(null).finally(done);
  return value;
};
const known = {
  fs: { pathExists: async ({ target }) => ({ exists: !target.startsWith("ssh://") }) },
  // The workspace menu's sleep entry reads the preferences.
  preferences: { load: async () => ({}), onChanged: () => () => undefined, set: async () => undefined },
  // No other computers, so the rail ends with the workspaces.
  computers: undefined,
};
const bridge = (own = {}) => new Proxy(function () {}, {
  get: (target, key) => (key in own ? own[key] : key === "then" ? undefined : bridge()),
  apply: () => answer(),
});
window.spark = bridge(known);
window.matchesIcon = (svg, icon) => {
  const expected = svg.cloneNode(false);
  expected.innerHTML = resolveWorkspaceIcon(icon).path;
  return svg.isEqualNode(expected);
};

const repo = "/work/widgets";
const workspaces = [
  { id: "ws-docs", name: "Docs site", cwd: "/work/docs", color: "#8b7cf6", workers: [], groupId: "g-clients" },
  { id: "ws-shop", name: "Shop front", cwd: "/work/shop", color: "#5fb3d9", workers: [], groupId: "g-clients" },
  { id: "ws-widgets", name: "Widgets", cwd: repo, color: "#e0a050", workers: [] },
  { id: "ws-wt", name: "feat/search", cwd: "/work/trees/widgets/search", color: "#e0a050", workers: [],
    copyBranch: { repoCwd: repo, branch: "feat/search", baseBranch: "main", city: "search", mode: "fork", createdAt: "2026-11-29T10:00:00Z" } },
  { id: "ws-notes", name: "Notes", cwd: "ssh://dev-box/work/notes", remote: { hostId: "dev-box" }, color: "#6cc08b", workers: [] },
  { id: "ws-api", name: "Api server", cwd: "ssh://staging-eu-west-development/work/api", icon: "api", color: "#d9708f", workers: [] },
];
const noop = () => undefined;
const theme = { theme: "codara-classic", resolvedTheme: "codara-classic", themeMode: "dark", setTheme: noop };
const props = {
  side: "left",
  sections: ["workspaces"],
  draggingSection: null,
  workspaces,
  workspaceGroups: [{ id: "g-clients", name: "Clients", collapsed: false, color: "#8b7cf6" }],
  workspaceRailOrder: ["g-clients", "ws-widgets", "ws-wt", "ws-notes", "ws-api"],
  activeId: "ws-notes",
  editingId: null,
  width: 272,
  activeWorkspace: workspaces[4],
  tabCountsByWorkspaceId: { "ws-docs": { open: 2, running: 0 }, "ws-widgets": { open: 3, running: 1 }, "ws-notes": { open: 2, running: 0 }, "ws-wt": { open: 1, running: 0 } },
  branchByWorkspaceId: { "ws-widgets": "main", "ws-wt": "feat/search", "ws-notes": "main" },
  split: 1,
  collapsed: { workspaces: false, graph: true, explorer: true },
  activePath: null,
  git: { status: null, log: null, loading: false, readError: null, gitVersion: 0, refresh: async () => undefined, bumpVersion: noop, notifyChanged: noop },
  activeDiffTarget: null,
  // The rail reads this on every render (the Explorer follows the active pane's folder).
  sourceRepo: {
    shown: null, picked: false, choices: [], elsewhere: null, truncated: false,
    pick: noop, activePaneId: null, activeFolder: null, activeRepo: null,
  },
  onCreateWorkspaceGroup: () => "g-new",
};
const handlers = Object.fromEntries([
  "onActivate", "onEdit", "onChange", "onPreviewColor", "onCreateCopyBranch", "onDelete", "onMoveWorkspace",
  "onChangeWorkspaceGroup", "onReorderWorkspaceRailItem", "onDeleteWorkspaceGroup", "onCloseEditor", "onCreate", "onCreateRemote",
  "onSplitChange", "onToggleSection", "onMoveSection", "onSectionDragStart", "onSectionDragEnd", "onOpenGitHubQueueItem", "onOpenFile",
  "onOpenFileEntry", "onDeleteFile", "onRenameFile", "onRunPlan", "onOpenDiffTab", "onOpenCommitDiffTab", "onOpenDiffForPath",
  "onAddExternalFolder", "onRemoveExternalFolder", "onOpenExternalWorktree",
].map((name) => [name, noop]));
function Harness() {
  const [editingId, setEditingId] = React.useState(null);
  const [width, setWidth] = React.useState(props.width);
  window.setRailWidth = setWidth;
  window.setEditingId = setEditingId;
  return (
    <ThemeContext.Provider value={theme}>
      <div style={{ height: 600, display: "flex" }}>
        <WorkspaceRail {...props} {...handlers} width={width} editingId={editingId} />
      </div>
    </ThemeContext.Provider>
  );
}
createRoot(document.getElementById("root")).render(<Harness />);
`;

const ROWS = {
  folder: { row: '[data-workspace-group-id="g-clients"] > .spark-rail-row', label: "the folder header" },
  workspace: { row: '[data-workspace-id="ws-widgets"]', label: "a workspace" },
  selected: { row: '[data-workspace-id="ws-notes"]', label: "the selected workspace" },
  worktree: { row: '[data-workspace-id="ws-wt"]', label: "a worktree row" },
};
const more = (row) => `${row} .spark-rail-row-more`;

/** Every "…" in the rail with its settled opacity, once no transition runs. */
async function readButtons(page) {
  return page.evaluate(async () => {
    const buttons = [...document.querySelectorAll(".spark-rail-row-more")];
    await Promise.all(buttons.flatMap((button) => button.getAnimations().map((animation) => animation.finished.catch(() => null))));
    return buttons.map((button) => {
      const style = getComputedStyle(button);
      const box = button.getBoundingClientRect();
      const row = button.closest(".spark-rail-row");
      return {
        row: row.dataset.workspaceId || `group:${row.parentElement.dataset.workspaceGroupId}`,
        opacity: Number(style.opacity),
        display: style.display,
        visibility: style.visibility,
        width: Math.round(box.width),
        x: Math.round(box.x),
        transition: style.transition,
      };
    });
  });
}

async function shownRows(page) {
  return (await readButtons(page)).filter((button) => button.opacity > 0).map((button) => button.row).sort();
}

const ROW_ID = { folder: "group:g-clients", workspace: "ws-widgets", selected: "ws-notes", worktree: "ws-wt" };

async function rest(page) {
  await page.mouse.move(600, 580);
}

async function main() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codara-rail-row-actions-"));
  let browser;
  try {
    await esbuild.build({
      stdin: { contents: HARNESS, resolveDir: ROOT, sourcefile: "rail-row-actions-harness.tsx", loader: "tsx" },
      bundle: true,
      platform: "browser",
      format: "iife",
      outfile: path.join(directory, "view.js"),
      jsx: "automatic",
      alias: { "@shared": path.join(ROOT, "src", "shared") },
      loader: { ".png": "dataurl", ".svg": "dataurl", ".woff2": "dataurl", ".woff": "dataurl", ".ttf": "dataurl" },
      logLevel: "silent",
      define: { "process.env.NODE_ENV": '"production"' },
    });
    // Inline, so the page may read its rules (a file:// sheet is cross-origin).
    const css = fs.readFileSync(path.join(directory, "view.css"), "utf8").replace(/<\/style/gi, "<\\/style");
    fs.writeFileSync(
      path.join(directory, "index.html"),
      `<!doctype html><html data-theme="codara-classic" data-theme-mode="dark"><head><meta charset="utf-8"><style>${css}</style>
      <style>html, body { margin: 0; background: var(--bg); color: var(--ink); }</style></head>
      <body><div id="root"></div><script src="view.js"></script></body></html>`,
    );
    browser = await launchBrowser();
    const shots = process.env.CODARA_RAIL_SHOTS ? path.resolve(process.env.CODARA_RAIL_SHOTS) : null;
    if (shots) fs.mkdirSync(shots, { recursive: true });

    const page = await browser.newPage({ viewport: { width: 700, height: 600 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto("file://" + path.join(directory, "index.html"));
    await page.waitForSelector(ROWS.worktree.row, { timeout: 10_000 });
    await rest(page);
    const clip = { x: 0, y: 0, width: 272, height: 470 };
    // Both saved SSH metadata and a virtual cwd alone identify the host.
    const hosts = page.getByTestId("workspace-ssh-host");
    assert.deepEqual(await hosts.allTextContents(), ["SSH dev-box", "SSH staging-eu-west-development"]);
    const selected = page.locator(ROWS.selected.row);
    assert.equal(await selected.getByTestId("workspace-branch").textContent(), "main");
    assert.equal(await selected.getByTestId("workspace-tab-count").textContent(), "2");
    const hasIcon = (id, icon) => page.locator(`[data-workspace-id="${id}"] [data-testid="workspace-icon-tile"] svg`)
      .evaluate((svg, name) => window.matchesIcon(svg, name), icon);
    assert.ok(await hasIcon("ws-notes", "server"), "default server icon");
    assert.ok(await hasIcon("ws-api", "api"), "custom icon");
    assert.ok(await hasIcon("ws-docs", "folder"), "local folder icon");
    assert.equal(await page.getByTestId("workspace-missing").count(), 0, "SSH paths are not local folders");
    await page.evaluate(() => window.setRailWidth(196));
    await page.waitForFunction(() => document.querySelector('[data-workspace-id="ws-api"]').offsetWidth < 196);
    const longHost = hosts.last();
    assert.equal(await longHost.getAttribute("title"), "SSH staging-eu-west-development");
    assert.ok(await longHost.evaluate((node) =>
      node.clientWidth > 30 && node.scrollWidth > node.clientWidth && getComputedStyle(node).textOverflow === "ellipsis"
    ), "the SSH label should stay visible and its long alias truncate");
    if (shots) await page.screenshot({ path: path.join(shots, "rail-compact.png"), clip: { ...clip, width: 196 } });
    await page.evaluate(() => window.setRailWidth(272));
    await page.waitForFunction(() => document.querySelector('[data-workspace-id="ws-api"]').offsetWidth > 196);
    if (shots) {
      await readButtons(page);
      await page.screenshot({ path: path.join(shots, "rail-rest.png"), clip });
      await page.hover(ROWS.workspace.row);
      await readButtons(page);
      await page.screenshot({ path: path.join(shots, "rail-hover.png"), clip });
      await rest(page);
    }

    // At rest: all hidden, by opacity alone, each in its 18px slot.
    const atRest = await readButtons(page);
    assert.deepEqual(atRest.map((button) => button.row).sort(), ["group:g-clients", "ws-api", "ws-docs", "ws-notes", "ws-shop", "ws-widgets", "ws-wt"]);
    for (const button of atRest) {
      assert.equal(button.opacity, 0, `${button.row}: its "…" shows at rest`);
      assert.notEqual(button.display, "none", `${button.row}: hidden with display none`);
      assert.equal(button.visibility, "visible", `${button.row}: hidden with visibility`);
      assert.equal(button.width, 18, `${button.row}: its "…" lost its slot`);
    }
    const counts = await page.$$eval('[data-testid="workspace-tab-count"]', (nodes) => nodes.map((node) => ({ text: node.textContent, opacity: getComputedStyle(node).opacity, x: Math.round(node.getBoundingClientRect().x) })));
    assert.ok(counts.some((count) => count.text === "1/3") && counts.some((count) => count.text === "2"), `the counts are missing: ${JSON.stringify(counts)}`);
    for (const count of counts) assert.equal(count.opacity, "1", `the count ${count.text} fades at rest`);

    // Hover: that row only, and nothing moves.
    for (const [key, { row, label }] of Object.entries(ROWS)) {
      await page.hover(row, { position: { x: 30, y: 8 } });
      assert.deepEqual(await shownRows(page), [ROW_ID[key]], `hovering ${label} shows the wrong "…"`);
      const hovered = (await readButtons(page)).find((button) => button.row === ROW_ID[key]);
      const resting = atRest.find((button) => button.row === ROW_ID[key]);
      assert.equal(hovered.x, resting.x, `${label}: its "…" moved when it appeared`);
      assert.equal(hovered.width, 18, `${label}: its "…" changed size when it appeared`);
      const countsNow = await page.$$eval('[data-testid="workspace-tab-count"]', (nodes) => nodes.map((node) => Math.round(node.getBoundingClientRect().x)));
      assert.deepEqual(countsNow, counts.map((count) => count.x), `${label}: a count moved on hover`);
      await rest(page);
      assert.deepEqual(await shownRows(page), [], `${label}: its "…" stays after the pointer left`);
    }

    // Keyboard: Tab reaches the hidden "…" of a workspace, and focus shows it.
    await page.evaluate(() => document.activeElement?.blur());
    let reached = false;
    for (let step = 0; step < 80 && !reached; step += 1) {
      await page.keyboard.press("Tab");
      reached = await page.evaluate(() => document.activeElement?.matches('[data-workspace-id="ws-api"] .spark-rail-row-more') ?? false);
    }
    assert.ok(reached, 'Tab never reaches the "…" of a workspace');
    assert.deepEqual(await shownRows(page), ["ws-api"], 'keyboard focus does not show the row\'s "…"');
    await page.evaluate(() => document.activeElement?.blur());
    assert.deepEqual(await shownRows(page), [], 'the "…" stays after focus left');

    // An open menu keeps its "…" after the pointer leaves.
    await page.click(more(ROWS.workspace.row));
    await page.getByRole("menu", { name: "Workspace actions" }).waitFor({ timeout: 5_000 });
    await rest(page);
    assert.equal(await page.getAttribute(more(ROWS.workspace.row), "aria-expanded"), "true");
    assert.deepEqual(await shownRows(page), ["ws-widgets"], 'an open menu lost its "…"');
    // Closing it by mouse leaves focus on the button, not a visible focus.
    await page.click(more(ROWS.workspace.row));
    await page.getByRole("menu", { name: "Workspace actions" }).waitFor({ state: "detached", timeout: 5_000 });
    await rest(page);
    assert.equal(await page.evaluate(() => document.activeElement?.matches('[data-workspace-id="ws-widgets"] .spark-rail-row-more') ?? false), true, "the click did not focus the button");
    assert.deepEqual(await shownRows(page), [], 'a mouse click pins the "…" after its menu closed');

    await page.click(more(ROWS.folder.row));
    await page.getByRole("menu", { name: "Folder actions" }).waitFor({ timeout: 5_000 });
    await rest(page);
    assert.deepEqual(await shownRows(page), ["group:g-clients"], 'the folder\'s open menu lost its "…"');
    await page.keyboard.press("Escape");
    await page.getByRole("menu", { name: "Folder actions" }).waitFor({ state: "detached", timeout: 5_000 });

    // The status and icon pickers hang off the "…" outside the row: open, it stays.
    for (const [item, dialog] of [["Set status", "Status of Widgets"], ["Change icon", "Change workspace icon"]]) {
      await page.click(ROWS.workspace.row, { button: "right", position: { x: 30, y: 8 } });
      await page.getByText(item).click();
      await page.getByRole("dialog", { name: dialog }).waitFor({ timeout: 5_000 });
      await page.hover(`[role="dialog"][aria-label="${dialog}"]`);
      assert.deepEqual(await shownRows(page), ["ws-widgets"], `the "…" hides while "${dialog}" is open`);
      await page.mouse.click(600, 580);
      await page.getByRole("dialog", { name: dialog }).waitFor({ state: "detached", timeout: 5_000 });
      await page.evaluate(() => document.activeElement?.blur());
    }

    // Renaming: the button is the Done check, shown with the pointer away.
    await page.evaluate(() => window.setEditingId("ws-api"));
    await page.waitForSelector('[data-workspace-id="ws-api"] .spark-rail-row-more[title="Done"]');
    await page.evaluate(() => document.activeElement?.blur());
    await rest(page);
    assert.deepEqual(await shownRows(page), ["ws-api"], "the rename's Done check is hidden");
    await page.evaluate(() => window.setEditingId(null));

    // The fade is at most 100 ms, and none with reduced motion.
    const fade = (await readButtons(page))[0].transition;
    const opacityPart = fade.split(/,(?![^(]*\))/).map((part) => part.trim()).find((part) => part.startsWith("opacity"));
    assert.ok(opacityPart, `no opacity transition: ${fade}`);
    assert.ok(Number(/([\d.]+)s/.exec(opacityPart)[1]) <= 0.1, `the fade is longer than 100 ms: ${opacityPart}`);
    await page.emulateMedia({ reducedMotion: "reduce" });
    for (const button of await readButtons(page)) assert.match(button.transition, /^(none|all 0s)/, `${button.row}: a transition runs with reduced motion: ${button.transition}`);
    await page.emulateMedia({ reducedMotion: "no-preference" });

    // No hover (touch): every "…" stays visible.
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "hover", value: "none" }] });
    if (await page.evaluate(() => matchMedia("(hover: none)").matches)) {
      for (const button of await readButtons(page)) assert.equal(button.opacity, 1, `${button.row}: hidden on a device with no hover`);
    } else {
      // This Chromium cannot emulate hover: read the rule from the stylesheet.
      const rule = await page.evaluate(() => {
        for (const sheet of document.styleSheets) {
          for (const media of sheet.cssRules) {
            if (media instanceof CSSMediaRule && /hover:\s*none/.test(media.conditionText)) {
              for (const inner of media.cssRules) if (inner.selectorText === ".spark-rail-row-more") return inner.style.opacity;
            }
          }
        }
        return null;
      });
      assert.equal(rule, "1", 'no "(hover: none)" rule shows the "…"');
    }

    assert.deepEqual(errors, [], "the rail threw");
    console.log("rail row actions: hidden at rest, shown on hover, keyboard focus and an open menu; slot and counts kept");
  } finally {
    await browser?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
