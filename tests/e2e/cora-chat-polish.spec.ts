import { test, expect, type ElectronApplication, type Locator, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { chmod, mkdir, mkdtemp, readFile, readdir, writeFile, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

test("Cora messages keep a readable measure and the terminal remains healthy behind chat", async () => {
  const fixture = await prepareFixture("codara-chat-polish-");
  let app: ElectronApplication | null = null;
  try {
    app = await electron.launch({
      args: ["."],
      env: {
        ...process.env,
        // Pin every home override the app honors: a shell inside the dev app
        // exports SPARK_HOME_DIR, which outranks SPARK_USER_DATA_DIR and would
        // point this instance at the user's real ~/.codarastudio state.
        SPARK_USER_DATA_DIR: fixture.userDataDir,
        CODARA_HOME_DIR: fixture.userDataDir,
        SPARK_HOME_DIR: fixture.userDataDir,
        SPARK_SKIP_LEGACY_MIGRATION: "1",
        SPARK_NO_SHELL_INTEGRATION: "1",
      },
    });
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForLoadState("domcontentloaded");

    const runId = await seedConversation(page, fixture.workspaceDir);
    const coraTab = page.getByRole("tab", { name: "Cora" }).last();
    await expect(coraTab).toBeAttached();
    await coraTab.dispatchEvent("click");
    await expect(coraTab).toHaveClass(/spark-tab--active/);
    await selectChatFromHistory(page, "Project map", runId);

    const column = page.getByTestId("cora-conversation");
    const user = page.locator('[data-message-author="user"]').last();
    const assistant = page.locator('[data-message-author="cora"]').last();
    await expect(column).toBeVisible();
    await expect(user).toContainText("Map this project for me", { timeout: 15_000 });
    // The 16 seeded messages land over IPC while the debounced runs refresh
    // catches up; give the final assistant bubble the same headroom as the
    // user bubble above instead of the 5s default.
    await expect(assistant).toContainText("I mapped the project into three layers", {
      timeout: 15_000,
    });
    await expect(assistant.locator("li")).toHaveCount(3);
    const assistantTurn = page.locator(".cora-turn").filter({ has: assistant }).last();
    const assistantCopy = assistantTurn.getByRole("button", { name: "Copy message" });
    await assistant.hover();
    await expect(assistantCopy).toBeVisible();
    const minimap = page.getByRole("navigation", { name: "Conversation map" });
    // One mark per user turn (buildConversationMinimap, ChatConversation.tsx:345),
    // so this count is seedConversation's 7 "Earlier question" turns plus the
    // final one. Keep it above the threshold in ChatConversation.tsx:391, which
    // renders nothing at all below 7 entries: trimming the seed would turn this
    // into a confusing "element not found" rather than a count mismatch.
    await expect(minimap).toBeVisible();
    await expect(minimap.getByRole("button")).toHaveCount(8);
    await minimap.getByRole("button").first().hover();
    await expect(minimap).toContainText("Earlier question 1");

    const geometry = await page.evaluate(() => {
      const box = (selector: string) => {
        const rect = document.querySelector(selector)?.getBoundingClientRect();
        return rect ? { left: rect.left, right: rect.right, width: rect.width } : null;
      };
      return {
        column: box("[data-cora-conversation-column]"),
        user: box('[data-message-author="user"]'),
        assistant: box('[data-message-author="cora"]'),
        userSurface: (() => {
          const style = getComputedStyle(document.querySelector('[data-message-author="user"]')!);
          return { background: style.backgroundColor, border: style.borderTopWidth };
        })(),
        assistantSurface: (() => {
          const style = getComputedStyle(document.querySelector('[data-message-author="cora"]')!);
          return { background: style.backgroundColor, border: style.borderTopWidth, shadow: style.boxShadow };
        })(),
        viewport: document.documentElement.clientWidth,
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });
    expect(geometry.column?.width).toBeLessThanOrEqual(769);
    expect(geometry.user?.width).toBeLessThanOrEqual(721);
    expect(geometry.assistant?.width).toBeLessThanOrEqual(769);
    expect(geometry.overflow).toBeLessThanOrEqual(1);
    expect(geometry.userSurface.background).not.toBe("rgba(0, 0, 0, 0)");
    expect(geometry.userSurface.border).toBe("0px");
    expect(geometry.assistantSurface.background).toBe("rgba(0, 0, 0, 0)");
    expect(geometry.assistantSurface.border).toBe("0px");
    expect(geometry.assistantSurface.shadow).toBe("none");

    const screenshotPath = process.env.SPARK_CHAT_SCREENSHOT;
    if (screenshotPath) await page.screenshot({ path: screenshotPath, fullPage: true });

    // The chat is one workbench tab layered over the same live terminal stack.
    // Switch away and back to prove the visual changes did not unmount or
    // collapse the terminal renderer behind it.
    await page.getByRole("tab", { name: /terminals/ }).click();
    await expect(page.locator(".xterm-host").first()).toBeVisible({ timeout: 15_000 });
    const terminalBox = await page.locator(".xterm-host").first().boundingBox();
    expect(terminalBox?.width ?? 0).toBeGreaterThan(300);
    expect(terminalBox?.height ?? 0).toBeGreaterThan(200);
    await selectCoraTab(page);
    await expect(assistant).toBeVisible();

    // Narrow workbench: the same durable conversation must remain readable
    // without document-level horizontal overflow after rails/panels collapse.
    await page.setViewportSize({ width: 820, height: 760 });
    await expect(column).toBeVisible();
    await expect(assistant).toBeVisible();
    const narrow = await page.evaluate(() => {
      const column = document.querySelector('[data-testid="cora-conversation"]')?.getBoundingClientRect();
      const assistantNodes = document.querySelectorAll('[data-message-author="cora"]');
      const assistant = assistantNodes.item(assistantNodes.length - 1)?.getBoundingClientRect();
      return {
        viewport: document.documentElement.clientWidth,
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        columnRight: column?.right ?? 0,
        assistantRight: assistant?.right ?? 0,
      };
    });
    expect(narrow.overflow).toBeLessThanOrEqual(1);
    expect(narrow.columnRight).toBeLessThanOrEqual(narrow.viewport + 1);
    expect(narrow.assistantRight).toBeLessThanOrEqual(narrow.viewport + 1);
    await page.getByRole("button", { name: "Toggle workspaces", exact: true }).click();
    await expect(page.locator('[data-responsive-panel="left"]')).toBeVisible();
    await page.getByRole("button", { name: "Toggle workspaces", exact: true }).click();
    await expect(page.locator('[data-responsive-panel="left"]')).toHaveCount(0);
    await page.getByRole("button", { name: "Toggle right sidebar", exact: true }).click();
    await expect(page.locator('[data-responsive-panel="right"]')).toBeVisible();
    await page.getByRole("button", { name: "Toggle right sidebar", exact: true }).click();
    await expect(page.locator('[data-responsive-panel="right"]')).toHaveCount(0);
    if (process.env.SPARK_CHAT_NARROW_SCREENSHOT) {
      await page.screenshot({ path: process.env.SPARK_CHAT_NARROW_SCREENSHOT, fullPage: true });
    }
  } finally {
    await app?.close();
  }
});

test("a completed Cora turn folds its work behind Worked for, one click from every step", async () => {
  const fixture = await prepareFixture("codara-ordered-trace-");
  const runId = "run-ordered-trace";
  await seedPersistedExecutionRun(fixture.userDataDir, fixture.workspaceDir, runId);
  let app: ElectronApplication | null = null;
  try {
    app = await electron.launch({
      args: ["."],
      env: {
        ...process.env,
        // Pin every home override the app honors: a shell inside the dev app
        // exports SPARK_HOME_DIR, which outranks SPARK_USER_DATA_DIR and would
        // point this instance at the user's real ~/.codarastudio state.
        SPARK_USER_DATA_DIR: fixture.userDataDir,
        CODARA_HOME_DIR: fixture.userDataDir,
        SPARK_HOME_DIR: fixture.userDataDir,
        SPARK_SKIP_LEGACY_MIGRATION: "1",
        SPARK_NO_SHELL_INTEGRATION: "1",
      },
    });
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await selectCoraTab(page);
    await selectChatFromHistory(page, "Ordered execution", runId);

    // Closed, the turn is its Worked for line and the durable answer below it.
    const worked = page.getByRole("button", { name: /Worked for 4\s*s/ });
    await expect(worked).toBeVisible({ timeout: 15_000 });
    await expect(worked).toHaveAttribute("aria-expanded", "false");
    const manager = page.locator('.cora-settled-turn[data-manager-call-id="spark-ordered"]');
    await expect(manager).toBeVisible();
    await expect(manager.locator("[data-execution-kind]")).toHaveCount(0);
    await expect(page.locator('[data-message-author="cora"]').last()).toContainText(
      "The durable final answer.",
    );

    // One click opens every step: text and tools in provider order, with the
    // trailing streamed copy of the final answer deduped against the durable
    // message below.
    await worked.click();
    await expect(worked).toHaveAttribute("aria-expanded", "true");
    await expect(manager).toContainText("I’ll inspect the package metadata first.");
    await expect(manager).toContainText("The entry point is clear; now I’ll inspect the runtime.");
    await expect(manager.getByText("The durable final answer.")).toHaveCount(0);
    await expect(page.locator('[data-message-author="cora"]').last()).toContainText(
      "The durable final answer.",
    );
    expect(await manager.locator("[data-execution-kind]").evaluateAll((nodes) =>
      nodes.map((node) => node.getAttribute("data-execution-kind")),
    )).toEqual(["text", "tool", "text", "tool"]);

    await worked.click();
    await expect(manager.locator("[data-execution-kind]")).toHaveCount(0);
  } finally {
    await app?.close();
  }
});

test("a new Cora chat offers its starters as pills that frame the first message", async () => {
  const fixture = await prepareFixture("codara-chat-empty-");
  let app: ElectronApplication | null = null;
  try {
    app = await electron.launch({
      args: ["."],
      env: {
        ...process.env,
        SPARK_USER_DATA_DIR: fixture.userDataDir,
        CODARA_HOME_DIR: fixture.userDataDir,
        SPARK_HOME_DIR: fixture.userDataDir,
        SPARK_SKIP_LEGACY_MIGRATION: "1",
        SPARK_NO_SHELL_INTEGRATION: "1",
      },
    });
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    const starters = page.locator(".cora-starter");
    await expect(starters).toHaveCount(4);
    await expect(starters.first()).toHaveText("Map this project");
    await expect(starters.first()).toHaveAttribute("title", /Architecture/);
    if (process.env.SPARK_CHAT_LOOK_DIR) {
      await page.screenshot({ path: join(process.env.SPARK_CHAT_LOOK_DIR, "chat-empty.png") });
    }
    await starters.first().click();
    await expect(page.getByPlaceholder("Tell Cora what to build, or describe a task.")).toHaveValue(/^Map this project/);
  } finally {
    await app?.close();
  }
});

test("the chat keeps failures open, folds long messages, and find opens what it lands in", async () => {
  const fixture = await prepareFixture("codara-chat-look-");
  const runId = "run-chat-look";
  await seedPersistedLookRun(fixture.userDataDir, fixture.workspaceDir, runId);
  let app: ElectronApplication | null = null;
  try {
    app = await electron.launch({
      args: ["."],
      env: {
        ...process.env,
        SPARK_USER_DATA_DIR: fixture.userDataDir,
        CODARA_HOME_DIR: fixture.userDataDir,
        SPARK_HOME_DIR: fixture.userDataDir,
        SPARK_SKIP_LEGACY_MIGRATION: "1",
        SPARK_NO_SHELL_INTEGRATION: "1",
      },
    });
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    const proof = process.env.SPARK_CHAT_LOOK_DIR;
    await selectCoraTab(page);
    await selectChatFromHistory(page, "Chat look", runId);

    const worked = page.getByRole("button", { name: /Worked for 42\s*s/ });
    await expect(worked).toBeVisible({ timeout: 15_000 });
    await expect(page.locator(".cora-md-code__lang").first()).toHaveText("js");

    // A failed turn is when the steps matter: no fold, the tool stays on screen.
    const failed = page.locator('.cora-settled-turn[data-manager-call-id="spark-look-2"]');
    await expect(failed).toContainText("Turn failed");
    await expect(failed.getByRole("button", { name: /Worked/ })).toHaveCount(0);
    await expect(failed.locator('[data-execution-kind="tool"]')).toHaveCount(1);

    // A tool that failed inside a finished turn stays out of the fold.
    const recovered = page.locator('.cora-settled-turn[data-manager-call-id="spark-look-3"]');
    await expect(recovered.getByRole("button", { name: /Worked for 19\s*s/ })).toHaveAttribute("aria-expanded", "false");
    await expect(recovered.locator('[data-execution-kind="tool"]')).toHaveCount(1);
    await expect(recovered.locator('[data-execution-kind="tool"]')).toContainText("exit 1");

    const more = page.getByRole("button", { name: "Show full message" });
    await expect(more).toBeVisible();
    await expect(page.locator(".cora-user-md.is-collapsed")).toHaveCount(1);

    if (proof) {
      for (const theme of ["codara-classic", "codara-daylight"] as const) {
        await page.evaluate((value) => window.spark.preferences.set("theme", value), theme);
        await page.waitForTimeout(250);
        await page.screenshot({ path: join(proof, `chat-${theme}.png`) });
        await page.locator('[data-testid="cora-conversation"] [data-virtuoso-scroller]').evaluate((node) => {
          node.scrollTop = 0;
        });
        await page.waitForTimeout(250);
        await page.screenshot({ path: join(proof, `chat-top-${theme}.png`) });
        await page.locator('[data-testid="cora-conversation"] [data-virtuoso-scroller]').evaluate((node) => {
          node.scrollTop = node.scrollHeight;
        });
        await page.waitForTimeout(250);
      }
      await page.evaluate(() => window.spark.preferences.set("theme", "codara-classic"));
    }

    await more.click();
    await expect(page.getByRole("button", { name: "Show less" })).toBeVisible();
    await expect(page.locator(".cora-user-md.is-collapsed")).toHaveCount(0);
    await page.getByRole("button", { name: "Show less" }).click();
    await expect(more).toBeVisible();

    // Find must reach narration behind a closed fold.
    await page.locator('[data-testid="cora-conversation"]').click();
    await page.keyboard.press("Control+f");
    const find = page.getByRole("textbox", { name: "Find in chat" });
    await find.fill("narration behind the fold");
    await find.press("Enter");
    await expect(worked).toHaveAttribute("aria-expanded", "true");
    await expect(page.locator('.cora-settled-turn[data-manager-call-id="spark-look-1"]'))
      .toContainText("narration behind the fold");

    // Find must reach the tail of a collapsed message too.
    await find.fill("the very last words");
    await find.press("Enter");
    await expect(page.locator(".cora-user-md.is-collapsed")).toHaveCount(0);
    if (proof) await page.screenshot({ path: join(proof, "chat-opened.png") });
  } finally {
    await app?.close();
  }
});

test("plain conversational Cora turns omit empty technical disclosures", async () => {
  const fixture = await prepareFixture("codara-conversation-only-");
  const runId = "run-conversation-only";
  await seedPersistedConversationOnlyRun(fixture.userDataDir, fixture.workspaceDir, runId);
  let app: ElectronApplication | null = null;
  try {
    app = await electron.launch({
      args: ["."],
      env: {
        ...process.env,
        SPARK_USER_DATA_DIR: fixture.userDataDir,
        CODARA_HOME_DIR: fixture.userDataDir,
        SPARK_HOME_DIR: fixture.userDataDir,
        SPARK_SKIP_LEGACY_MIGRATION: "1",
        SPARK_NO_SHELL_INTEGRATION: "1",
      },
    });
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await selectCoraTab(page);
    await selectChatFromHistory(page, "Conversation only", runId);

    await expect(page.locator('[data-message-author="cora"]')).toContainText("Hello! How can I help?");
    await expect(page.getByText(/Worked for 3\.6\s*s/)).toHaveCount(0);
    await expect(page.getByText("Technical details", { exact: false })).toHaveCount(0);
    await expect(page.locator('[data-manager-call-id="spark-conversation-only"]')).toHaveCount(0);

    // Fast mode is opt-in: off on a fresh profile, and its tooltip states the
    // cost before anyone turns it on.
    const fastToggle = page.locator(".composer-fast").last();
    await expect(fastToggle).toBeVisible();
    await expect(fastToggle).toHaveAttribute("aria-pressed", "false");
    await expect(fastToggle).toHaveAttribute("title", /^Fast mode off\. Fast costs more/);
  } finally {
    await app?.close();
  }
});

test("the composer offers fast mode only on a Codex model", async () => {
  const fixture = await prepareFixture("codara-fast-codex-only-");
  await seedPersistedConversationOnlyRun(fixture.userDataDir, fixture.workspaceDir, "run-fast-codex", {
    title: "Codex chat",
    chatModel: "gpt-5.6-sol",
  });
  await seedPersistedConversationOnlyRun(fixture.userDataDir, fixture.workspaceDir, "run-fast-claude", {
    title: "Claude chat",
    chatModel: "claude-opus-5-5",
  });
  let app: ElectronApplication | null = null;
  try {
    app = await electron.launch({
      args: ["."],
      env: {
        ...process.env,
        SPARK_USER_DATA_DIR: fixture.userDataDir,
        CODARA_HOME_DIR: fixture.userDataDir,
        SPARK_HOME_DIR: fixture.userDataDir,
        SPARK_SKIP_LEGACY_MIGRATION: "1",
        SPARK_NO_SHELL_INTEGRATION: "1",
      },
    });
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForLoadState("domcontentloaded");
    await selectCoraTab(page);
    const composer = page.locator(".composer-shell").last();

    await selectChatFromHistory(page, "Codex chat", "run-fast-codex");
    await expect(composer).toContainText("GPT-5.6 Sol");
    await expect(page.locator(".composer-fast").last()).toBeVisible();
    await shot(composer, "fast-mode-codex.png");

    // Not a disabled switch with a reason: on Claude it is not drawn at all.
    await selectChatFromHistory(page, "Claude chat", "run-fast-claude");
    await expect(composer).toContainText("Claude Opus 5.5");
    await expect(page.locator(".composer-fast")).toHaveCount(0);
    await shot(composer, "fast-mode-claude.png");
  } finally {
    await app?.close();
  }
});

// FAST_MODE_SHOTS=<dir> also saves the composer as proof.
async function shot(target: Locator, name: string): Promise<void> {
  const dir = process.env.FAST_MODE_SHOTS;
  if (dir) await target.screenshot({ path: join(dir, name) });
}

test("a memory learned from a message shows under it and Undo forgets it", async () => {
  const fixture = await prepareFixture("codara-memory-chip-");
  const runId = "run-memory-chip-e2e";
  await seedPersistedConversationOnlyRun(fixture.userDataDir, fixture.workspaceDir, runId);
  const learnedDir = join(fixture.userDataDir, "memory", "learned");
  const itemsFile = join(learnedDir, "items.json");
  const at = "2026-07-13T09:30:01.000Z";
  await mkdir(learnedDir, { recursive: true });
  await writeFile(itemsFile, JSON.stringify({
    version: 1,
    items: [{
      id: "m_e2e0000001", scope: "global", kind: "preference", text: "Always answer in Spanish.",
      source: "user", status: "active", confidence: 0.9, createdAt: at, updatedAt: at,
      useCount: 0, confirmations: 1, evidence: [{ runId, messageId: "msg-hello", quote: "Hello", at }],
    }],
    tombstones: [], scanned: {}, reflected: {},
  }), "utf8");
  const userHome = join(fixture.root, "home");
  await mkdir(userHome, { recursive: true });
  await writeFile(join(userHome, ".zshrc"), "PS1='%~ %# '\n", "utf8");
  let app: ElectronApplication | null = null;
  try {
    app = await electron.launch({
      args: ["."],
      env: {
        ...process.env,
        HOME: userHome,
        ZDOTDIR: userHome,
        SPARK_USER_DATA_DIR: fixture.userDataDir,
        CODARA_HOME_DIR: fixture.userDataDir,
        SPARK_HOME_DIR: fixture.userDataDir,
        SPARK_SKIP_LEGACY_MIGRATION: "1",
        SPARK_NO_SHELL_INTEGRATION: "1",
        CODARA_DISABLE_KEYCHAIN: "1",
        CLAUDE_CONFIG_DIR: join(fixture.root, "claude-home"),
        CODEX_HOME: join(fixture.root, "codex-home"),
        GROK_HOME: join(fixture.root, "grok-home"),
      },
    });
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await selectCoraTab(page);
    await selectChatFromHistory(page, "Conversation only", runId);

    const chips = page.getByTestId("memory-learned-chips");
    await expect(chips).toContainText("Remembered");
    await expect(chips).toContainText("Always answer in Spanish.");
    await chips.getByRole("button", { name: "Forget: Always answer in Spanish." }).click();
    await expect(chips).toHaveCount(0);
    await expect.poll(async () => JSON.parse(await readFile(itemsFile, "utf8")).items.length).toBe(0);
  } finally {
    await app?.close();
  }
});

test("message roles stay explicit, explicit rewind works, and Stop preserves chat", async () => {
  // Waits on a real worker launch before steering, on top of the rewinds.
  test.setTimeout(60_000);
  const fixture = await prepareFixture("codara-rewind-roles-");
  const seededRunId = "run-rewind-seeded";
  const manualRunId = "run-rewind-manual";
  const oldSessionUuid = "00000000-0000-4000-8000-000000000077";
  await seedPersistedRewindRun(
    fixture.userDataDir,
    fixture.workspaceDir,
    seededRunId,
    oldSessionUuid,
  );
  await seedPersistedRewindRun(
    fixture.userDataDir,
    fixture.workspaceDir,
    manualRunId,
    oldSessionUuid,
    true,
  );

  let app: ElectronApplication | null = null;
  try {
    app = await electron.launch({
      args: ["."],
      env: {
        ...process.env,
        // Pin every home override the app honors: a shell inside the dev app
        // exports SPARK_HOME_DIR, which outranks SPARK_USER_DATA_DIR and would
        // point this instance at the user's real ~/.codarastudio state.
        SPARK_USER_DATA_DIR: fixture.userDataDir,
        CODARA_HOME_DIR: fixture.userDataDir,
        SPARK_HOME_DIR: fixture.userDataDir,
        SPARK_SKIP_LEGACY_MIGRATION: "1",
        SPARK_NO_SHELL_INTEGRATION: "1",
        // The roles run below needs Cora to be working when the steering
        // message arrives. With no subscription in this throwaway home the
        // manager yields no decision, and manual fallback turns that into one
        // plain-shell worker that stays live until Stop kills it (the same
        // route orchestration-smoke drives). The CLI homes are pinned too:
        // Account 1 is adopted from the machine's own Claude Code, Codex or
        // Grok login, which would otherwise run a real manager turn.
        SPARK_ENABLE_MANUAL_FALLBACK: "1",
        CODEX_HOME: join(fixture.root, "codex-home"),
        CLAUDE_CONFIG_DIR: join(fixture.root, "claude-home"),
        GROK_HOME: join(fixture.root, "grok-home"),
      },
    });
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");

    const rewind = await page.evaluate(async (runId) => {
      const spark = (window as unknown as { spark: any }).spark;
      return spark.orchestration.stopAndUndoPending(runId);
    }, seededRunId);
    expect(rewind.restoredText).toBe("Immediate steering to recover");
    expect(rewind.run.conversationEpoch).toBe(1);
    expect(rewind.run.chatSessionUuid).toBeUndefined();
    expect(rewind.run.chatSessionMode).toBeUndefined();
    expect(rewind.run.humanMessages.map((message: any) => message.id)).toEqual(["msg-retained"]);
    const persistedRewind = await readRun(fixture.userDataDir, seededRunId) as any;
    expect(persistedRewind.conversationEpoch).toBe(1);
    expect(persistedRewind.chatSessionUuid).toBeUndefined();
    expect(persistedRewind.checkpoints.some((entry: any) => entry.messageId === "msg-pending")).toBe(false);

    const manualRewind = await page.evaluate(async (runId) => {
      const spark = (window as unknown as { spark: any }).spark;
      return spark.orchestration.undoToCheckpoint({
        runId,
        checkpointId: "checkpoint-message",
        scope: "chat",
      });
    }, manualRunId);
    expect(manualRewind.restoredText).toBe("Immediate steering to recover");
    expect(manualRewind.run.conversationEpoch).toBe(1);
    expect(manualRewind.run.chatSessionUuid).toBeUndefined();
    expect(manualRewind.run.humanMessages.map((message: any) => message.id)).toEqual(["msg-retained"]);

    const roleRunId = await page.evaluate(async (cwd) => {
      const spark = (window as unknown as { spark: any }).spark;
      const run = await spark.orchestration.createRun({
        workspaceId: "ws-e2e",
        workspaceName: "workspace",
        cwd,
        title: "Message roles",
      });
      await spark.orchestration.addRunMessage({
        runId: run.id,
        author: "user",
        kind: "note",
        message: "Normal user turn",
      });
      await spark.orchestration.addRunMessage({
        runId: run.id,
        author: "spark",
        kind: "note",
        message: "Cora answer",
      });
      // Start Cora on the run the way a chat does, so the next message is
      // sent while she works and the run itself classifies it as steering.
      await spark.orchestration.startAutopilot({
        workspaceId: "ws-e2e",
        workspaceName: "workspace",
        cwd,
        runId: run.id,
      });
      return run.id as string;
    }, fixture.workspaceDir);
    await expect
      .poll(
        () =>
          page.evaluate(async (runId) => {
            const spark = (window as unknown as { spark: any }).spark;
            const current = await spark.orchestration.getRun(runId);
            return (
              current.status === "running" &&
              current.workerAttempts.some((attempt: any) =>
                ["launching", "running"].includes(attempt.status),
              )
            );
          }, roleRunId),
        { timeout: 30_000 },
      )
      .toBe(true);
    await page.evaluate(async (runId) => {
      const spark = (window as unknown as { spark: any }).spark;
      await spark.orchestration.addRunMessage({
        runId,
        author: "user",
        kind: "note",
        message: "Steering queued while Cora works",
      });
    }, roleRunId);

    await selectCoraTab(page);
    await selectChatFromHistory(page, "Message roles", roleRunId);
    await expect
      .poll(async () => page.locator('[data-message-intent="steer"]').count(), { timeout: 15_000 })
      .toBeGreaterThan(0);
    expect(roleRunId).toBeTruthy();
    const normal = page.locator('[data-message-intent="turn"]').last();
    const steering = page.locator('[data-message-intent="steer"]').last();
    await expect(normal).toContainText("Normal user turn");
    await expect(steering).toContainText("Queued");
    await expect(steering).toContainText("Steering queued while Cora works");
    // A queued message offers both ways out of the queue.
    await expect(steering.getByRole("button", { name: "Send queued messages now" })).toBeVisible();
    await expect(steering.getByRole("button", { name: "Unqueue message" })).toBeVisible();
    await expect(page.locator('[data-message-author="cora"]').last()).toContainText("Cora answer");
    // With nothing to queue, Stop holds the send slot alone; a draft brings
    // Queue back beside it.
    const composer = page.getByRole("textbox", { name: "Message Cora" }).last();
    await expect(composer).toHaveAttribute(
      "placeholder",
      "Message Cora. It waits for her next turn, or press Send now on it to interrupt her.",
    );
    await expect(page.getByRole("button", { name: "Queue", exact: true })).toHaveCount(0);
    await composer.fill("Draft follow-up");
    await expect(page.getByRole("button", { name: "Queue", exact: true })).toBeVisible();
    await composer.fill("");
    const stop = page.getByRole("button", { name: "Stop Cora" });
    await expect(stop).toBeVisible();
    if (process.env.SPARK_CHAT_LOOK_DIR) {
      await page.screenshot({ path: join(process.env.SPARK_CHAT_LOOK_DIR, "chat-running.png") });
    }
    await stop.click();

    // Stop is an execution control, not a hidden rewind. All submitted and
    // queued chat turns remain visible and durable; only the run state pauses.
    await expect(normal).toContainText("Normal user turn");
    await expect(steering).toContainText("Steering queued while Cora works");
    await expect(page.locator('[data-message-author="cora"]').last()).toContainText("Cora answer");
    await expect
      .poll(() =>
        page.evaluate(async (runId) => {
          const spark = (window as unknown as { spark: any }).spark;
          return (await spark.orchestration.getRun(runId)).status;
        }, roleRunId),
      )
      .toBe("paused");
    const stopped = await page.evaluate(async (runId) => {
      const spark = (window as unknown as { spark: any }).spark;
      return spark.orchestration.getRun(runId);
    }, roleRunId);
    expect(stopped.status).toBe("paused");
    expect(stopped.humanMessages.map((message: any) => message.message)).toEqual([
      "Normal user turn",
      "Cora answer",
      "Steering queued while Cora works",
    ]);
  } finally {
    await app?.close();
  }
});

async function prepareFixture(prefix: string): Promise<{
  root: string;
  userDataDir: string;
  workspaceDir: string;
}> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const userDataDir = join(root, "user-data");
  const workspaceDir = join(root, "workspace");
  await mkdir(userDataDir, { recursive: true });
  await mkdir(workspaceDir, { recursive: true });
  await writeFile(join(workspaceDir, "README.md"), "# Project\n\nA compact fixture.\n", "utf8");
  await writeFile(
    join(userDataDir, "spark-state.json"),
    JSON.stringify(
      {
        workspaces: [
          {
            id: "ws-e2e",
            name: "workspace",
            cwd: workspaceDir,
            color: "#F0C419",
            workers: [],
          },
        ],
        activeWorkspaceId: "ws-e2e",
      },
      null,
      2,
    ),
    "utf8",
  );
  return { root, userDataDir, workspaceDir };
}

async function seedConversation(page: Page, cwd: string): Promise<string> {
  return page.evaluate(async (workspaceCwd) => {
    const spark = (window as unknown as { spark: any }).spark;
    const run = await spark.orchestration.createRun({
      workspaceId: "ws-e2e",
      workspaceName: "workspace",
      cwd: workspaceCwd,
      title: "Project map",
    });
    for (let index = 1; index <= 7; index += 1) {
      await spark.orchestration.addRunMessage({
        runId: run.id,
        author: "user",
        kind: "note",
        message: `Earlier question ${index}`,
      });
      await spark.orchestration.addRunMessage({
        runId: run.id,
        author: "spark",
        kind: "note",
        message: `Earlier answer ${index}`,
      });
    }
    await spark.orchestration.addRunMessage({
      runId: run.id,
      author: "user",
      kind: "note",
      message:
        "Map this project for me. Explain its architecture, main entry points, important workflows, and the highest-leverage place to start working.",
    });
    await spark.orchestration.addRunMessage({
      runId: run.id,
      author: "spark",
      kind: "note",
      message: [
        "I mapped the project into three layers.",
        "",
        "- **Desktop shell** — Electron owns windows, IPC, and persistence.",
        "- **Orchestration** — Cora turns chat outcomes into managed worker runs.",
        "- **Workbench UI** — React presents chat, terminals, files, and run state together.",
        "",
        "Start at `src/main/orchestration/run-store.ts`; it is the junction between a Cora decision and everything the user sees next.",
      ].join("\n"),
    });
    return run.id as string;
  }, cwd);
}

async function seedPersistedRewindRun(
  userDataDir: string,
  workspaceDir: string,
  runId: string,
  sessionUuid: string,
  includeMessageCheckpoint = false,
): Promise<void> {
  const runDir = join(userDataDir, "runs", runId);
  await mkdir(runDir, { recursive: true });
  await writeFile(
    join(runDir, "run.json"),
    JSON.stringify(
      {
        id: runId,
        workspaceId: "ws-e2e",
        title: "Seeded rewind",
        status: "planning",
        settingsSnapshot: { workspaceCwd: workspaceDir },
        artifactDir: runDir,
        createdAt: "2026-07-13T10:00:00.000Z",
        updatedAt: "2026-07-13T10:00:03.000Z",
        conversationEpoch: 0,
        plans: [],
        steps: [],
        workerTasks: [],
        workerAttempts: [],
        sparkCalls: [
          {
            id: "spark-active",
            runId,
            mode: "chat",
            model: "gpt-5.6-sol",
            status: "started",
            inputMessageIds: ["msg-retained"],
            conversationEpoch: 0,
            createdAt: "2026-07-13T10:00:02.000Z",
          },
        ],
        humanMessages: [
          {
            id: "msg-retained",
            runId,
            author: "user",
            kind: "note",
            intent: "turn",
            deliveryState: "acknowledged",
            backendTurnId: "spark-active",
            conversationEpoch: 0,
            message: "Retained context",
            attachments: [],
            createdAt: "2026-07-13T10:00:01.000Z",
          },
          {
            id: "msg-pending",
            runId,
            author: "user",
            kind: "note",
            intent: "steer",
            deliveryState: "queued",
            targetTurnId: "after:spark-active",
            conversationEpoch: 0,
            message: "Immediate steering to recover",
            attachments: [],
            createdAt: "2026-07-13T10:00:03.000Z",
          },
        ],
        checkpoints: [
          {
            id: "checkpoint-start",
            kind: "run-start",
            messagePointer: 0,
            sha: null,
            label: "Chat start",
            createdAt: "2026-07-13T10:00:00.500Z",
          },
          ...(includeMessageCheckpoint
            ? [{
                id: "checkpoint-message",
                kind: "user-message",
                messagePointer: 1,
                messageId: "msg-pending",
                sha: null,
                label: "Immediate steering to recover",
                createdAt: "2026-07-13T10:00:03.100Z",
              }]
            : []),
        ],
        autopilot: { status: "running", updatedAt: "2026-07-13T10:00:03.000Z" },
        chatBackend: "pi",
        chatMode: "auto",
        chatSessionUuid: sessionUuid,
        chatSessionMode: "auto",
      },
      null,
      2,
    ),
    "utf8",
  );
}

async function seedPersistedExecutionRun(
  userDataDir: string,
  workspaceDir: string,
  runId: string,
): Promise<void> {
  const runDir = join(userDataDir, "runs", runId);
  await mkdir(runDir, { recursive: true });
  await writeFile(join(runDir, "run.json"), JSON.stringify({
    id: runId,
    workspaceId: "ws-e2e",
    title: "Ordered execution",
    status: "complete",
    settingsSnapshot: { workspaceCwd: workspaceDir },
    artifactDir: runDir,
    createdAt: "2026-07-13T09:00:00.000Z",
    updatedAt: "2026-07-13T09:00:05.000Z",
    completedAt: "2026-07-13T09:00:05.000Z",
    conversationEpoch: 0,
    plans: [], steps: [], workerTasks: [], workerAttempts: [], checkpoints: [], assumptions: [],
    sparkCalls: [{
      id: "spark-ordered", runId, mode: "chat", model: "claude-opus-4-8",
      status: "completed", inputMessageIds: ["msg-user"], conversationEpoch: 0,
      createdAt: "2026-07-13T09:00:01.000Z", completedAt: "2026-07-13T09:00:05.000Z", durationMs: 4_000,
    }],
    humanMessages: [
      { id: "msg-user", runId, author: "user", kind: "note", intent: "turn", deliveryState: "acknowledged", backendTurnId: "spark-ordered", conversationEpoch: 0, message: "Map it", attachments: [], createdAt: "2026-07-13T09:00:00.500Z" },
      { id: "msg-answer", runId, author: "spark", kind: "note", intent: "answer", deliveryState: "acknowledged", backendTurnId: "spark-ordered", conversationEpoch: 0, message: "The durable final answer.", attachments: [], createdAt: "2026-07-13T09:00:04.900Z" },
    ],
    autopilot: { status: "complete", updatedAt: "2026-07-13T09:00:05.000Z" },
    chatBackend: "pi", chatMode: "auto",
  }, null, 2), "utf8");
  const event = (sequence: number, type: string, payload: Record<string, unknown>) => JSON.stringify({
    id: `evt-ordered-${sequence}`, timestamp: `2026-07-13T09:00:0${sequence}.000Z`, eventVersion: 1,
    sequence, workspaceId: "ws-e2e", runId, sparkCallId: "spark-ordered", type, payload,
  });
  await writeFile(join(runDir, "events.jsonl"), [
    event(1, "chat.assistant_block", { kind: "assistant_block", messageId: "provider-1", text: "I’ll inspect the package metadata first.", conversationEpoch: 0 }),
    event(2, "chat.tool_use", { kind: "tool_use", toolUseId: "tool-1", toolName: "Read", input: { file_path: "package.json" }, conversationEpoch: 0 }),
    event(3, "chat.tool_result", { kind: "tool_result", toolUseId: "tool-1", output: "{ name: 'fixture' }", conversationEpoch: 0 }),
    event(4, "chat.assistant_block", { kind: "assistant_block", messageId: "provider-2", text: "The entry point is clear; now I’ll inspect the runtime.", conversationEpoch: 0 }),
    event(5, "chat.tool_use", { kind: "tool_use", toolUseId: "tool-2", toolName: "Glob", input: { pattern: "src/**/*.ts" }, conversationEpoch: 0 }),
    event(6, "chat.tool_result", { kind: "tool_result", toolUseId: "tool-2", output: "src/main.ts", conversationEpoch: 0 }),
    event(7, "chat.assistant_block", { kind: "assistant_block", messageId: "provider-final", text: "The durable final answer.", conversationEpoch: 0 }),
  ].join("\n") + "\n", "utf8");
}

async function seedPersistedLookRun(
  userDataDir: string,
  workspaceDir: string,
  runId: string,
): Promise<void> {
  const runDir = join(userDataDir, "runs", runId);
  await mkdir(runDir, { recursive: true });
  const longMessage = [
    "New account is on, so retry that. While you are in there:",
    "",
    ...Array.from({ length: 12 }, (_, index) => `${index + 1}. Step ${index + 1} of the release cleanup, with enough words to wrap.`),
    "",
    "And here are the very last words of this message.",
  ].join("\n");
  const answer = "The packer hard-codes a `/`, so on Windows the archive lands in the wrong folder.\n\n```js\nconst out = path.join(dist, `${name}.zip`);\n```\n\nThe other 13 calls are fine.";
  const message = (id: string, author: string, turn: string, text: string, at: string) => ({
    id, runId, author, kind: "note", intent: author === "user" ? "turn" : "answer", deliveryState: "acknowledged",
    backendTurnId: turn, conversationEpoch: 0, message: text, attachments: [], createdAt: at,
  });
  const call = (id: string, status: string, start: string, end: string, durationMs: number, extra = {}) => ({
    id, runId, mode: "chat", model: "claude-opus-4-8", status, inputMessageIds: [], conversationEpoch: 0,
    createdAt: start, completedAt: end, durationMs, ...extra,
  });
  await writeFile(join(runDir, "run.json"), JSON.stringify({
    id: runId,
    workspaceId: "ws-e2e",
    title: "Chat look",
    status: "complete",
    settingsSnapshot: { workspaceCwd: workspaceDir },
    artifactDir: runDir,
    createdAt: "2026-07-13T09:00:00.000Z",
    updatedAt: "2026-07-13T09:05:00.000Z",
    completedAt: "2026-07-13T09:05:00.000Z",
    conversationEpoch: 0,
    plans: [], steps: [], workerTasks: [], workerAttempts: [], checkpoints: [], assumptions: [],
    sparkCalls: [
      call("spark-look-1", "completed", "2026-07-13T09:00:01.000Z", "2026-07-13T09:00:43.000Z", 42_000),
      call("spark-look-2", "failed", "2026-07-13T09:02:01.000Z", "2026-07-13T09:02:05.000Z", 4_000, { error: "Claude's usage limit ran out. It resets at 17:00." }),
      call("spark-look-3", "completed", "2026-07-13T09:04:01.000Z", "2026-07-13T09:04:20.000Z", 19_000),
    ],
    humanMessages: [
      message("msg-1", "user", "spark-look-1", "why is the nightly failing on windows?", "2026-07-13T09:00:00.500Z"),
      message("msg-2", "spark", "spark-look-1", answer, "2026-07-13T09:00:42.900Z"),
      message("msg-3", "user", "spark-look-2", "yes, open it", "2026-07-13T09:02:00.500Z"),
      message("msg-4", "user", "spark-look-3", longMessage, "2026-07-13T09:04:00.500Z"),
      message("msg-5", "spark", "spark-look-3", "Both changes are in.", "2026-07-13T09:04:19.900Z"),
    ],
    autopilot: { status: "complete", updatedAt: "2026-07-13T09:05:00.000Z" },
    chatBackend: "pi", chatMode: "auto",
  }, null, 2), "utf8");
  let sequence = 0;
  const event = (call: string, at: string, type: string, payload: Record<string, unknown>) => {
    sequence += 1;
    return JSON.stringify({
      id: `evt-look-${sequence}`, timestamp: at, eventVersion: 1,
      sequence, workspaceId: "ws-e2e", runId, sparkCallId: call, type, payload,
    });
  };
  const toolPair = (call: string, id: string, atUse: string, atResult: string, toolName: string, input: unknown, output: string) => [
    event(call, atUse, "chat.tool_use", { kind: "tool_use", toolUseId: id, toolName, input, conversationEpoch: 0 }),
    event(call, atResult, "chat.tool_result", { kind: "tool_result", toolUseId: id, output, conversationEpoch: 0 }),
  ];
  await writeFile(join(runDir, "events.jsonl"), [
    event("spark-look-1", "2026-07-13T09:00:02.000Z", "chat.assistant_block", { kind: "assistant_block", messageId: "p-1", text: "Some narration behind the fold.", conversationEpoch: 0 }),
    ...toolPair("spark-look-1", "t-1", "2026-07-13T09:00:03.000Z", "2026-07-13T09:00:04.000Z", "Read", { file_path: "scripts/pack.mjs" }, "contents"),
    ...toolPair("spark-look-1", "t-2", "2026-07-13T09:00:05.000Z", "2026-07-13T09:00:06.000Z", "Bash", { command: "npm test -- pack" }, "1 failed"),
    ...toolPair("spark-look-2", "t-3", "2026-07-13T09:02:02.000Z", "2026-07-13T09:02:03.000Z", "Read", { file_path: "scripts/upload.mjs" }, "contents"),
    event("spark-look-3", "2026-07-13T09:04:01.200Z", "chat.tool_use", { kind: "tool_use", toolUseId: "t-failed", toolName: "Bash", input: { command: "npm run upload" }, conversationEpoch: 0 }),
    event("spark-look-3", "2026-07-13T09:04:01.600Z", "chat.tool_result", { kind: "tool_result", toolUseId: "t-failed", output: "exit 1", isError: true, conversationEpoch: 0 }),
    ...toolPair("spark-look-3", "t-4", "2026-07-13T09:04:02.000Z", "2026-07-13T09:04:03.000Z", "Edit", { file_path: "scripts/upload.mjs", old_string: "a", new_string: "b" }, "ok"),
  ].join("\n") + "\n", "utf8");
}

async function seedPersistedConversationOnlyRun(
  userDataDir: string,
  workspaceDir: string,
  runId: string,
  overrides: { title?: string; chatModel?: string } = {},
): Promise<void> {
  const runDir = join(userDataDir, "runs", runId);
  await mkdir(runDir, { recursive: true });
  await writeFile(join(runDir, "run.json"), JSON.stringify({
    id: runId,
    workspaceId: "ws-e2e",
    title: overrides.title ?? "Conversation only",
    ...(overrides.chatModel ? { chatModel: overrides.chatModel } : {}),
    status: "complete",
    settingsSnapshot: { workspaceCwd: workspaceDir },
    artifactDir: runDir,
    createdAt: "2026-07-13T09:30:00.000Z",
    updatedAt: "2026-07-13T09:30:04.000Z",
    completedAt: "2026-07-13T09:30:04.000Z",
    conversationEpoch: 0,
    plans: [], steps: [], workerTasks: [], workerAttempts: [], checkpoints: [], assumptions: [],
    sparkCalls: [{
      id: "spark-conversation-only", runId, mode: "chat", model: "gpt-5.6-sol",
      status: "completed", inputMessageIds: ["msg-hello"], conversationEpoch: 0,
      createdAt: "2026-07-13T09:30:00.200Z", completedAt: "2026-07-13T09:30:03.800Z", durationMs: 3_600,
    }],
    humanMessages: [
      { id: "msg-hello", runId, author: "user", kind: "note", intent: "turn", deliveryState: "acknowledged", backendTurnId: "spark-conversation-only", conversationEpoch: 0, message: "Hello", attachments: [], createdAt: "2026-07-13T09:30:00.100Z" },
      { id: "msg-hello-answer", runId, author: "spark", kind: "note", intent: "answer", deliveryState: "acknowledged", backendTurnId: "spark-conversation-only", conversationEpoch: 0, message: "Hello! How can I help?", attachments: [], createdAt: "2026-07-13T09:30:03.700Z" },
    ],
    autopilot: { status: "complete", updatedAt: "2026-07-13T09:30:04.000Z" },
    chatBackend: "pi", chatMode: "auto",
  }, null, 2), "utf8");
  const event = (
    sequence: number,
    type: string,
    payload: Record<string, unknown>,
  ) => JSON.stringify({
    id: `evt-conversation-${sequence}`,
    timestamp: `2026-07-13T09:30:0${sequence}.000Z`,
    eventVersion: 1,
    sequence,
    workspaceId: "ws-e2e",
    runId,
    sparkCallId: "spark-conversation-only",
    type,
    payload,
  });
  await writeFile(join(runDir, "events.jsonl"), [
    event(1, "chat.system_note", { kind: "system_note", message: "Cora Pi session ready", conversationEpoch: 0 }),
    event(2, "chat.assistant_block", { kind: "assistant_block", messageId: "provider-hello", text: "Hello! How can I help?", conversationEpoch: 0 }),
  ].join("\n") + "\n", "utf8");
}

async function selectCoraTab(page: Page): Promise<void> {
  const tab = page.getByRole("tab", { name: "Cora" }).last();
  await expect(tab).toBeAttached();
  await tab.dispatchEvent("click");
  await expect(tab).toHaveClass(/spark-tab--active/);
}

async function clickAttached(locator: Locator): Promise<void> {
  await expect(locator).toBeAttached();
  await locator.dispatchEvent("click");
}

async function selectChatFromHistory(page: Page, title: string, runId: string): Promise<void> {
  await clickAttached(page.getByRole("button", { name: "Open chat history" }).last());
  await clickAttached(page.getByRole("option").filter({ hasText: title }));
  // RunIdChip.tsx:64 spells the tooltip "Copy run id: <id>", and it only puts
  // the full id in the tooltip when the chip had to truncate it — i.e. when the
  // id is longer than the chip's maxChars (12 by default). Every run id these
  // fixtures use ("run-<base36>-<base36>", or a "run-<name>" literal well past
  // 12 characters) clears that threshold; a shorter id would render the plain
  // "Copy run id" title and never match here.
  await expect(page.getByTitle(`Copy run id: ${runId}`)).toBeVisible({ timeout: 15_000 });
}

async function readRun(
  userDataDir: string,
  runId: string,
): Promise<{
  status: string;
  autopilot?: { status: string };
  sparkCalls: Array<{ id: string; status: string; error?: string }>;
}> {
  // Run folders are keyed by run id, but keep a defensive directory scan for
  // older fixtures that may prefix/sanitize their folder names.
  const direct = join(userDataDir, "runs", runId, "run.json");
  try {
    return JSON.parse(await readFile(direct, "utf8"));
  } catch {
    const entries = await readdir(join(userDataDir, "runs"));
    for (const entry of entries) {
      const parsed = JSON.parse(await readFile(join(userDataDir, "runs", entry, "run.json"), "utf8"));
      if (parsed.id === runId) return parsed;
    }
    throw new Error(`Run ${runId} not found`);
  }
}
