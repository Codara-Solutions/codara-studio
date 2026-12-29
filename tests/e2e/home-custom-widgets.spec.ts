import { expect, test, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import { chatRecord } from "./fixtures/inert-chats";
import { launchHome } from "./home-page.fixture";
import { mcpToolInPane } from "./in-pane-mcp";

const { rpcRaw } = require("../../cli/lib/rpc.cjs");

// Widgets an agent makes for the home page: through its tool, from its own
// pane, and from Create widget in the library. Nothing here uses the network.

const SHOTS = process.env.HOME_PAGE_SHOTS;
const widgets = (page: Page) => page.getByRole("region", { name: "Widgets" });
const card = (page: Page, name: string) => widgets(page).getByRole("article", { name });
const library = (page: Page) => page.getByRole("dialog", { name: "Widget library" });

async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  await mkdir(SHOTS, { recursive: true });
  await page.screenshot({ path: join(SHOTS, `${name}.png`), animations: "disabled" });
}

async function openLibrary(page: Page) {
  await widgets(page).getByRole("button", { name: "Edit widgets" }).click();
  await widgets(page).getByRole("button", { name: "Add widget" }).click();
  await expect(library(page)).toBeVisible();
}

const checklist = (title: string) => `<style>
label{display:flex;gap:10px;align-items:center;padding:6px 0;font-size:14px}
input{appearance:none;width:12px;height:12px;margin:0;border-radius:50%;background:color-mix(in oklab,var(--foreground) 12%,transparent)}
input:checked{background:var(--foreground)}
p{margin:0 0 8px;font-size:28px;font-weight:500}</style>
<p>${title}</p><div id="list"></div><output id="reach"></output>
<script>
const done = codaraWidget.state ?? [];
for (const name of ["Write the notes", "Tag the release", "Tell the team"]) {
  const row = document.createElement("label"), box = document.createElement("input");
  box.type = "checkbox"; box.checked = done.includes(name);
  box.onchange = () => { box.checked ? done.push(name) : done.splice(done.indexOf(name), 1); codaraWidget.save(done); };
  row.append(box, name); list.append(row);
}
let seen = "nothing";
try { if (window.parent.spark) seen = "studio"; } catch {}
fetch("http://127.0.0.1:9/").then(() => { seen = "this computer"; }).catch(() => {}).finally(() => { reach.value = "Reached " + seen; });
</script>`;

test.skip(process.platform === "win32", "the pane helper needs a POSIX shell");

