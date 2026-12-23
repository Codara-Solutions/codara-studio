#!/usr/bin/env node
// test-runner: heavy (launches Chromium through Playwright)
"use strict";

// Source Control's change lists (ChangeSection, ChangeList, ChangeRow) from
// the keyboard alone, in a browser with the real components over a pretend
// repository whose actions disable the panel while they run, as GitPanel
// does: moving between rows, opening a diff, the actions the mouse gets on
// hover, folding a section, and where focus is once a row, a folder or a
// whole section is gone.
//
//   node scripts/test-source-control-keyboard-ui.cjs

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

const HARNESS = `
import React from "react";
import { createRoot } from "react-dom/client";
import ChangeSection from "./src/renderer/src/components/git/ChangeSection";
import ChangeList from "./src/renderer/src/components/git/ChangeList";

const change = (path) => ({ path, status: "modified", staged: false, untracked: false });
const fresh = (path) => ({ path, status: "untracked", staged: false, untracked: true });
const log = (...call) => window.__log.push(call);
window.__log = [];

function Harness() {
  const [unstaged, setUnstaged] = React.useState([change("a.ts"), change("src/b.ts"), change("c.ts"), fresh("new/1.ts"), fresh("new/2.ts")]);
  const [staged, setStaged] = React.useState([]);
  const [folded, setFolded] = React.useState({});
  const [busy, setBusy] = React.useState(false);
  // Every action disables the panel first and settles later.
  const run = (name, files, apply) => {
    log(name, ...files.map((file) => file.path));
    setBusy(true);
    setTimeout(() => { apply?.(); setBusy(false); }, 60);
  };
  const without = (list, files) => list.filter((file) => !files.some((gone) => gone.path === file.path));
  const stage = (files) => run("stage", files, () => { setUnstaged((l) => without(l, files)); setStaged((l) => [...l, ...files]); });
  const unstage = (files) => run("unstage", files, () => { setStaged((l) => without(l, files)); setUnstaged((l) => [...l, ...files]); });
  const discard = (files) => run("discard", files, () => setUnstaged((l) => without(l, files)));
  const section = (key, title, files, actions, children) => (
    <ChangeSection key={key} title={title} count={files.length} collapsed={Boolean(folded[key])} disabled={busy} actions={actions}
      onToggle={() => { log("toggle", key); setFolded((f) => ({ ...f, [key]: !f[key] })); }}>{children}</ChangeSection>
  );
  const list = (files, isStaged) => (
    <ChangeList files={files} staged={isStaged} prefix="" disabled={busy} selectedPath={null}
      stats={{ "a.ts": { additions: 2, deletions: 1 } }}
      onOpenDiff={(file) => log("diff", file.path)} onPinDiff={(file) => log("pin", file.path)}
      onStage={(file) => stage([file])} onUnstage={(file) => unstage([file])} onDiscard={(file) => discard([file])}
      onOpenFile={(file) => log("file", file.path)}
      onStageFolder={(_dir, files) => stage(files)} onDiscardFolder={(_dir, files) => discard(files)} />
  );
  return (
    <div style={{ width: 320 }}>
      <button id="before">before</button>
      <div>
        {unstaged.length > 0 && section("changes", "Unstaged", unstaged,
          [{ key: "stage-all", title: "Stage all changes", icon: "+", onClick: () => stage(unstaged) }], list(unstaged, false))}
        {staged.length > 0 && section("staged", "Staged", staged,
          [{ key: "unstage-all", title: "Unstage all changes", icon: "-", onClick: () => unstage(staged) }], list(staged, true))}
        {section("history", "History", [], [{ key: "fetch", title: "Fetch", icon: "f", onClick: () => run("fetch", []) }], null)}
      </div>
      <button id="after">after</button>
    </div>
  );
}
createRoot(document.getElementById("root")).render(<Harness />);
`;

