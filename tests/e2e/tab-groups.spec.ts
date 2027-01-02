import { test, expect, type Page } from "@playwright/test";
import { _electron as electron, type ElectronApplication } from "playwright";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { join, resolve } from "node:path";
import { APP_THEME_IDS } from "../../src/shared/types";
import { dragTab, settle, waitForStableLayout } from "./drag";
import { mcpToolInPane, runInPane } from "./in-pane-mcp";
import { takeScreenshot } from "./screenshot";

const { rpcRaw } = require("../../cli/lib/rpc.cjs");

// Tab groups. An agent working in workspace A names a group for the tabs it
// opens, through MCP, the socket and `cora tool`, while the user looks at B:
// the tabs land in A, a second call joins the group, and nothing reaches B,
// across a window reload and a relaunch. Then the user's side: create,
// recolor, rename, collapse, drag in and out, ungroup, and close a group that
// holds a terminal.

const ROOT = resolve(__dirname, "..", "..");
const CLI = join(ROOT, "cli", "cora.cjs");

type Fixture = {
  root: string;
  home: string;
  cwdA: string;
  cwdB: string;
  origin: string;
  server: Server;
  launch: () => Promise<{ app: ElectronApplication; page: Page }>;
  request: (method: string, params?: Record<string, unknown>) => Promise<any>;
};