test("an agent makes a widget, changes it everywhere, and the user deletes it", async () => {
  test.setTimeout(240_000);
  const home = await launchHome({ terminals: true });
  try {
    await expect(card(home.page, "Usage")).toBeVisible({ timeout: 30_000 });
    const created = await rpcRaw({ home: home.data }, "terminal.create", { workspaceId: "ws-home", cwd: home.cwd }, { timeoutMs: 20_000 });
    expect(created.error).toBeUndefined();
    const call = async (args: Record<string, unknown>) => {
      const result = await mcpToolInPane(home.data, created.result.paneId, "codara_home_widget", args);
      const text = result.content.find((block: { type: string }) => block.type === "text").text;
      return { failed: result.isError === true, text, value: result.isError ? null : JSON.parse(text), pictures: result.content.filter((block: { type: string }) => block.type === "image").length };
    };
    const empty = await call({ action: "list" });
    expect(empty.value.widgets).toEqual([]);
    expect(empty.value.guide).toContain("codaraWidget.save");
    expect((await call({ action: "save", html: "<p>x</p>" })).text).toContain("name is required");
    const saved = await call({ action: "save", name: "Release day", html: checklist("3 to do") });
    expect(saved.failed, saved.text).toBe(false);
    expect(saved.pictures).toBe(2);
    expect(saved.value.note).toContain("on this project's Home page");
    const id = saved.value.id as string;

    await home.page.getByRole("button", { name: "New tab", exact: true }).click();
    await home.page.getByRole("menuitem", { name: /^Home/ }).click();
    const release = () => card(home.page, "Release day");
    const inside = () => release().locator("iframe").contentFrame();
    await release().scrollIntoViewIfNeeded();
    await expect(inside().locator("p")).toHaveText("3 to do");
    await expect(inside().locator("#reach")).toHaveText("Reached nothing");
    await inside().getByLabel("Tag the release").check();
    await shot(home.page, "custom-dark");

    // Changed by its id, it is another page with the same memory.
    expect((await call({ action: "save", id, html: checklist("Almost there") })).value.note).toContain("Changed everywhere");
    await expect(inside().locator("p")).toHaveText("Almost there");
    await expect(inside().getByLabel("Tag the release")).toBeChecked();
    expect((await call({ action: "read", id })).value.html).toContain("Almost there");
    await home.restart();
    // The cards above come in as they load and push this one down.
    await expect(card(home.page, "Claude limits").locator("canvas")).toBeVisible({ timeout: 30_000 });
    await expect(card(home.page, "Usage").locator(".home-usage")).toBeVisible();
    await release().scrollIntoViewIfNeeded();
    await expect(inside().getByLabel("Tag the release")).toBeChecked();
    await expect(inside().getByLabel("Tell the team")).not.toBeChecked();

    await openLibrary(home.page);
    const row = library(home.page).getByRole("button", { name: "Release day", exact: true });
    await expect(row).toHaveAttribute("aria-pressed", "true");
    await row.hover();
    await expect(library(home.page).locator("iframe").contentFrame().locator("p")).toHaveText("Almost there");
    await shot(home.page, "custom-library");
    await row.click();
    await expect(row).toHaveAttribute("aria-pressed", "false");
    await expect(release()).toHaveCount(0);
    await row.click();
    await expect(release()).toHaveCount(1);
    await library(home.page).getByRole("button", { name: "Delete Release day" }).click();
    await library(home.page).getByRole("button", { name: "Keep" }).click();
    await expect(row).toBeVisible();
    await library(home.page).getByRole("button", { name: "Delete Release day" }).click();
    await shot(home.page, "custom-delete");
    await library(home.page).getByRole("button", { name: "Delete", exact: true }).click();
    await expect(row).toHaveCount(0);
    await expect(release()).toHaveCount(0);
  } finally {
    await home.close();
  }
});

test("Create widget asks the chosen agent in a chat beside Home", async () => {
  test.setTimeout(120_000);
  const home = await launchHome({ theme: "light" });
  try {
    const { page, app } = home;
    await expect(card(page, "Usage")).toBeVisible({ timeout: 30_000 });
    const saved = await rpcRaw({ home: home.data }, "home.widget", { action: "save", name: "Release day", html: checklist("3 to do") }, { timeoutMs: 60_000 });
    expect(saved.error).toBeUndefined();
    expect(saved.result.note).toContain("They add it");
    await expect(card(page, "Release day")).toHaveCount(0);

    await openLibrary(page);
    await library(page).getByRole("button", { name: "Create widget" }).click();
    await expect(library(page).getByRole("button", { name: "Create", exact: true })).toBeDisabled();
    await library(page).getByLabel("What should it show?").fill("The next 3 trains from Lyon");
    await library(page).getByRole("button", { name: /^Agent:/ }).click();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menuitemradio")).toHaveCount(0);
    await expect(library(page)).toBeVisible();
    await library(page).getByRole("button", { name: /^Agent:/ }).click();
    await page.getByRole("menuitemradio", { name: "Codex" }).click();
    await shot(page, "custom-create-light");
    await library(page).getByRole("button", { name: "Create", exact: true }).click();
    await expect(library(page)).toHaveCount(0);
    await expect.poll(async () => (await chatRecord(app)).sent.map((input) => input.text)).toHaveLength(1);
    const record = await chatRecord(app);
    expect(record.opened.map((request) => request.runtime)).toEqual(["codex"]);
    expect(record.sent[0].text).toContain("The next 3 trains from Lyon");
    expect(record.sent[0].text).toContain("codara_home_widget");

    await page.getByRole("button", { name: "New tab", exact: true }).click();
    await page.getByRole("menuitem", { name: /^Home/ }).click();
    await openLibrary(page);
    await library(page).getByRole("button", { name: "Change Release day" }).click();
    await library(page).getByLabel("What should change in Release day?").fill("Add a fourth line");
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await chatRecord(app)).sent.map((input) => input.text)).toHaveLength(2);
    expect((await chatRecord(app)).sent[1].text).toContain(saved.result.id);
  } finally {
    await home.close();
  }
});
