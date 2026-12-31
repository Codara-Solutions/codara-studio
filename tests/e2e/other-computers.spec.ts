import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanEnv } from "./agent-env";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, symlinkSync } from "node:fs";

// Two Studios on this computer, each with its own home, connected over
// loopback: a link from one, pasted in the other, and then the far chat read,
// answered, started and stopped from the near one. The agent is the engine's
// scripted driver, so no agent CLI runs and nothing reaches a network.

test.skip(process.platform === "win32", "the stand-in agent is a POSIX script");

const SESSION = "11111111-2222-4333-8444-555555555555";
const SHOTS = process.env.CODARA_COMPUTERS_SHOTS;

interface Studio { app: ElectronApplication; page: Page }

async function prepare(root: string, name: string, workspaces: string[], theme: string) {
  const base = join(root, name);
  const [home, user, claudeHome] = ["home", "user", "claude"].map((part) => join(base, part));
  const folders = workspaces.map((workspace) => join(base, workspace));
  await Promise.all([home, user, claudeHome, ...folders].map((path) => mkdir(path, { recursive: true })));
  await writeFile(join(claudeHome, ".claude.json"), JSON.stringify({
    hasCompletedOnboarding: true, projects: Object.fromEntries(folders.map((path) => [path, { hasTrustDialogAccepted: true }])),
  }));
  await writeFile(join(home, "spark-preferences.json"), JSON.stringify({ restoreAgentSessions: true, theme }));
  await writeFile(join(home, "spark-state.json"), JSON.stringify({
    activeWorkspaceId: "ws-0", workspaces: folders.map((cwd, index) => ({ id: `ws-${index}`, name: workspaces[index], cwd, color: ["#34D3C3", "#78A8FF"][index % 2], workers: [] })),
  }));
  const claude = join(base, "claude-cli");
  await writeFile(claude, "#!/bin/sh\necho 2.1.300\n", { mode: 0o755 });
  const launch = async (): Promise<Studio> => {
    const app = await electron.launch({
      args: ["."],
      env: { ...cleanEnv(home), HOME: user, USERPROFILE: user, SHELL: "/bin/bash", CLAUDE_CONFIG_DIR: claudeHome, CODEX_HOME: join(user, ".codex"),
        GROK_HOME: join(user, ".grok"), CODARA_E2E_BIN_CLAUDE: claude, SPARK_DISABLE_RUNTIMES: "codex,grok,pi,antigravity,omp",
        SPARK_SKIP_LEGACY_MIGRATION: "1", SPARK_NO_SHELL_INTEGRATION: "1", SPARK_ALLOW_MULTI: "1", CODARA_E2E_SEED_TERMINAL: "0" },
    });
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1280, height: 820 });
    await expect(() => app.evaluate((_electron, name) => {
      const os = process.getBuiltinModule("node:os");
      os.hostname = () => name;
    }, name)).toPass({ timeout: 15_000 });
    return { app, page };
  };
  return { launch, folders };
}

async function fakeChats(app: ElectronApplication): Promise<void> {
  await expect(() => app.evaluate(({ app }, fakeDriver) => {
    const fs = process.getBuiltinModule("node:fs");
    const { join } = process.getBuiltinModule("node:path");
    const load = process.getBuiltinModule("node:module").createRequire(fakeDriver);
    const history = [
      { id: "u1", turnId: "t0", at: Date.now() - 600_000, type: "user", text: "Why does the search page load twice?", delivery: "accepted" },
      { id: "a1", turnId: "t0", at: Date.now() - 590_000, type: "assistant", text: "The router and the page both ask for the results. I can move that into the router.\n\nThe page is in `src/search/page.tsx`.", streaming: false },
    ];
    const fake = load(fakeDriver).createFakeDriver({ runtime: "claude", history, auto: ["open", "close", "configure", "stop", "send", "steer", "respond"], capabilities: {
      permissionModes: [{ id: "default", label: "Ask first", isDefault: true }, { id: "bypassPermissions", label: "Never ask", dangerous: true }], fork: false,
    } });
    const chunks = join(app.getAppPath(), "out", "main", "chunks");
    const chunk = fs.readdirSync(chunks).find((name) => /exports\.claudeDriver\s*=/.test(fs.readFileSync(join(chunks, name), "utf8")));
    if (!chunk) throw new Error("this build has no Claude driver");
    let sessions = 0;
    Object.assign(load(join(chunks, chunk)).claudeDriver, { unsupported: async () => null, open: async (context: any) => {
      fake.history = context.request.nativeSessionId ? history : [];
      const session = await fake.driver.open(context);
      const named = context.request.nativeSessionId ?? `22222222-2222-4333-8444-55555555555${sessions++}`;
      context.emit({ type: "patch", patch: { nativeSessionId: named, title: context.request.nativeSessionId ? "Search loads twice" : "New idea" } });
      return session;
    } });
    (globalThis as Record<string, unknown>).__chats = fake;
  }, join(process.cwd(), "scripts", "chat-engine-fake-driver.cjs"))).toPass({ timeout: 15_000 });
}

