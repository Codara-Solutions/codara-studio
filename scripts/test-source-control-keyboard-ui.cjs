#!/usr/bin/env node
// test-runner: heavy (launches Chromium through Playwright)
"use strict";

// The Git panel disables actions while they run. Check keyboard focus before and after each change.
const assert = require("node:assert/strict");
const keyboardTests = require("./keyboard-browser.cjs");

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

keyboardTests(HARNESS, true, async (run) => {
  const scenario = (name, fn) => run(name, kit, fn);
  const kit = async (page) => {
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
    return {
      page,
      at: async (expected) => {
        for (let i = 0; i < 40 && (await describe()) !== expected; i += 1) await page.waitForTimeout(25);
        assert.equal(await describe(), expected);
      },
      idle: () => page.waitForFunction(() => !document.querySelector('[data-testid="change-row"] button[disabled]')),
      row: (p) => page.locator(`[data-testid="change-row"][data-path="${p}"]`),
      folder: page.getByTestId("change-folder"),
    };
  };

  await scenario("a section folds with Enter and Space, once per press", async (t) => {
    const toggle = t.page.getByRole("button", { name: "Unstaged", exact: true });
    await t.move("Unstaged", "Tab");
    assert.equal(await toggle.getAttribute("aria-expanded"), "true");
    for (let i = 0; i < 3; i++) await t.page.keyboard.down("Enter");
    await t.page.keyboard.up("Enter");
    assert.deepEqual(await t.log(), [["toggle", "changes"]]);
    assert.equal(await toggle.getAttribute("aria-expanded"), "false");
    await t.press("Space");
    assert.equal(await toggle.getAttribute("aria-expanded"), "true");
    await t.at("Unstaged");
    await t.move("Stage all changes", "Tab");
    // The mouse still folds from anywhere on the header, once.
    await t.log();
    await t.page.getByText("Unstaged", { exact: true }).click();
    assert.deepEqual(await t.log(), [["toggle", "changes"]]);
  });

  await scenario("the list is one Tab stop and the arrows move between rows", async (t) => {
    await t.move("file:a.ts", "Tab", "Tab", "Tab");
    assert.equal(await t.row("a.ts").getByRole("button").first().getAttribute("aria-label"), "Modified: a.ts");
    await t.move("file:src/b.ts", "ArrowDown");
    await t.press("Enter");
    await t.press("Space");
    assert.deepEqual(await t.log(), [["diff", "src/b.ts"], ["diff", "src/b.ts"]]);
    await t.move("folder:new", "End");
    await t.move("file:new/2.ts", "Enter", "ArrowDown", "ArrowDown", "ArrowDown");
    await t.move("file:a.ts", "Home", "ArrowUp");
    // Out to the header and back in, past the action the header shows: the
    // list remembers its row.
    await t.move("Unstaged", "ArrowDown", "Shift+Tab");
    await t.move("file:src/b.ts", "Tab", "Tab");
  });

  await scenario("the row's hover actions show and run from the keyboard", async (t) => {
    const row = t.row("a.ts");
    assert.ok((await row.textContent()).includes("+2"));
    assert.equal(await row.getByTitle("Discard changes").count(), 0);
    await t.press("Tab", "Tab", "Tab");
    await row.getByTitle("Discard changes").waitFor();
    assert.ok(!(await row.textContent()).includes("+2"), "the counts made way, as on hover");
    await t.move("Open file", "Tab");
    await t.press("Enter");
    assert.deepEqual(await t.log(), [["file", "a.ts"]]);
    await t.at("file:a.ts");
    await t.move("Discard changes", "Tab", "Tab");
    await t.move("Stage changes", "Tab");
    await t.move("History", "Tab");
    assert.equal(await row.getByTitle("Discard changes").count(), 0, "leaving the row hides them");
  });

  await scenario("discarding a row asks first, moves on to the next one, and a held Enter discards one", async (t) => {
    await t.move("Discard changes", "Tab", "Tab", "Tab", "Tab", "Tab");
    const confirm = t.page.getByRole("button", { name: "Discard?", exact: true });
    await t.press("Enter");
    await confirm.waitFor();
    await t.move("file:a.ts", "Escape");
    assert.equal(await confirm.count(), 0, "Escape takes the question back");
    await t.move("Discard changes", "Tab", "Tab");
    await t.press("Enter");
    await confirm.waitFor();
    await t.page.waitForTimeout(450);
    await t.page.keyboard.down("Enter");
    await t.at("file:a.ts");
    await t.row("a.ts").waitFor({ state: "detached" });
    await t.at("file:src/b.ts");
    for (let i = 0; i < 4; i += 1) await t.page.keyboard.down("Enter");
    await t.page.keyboard.up("Enter");
    await t.idle();
    assert.deepEqual(await t.log(), [["discard", "a.ts"]], "and opens no diff");
    assert.equal(await t.row("src/b.ts").count(), 1);
  });

  await scenario("a folder's Discard asks first, and a held key does not answer", async (t) => {
    const confirm = t.page.getByRole("button", { name: "Delete 2 files in new/?", exact: true });
    await t.move("Discard these 2 files", "Tab", "Tab", "Tab", "End", "Tab");
    await t.page.keyboard.down("Enter");
    await confirm.waitFor();
    await t.page.waitForTimeout(450);
    for (let i = 0; i < 4; i += 1) await t.page.keyboard.down("Enter");
    await t.page.keyboard.up("Enter");
    assert.deepEqual(await t.log(), []);
    await t.move("folder:new", "Escape");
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

  await scenario("a second Enter that comes too soon leaves focus on the folder's question", async (t) => {
    await t.move("Discard these 2 files", "Tab", "Tab", "Tab", "End", "Tab");
    // A click without a pointer is what Enter sends.
    await t.page.evaluate(() => document.activeElement.click());
    await t.page.evaluate(() => document.activeElement.click());
    await t.page.waitForTimeout(450);
    assert.deepEqual(await t.log(), []);
    assert.equal(await t.page.evaluate(() => document.activeElement.textContent), "Delete 2 files in new/?");
    await t.press("Enter");
    await t.folder.waitFor({ state: "detached" });
    assert.deepEqual(await t.log(), [["discard", "new/1.ts", "new/2.ts"]]);
  });

  await scenario("another window taking focus leaves the keyboard where it was", async (t) => {
    // What Chromium sends when the window loses focus: the element stays
    // document.activeElement.
    const windowBlur = async () => {
      await t.page.evaluate(() => {
        document.activeElement.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
      });
      await t.page.waitForTimeout(50);
    };
    await t.move("Stage all changes", "Tab", "Tab");
    await windowBlur();
    await t.at("Stage all changes");
    await t.move("Discard changes", "Tab", "Tab", "Tab");
    await windowBlur();
    await t.at("Discard changes");
    await t.press("Shift+Tab", "Shift+Tab", "End", "Tab", "Enter");
    const confirm = t.page.getByRole("button", { name: "Delete 2 files in new/?", exact: true });
    await confirm.waitFor();
    await windowBlur();
    assert.equal(await confirm.count(), 0, "the question is taken back");
    await t.at("folder:new");
  });

  await scenario("when a section goes with its last file, focus goes to the next section", async (t) => {
    await t.move("Staged", "Tab", "Tab", "Enter");
    await t.move("file:a.ts", "Tab", "Tab");
    await t.move("Stage these 2 new files", "End", "Tab", "Tab");
  });

  await scenario("a header action leaves focus on its header while the panel is busy", async (t) => {
    const history = t.page.getByRole("button", { name: "History", exact: true });
    await history.focus();
    await t.move("Fetch", "Tab");
    await t.move("History", "Enter");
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
});