async function main() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codara-scm-keyboard-"));
  let browser;
  let failed = 0;
  try {
    await esbuild.build({
      stdin: { contents: HARNESS, resolveDir: ROOT, sourcefile: "harness.tsx", loader: "tsx" },
      bundle: true,
      platform: "browser",
      format: "iife",
      outfile: path.join(directory, "harness.js"),
      jsx: "automatic",
      alias: { "@shared": path.join(ROOT, "src", "shared") },
      loader: { ".svg": "dataurl", ".png": "dataurl" },
      logLevel: "silent",
      define: { "process.env.NODE_ENV": '"production"' },
    });
    fs.writeFileSync(
      path.join(directory, "harness.html"),
      `<!doctype html><html><head><link rel="stylesheet" href="harness.css"></head><body><div id="root"></div><script src="harness.js"></script></body></html>`,
    );
    browser = await launchBrowser();

    const scenario = async (name, fn) => {
      const page = await browser.newPage();
      page.setDefaultTimeout(5000);
      const errors = [];
      page.on("pageerror", (err) => errors.push(err.message));
      try {
        await page.goto("file://" + path.join(directory, "harness.html"));
        await page.getByTestId("change-row").first().waitFor();
        await page.locator("#before").focus();
        // Where focus is: a row's key, a section's title, or a control's name.
        const describe = () =>
          page.evaluate(() => {
            const el = document.activeElement;
            if (!el || el === document.body) return "nothing";
            if (el.matches("[data-scm-section-toggle]")) return el.lastElementChild.textContent;
            return el.dataset.scmRow ?? (el.id || el.title || el.textContent);
          });
        await fn({
          page,
          press: async (...keys) => { for (const key of keys) await page.keyboard.press(key); },
          at: async (expected) => {
            for (let i = 0; i < 40 && (await describe()) !== expected; i += 1) await page.waitForTimeout(25);
            assert.equal(await describe(), expected);
          },
          idle: () => page.waitForFunction(() => !document.querySelector('[data-testid="change-row"] button[disabled]')),
          log: () => page.evaluate(() => window.__log.splice(0)),
          row: (p) => page.locator(`[data-testid="change-row"][data-path="${p}"]`),
          folder: page.getByTestId("change-folder"),
        });
        assert.deepEqual(errors, [], "no page errors");
        console.log(`PASS ${name}`);
      } catch (err) {
        failed += 1;
        console.error(`FAIL ${name}`);
        console.error(err && err.stack ? err.stack : err);
      } finally {
        await page.close();
      }
    };

    await scenario("a section folds with Enter and Space, once per press", async (t) => {
      const toggle = t.page.getByRole("button", { name: "Unstaged", exact: true });
      await t.press("Tab");
      await t.at("Unstaged");
      assert.equal(await toggle.getAttribute("aria-expanded"), "true");
      await t.page.keyboard.down("Enter");
      await t.page.keyboard.down("Enter");
      await t.page.keyboard.down("Enter");
      await t.page.keyboard.up("Enter");
      assert.deepEqual(await t.log(), [["toggle", "changes"]]);
      assert.equal(await toggle.getAttribute("aria-expanded"), "false");
      await t.press("Space");
      assert.equal(await toggle.getAttribute("aria-expanded"), "true");
      await t.at("Unstaged");
      await t.press("Tab");
      await t.at("Stage all changes");
      // The mouse still folds from anywhere on the header, once.
      await t.log();
      await t.page.getByText("Unstaged", { exact: true }).click();
      assert.deepEqual(await t.log(), [["toggle", "changes"]]);
    });

    await scenario("the list is one Tab stop and the arrows move between rows", async (t) => {
      await t.press("Tab", "Tab", "Tab");
      await t.at("file:a.ts");
      assert.equal(await t.row("a.ts").getByRole("button").first().getAttribute("aria-label"), "Modified: a.ts");
      await t.press("ArrowDown");
      await t.at("file:src/b.ts");
      await t.press("Enter");
      await t.press("Space");
      assert.deepEqual(await t.log(), [["diff", "src/b.ts"], ["diff", "src/b.ts"]]);
      await t.press("End");
      await t.at("folder:new");
      await t.press("Enter", "ArrowDown", "ArrowDown", "ArrowDown");
      await t.at("file:new/2.ts");
      await t.press("Home", "ArrowUp");
      await t.at("file:a.ts");
      // Out to the header and back in, past the action the header shows: the
      // list remembers its row.
      await t.press("ArrowDown", "Shift+Tab");
      await t.at("Unstaged");
      await t.press("Tab", "Tab");
      await t.at("file:src/b.ts");
    });

    await scenario("the row's hover actions show and run from the keyboard", async (t) => {
      const row = t.row("a.ts");
      assert.ok((await row.textContent()).includes("+2"));
      assert.equal(await row.getByTitle("Discard changes").count(), 0);
      await t.press("Tab", "Tab", "Tab");
      await row.getByTitle("Discard changes").waitFor();
      assert.ok(!(await row.textContent()).includes("+2"), "the counts made way, as on hover");
      await t.press("Tab");
      await t.at("Open file");
      await t.press("Enter");
      assert.deepEqual(await t.log(), [["file", "a.ts"]]);
      await t.at("file:a.ts");
      await t.press("Tab", "Tab");
      await t.at("Discard changes");
      await t.press("Tab");
      await t.at("Stage changes");
      await t.press("Tab");
      await t.at("History");
      assert.equal(await row.getByTitle("Discard changes").count(), 0, "leaving the row hides them");
    });

    await scenario("discarding a row moves on to the next one, and a held Enter discards one", async (t) => {
      await t.press("Tab", "Tab", "Tab", "Tab", "Tab");
      await t.at("Discard changes");
      await t.page.keyboard.down("Enter");
      await t.at("file:a.ts");
      await t.row("a.ts").waitFor({ state: "detached" });
      await t.at("file:src/b.ts");
      for (let i = 0; i < 4; i += 1) await t.page.keyboard.down("Enter");
      await t.page.keyboard.up("Enter");
      await t.idle();
      assert.deepEqual((await t.log()).filter(([name]) => name === "discard"), [["discard", "a.ts"]]);
      assert.equal(await t.row("src/b.ts").count(), 1);
    });

    await scenario("a folder's Discard asks first, and a held key does not answer", async (t) => {
      const confirm = t.page.getByRole("button", { name: "Delete 2 files in new/?", exact: true });
      await t.press("Tab", "Tab", "Tab", "End", "Tab");
      await t.at("Discard these 2 files");
      await t.page.keyboard.down("Enter");
      await confirm.waitFor();
      await t.page.waitForTimeout(450);
      for (let i = 0; i < 4; i += 1) await t.page.keyboard.down("Enter");
      await t.page.keyboard.up("Enter");
      assert.deepEqual(await t.log(), []);
      await t.press("Escape");
      await t.at("folder:new");
      assert.equal(await confirm.count(), 0, "Escape takes the question back");
      await t.press("Tab", "Enter");
      await confirm.waitFor();
      await t.press("Shift+Tab", "ArrowUp");
      assert.equal(await confirm.count(), 0, "leaving the row takes it back too");
      await t.press("End", "Tab", "Enter");
      await confirm.waitFor();
      await t.page.waitForTimeout(450);
      await t.press("Enter");
      await t.folder.waitFor({ state: "detached" });
      assert.deepEqual(await t.log(), [["discard", "new/1.ts", "new/2.ts"]]);
      await t.at("file:c.ts");
    });

    await scenario("when a section goes with its last file, focus goes to the next section", async (t) => {
      await t.press("Tab", "Tab", "Enter");
      await t.at("Staged");
      await t.press("Tab", "Tab");
      await t.at("file:a.ts");
      await t.press("End", "Tab", "Tab");
      await t.at("Stage these 2 new files");
    });

    await scenario("a header action leaves focus on its header while the panel is busy", async (t) => {
      const history = t.page.getByRole("button", { name: "History", exact: true });
      await history.focus();
      await t.press("Tab");
      await t.at("Fetch");
      await t.press("Enter");
      await t.at("History");
      await t.idle();
      await t.at("History");
    });

    await scenario("the mouse works as before and pins nothing", async (t) => {
      const row = t.row("a.ts");
      await row.click();
      await row.dblclick();
      assert.deepEqual(await t.log(), [["diff", "a.ts"], ["diff", "a.ts"], ["diff", "a.ts"], ["pin", "a.ts"]]);
      await t.page.mouse.move(600, 500);
      assert.equal(await row.getByTitle("Discard changes").count(), 0, "a clicked row does not keep its actions");
      await row.hover();
      await row.getByTitle("Stage changes").click();
      await t.page.getByRole("list", { name: "Staged changes" }).getByTestId("change-row").waitFor();
      assert.deepEqual(await t.log(), [["stage", "a.ts"]]);
      assert.equal(await t.page.evaluate(() => document.activeElement === document.body), true, "the mouse moves no focus");
    });
  } finally {
    await browser?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
  if (failed) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