/** Runs in the far Studio's main process, where the scripted agent is. */
const agent = (app: ElectronApplication, steps: unknown[]): Promise<void> => app.evaluate((_electron, steps) => {
  const entry = (globalThis as any).__chats.last;
  for (const step of steps as any[]) {
    if (step.turn) entry.turn(step.turn);
    else if (step.end) entry.end(step.end);
    else entry.emit(step);
  }
}, steps);
const calls = (app: ElectronApplication, name: string): Promise<any[]> => app.evaluate((_electron, name) =>
  (globalThis as any).__chats.processes.flatMap((entry: any) => entry.named(name).map((call: any) => JSON.parse(JSON.stringify(call.args)))), name);

async function openMachines(page: Page): Promise<void> {
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("spark:open-settings", { detail: { section: "machines" } })));
  await expect(page.getByRole("switch", { name: "Let other computers connect" }).or(page.getByLabel("Let other computers connect")).first()).toBeVisible();
}

for (const theme of ["dark", "light"]) test(`another Studio's chats are seen and used here (${theme})`, async () => {
  test.setTimeout(240_000);
  const root = await realpath(await mkdtemp(join(tmpdir(), "computers-")));
  const shot = (page: Page, name: string) => (SHOTS ? page.screenshot({ path: join(SHOTS, `${name}-${theme}.png`) }) : Promise.resolve());
  const desk = await prepare(root, "studio-desk", ["web-shop", "docs"], theme);
  const laptop = await prepare(root, "my-laptop", ["notes"], theme);
  let far = await desk.launch();
  const near = await laptop.launch();
  const seed = async ({ app, page }: Studio) => {
    await fakeChats(app);
    await page.evaluate(({ cwd, session }) => {
      sessionStorage.setItem("seed", JSON.stringify({ v: 6, activeId: "t1", tabs: [{ id: "t1", kind: "terminal", title: "Search loads twice", activePaneId: "p1",
        root: { kind: "leaf", paneId: "p1", cwd, engineChat: { runtime: "claude", nativeSessionId: session, cwd } } }] }));
    }, { cwd: desk.folders[0], session: SESSION });
    // The page saves its own tabs while it goes, so the seed comes after.
    await page.addInitScript(() => {
      const seed = sessionStorage.getItem("seed");
      if (seed) localStorage.setItem("spark.tabs:ws-0", seed);
      sessionStorage.removeItem("seed");
    });
    await page.reload();
    await expect(page.locator('[data-terminal-pane-id="p1"] .ce-root')).toHaveAttribute("data-chat-state", "idle", { timeout: 30_000 });
  };
  try {
    await seed(far);

    // The desk lets others in, and makes a link.
    await openMachines(far.page);
    const letIn = far.page.getByRole("switch", { name: "Let other computers connect" });
    await expect(letIn).not.toBeChecked();
    await letIn.click();
    await far.page.getByRole("radio", { name: /Full control/ }).check({ force: true });
    await far.page.getByRole("button", { name: "Create a link" }).click();
    const linkField = far.page.getByLabel("Link for the other computer");
    const link = await linkField.inputValue();
    expect(link).toMatch(/^codara-connect:/);
    await linkField.scrollIntoViewIfNeeded();
    await shot(far.page, "1-create-a-link");

    // The laptop pastes it.
    await near.page.getByRole("button", { name: "New…" }).click();
    await shot(near.page, "2-new-menu");
    await near.page.getByRole("menuitem", { name: "Add a computer" }).click();
    const section = near.page.getByRole("heading", { name: "Other computers" });
    await expect(section).toBeInViewport();
    const paste = near.page.getByLabel("Link from the other computer");
    await paste.fill("hello");
    await near.page.getByRole("button", { name: "Connect", exact: true }).click();
    await expect(near.page.getByText(/This is not a Codara link/)).toBeVisible();
    await paste.fill(link);
    await shot(near.page, "3-paste-the-link");
    await near.page.getByRole("button", { name: "Connect", exact: true }).click();
    await expect(near.page.getByText("Connected. Its workspaces and chats are in the sidebar.")).toBeVisible({ timeout: 20_000 });
    await expect(near.page.getByText("Connected. Its workspaces and chats are in the sidebar.")).toBeInViewport();
    await shot(near.page, "4-connected");
    await expect(far.page.getByText("my-laptop")).toBeVisible();
    await expect(linkField).toHaveCount(0);
    await shot(far.page, "5-guest");
    await near.page.keyboard.press("Escape");
    await far.page.keyboard.press("Escape");

    // Its chat is in the sidebar, and opens with its conversation.
    const place = near.page.getByRole("region", { name: "Computer studio-desk" });
    await expect(place).toContainText("web-shop");
    await place.getByRole("button", { name: /Search loads twice/ }).click();
    await expect(near.page.getByRole("region", { name: "Search loads twice on studio-desk" })).toBeVisible();
    // Not by its title: a chat whose agent stops while Studio quits can go back to its tab's name.
    const chat = near.page.locator(".computer-chat");
    await expect(chat).toContainText("Why does the search page load twice?");
    await expect(chat).toContainText("The router and the page both ask for the results.");

    // A message goes there, and the answer streams back.
    const composer = chat.locator(".ce-composer textarea");
    await composer.fill("Yes, move it.");
    await near.page.keyboard.press("Enter");
    await expect.poll(async () => (await calls(far.app, "send")).map(([input]) => input.text)).toEqual(["Yes, move it."]);
    await agent(far.app, [{ turn: "t1" }, { type: "item", item: { id: "a2", turnId: "t1", at: Date.now(), type: "assistant", text: "I will run the tests", streaming: true } },
      { type: "delta", itemId: "a2", text: " first." }]);
    await expect(chat).toContainText("I will run the tests first.");
    await expect(place.getByRole("button", { name: /Search loads twice/ })).toContainText("Working");

    // It asks, and the answer given here counts there.
    await agent(far.app, [{ type: "request", request: { id: "r1", turnId: "t1", at: Date.now(), type: "approval", kind: "command", title: "Run a command", detail: "npm test -- search",
      options: [{ id: "allow", label: "Allow", role: "allow" }, { id: "always", label: "Always allow", role: "allow-always" }, { id: "deny", label: "Deny", role: "deny" }] } }]);
    await expect(place.getByRole("button", { name: /Search loads twice/ })).toContainText("Needs you");
    await expect(chat).toContainText("npm test -- search");
    await shot(near.page, "6-approval");
    await chat.getByRole("button", { name: "Allow", exact: true }).click();
    await expect.poll(async () => (await calls(far.app, "respond")).map(([id, answer]) => [id, answer.optionId])).toEqual([["r1", "allow"]]);
    await agent(far.app, [{ type: "request-closed", id: "r1" }]);

    // Stop.
    await chat.getByRole("button", { name: "Stop", exact: true }).first().click();
    await expect.poll(async () => (await calls(far.app, "stop")).length).toBe(1);
    await agent(far.app, [{ type: "item", item: { id: "a2", turnId: "t1", at: Date.now(), type: "assistant", text: "I will run the tests first.", streaming: false } }, { end: "t1" }]);
    await expect(place.getByRole("button", { name: /Search loads twice/ })).not.toContainText(/Working|Needs you/);

    // A change of agent there and a wait for a reset are shown, not offered.
    await agent(far.app, [{ type: "item", item: { id: "s1", turnId: null, at: Date.now(), type: "agent-switch", from: "codex", to: "claude" } },
      { type: "patch", patch: { continuesAt: Date.now() + 3_600_000 } }]);
    await expect(chat).toContainText("Continued with Claude Code");
    const waits = chat.getByRole("status").filter({ hasText: /Claude.* continues / });
    await expect(waits).toBeVisible();
    await expect(waits.getByRole("button")).toHaveCount(0);

    // Find and Quote work as in a chat of this computer, also with the focus outside it.
    await place.getByRole("button", { name: /Search loads twice/ }).focus();
    await near.page.keyboard.press("ControlOrMeta+f");
    const find = chat.getByRole("textbox", { name: "Find", exact: true });
    await expect(find).toBeFocused();
    await near.page.keyboard.type("router");
    await expect(chat.locator(".codara-find")).toContainText(/of 2/);
    await shot(near.page, "13-find-and-wait");
    await near.page.keyboard.press("Escape");
    await chat.getByText("I will run the tests first.").click({ clickCount: 3 });
    await chat.getByRole("button", { name: "Quote", exact: true }).or(near.page.getByRole("button", { name: "Quote", exact: true })).first().click();
    await expect(composer).toHaveValue(/^> I will run the tests first\./);
    await composer.fill("");
    await agent(far.app, [{ type: "patch", patch: { continuesAt: null } }]);
    await expect(waits).toHaveCount(0);

    // Closing the view with the tab shortcut leaves the tabs below alone.
    const tabs = await near.page.locator('[role="tab"][data-tab-id]').count();
    await near.page.keyboard.press(process.platform === "darwin" ? "Meta+w" : "Control+w");
    await expect(chat).toHaveCount(0);
    expect(await near.page.locator('[role="tab"][data-tab-id]').count()).toBe(tabs);

    // A new chat there, from here. It gets a tab there without taking the screen.
    await place.getByRole("button", { name: "New chat in docs" }).click();
    // A computer with more agents installed asks which one.
    const choice = near.page.getByRole("option", { name: "Claude Code" });
    const fresh = near.page.locator(".computer-chat .ce-root");
    await expect(choice.or(fresh).first()).toBeVisible();
    if (await choice.count()) await choice.click();
    await expect(fresh).toHaveAttribute("data-chat-state", "idle", { timeout: 20_000 });
    await expect(place.getByRole("button", { name: /New idea/ })).toBeVisible();
    await fresh.locator(".ce-composer textarea").fill("Write a page about returns.");
    await near.page.keyboard.press("Enter");
    await expect.poll(async () => (await calls(far.app, "send")).at(-1)?.[0].text).toBe("Write a page about returns.");
    await expect(far.page.locator('[data-workspace-id="ws-0"]')).toHaveAttribute("data-active", "true");
    await far.page.locator('[data-workspace-id="ws-1"]').dispatchEvent("click");
    await expect(far.page.getByRole("tab", { name: /Claude|New idea/ }).first()).toBeVisible();
    await far.page.locator('[data-workspace-id="ws-0"]').dispatchEvent("click");

    // The desk goes away and comes back.
    await place.getByRole("button", { name: /Search loads twice/ }).click();
    await expect(chat).toContainText("I will run the tests first.");
    await far.app.close();
    await expect(chat.getByRole("status").filter({ hasText: /connection was lost|Cannot reach it|Connecting to/ })).toBeVisible({ timeout: 20_000 });
    await expect(chat).toContainText("I will run the tests first.");
    await expect(place).toContainText(/Offline|Connecting/);
    await chat.getByRole("button", { name: "Try again" }).waitFor();
    await shot(near.page, "7-offline");
    far = await desk.launch();
    // Its window reloads (seed) before it answers the request to start the chat.
    await far.app.evaluate(({ BrowserWindow }) => {
      const contents = BrowserWindow.getAllWindows()[0].webContents;
      const send = contents.send.bind(contents);
      contents.send = (channel: string, ...args: any[]) => {
        if (channel === "terminal-bridge:request" && args[0].op === "wakeAgent") {
          (globalThis as any).__lostWakes = ((globalThis as any).__lostWakes ?? 0) + 1;
          contents.send = send;
        } else send(channel, ...args);
      };
    });
    await expect.poll(() => far.app.evaluate(() => (globalThis as any).__lostWakes ?? 0), { timeout: 15_000 }).toBe(1);
    await seed(far);
    await expect(place.getByText(/Offline|Connecting/)).toHaveCount(0, { timeout: 60_000 });
    await expect(chat.locator(".ce-root")).toHaveAttribute("data-chat-state", "idle", { timeout: 20_000 });
    await expect(chat).toContainText("Why does the search page load twice?");

    // Chat only: the level is the desk's to change, and counts at once.
    await openMachines(far.page);
    await far.page.getByRole("group", { name: "What my-laptop may do" }).getByRole("button", { name: "Chat only" }).click();
    await expect(place.getByRole("button", { name: "New chat in docs" })).toHaveCount(0, { timeout: 20_000 });
    // Not only while it connects again: the button stays away once it is back.
    await expect(place).toHaveAttribute("data-state", "online", { timeout: 20_000 });
    await expect(place.getByRole("button", { name: "New chat in docs" })).toHaveCount(0);
    // What an agent asks to do is allowed there. Here it can be declined.
    await agent(far.app, [{ turn: "t5" }, { type: "request", request: { id: "r5", turnId: "t5", at: Date.now(), type: "approval", kind: "command", title: "Run a command", detail: "npm publish",
      options: [{ id: "allow", label: "Allow", role: "allow" }, { id: "always", label: "Always allow", role: "allow-always" }, { id: "deny", label: "Deny", role: "deny" }] } }]);
    await expect(chat).toContainText("npm publish");
    await expect(chat).toContainText("This must be allowed on studio-desk. From here you can decline it.");
    await expect(chat.getByRole("button", { name: /allow/i })).toHaveCount(0);
    await shot(near.page, "8-chat-only");
    await chat.getByRole("button", { name: "Deny", exact: true }).click();
    await expect.poll(async () => (await calls(far.app, "respond")).map(([id, answer]) => [id, answer.optionId])).toEqual([["r5", "deny"]]);
    // So is a question that an extension may have asked.
    await agent(far.app, [{ type: "request-closed", id: "r5" }, { type: "request", request: { id: "q5", turnId: "t5", at: Date.now(), type: "question", questions: [
      { id: "answer", header: "Dangerous command", text: "Run rm -rf build?", multiple: false, allowOther: false, options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] }] } }]);
    const question = chat.locator('[data-chat-request="question"]');
    await expect(question).toContainText("Run rm -rf build?");
    await expect(question).toContainText("This must be allowed on studio-desk. From here you can decline it.");
    await expect(question.getByRole("radio")).toHaveCount(0);
    await shot(near.page, "12-question");
    await question.getByRole("button", { name: "Decline", exact: true }).click();
    await expect.poll(async () => (await calls(far.app, "respond")).at(-1)?.[1]).toEqual({ type: "question", answers: {}, declined: true });

    // Removed there.
    await far.page.getByRole("button", { name: "Remove" }).first().click();
    await far.page.getByRole("button", { name: "Remove it?" }).click();
    await expect(place).toContainText("Not allowed in", { timeout: 20_000 });
    await expect(place).toContainText("It does not let this computer in any more.");
    await shot(near.page, "9-removed");
  } finally {
    await near.app.close().catch(() => undefined);
    await far.app.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

for (const theme of ["dark", "light"]) test(`the server without a screen is used from here (${theme})`, async () => {
  test.setTimeout(180_000);
  const root = await realpath(await mkdtemp(join(tmpdir(), "cs-")));
  const shot = (page: Page, name: string) => (SHOTS ? page.screenshot({ path: join(SHOTS, `${name}-${theme}.png`) }) : Promise.resolve());
  const modules = join(root, "node_modules");
  mkdirSync(modules);
  execFileSync(process.execPath, [join(process.cwd(), "scripts", "build-server-package.mjs"), "--out", join(modules, "codara-studio")]);
  symlinkSync(join(process.cwd(), "node_modules", "sodium-native"), join(modules, "sodium-native"));
  const [home, api, docs] = ["home", "home/api", "home/docs"].map((part) => join(root, part));
  for (const path of [home, api, docs]) mkdirSync(path);
  const grok = join(root, "grok");
  await writeFile(grok, `#!/bin/sh\nFAKE_LOG="${join(root, "log")}" FAKE_STYLE=grok exec "${process.execPath}" "${join(process.cwd(), "scripts", "chat-driver-fake-acp.mjs")}" "$@"\n`, { mode: 0o755 });
  const server = spawn(process.execPath, [join(modules, "codara-studio", "cli.cjs"), "--address", "127.0.0.1"], {
    cwd: api, stdio: ["ignore", "pipe", "inherit"],
    env: { HOME: home, SHELL: "/bin/sh", PATH: "/usr/bin:/bin", SPARK_E2E_BACKGROUND: "1", CODARA_E2E_BIN_GROK: grok, XAI_API_KEY: "FAKE_key" },
  });
  let said = "";
  server.stdout.on("data", (chunk) => { said += chunk; });
  const laptop = await prepare(root, "my-laptop", ["notes"], theme);
  const near = await laptop.launch();
  const { page } = near;
  try {
    await expect.poll(() => /codara-connect:\S+/.exec(said)?.[0], { timeout: 20_000 }).toBeTruthy();
    await page.getByRole("button", { name: "New…" }).click();
    await page.getByRole("menuitem", { name: "Add a computer" }).click();
    await page.getByLabel("Link from the other computer").fill(/codara-connect:\S+/.exec(said)![0]);
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    await expect(page.getByText("Connected. Its workspaces and chats are in the sidebar.")).toBeVisible({ timeout: 20_000 });

    // Its folders are added from here: nobody sits there.
    const folder = page.getByLabel(/^Folder on /);
    await folder.fill(home);
    await page.getByRole("button", { name: "Add folder" }).click();
    await expect(page.getByText("Choose a project folder, not the whole home folder.")).toBeVisible();
    await folder.fill(docs);
    await page.getByRole("button", { name: "Add folder" }).click();
    const place = page.getByRole("region", { name: /^Computer / });
    await expect(place).toContainText("docs");
    await shot(page, "10-server-settings");
    await page.keyboard.press("Escape");

    await place.getByRole("button", { name: "New chat in api" }).click();
    const choice = page.getByRole("option", { name: "Grok" });
    const chat = page.locator(".computer-chat");
    await expect(choice.or(chat).first()).toBeVisible();
    if (await choice.count()) await choice.click();
    await expect(chat.locator(".ce-root")).toHaveAttribute("data-chat-state", "idle", { timeout: 20_000 });
    await chat.locator(".ce-composer textarea").fill("approve");
    await page.keyboard.press("Enter");
    await expect(chat).toContainText("rm x");
    await expect(place).toContainText("Needs you");
    await shot(page, "11-server-chat");
    await chat.getByRole("button", { name: "Yes", exact: true }).or(chat.getByRole("button", { name: "Allow", exact: true })).first().click();
    await expect(chat.locator(".ce-root")).toHaveAttribute("data-chat-state", "idle", { timeout: 20_000 });

    await chat.getByRole("button", { name: "Remove", exact: true }).click();
    await chat.getByRole("button", { name: "Remove it?" }).click();
    await expect(chat).toHaveCount(0);
    await expect(place.locator(".computers-chat")).toHaveCount(0);
  } finally {
    await near.app.close().catch(() => undefined);
    const gone = new Promise((done) => server.on("close", done));
    server.kill("SIGTERM");
    await gone;
    await rm(root, { recursive: true, force: true });
  }
});