async function setup(prefix: string, twoWorkspaces: boolean): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const home = join(root, "home");
  const cwdA = join(root, "a");
  const cwdB = join(root, "b");
  await Promise.all([mkdir(home), mkdir(cwdA), mkdir(cwdB)]);
  await writeFile(
    join(home, "spark-state.json"),
    JSON.stringify({
      activeWorkspaceId: "ws-a",
      workspaces: [
        { id: "ws-a", name: "Groups A", cwd: cwdA, color: "#42D6C7", workers: [] },
        ...(twoWorkspaces ? [{ id: "ws-b", name: "Groups B", cwd: cwdB, color: "#D6427A", workers: [] }] : []),
      ],
    }),
  );
  const server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><title>${req.url}</title><body><h1>${req.url}</h1></body>`);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const env = {
    ...process.env,
    CODARA_HOME_DIR: home,
    SPARK_HOME_DIR: home,
    SPARK_USER_DATA_DIR: home,
    SPARK_SKIP_LEGACY_MIGRATION: "1",
    SPARK_NO_SHELL_INTEGRATION: "1",
    SPARK_ALLOW_MULTI: "1",
  };
  const launch = async () => {
    const app = await electron.launch({ args: ["."], env });
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await expect(page.locator('[data-workspace-id="ws-a"]')).toBeVisible();
    return { app, page };
  };
  const request = async (method: string, params: Record<string, unknown> = {}) => {
    const response = await rpcRaw({ home }, method, params, { timeoutMs: 20_000 });
    if (response.error) throw new Error(response.error.message);
    return response.result;
  };
  return { root, home, cwdA, cwdB, origin, server, launch, request };
}

async function teardown(fixture: Fixture, app: ElectronApplication | null): Promise<void> {
  await app?.close();
  await new Promise<void>((done) => fixture.server.close(() => done()));
  await rm(fixture.root, { recursive: true, force: true });
}

// One tools/call over the codara-studio MCP server's stdio, as Claude Code or
// Codex would make it from the agent's pane (a plain shell in these tests).
async function mcpCall(home: string, paneId: string, name: string, args: Record<string, unknown>): Promise<any> {
  const result = await mcpToolInPane(home, paneId, name, args);
  expect(result?.isError ?? false, JSON.stringify(result)).toBe(false);
  return JSON.parse(result.content[0].text);
}

// The same tool through `cora tool`, which sends every value as JSON: the
// group name 2024 arrives as a number.
async function cliCall(home: string, paneId: string, args: string[]): Promise<any> {
  const stdout = await runInPane(home, paneId, [process.execPath, CLI, "tool", ...args, "--home", home, "--json"]);
  const result = JSON.parse(stdout);
  if (result.isError) throw new Error(stdout);
  return JSON.parse(result.content[0].text);
}

const stripIds = (page: Page) =>
  page.$$eval(".spark-tabbar-scroll [data-tab-id]", (nodes) => nodes.map((node) => (node as HTMLElement).dataset.tabId ?? ""));

// Each group chip in the strip with its name and the ids of its member tabs.
const stripGroups = (page: Page) =>
  page.$$eval(".spark-tabbar-scroll [data-tab-group-chip]", (chips) =>
    chips.map((chip) => {
      const id = (chip as HTMLElement).dataset.tabGroupChip ?? "";
      return {
        id,
        name: chip.querySelector(".spark-tab-group-chip__name")?.textContent ?? "",
        collapsed: chip.getAttribute("aria-expanded") === "false",
        members: Array.from(document.querySelectorAll(`.spark-tabbar-scroll [data-tab-group="${id}"]`)).map(
          (node) => (node as HTMLElement).dataset.tabId ?? "",
        ),
      };
    }),
  );

// The group name of each saved tab, by workspace.
const savedGroups = (page: Page) =>
  page.evaluate(() => {
    const out: Record<string, Record<string, string>> = {};
    for (const ws of ["ws-a", "ws-b"]) {
      const saved = JSON.parse(localStorage.getItem(`spark.tabs:${ws}`) ?? "null");
      out[ws] = {};
      for (const tab of saved?.tabs ?? []) if (tab.group) out[ws][tab.id] = tab.group.name;
    }
    return out;
  });

// Every group's members sit next to each other in the strip.
async function expectGroupsAdjacent(page: Page): Promise<void> {
  const order = await page.$$eval(".spark-tabbar-scroll [data-tab-id]", (nodes) =>
    nodes.map((node) => (node as HTMLElement).dataset.tabGroup ?? ""),
  );
  const seen = new Set<string>();
  let previous = "";
  for (const group of order) {
    if (group && group !== previous) {
      expect(seen.has(group), `group ${group} is split: ${order.join(",")}`).toBe(false);
      seen.add(group);
    }
    previous = group;
  }
}

// `background` keeps the selection, so no page loading in front takes focus
// away from the strip while the test works its menus.
async function openUserTab(fixture: Fixture, page: Page, path: string, background = false): Promise<string> {
  const before = new Set(await stripIds(page));
  await page.evaluate(
    ({ url, background }) =>
      window.dispatchEvent(new CustomEvent("spark:open-browser-url", { detail: { url, forceNew: true, background } })),
    { url: `${fixture.origin}${path}`, background },
  );
  let id = "";
  await expect
    .poll(async () => {
      id = (await stripIds(page)).find((tab) => !before.has(tab)) ?? "";
      return id;
    })
    .not.toBe("");
  return id;
}

const tab = (id: string) => `.spark-tabbar-scroll [data-tab-id="${id}"]`;

test("an agent's tabs join its named group in its own workspace, across a reload and a relaunch", async () => {
  test.setTimeout(180_000);
  const fixture = await setup("codara-tab-groups-agent-", true);
  let app: ElectronApplication | null = null;
  try {
    let page: Page;
    ({ app, page } = await fixture.launch());
    const { paneId: agentPane, tabId: agentTab } = await fixture.request("terminal.create", {
      cwd: fixture.cwdA,
      title: "Agent A",
    });
    const agent = { callerPaneId: agentPane };

    await page.locator('[data-workspace-id="ws-b"]').click();
    const userB = await openUserTab(fixture, page, "/b-user");
    const stripB = await stripIds(page);

    // MCP over stdio starts the group; the socket joins it under another
    // spelling; `cora tool` starts a second group with a numeric name.
    const opened = await mcpCall(fixture.home, agentPane, "codara_preview_navigate", {
      url: `${fixture.origin}/login`,
      group: "Login flow",
    });
    expect(opened).toMatchObject({ opened: true, group: "Login flow" });
    const previewA = opened.tabId as string;
    const server = await fixture.request("terminal.create", {
      ...agent,
      cwd: fixture.cwdA,
      title: "Login server",
      command: "sleep 600",
      group: "  login   FLOW ",
    });
    expect(server.group).toBe("Login flow");
    const ran = await cliCall(fixture.home, agentPane, ["codara_terminal_run", "--command", "echo grouped", "--group", "2024"]);
    expect(ran.group).toBe("2024");
    expect(ran.tabId).toBeTruthy();

    // Nothing reached the workspace on screen, and nothing took focus.
    await expect(page.locator('[data-workspace-id="ws-b"]')).toHaveAttribute("data-active", "true");
    expect(await stripIds(page)).toEqual(stripB);
    await expect(page.locator(".spark-tabbar-scroll [data-tab-group-chip]")).toHaveCount(0);
    await expect(page.locator(`${tab(userB)}.spark-tab--active`)).toHaveCount(1);
    const listedB = (await fixture.request("preview.list")).tabs as Array<{ id: string; group?: string }>;
    expect(listedB.map((item) => item.id)).toEqual([userB]);
    expect(listedB[0].group).toBeUndefined();

    // Both list tools report the groups.
    const listedA = (await fixture.request("preview.list", agent)).tabs as Array<{ id: string; group?: string }>;
    expect(listedA).toEqual([expect.objectContaining({ id: previewA, group: "Login flow" })]);
    const panes = (await fixture.request("terminal.list", agent)).panes as Array<{ paneId: string; group?: string }>;
    const paneGroup = (paneId: string) => panes.find((pane) => pane.paneId === paneId)?.group;
    expect(paneGroup(server.paneId)).toBe("Login flow");
    expect(paneGroup(ran.paneId)).toBe("2024");
    expect(paneGroup(agentPane)).toBeUndefined();

    // A tab the agent names moves into a group with no url.
    expect(await fixture.request("preview.navigate", { ...agent, tabId: previewA, group: "2024" })).toMatchObject({
      tabId: previewA,
      group: "2024",
    });
    await expect
      .poll(() => savedGroups(page))
      .toEqual({
        "ws-a": { [server.tabId]: "Login flow", [ran.tabId]: "2024", [previewA]: "2024" },
        "ws-b": {},
      });

    // A reload leaves only B loaded. A new agent tab still finds A's saved
    // group of that name instead of starting a second one.
    await page.reload();
    await page.waitForLoadState("domcontentloaded");
    await expect(page.locator('[data-workspace-id="ws-b"]')).toHaveAttribute("data-active", "true");
    await expect(page.locator(tab(userB))).toBeVisible();
    const worker = await fixture.request("terminal.create", {
      ...agent,
      cwd: fixture.cwdA,
      title: "Login worker",
      command: "sleep 600",
      group: "LOGIN flow",
    });
    expect(worker.group).toBe("Login flow");
    await expect(page.locator(tab(worker.tabId))).toHaveCount(0);
    await expect(page.locator(".spark-tabbar-scroll [data-tab-group-chip]")).toHaveCount(0);
    expect((await savedGroups(page))["ws-b"]).toEqual({});

    await page.locator('[data-workspace-id="ws-a"]').click();
    await expect(page.locator(tab(worker.tabId))).toBeVisible();
    const groupsA = await stripGroups(page);
    expect(groupsA.map((group) => group.name).sort()).toEqual(["2024", "Login flow"]);
    const login = groupsA.find((group) => group.name === "Login flow")!;
    const numeric = groupsA.find((group) => group.name === "2024")!;
    expect(login.members.sort()).toEqual([server.tabId, worker.tabId].sort());
    expect(numeric.members.sort()).toEqual([ran.tabId, previewA].sort());
    await expectGroupsAdjacent(page);
    // The agent's tabs never took the selection in A either.
    const activeA = await page.$$eval(`.spark-tabbar-scroll .spark-tab--active`, (nodes) =>
      nodes.map((node) => (node as HTMLElement).dataset.tabId),
    );
    for (const id of [previewA, server.tabId, ran.tabId, worker.tabId]) expect(activeA).not.toContain(id);
    expect(await stripIds(page)).toContain(agentTab);

    // A relaunch brings the same groups back, and B still has none.
    await app.close();
    app = null;
    ({ app, page } = await fixture.launch());
    await expect(page.locator('[data-workspace-id="ws-a"]')).toHaveAttribute("data-active", "true");
    await expect(page.locator(tab(worker.tabId))).toBeVisible();
    const relaunched = await stripGroups(page);
    expect(relaunched.map(({ id, name }) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name))).toEqual(
      groupsA.map(({ id, name }) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)),
    );
    await page.locator('[data-workspace-id="ws-b"]').click();
    await expect(page.locator(tab(userB))).toBeVisible();
    await expect(page.locator(".spark-tabbar-scroll [data-tab-group-chip]")).toHaveCount(0);
    expect((await savedGroups(page))["ws-b"]).toEqual({});
  } finally {
    await teardown(fixture, app);
  }
});

test("tab search reaches an offscreen local page and stays inside a narrow window", async () => {
  const fixture = await setup("codara-tab-search-", false);
  let app: ElectronApplication | null = null;
  try {
    let page: Page;
    ({ app, page } = await fixture.launch());
    await page.evaluate(() => window.spark.preferences.set("theme", "graphite"));
    await page.locator('button[aria-label="Toggle workspaces"]').click();
    await page.locator('button[aria-label="Toggle right sidebar"]').click();
    const names = ["Overview", "Typography", "Colors", "Release notes", "Shortcuts", "Account", "Settings",
      "Activity", "Report", "Changes", "History", "Dashboard"];
    const urls = await Promise.all(names.map(async name => {
      const file = join(fixture.cwdA, name + ".html");
      await writeFile(file, "<title>" + name + "</title>");
      return pathToFileURL(file).href;
    }));
    await page.evaluate(urls => {
      for (const url of urls) window.dispatchEvent(new CustomEvent("spark:open-browser-url", {
        detail: { url, forceNew: true, background: true },
      }));
    }, urls);
    const tabs = page.locator(".spark-tabbar-scroll .spark-tab");
    await expect(tabs).toHaveCount(names.length + 1);
    await tabs.filter({ hasText: "Release notes.html" }).click();
    // Only the picture needs the pointer off the tabs: over a browser page that
    // is still attaching, the move may never be answered and hangs the test.
    if (process.env.CODARA_PROOF_DIR) {
      await page.mouse.move(10, 200);
      await takeScreenshot(page.locator(".spark-tabbar"), {
        path: join(process.env.CODARA_PROOF_DIR, "busy.png"), animations: "disabled",
      });
    }
    await page.setViewportSize({ width: 510, height: 380 });
    const target = tabs.filter({ hasText: "Dashboard.html" });
    await expect(target).not.toBeInViewport();
    await page.getByRole("button", { name: "Search tabs", exact: true }).click();
    await expect(page.locator(".tab-search")).toBeInViewport({ ratio: 1 });
    await page.getByRole("combobox", { name: "Search open tabs" }).fill("dashboard");
    await page.getByRole("option", { name: /Dashboard.html/ }).click();
    await expect(target).toHaveAttribute("aria-selected", "true");
    await expect(target).toBeInViewport({ ratio: 1 });
  } finally {
    await teardown(fixture, app);
  }
});

test("the user groups, recolors, renames, folds, drags, ungroups and closes tab groups", async () => {
  test.setTimeout(150_000);
  const fixture = await setup("codara-tab-groups-user-", false);
  let app: ElectronApplication | null = null;
  try {
    let page: Page;
    ({ app, page } = await fixture.launch());
    await page.evaluate(() => window.spark.preferences.set("theme", "graphite"));
    await expect(page.locator("html")).toHaveAttribute("data-theme", "graphite");
    // Room for the whole strip, so every drag target is on screen.
    await page.locator('button[aria-label="Toggle workspaces"]').click();
    await page.locator('button[aria-label="Toggle right sidebar"]').click();
    const p1 = await openUserTab(fixture, page, "/one", true);
    const p2 = await openUserTab(fixture, page, "/two", true);
    const p3 = await openUserTab(fixture, page, "/three", true);
    const { tabId: term } = await fixture.request("terminal.create", { cwd: fixture.cwdA, title: "watch", command: "sleep 600" });
    await expect(page.locator(tab(term))).toBeVisible();
    await page.mouse.move(4, 4);
    expect(
      await page.$eval(".spark-tabbar-scroll", (strip) => strip.scrollWidth <= strip.clientWidth + 1),
      "the strip fits without scrolling",
    ).toBe(true);

    await expect(page.locator('.spark-tabbar-scroll .spark-tab[aria-selected="true"]'))
      .toHaveCSS("background-color", "rgb(28, 29, 32)");
    await expect(page.locator('.spark-tabbar-scroll .spark-tab[aria-selected="false"]').first())
      .toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    // A new group from the tab menu opens its editor, focused on the name.
    await page.locator(tab(p1)).click({ button: "right" });
    await page.getByRole("button", { name: "Add to new group", exact: true }).click();
    const editor = page.getByRole("dialog", { name: "Unnamed tab group" });
    await expect(editor).toBeVisible();
    await expect(editor.getByRole("textbox", { name: "Group name" })).toBeFocused();
    await page.keyboard.type("Review");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    let [review] = await stripGroups(page);
    expect(review).toMatchObject({ name: "Review", members: [p1] });
    const chip = page.locator(`[data-tab-group-chip="${review.id}"]`);
    await expect(chip).toBeFocused();
    await expect(chip).toHaveAttribute("aria-label", "Tab group Review, Blue, 1 tab");

    for (const id of [p2, term]) {
      await page.locator(tab(id)).click({ button: "right" });
      await page.getByRole("button", { name: 'Add to "Review"', exact: true }).click();
      await expect(page.locator(tab(id))).toHaveAttribute("data-tab-group", review.id);
    }
    await expect.poll(async () => (await stripGroups(page))[0]?.members).toEqual([p1, p2, term]);
    await expect(page.locator(tab(p2))).toHaveAttribute("aria-describedby", `spark-tab-group-name-${review.id}`);

    await page.mouse.move(4, 4);
    await expect(page.locator(".spark-tab[data-tab-group]:not(.spark-tab--active)").first())
      .toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    const line = page.locator(`[data-group-line="${review.id}"]`);
    const checkLine = async () => {
      await expect(line).toHaveCount(1);
      await expect.poll(() => line.evaluate((el) => {
        const strip = el.parentElement!;
        const box = el.getBoundingClientRect();
        const chip = strip.querySelector<HTMLElement>("[data-tab-group-chip]")!;
        const last = strip.querySelector<HTMLElement>('[data-group-last="true"]') ?? chip;
        const style = getComputedStyle(el);
        return (el as HTMLElement).offsetLeft === chip.offsetLeft - 4 &&
          (el as HTMLElement).offsetLeft + box.width === last.offsetLeft + last.offsetWidth + 4 &&
          box.height === 2 && box.bottom === strip.closest(".spark-tabbar")!.getBoundingClientRect().bottom &&
          style.pointerEvents === "none" && style.opacity === "1" &&
          Number(style.zIndex) > Number(getComputedStyle(strip.querySelector(".spark-tab--active")!).zIndex);
      })).toBe(true);
    };
    for (const theme of APP_THEME_IDS) {
      await page.evaluate((id) => window.spark.preferences.set("theme", id), theme);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      const inactive = page.locator(".spark-tab[data-tab-group]:not(.spark-tab--active)").first();
      await expect(inactive).toHaveCSS("border-radius", "9px");
      await expect.poll(() => page.locator(".spark-tabbar-scroll").evaluate((strip) => {
        const color = (selector: string) => getComputedStyle(strip.querySelector(selector)!).backgroundColor;
        const idle = color(".spark-tab[data-tab-group]:not(.spark-tab--active)");
        const active = strip.querySelector(".spark-tab--active")!;
        const foot = getComputedStyle(active, "::after");
        const separator = strip.querySelector(".spark-tab:not(.spark-tab--active):has(+ .spark-tab:not(.spark-tab--active))")!;
        return getComputedStyle(separator, "::after").width === "1px" &&
          foot.backgroundImage.includes("radial-gradient") && foot.pointerEvents === "none" &&
          idle === "rgba(0, 0, 0, 0)" && idle === color(".spark-tab:not([data-tab-group], .spark-tab--active)") &&
          idle !== color(".spark-tab--active");
      }), { message: theme + " keeps each tab distinct inside the group" }).toBe(true);
      await checkLine();
      if (process.env.CODARA_PROOF_DIR) await takeScreenshot(page.locator(".spark-tabbar"), {
        path: join(process.env.CODARA_PROOF_DIR, "tabs-" + theme + ".png"), animations: "disabled",
      });
    }
    await page.evaluate(() => window.spark.preferences.set("theme", "graphite"));
    const original = await page.locator(".spark-tab--active").getAttribute("data-tab-id");
    for (const [position, id] of Object.entries({ first: p1, middle: p2, last: term })) {
      await page.locator(tab(id)).click();
      await expect(page.locator(tab(id))).toHaveAttribute("aria-selected", "true");
      await page.mouse.move(4, 4);
      await checkLine();
      if (process.env.CODARA_PROOF_DIR) await takeScreenshot(page.locator(".spark-tabbar"), {
        path: join(process.env.CODARA_PROOF_DIR, "selected-" + position + ".png"), animations: "disabled",
      });
    }
    await page.locator(tab(original!)).click();

    // Recolor and rename from the chip's menu; both apply as they are made.
    await chip.click({ button: "right" });
    await page.getByRole("radio", { name: "Green" }).click();
    await expect(page.getByRole("radio", { name: "Green" })).toHaveAttribute("aria-checked", "true");
    await page.getByRole("textbox", { name: "Group name" }).fill("Code review");
    await expect(chip.locator(".spark-tab-group-chip__name")).toHaveText("Code review");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(chip).toHaveAttribute("aria-label", "Tab group Code review, Green, 3 tabs");

    // Folding hides the members behind the chip and its count; Enter on the
    // focused chip unfolds it.
    await chip.click();
    await expect(chip).toHaveAttribute("aria-expanded", "false");
    await expect(chip.locator(".spark-tab-group-chip__count")).toHaveText("3");
    await checkLine();
    for (const id of [p1, p2, term]) await expect(page.locator(tab(id))).toHaveCount(0);
    // Numbers follow the visible tabs, skipping the chip and its members.
    const visible = await stripIds(page);
    expect(visible.indexOf(p3)).toBe(1);
    await page.locator(tab(visible[0])).click();
    await page.keyboard.press(process.platform === "darwin" ? "Meta+2" : "Control+2");
    await expect(page.locator(tab(p3))).toHaveAttribute("aria-selected", "true");
    await expect(chip).toHaveAttribute("aria-expanded", "false");
    const search = page.getByRole("button", { name: "Search tabs", exact: true });
    const input = page.getByRole("combobox", { name: "Search open tabs" });
    await search.click();
    await expect(input).toBeFocused();
    await input.fill("no tab named this");
    await expect(page.getByText("No matching tabs")).toBeVisible();
    await input.press("Escape");
    await expect(search).toBeFocused();
    await search.click();
    await input.fill("CODE REVIEW");
    await expect(page.locator(".tab-search [role=option]")).toHaveCount(3);
    await input.press("ArrowDown");
    if (process.env.CODARA_PROOF_DIR) await takeScreenshot(page.locator(".tab-search"), {
      path: join(process.env.CODARA_PROOF_DIR, "search.png"),
    });
    await input.press("Enter");
    await expect(input).toBeHidden();
    await expect(page.locator(tab(p2))).toHaveAttribute("aria-selected", "true");
    await chip.click();
    await expect(chip).toHaveAttribute("aria-expanded", "false");
    await chip.focus();
    await page.keyboard.press("Enter");
    await expect(chip).toHaveAttribute("aria-expanded", "true");
    for (const id of [p1, p2, term]) await expect(page.locator(tab(id))).toBeVisible();
    await expect
      .poll(async () => (await page.evaluate(() => JSON.parse(localStorage.getItem("spark.tabs:ws-a") ?? "{}"))).tabs?.find((item: { id: string }) => item.id === p1)?.group)
      .toMatchObject({ name: "Code review", color: "green" });

    // Dragged past the end of the strip, a member leaves the group.
    const lastTab = (await stripIds(page)).at(-1)!;
    await dragTab(page, tab(p2), { selector: tab(lastTab), fx: 1, dx: 40 });
    await expect(page.locator(tab(p2))).not.toHaveAttribute("data-tab-group", /.+/);
    await expect.poll(async () => (await stripIds(page)).at(-1)).toBe(p2);
    // Dropped between two members, a tab joins it. Its left edge ends
    // up past the second member's middle and short of the first's.
    await dragTab(page, tab(p3), { selector: tab(term) });
    await expect(page.locator(tab(p3))).toHaveAttribute("data-tab-group", review.id);
    [review] = await stripGroups(page);
    expect(review.members).toEqual([p1, p3, term]);
    await expectGroupsAdjacent(page);
    // Dragged by its chip, the whole group moves and stays open.
    await waitForStableLayout(page, ".spark-tabbar-scroll [data-tab-id]");
    await dragTab(page, `[data-tab-group-chip="${review.id}"]`, { selector: tab(p2), fx: 1, dx: 40 });
    await expect.poll(async () => (await stripIds(page)).slice(-3)).toEqual([p1, p3, term]);
    expect((await stripGroups(page))[0].members).toEqual([p1, p3, term]);
    await expect(chip).toHaveAttribute("aria-expanded", "true");

    await checkLine();
    // Ungroup keeps every tab where it was.
    const beforeUngroup = await stripIds(page);
    await chip.click({ button: "right" });
    // The browser guest receives its hit-test regions on a compositor frame.
    await settle(page);
    await page.getByRole("button", { name: /^Ungroup/ }).click();
    await expect(page.locator(".spark-tabbar-scroll [data-tab-group-chip]")).toHaveCount(0);
    expect(await stripIds(page)).toEqual(beforeUngroup);

    // Closing a group with a running terminal asks first.
    await page.locator(tab(p1)).click({ button: "right" });
    await settle(page);
    await page.getByRole("button", { name: "Add to new group", exact: true }).click();
    await expect(page.getByRole("textbox", { name: "Group name" })).toBeFocused();
    await page.keyboard.type("Temp");
    await page.keyboard.press("Enter");
    await page.locator(tab(term)).click({ button: "right" });
    await settle(page);
    await page.getByRole("button", { name: 'Add to "Temp"', exact: true }).click();
    await expect(page.locator(tab(term))).toHaveAttribute("data-tab-group", /.+/);
    const temp = page.locator(".spark-tabbar-scroll [data-tab-group-chip]");
    await temp.click({ button: "right" });
    // The guest page must not claim a press through the group menu.
    const guest = page.locator("webview:visible").first();
    await expect(guest).toHaveCSS("pointer-events", "none");
    await settle(page);
    await page.getByRole("button", { name: "Close group", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("1 running terminal");
    await expect(page.locator(tab(term))).toBeVisible();
    await page.getByRole("button", { name: "Close group and 1 running terminal" }).click();
    await expect(page.locator(tab(p1))).toHaveCount(0);
    await expect(page.locator(tab(term))).toHaveCount(0);
    await expect(page.locator(".spark-tabbar-scroll [data-tab-group-chip]")).toHaveCount(0);
    for (const id of [p2, p3]) await expect(page.locator(tab(id))).toBeVisible();
    await expect(guest).toHaveCSS("pointer-events", "auto");
  } finally {
    await teardown(fixture, app);
  }
});

test("a group's only tab keeps its group when dropped in the group, and leaves it only on purpose", async ({}, testInfo) => {
  test.setTimeout(150_000);
  const fixture = await setup("codara-tab-groups-solo-", false);
  let app: ElectronApplication | null = null;
  try {
    let page: Page;
    ({ app, page } = await fixture.launch());
    await page.locator('button[aria-label="Toggle workspaces"]').click();
    await page.locator('button[aria-label="Toggle right sidebar"]').click();
    const p1 = await openUserTab(fixture, page, "/one", true);
    const p2 = await openUserTab(fixture, page, "/two", true);
    const p3 = await openUserTab(fixture, page, "/three", true);
    await page.mouse.move(4, 4);

    const groupAlone = async (id: string, name: string): Promise<string> => {
      await page.locator(tab(id)).click({ button: "right" });
      await page.getByRole("button", { name: "Add to new group", exact: true }).click();
      await expect(page.getByRole("textbox", { name: "Group name" })).toBeFocused();
      await page.keyboard.type(name);
      await page.keyboard.press("Enter");
      await expect(page.getByRole("dialog")).toHaveCount(0);
      const [group] = await stripGroups(page);
      expect(group).toMatchObject({ name, members: [id] });
      await waitForStableLayout(page, ".spark-tabbar-scroll [data-tab-id], .spark-tabbar-scroll [data-tab-group-chip]");
      return group.id;
    };

    const solo = await groupAlone(p2, "Solo");
    const chip = `.spark-tabbar-scroll [data-tab-group-chip="${solo}"]`;
    const order = await stripIds(page);
    const expectStillGrouped = async (step: string) => {
      await expect(page.locator(chip), step).toHaveCount(1);
      await expect(page.locator(tab(p2)), step).toHaveAttribute("data-tab-group", solo);
      expect(await stripIds(page), step).toEqual(order);
    };
    await testInfo.attach("solo-group-before-drag", { body: await takeScreenshot(page), contentType: "image/png" });

    // Points measured before the gesture, where a real pointer stays while the
    // preview slides the chip and tabs away from under it.
    const pointOn = async (selector: string, fx: number, dx = 0) => {
      const box = (await page.locator(selector).boundingBox())!;
      return { x: box.x + box.width * fx + dx, y: box.y + box.height / 2 };
    };

    // Held over the left half of its own chip: the strip promises no change.
    const release = await dragTab(page, tab(p2), await pointOn(chip, 0.2), { hold: true });
    expect(await page.$eval(chip, (node) => (node as HTMLElement).style.transform)).toBe("");
    await testInfo.attach("solo-tab-held-over-its-chip", { body: await takeScreenshot(page), contentType: "image/png" });
    await release();
    await expectStillGrouped("dropped on the left half of its own chip");
    await testInfo.attach("solo-group-after-drop-on-chip", { body: await takeScreenshot(page), contentType: "image/png" });

    await dragTab(page, tab(p2), await pointOn(chip, 0, -2));
    await expectStillGrouped("dropped in the gap before its chip");
    await dragTab(page, tab(p2), await pointOn(chip, 0.8));
    await expectStillGrouped("dropped on the right half of its own chip");
    await dragTab(page, tab(p2), await pointOn(tab(p2), 0.3));
    await expectStillGrouped("dropped on itself");
    await dragTab(page, tab(p2), await pointOn(tab(p2), 1, 6));
    await expectStillGrouped("pulled just past its own edge");

    // Dragged clearly past the tab after it, it leaves and the group goes.
    await dragTab(page, tab(p2), await pointOn(tab(p3), 0.75));
    await expect(page.locator(chip)).toHaveCount(0);
    await expect(page.locator(tab(p2))).not.toHaveAttribute("data-tab-group", /.+/);
    expect((await stripIds(page)).slice(-2)).toEqual([p3, p2]);

    // Dragged clearly past the tab before it, the same.
    const again = await groupAlone(p2, "Again");
    await dragTab(page, tab(p2), await pointOn(tab(p1), 0.25));
    await expect(page.locator(`[data-tab-group-chip="${again}"]`)).toHaveCount(0);
    await expect(page.locator(tab(p2))).not.toHaveAttribute("data-tab-group", /.+/);
    const afterLeft = await stripIds(page);
    expect(afterLeft.indexOf(p2)).toBe(afterLeft.indexOf(p1) - 1);

    // Remove from group, then closing the only tab, each end the group.
    await groupAlone(p2, "Menu");
    await page.locator(tab(p2)).click({ button: "right" });
    await page.getByRole("button", { name: "Remove from group", exact: true }).click();
    await expect(page.locator(".spark-tabbar-scroll [data-tab-group-chip]")).toHaveCount(0);
    await groupAlone(p3, "Close");
    await page.locator(tab(p3)).hover();
    await page.locator(`${tab(p3)} .spark-tab__close`).click();
    await expect(page.locator(tab(p3))).toHaveCount(0);
    await expect(page.locator(".spark-tabbar-scroll [data-tab-group-chip]")).toHaveCount(0);
  } finally {
    await teardown(fixture, app);
  }
});

test("an agent closes its own browser tab or one of its workspace, never another workspace's", async () => {
  test.setTimeout(120_000);
  const fixture = await setup("codara-tab-close-", true);
  let app: ElectronApplication | null = null;
  try {
    let page: Page;
    ({ app, page } = await fixture.launch());
    const { paneId: agentPane } = await fixture.request("terminal.create", { cwd: fixture.cwdA, title: "Agent A" });
    const agent = { callerPaneId: agentPane };

    await page.locator('[data-workspace-id="ws-b"]').click();
    const userB = await openUserTab(fixture, page, "/b-user");
    const opened = await mcpCall(fixture.home, agentPane, "codara_preview_navigate", { url: `${fixture.origin}/close-me`, group: "Close me" });
    const own = opened.tabId as string;
    await expect.poll(() => savedGroups(page)).toEqual({ "ws-a": { [own]: "Close me" }, "ws-b": {} });

    // Another workspace's tab is out of reach.
    await expect(fixture.request("preview.close", { ...agent, tabId: userB })).rejects.toThrow(
      `Browser tab ${userB} is in another workspace`,
    );
    await expect(page.locator(tab(userB))).toBeVisible();

    // No tabId: the agent's own tab, closed like the user's close button, so
    // its group goes with it.
    expect(await mcpCall(fixture.home, agentPane, "codara_preview_close", {})).toMatchObject({ ok: true, tabId: own, closed: true });
    await expect.poll(async () => (await fixture.request("preview.list", agent)).tabs.map((item: { id: string }) => item.id)).toEqual([]);
    await expect.poll(() => savedGroups(page)).toEqual({ "ws-a": {}, "ws-b": {} });

    // Retrying either form of close must leave the user's tab open.
    expect(await mcpCall(fixture.home, agentPane, "codara_preview_close", { tabId: own })).toMatchObject({ ok: true, tabId: own, alreadyClosed: true });
    expect(await fixture.request("preview.close", agent)).toMatchObject({ ok: true, closed: false });
    await expect(page.locator(tab(userB))).toBeVisible();

    // The user's own tab, named, closes for an agent in its workspace.
    expect(await fixture.request("preview.close", { tabId: userB })).toMatchObject({ ok: true, tabId: userB, closed: true });
    await expect(page.locator(tab(userB))).toHaveCount(0);
  } finally {
    await teardown(fixture, app);
  }
});
