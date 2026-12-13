import { test, expect, type ElectronApplication, type Locator, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdtemp, mkdir, rm, readdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stubPanes } from "./fixtures/inert-panes";

test("autopilot runs from a selected markdown plan", async () => {
  // Manual-fallback plan → pause → notes → resume → the TEST plays the worker
  // by writing final-report.json (the launch driver polls it every 750ms and
  // settles the attempt once it parses) → review + cycle completion. The whole
  // loop crosses several poll boundaries, so give it a generous budget.
  test.setTimeout(120_000);
  const { root, userDataDir, workspaceDir } = await prepareElectronWorkspace("spark-agent-e2e-");

  let app: ElectronApplication | null = null;
  try {
    app = await electron.launch({
      args: ["."],
      env: {
        ...process.env,
        // Pin every home override the app honors: a shell inside the dev app
        // exports SPARK_HOME_DIR, which outranks SPARK_USER_DATA_DIR and would
        // point this instance at the user's real ~/.codarastudio state.
        HOME: join(userDataDir, "fixture-home"),
        USERPROFILE: join(userDataDir, "fixture-home"),
        XDG_CONFIG_HOME: join(userDataDir, "fixture-home", ".config"),
        CLAUDE_CONFIG_DIR: join(userDataDir, "fixture-home", ".claude"),
        CODEX_HOME: join(userDataDir, "fixture-home", ".codex"),
        PI_CODING_AGENT_DIR: join(userDataDir, "pi-agent"),
        SPARK_USER_DATA_DIR: userDataDir,
        CODARA_HOME_DIR: userDataDir,
        SPARK_HOME_DIR: userDataDir,
        SPARK_SKIP_LEGACY_MIGRATION: "1",
        CODARA_E2E_SEED_TERMINAL: "0",
        // Throwaway user-data dir → no Pi subscription auth → the manager
        // produces no decision, and manual fallback turns that into one
        // deterministic "manual" worker task whose pane is a plain shell:
        // nothing external spawns and nothing completes until the test
        // writes the report.
        SPARK_ENABLE_MANUAL_FALLBACK: "1",
        // Worker panes must stay open until the test writes their report;
        // shell-integration injection can crash zsh startup in the Playwright
        // env ("Worker pane closed before final report", exit 1 within ~1s).
        SPARK_NO_SHELL_INTEGRATION: "1",
      },
    });
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await expect(page.getByText("workspace").first()).toBeVisible();

    const runId = await startPlanRun(page, workspaceDir);
    await page.getByRole("button", { name: "Automations menu", exact: true }).click();
    await page.getByRole("menuitem", { name: "Archived runs", exact: true }).click();
    await page.getByRole("listbox", { name: "Archived runs" }).getByRole("option").click();
    const transcript = page.getByTestId("run-transcript");
    await expect(transcript).toContainText("Read only");
    // The launcher clears final-report.json between prompt_ready and launching.
    // Wait until it can no longer erase the report we write.
    await expect
      .poll(
        async () => {
          const current = await readOnlyRun(userDataDir);
          return current.workerAttempts.some((attempt) =>
            ["launching", "running"].includes(attempt.status),
          );
        },
        { timeout: 30_000 },
      )
      .toBe(true);

    await expect(transcript).toContainText("Build the first autonomous manager loop.");
    await expect(transcript.locator("textarea")).toHaveCount(0);

    // Play the worker: write its final report (partial). The launch driver
    // polls final-report.json every 750ms and settles the attempt once it
    // parses; the manager review then runs and blocks the autopilot on the
    // partial verdict.
    const liveRun = await readOnlyRun(userDataDir);
    const liveAttempt = liveRun.workerAttempts.find((attempt) =>
      ["launching", "running"].includes(attempt.status),
    )!;
    expect(liveAttempt.finalReportPath).toBeTruthy();
    await writeFile(
      liveAttempt.finalReportPath!,
      JSON.stringify(fixtureWorkerReport("partial"), null, 2),
      "utf8",
    );

    await expectRunEvent(page, runId, "worker_report.reviewed", 30_000);
    await expectRunEvent(page, runId, "autopilot.cycle_completed", 30_000);
    // The final report is asserted from disk below. The old "ARTIFACTS" tab and
    // "FINAL REPORT" caption were removed with the run-controls redesign.

    // A manual worker has no manager to review it, so its needs_review report
    // must ESCALATE instead of wedging the run at "reviewing": the run parks on
    // a human-review question carrying accept/fail options.
    await expect
      .poll(async () => (await readOnlyRun(userDataDir)).status, { timeout: 15_000 })
      .toBe("blocked");
    const escalated = await readOnlyRun(userDataDir);
    const attempt = escalated.workerAttempts.at(-1)!;
    expect(attempt.status).toBe("succeeded");
    expect(escalated.workerTasks.some((task) => task.status === "needs_review")).toBe(true);
    expect(escalated.plans[0].sourceFile).toMatch(/PLAN\.md$/);
    expect(escalated.plans[0].rawContent).toContain("Build the first autonomous manager loop.");
    const reviewQuestion = escalated.humanMessages.find(
      (message) =>
        message.kind === "question" &&
        (message.questionOptions ?? []).some((option) => option.id === "accept_manual_report"),
    );
    expect(reviewQuestion).toBeTruthy();
    const acceptOption = reviewQuestion!.questionOptions!.find(
      (option) => option.id === "accept_manual_report",
    )!;

    // Archived transcripts have no controls. Use the same IPC as the runner
    // and check the fresh question after resumption.
    await page.evaluate((id) => window.spark.orchestration.forcePauseRun(id), runId);
    await expectRunEvent(page, runId, "run.force_paused", 15_000);
    await expect
      .poll(async () => (await readOnlyRun(userDataDir)).status, { timeout: 15_000 })
      .toBe("paused");
    await page.evaluate((runId) => window.spark.orchestration.resumeRun({ runId }), runId);
    await expectRunEvent(page, runId, "run.resumed", 15_000);
    // Resume re-drives the review stage, which cannot act on a manual report
    // and RE-escalates: a fresh human-review question replaces the one whose
    // ownership died with the force pause (answers to the old one are
    // rejected off the blocked state by design).
    await expect
      .poll(
        async () => {
          const current = await readOnlyRun(userDataDir);
          const latest = [...current.humanMessages]
            .reverse()
            .find(
              (message) =>
                message.kind === "question" &&
                (message.questionOptions ?? []).some((option) => option.id === "accept_manual_report"),
            );
          return current.status === "blocked" && latest && latest.id !== reviewQuestion!.id
            ? "reescalated"
            : current.status;
        },
        { timeout: 20_000 },
      )
      .toBe("reescalated");

    // A note filed against the RE-blocked run is recorded and nothing else: an
    // open question owns the run until it is answered, so shouldResumeForUserMessage
    // (user-message-resume.ts) declines to resume it. The same note sent while
    // the run was still PAUSED would resume the run itself — sending into a
    // paused run IS resuming it now — which is why it is filed here rather than
    // before resuming the run.
    await page.evaluate(async (id) => {
      const spark = (window as unknown as { spark: any }).spark;
      await spark.orchestration.addRunMessage({
        runId: id,
        author: "user",
        kind: "note",
        message: "Pause before accepting the report.",
      });
    }, runId);
    // Assert the note from the run file, not from a "human.note" event: the
    // plan text was itself filed as a note when the run started, so that event
    // type is already in the log and waiting on it proves nothing. The note is
    // recorded and the run is still blocked — that is the whole claim.
    await expect
      .poll(
        async () => {
          const current = await readOnlyRun(userDataDir);
          const noted = current.humanMessages.some(
            (message) => message.message === "Pause before accepting the report.",
          );
          return `${current.status}:${noted}`;
        },
        { timeout: 15_000 },
      )
      .toBe("blocked:true");
    const reescalated = await readOnlyRun(userDataDir);
    const freshQuestion = [...reescalated.humanMessages]
      .reverse()
      .find(
        (message) =>
          message.kind === "question" &&
          (message.questionOptions ?? []).some((option) => option.id === "accept_manual_report"),
      )!;

    // Answering "accept" applies the verdict locally (no manager exists to
    // consume it): the task lands accepted and the settled run completes.
    await page.evaluate(
      async ({ id, questionMessageId, answer }) => {
        const spark = (window as unknown as { spark: any }).spark;
        await spark.orchestration.answerRunQuestion({ runId: id, questionMessageId, message: answer });
      },
      { id: runId, questionMessageId: freshQuestion.id, answer: acceptOption.answer ?? "Accept the manual worker's report." },
    );
    await expectRunEvent(page, runId, "manual_review.applied", 15_000);
    await expect
      .poll(
        async () => {
          const current = await readOnlyRun(userDataDir);
          return `${current.status}:${current.workerTasks.map((task) => task.status).join(",")}`;
        },
        { timeout: 15_000 },
      )
      .toBe("complete:accepted");

    expect(attempt.stdoutLogPath && existsSync(attempt.stdoutLogPath)).toBeTruthy();
    expect(attempt.stderrLogPath && existsSync(attempt.stderrLogPath)).toBeTruthy();
    expect(attempt.rawLogPath && existsSync(attempt.rawLogPath)).toBeTruthy();
    const finalReportPath = attempt.finalReportPath;
    expect(finalReportPath && existsSync(finalReportPath)).toBeTruthy();
    if (!finalReportPath) throw new Error("Missing final report path");

    const report = JSON.parse(await readFile(finalReportPath, "utf8")) as { status: string };
    expect(report.status).toBe("partial");
  } finally {
    await app?.close();
    await rm(root, { recursive: true });
  }
});

test("a native chat opens in its own tab beside a shell on compact screens", async () => {
  const { root, userDataDir } = await prepareElectronWorkspace("spark-agent-layout-e2e-");

  let app: ElectronApplication | null = null;
  try {
    app = await electron.launch({
      args: ["."],
      env: {
        ...process.env,
        // Pin every home override the app honors: a shell inside the dev app
        // exports SPARK_HOME_DIR, which outranks SPARK_USER_DATA_DIR and would
        // point this instance at the user's real ~/.codarastudio state.
        HOME: join(userDataDir, "fixture-home"),
        USERPROFILE: join(userDataDir, "fixture-home"),
        XDG_CONFIG_HOME: join(userDataDir, "fixture-home", ".config"),
        CLAUDE_CONFIG_DIR: join(userDataDir, "fixture-home", ".claude"),
        CODEX_HOME: join(userDataDir, "fixture-home", ".codex"),
        PI_CODING_AGENT_DIR: join(userDataDir, "pi-agent"),
        SPARK_USER_DATA_DIR: userDataDir,
        CODARA_HOME_DIR: userDataDir,
        SPARK_HOME_DIR: userDataDir,
        SPARK_SKIP_LEGACY_MIGRATION: "1",
        CODARA_E2E_SEED_TERMINAL: "0",
      },
    });
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 900, height: 747 });
    await page.waitForLoadState("domcontentloaded");
    await stubPanes(app);
    const launcher = page.getByRole("region", { name: "Start a session" });
    await launcher.getByRole("button", { name: "Open shell" }).click();
    await expect(page.getByRole("tab", { name: /terminals/ })).toBeVisible();
    await page.getByRole("button", { name: "New session", exact: true }).click();
    await launcher.getByRole("button", { name: "Codex", exact: true }).click();
    await expect(page.getByRole("textbox", { name: "Message Codex" })).toBeVisible();
    await expect(page.locator('[role="tab"][data-tab-id]')).toHaveCount(2);
    // The rail header button's accessible name is "Explorer <workspace name>";
    // a bare /Explorer/ regex also matches the Refresh/Reveal icon buttons.
    // At this 900px compact viewport the right rail starts collapsed and is
    // available as an overlay through the window-chrome toggle.
    const rightSidebarToggle = page.getByRole("button", { name: "Toggle right sidebar", exact: true });
    await expect(rightSidebarToggle).toBeAttached();
    await rightSidebarToggle.dispatchEvent("click");
    await expect(page.getByRole("button", { name: "Explorer workspace" })).toBeVisible();
  } finally {
    await app?.close();
    await rm(root, { recursive: true });
  }
});

test("settings dialog saves default terminal, OpenRouter, commit, and inline settings", async () => {
  const { root, userDataDir } = await prepareElectronWorkspace("spark-agent-settings-e2e-");
  const piAuthDir = join(userDataDir, "pi-agent");
  await mkdir(piAuthDir, { recursive: true });
  await writeFile(
    join(piAuthDir, "auth.json"),
    JSON.stringify({
      anthropic: {
        type: "oauth",
        access: "synthetic-anthropic-access-never-cross-ipc",
        refresh: "synthetic-anthropic-refresh-never-cross-ipc",
        expires: Date.now() + 60 * 60 * 1000,
      },
      "openai-codex": {
        type: "oauth",
        access: "synthetic-openai-access-never-cross-ipc",
        refresh: "synthetic-openai-refresh-never-cross-ipc",
        expires: Date.now() + 60 * 60 * 1000,
      },
    }),
    { encoding: "utf8", mode: 0o600 },
  );
  await writeFile(
    join(userDataDir, "spark-preferences.json"),
    JSON.stringify({ inlineAutocompleteModelId: "google/gemini-3.1-flash-lite" }, null, 2),
    "utf8",
  );

  let app: ElectronApplication | null = null;
  try {
    const { ELECTRON_RENDERER_URL: _electronRendererUrl, ...electronEnv } = process.env;
    app = await electron.launch({
      args: ["."],
      cwd: process.cwd(),
      env: {
        ...electronEnv,
        // Pin every home override the app honors: a shell inside the dev app
        // exports SPARK_HOME_DIR, which outranks SPARK_USER_DATA_DIR and would
        // point this instance at the user's real ~/.codarastudio state.
        HOME: join(userDataDir, "fixture-home"),
        USERPROFILE: join(userDataDir, "fixture-home"),
        XDG_CONFIG_HOME: join(userDataDir, "fixture-home", ".config"),
        CLAUDE_CONFIG_DIR: join(userDataDir, "fixture-home", ".claude"),
        CODEX_HOME: join(userDataDir, "fixture-home", ".codex"),
        PI_CODING_AGENT_DIR: join(userDataDir, "pi-agent"),
        SPARK_USER_DATA_DIR: userDataDir,
        CODARA_HOME_DIR: userDataDir,
        SPARK_HOME_DIR: userDataDir,
        SPARK_SKIP_LEGACY_MIGRATION: "1",
        CODARA_E2E_SEED_TERMINAL: "0",
        // The test saves an OpenRouter key. Keep the OS keychain out of it:
        // the key stays in plain text, as on a system without encryption.
        CODARA_DISABLE_KEYCHAIN: "1",
      },
    });
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");

    const settingsButton = page.getByRole("button", { name: "Settings" });
    await expect(settingsButton).toBeAttached();
    const settingsOpenLatencyMs = await settingsButton.evaluate((button) => new Promise<number>((resolve) => {
      const startedAt = performance.now();
      const existing = document.querySelector("[data-settings-surface]");
      if (existing) {
        resolve(0);
        return;
      }
      const observer = new MutationObserver(() => {
        if (!document.querySelector("[data-settings-surface]")) return;
        observer.disconnect();
        resolve(performance.now() - startedAt);
      });
      observer.observe(document.body, { childList: true, subtree: true });
      button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    }));
    expect(settingsOpenLatencyMs).toBeLessThan(250);
    await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
    const settingsGlass = await page.evaluate(() => {
      const surface = document.querySelector<HTMLElement>("[data-settings-surface]");
      const scrim = document.querySelector<HTMLElement>(".settings-dialog-scrim");
      if (!surface || !scrim) return null;
      return {
        surfaceBackdrop: getComputedStyle(surface).backdropFilter,
        scrimBackdrop: getComputedStyle(scrim).backdropFilter,
      };
    });
    expect(settingsGlass).not.toBeNull();
    expect(settingsGlass!.surfaceBackdrop).not.toContain("url(");
    expect(settingsGlass!.scrimBackdrop).toBe("none");

    await clickAttached(settingsNav(page).getByRole("button", { name: "Accounts", exact: true }));
    await expect(page.locator('[data-settings-tab="agents"][aria-busy="false"]')).toBeVisible();
    // The synthetic auth.json above is a legacy single login. The accounts
    // migration archives it and never folds it into a row (bfc17dd3: the list
    // changes only through the user), so every provider starts at its empty
    // state and no plan label is shown for the old login.
    await expect(page.getByText("No Anthropic account yet.")).toBeVisible();
    await expect(page.getByText("No OpenAI account yet.")).toBeVisible();
    await expect(page.getByText("ChatGPT Plus / Pro", { exact: true })).toHaveCount(0);
    await expect(page.getByText("Claude Pro / Max", { exact: true })).toHaveCount(0);
    await expect(page.getByText(/Pi and Antigravity use their own sign-ins/)).toHaveCount(0);
    await clickAttached(page.getByRole("button", { name: "How switching works" }));
    await expect(page.getByText(/Pi and Antigravity use their own sign-ins/)).toBeVisible();
    await expect(page.getByText(/Running Claude Code sessions switch on their next request/)).toBeVisible();
    await expect(page.getByText(/New Codex sessions use the new account/)).toBeVisible();
    // The fake OAuth strings deliberately cannot pass the current provider
    // probe. The empty states above prove the legacy login is not adopted, without
    // pretending these synthetic credentials are a live Cora connection.
    const serializedSubscriptionStatus = await page.evaluate(async () => {
      const spark = (window as unknown as { spark: any }).spark;
      return JSON.stringify(await spark.piSubscriptions.status());
    });
    expect(serializedSubscriptionStatus).not.toContain("synthetic-anthropic-access");
    expect(serializedSubscriptionStatus).not.toContain("synthetic-anthropic-refresh");
    expect(serializedSubscriptionStatus).not.toContain("synthetic-openai-access");
    expect(serializedSubscriptionStatus).not.toContain("synthetic-openai-refresh");

    await clickAttached(settingsNav(page).getByRole("button", { name: "Sessions", exact: true }));
    const restoreSessions = page.getByRole("switch", {
      name: "Resume running agent sessions when Codara reopens",
    });
    await expect(restoreSessions).toHaveAttribute("aria-checked", "false");
    await clickAttached(restoreSessions);
    await expect(restoreSessions).toHaveAttribute("aria-checked", "true");

    await clickAttached(page.getByRole("button", { name: "Editor" }));
    await expect(page.getByRole("textbox", { name: "Inline AI model" })).toHaveCount(0);
    // The custom wait slider sits in the section's Advanced fold.
    await clickAttached(page.locator('[data-setting-anchor="Inline AI advanced"]'));
    const inlineWaitInput = page.getByLabel("Inline AI wait time");
    await expect(inlineWaitInput).toHaveValue("0");
    await clickAttached(page.getByRole("button", { name: /After pause/ }));
    await expect(inlineWaitInput).toHaveValue("1500");

    await clickAttached(settingsNav(page).getByRole("button", { name: "Terminal", exact: true }));
    await clickAttached(page.getByRole("button", { name: "Default shell", exact: true }));
    const shellOption = page.getByRole("option").first();
    await expect(shellOption).toBeVisible();
    await clickAttached(shellOption);

    await clickAttached(page.getByRole("button", { name: "API and model" }));
    await page.getByLabel("OPENROUTER API KEY").fill("test-openrouter-key");
    await page.getByLabel("Inline edit and commit model").fill("test/settings-model");
    await clickAttached(page.getByLabel("Commit message model"));
    // A big-tier roster model under its vendor group header: proves the picker
    // offers the full Cora worker roster with the Cora-style grouped layout.
    await clickAttached(page.getByRole("option", { name: "Claude Fable 5" }));
    await clickButton(page, "Save");
    await expect(page.getByRole("dialog", { name: "Settings" })).toBeHidden();

    const settings = JSON.parse(await readFile(join(userDataDir, "spark-settings.json"), "utf8")) as {
      defaultShellId?: string;
      openRouterApiKey?: string;
      openRouterModel?: string;
      commitMessageModel?: string;
    };
    expect(settings.defaultShellId).toBeTruthy();
    expect(settings.openRouterApiKey).toBe("test-openrouter-key");
    expect(settings.openRouterModel).toBe("test/settings-model");
    expect(settings.commitMessageModel).toBe("claude-fable-5");

    await expect
      .poll(async () => {
        const preferences = JSON.parse(
          await readFile(join(userDataDir, "spark-preferences.json"), "utf8"),
        ) as {
          inlineAutocompleteDelayMs?: number;
          inlineAutocompleteModelId?: string;
          restoreAgentSessions?: boolean;
        };
        return `${preferences.inlineAutocompleteModelId}:${preferences.inlineAutocompleteDelayMs}:${preferences.restoreAgentSessions}`;
      })
      .toBe("google/gemini-3.5-flash:1500:true");

    // The Capability Center opens at Settings' exact size; its MCP table
    // adapts to the pane instead. Its shell must also paint without the SVG
    // lens/full-screen blur combination that made opening and typing visibly
    // trail the pointer.
    const tools = page.getByRole("region", { name: "Start a session" })
      .getByRole("button", { name: "Tools, skills and memory" });
    await expect(tools).toBeVisible();
    const capabilityOpenLatencyMs = await tools.evaluate((button) => new Promise<number>((resolve) => {
      const startedAt = performance.now();
      const observer = new MutationObserver(() => {
        if (!document.querySelector("[data-agent-capabilities-surface]")) return;
        observer.disconnect();
        resolve(performance.now() - startedAt);
      });
      observer.observe(document.body, { childList: true, subtree: true });
      button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    }));
    expect(capabilityOpenLatencyMs).toBeLessThan(250);
    await expect(page.getByRole("dialog", { name: "Capability Center" })).toBeVisible();
    // The pinned codara-studio row arrives with the builtin status IPC, so the
    // content-visibility gate below needs a row on screen first.
    await expect(page.locator(".agent-capability-row").first()).toBeVisible();
    const capabilityGlass = await page.evaluate(() => {
      const surface = document.querySelector<HTMLElement>("[data-agent-capabilities-surface]");
      const scrim = document.querySelector<HTMLElement>(".agent-capabilities-scrim");
      if (!surface || !scrim) return null;
      return {
        surfaceBackdrop: getComputedStyle(surface).backdropFilter,
        scrimBackdrop: getComputedStyle(scrim).backdropFilter,
        scrollContain: getComputedStyle(document.querySelector<HTMLElement>(".agent-capabilities-scroll")!).contain,
        rowVisibility: getComputedStyle(document.querySelector<HTMLElement>(".agent-capability-row")!).contentVisibility,
        width: surface.getBoundingClientRect().width,
        height: surface.getBoundingClientRect().height,
        borderRadius: getComputedStyle(surface).borderRadius,
        expectedWidth: Math.min(1000, window.innerWidth - 48),
        // The surface is sized to the overlay (the workbench row), 20px
        // clear of the title bar and the status bar, not to the window.
        expectedHeight: Math.min(800, surface.parentElement!.getBoundingClientRect().height - 40),
      };
    });
    expect(capabilityGlass).not.toBeNull();
    // Peer of the Settings panel: one composited blur layer, never the SVG
    // refraction lens that made a viewport-sized surface re-rasterize.
    expect(capabilityGlass!.surfaceBackdrop).not.toContain("url(");
    expect(capabilityGlass!.scrimBackdrop).toBe("none");
    expect(capabilityGlass!.scrollContain).toMatch(/content|paint/);
    expect(capabilityGlass!.rowVisibility).toBe("auto");
    expect(capabilityGlass!.width).toBe(capabilityGlass!.expectedWidth);
    expect(capabilityGlass!.height).toBe(capabilityGlass!.expectedHeight);
    // --radius-dialog, the same corners as the Settings panel.
    expect(capabilityGlass!.borderRadius).toBe("20px");
    if (process.env.SPARK_CAPABILITY_SCREENSHOT) {
      await page.screenshot({ path: process.env.SPARK_CAPABILITY_SCREENSHOT });
    }
    // The tabs sit beside one content pane. MCP is the tab that opens first,
    // so the title bar names it; the nav button of the same name is a tab,
    // not a heading.
    await expect(page.getByRole("heading", { name: "MCP servers" })).toBeVisible();
    const capabilitySearch = page.getByPlaceholder("Filter servers");
    await capabilitySearch.fill("playwright");
    await expect(capabilitySearch).toHaveValue("playwright");
    await page.getByRole("button", { name: "Close", exact: true }).click();
  } finally {
    await app?.close();
    await rm(root, { recursive: true });
  }
});

test("deleting an archived chat from Sessions requires confirmation and removes its run", async () => {
  const { root, userDataDir, workspaceDir } = await prepareElectronWorkspace("spark-agent-delete-run-e2e-");
  await writeFile(join(userDataDir, "spark-preferences.json"), JSON.stringify({
    sessionSearch: { enabled: true, introSeen: true },
  }));

  let app: ElectronApplication | null = null;
  try {
    app = await electron.launch({
      args: ["."],
      env: {
        ...process.env,
        // Pin every home override the app honors: a shell inside the dev app
        // exports SPARK_HOME_DIR, which outranks SPARK_USER_DATA_DIR and would
        // point this instance at the user's real ~/.codarastudio state.
        HOME: join(userDataDir, "fixture-home"),
        USERPROFILE: join(userDataDir, "fixture-home"),
        XDG_CONFIG_HOME: join(userDataDir, "fixture-home", ".config"),
        CLAUDE_CONFIG_DIR: join(userDataDir, "fixture-home", ".claude"),
        CODEX_HOME: join(userDataDir, "fixture-home", ".codex"),
        PI_CODING_AGENT_DIR: join(userDataDir, "pi-agent"),
        SPARK_USER_DATA_DIR: userDataDir,
        CODARA_HOME_DIR: userDataDir,
        SPARK_HOME_DIR: userDataDir,
        SPARK_SKIP_LEGACY_MIGRATION: "1",
        CODARA_E2E_SEED_TERMINAL: "0",
      },
    });
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");

    await expect(page.getByRole("region", { name: "Start a session" })).toBeVisible();
    const runId = await seedChatRun(page, workspaceDir);
    await page.keyboard.press(process.platform === "darwin" ? "Meta+k" : "Control+k");
    const picker = page.getByTestId("session-picker");
    await picker.getByRole("tablist", { name: "Sessions from" }).getByRole("tab", { name: "All" }).click();
    await picker.getByRole("group", { name: "Agent" }).getByRole("button", { name: "Runs" }).click();
    await picker.getByTestId("session-picker-refresh").click();
    const row = picker.locator(`[data-session-row="cora:${runId}"]`);
    await expect(row).toBeVisible({ timeout: 15_000 });
    await row.click();
    await picker.getByRole("button", { name: "More actions" }).click();
    await page.getByRole("menuitem", { name: "Delete…" }).click();
    const confirm = picker.getByTestId("session-picker-confirm-delete");
    await expect(confirm).toContainText("Deletes this chat and its saved output");
    const runsDir = join(userDataDir, "runs");
    expect(await readdir(runsDir)).toContain(runId);
    await confirm.getByRole("button", { name: "Delete" }).click();
    await expect(picker.getByRole("status")).toContainText("Run deleted");
    await expect(row).toHaveCount(0);
    await expect.poll(() => readdir(runsDir), { timeout: 10_000 }).not.toContain(runId);
  } finally {
    await app?.close();
    await rm(root, { recursive: true });
  }
});

test("run uses the latest selected plan text instead of reusing old worker tasks", async () => {
  const { root, userDataDir, workspaceDir } = await prepareElectronWorkspace("spark-agent-plan-refresh-e2e-");

  let app: ElectronApplication | null = null;
  try {
    app = await electron.launch({
      args: ["."],
      env: {
        ...process.env,
        // Pin every home override the app honors: a shell inside the dev app
        // exports SPARK_HOME_DIR, which outranks SPARK_USER_DATA_DIR and would
        // point this instance at the user's real ~/.codarastudio state.
        HOME: join(userDataDir, "fixture-home"),
        USERPROFILE: join(userDataDir, "fixture-home"),
        XDG_CONFIG_HOME: join(userDataDir, "fixture-home", ".config"),
        CLAUDE_CONFIG_DIR: join(userDataDir, "fixture-home", ".claude"),
        CODEX_HOME: join(userDataDir, "fixture-home", ".codex"),
        PI_CODING_AGENT_DIR: join(userDataDir, "pi-agent"),
        SPARK_USER_DATA_DIR: userDataDir,
        CODARA_HOME_DIR: userDataDir,
        SPARK_HOME_DIR: userDataDir,
        SPARK_SKIP_LEGACY_MIGRATION: "1",
        CODARA_E2E_SEED_TERMINAL: "0",
        SPARK_ENABLE_MANUAL_FALLBACK: "1",
        SPARK_NO_SHELL_INTEGRATION: "1",
      },
    });
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");

    const firstId = await startPlanRun(page, workspaceDir);
    await expectWorkerPlan(page, firstId, "Build the first autonomous manager loop.");

    await writeFile(join(workspaceDir, "PLAN.md"), "# Plan\n\nBuild a one file HTML calculator.\n", "utf8");
    const secondId = await startPlanRun(page, workspaceDir);
    expect(secondId).not.toBe(firstId);
    await expectWorkerPlan(page, secondId, "Build a one file HTML calculator.");
  } finally {
    await app?.close();
    await rm(root, { recursive: true });
  }
});

async function prepareElectronWorkspace(prefix: string): Promise<{ root: string; userDataDir: string; workspaceDir: string }> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const userDataDir = join(root, "user-data");
  const workspaceDir = join(root, "workspace");
  await mkdir(join(userDataDir, "fixture-home"), { recursive: true });
  await mkdir(workspaceDir, { recursive: true });
  await writeFile(join(workspaceDir, "README.md"), "# E2E workspace\n", "utf8");
  await writeFile(join(workspaceDir, "PLAN.md"), "# Plan\n\nBuild the first autonomous manager loop.\n", "utf8");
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

async function clickButton(page: Page, name: string): Promise<void> {
  const button = page.getByRole("button", { name, exact: true });
  await expect(button).toBeEnabled();
  await button.dispatchEvent("click");
}

function settingsNav(page: Page): Locator {
  return page.getByRole("dialog", { name: "Settings" }).locator("nav");
}

async function clickAttached(locator: Locator): Promise<void> {
  await expect(locator).toBeAttached();
  await locator.dispatchEvent("click");
}

// Exercise the compatibility API directly. Archived plans now open read-only.
async function startPlanRun(page: Page, workspaceDir: string): Promise<string> {
  return page.evaluate(async (cwd) => {
    const spark = (window as unknown as { spark: any }).spark;
    const planPath = `${cwd}/PLAN.md`;
    const file = await spark.fs.readText(planPath);
    const run = await spark.orchestration.startAutopilot({
      workspaceId: "ws-e2e",
      workspaceName: "workspace",
      cwd,
      planPath,
      planTitle: "PLAN.md",
      planText: file.content,
      // No chatBackend override: the run takes Cora's default (Pi). With no
      // subscription auth in the throwaway user-data dir the manager yields
      // no decision, which is what SPARK_ENABLE_MANUAL_FALLBACK turns into the
      // deterministic manual worker task these fixtures drive.
    });
    return run.id as string;
  }, workspaceDir);
}

// Orchestration events no longer render inline in the run view; they live in
// the Session inspector overlay (Events log tab), backed by
// orchestration.listEvents. Poll that same source so we assert the manager
// actually emitted an event without depending on the overlay being open.
async function expectRunEvent(
  page: Page,
  runId: string,
  type: string,
  timeout = 5_000,
): Promise<void> {
  await expect
    .poll(
      async () =>
        page.evaluate(
          async ({ id, eventType }) => {
            const spark = (window as unknown as { spark: any }).spark;
            const events = (await spark.orchestration.listEvents(id)) as Array<{ type: string }>;
            return events.some((event) => event.type === eventType);
          },
          { id: runId, eventType: type },
        ),
      { timeout },
    )
    .toBe(true);
}

// The report the test writes when it plays a worker. "complete" reviews to an
// accepted task; "partial" reviews to needs_review + a blocked autopilot.
function fixtureWorkerReport(status: "complete" | "partial"): Record<string, unknown> {
  return {
    status,
    summary: `E2E stand-in worker report (${status}).`,
    files_changed: [],
    commands_run: [{ command: "true", exit_code: 0, summary: "E2E fixture; no real work performed." }],
    tests: [],
    proof: ["The e2e test wrote this report in place of a live agent."],
    risks: [],
    followups: status === "partial" ? ["Continue the plan."] : [],
  };
}

async function seedChatRun(page: Page, cwd: string): Promise<string> {
  return page.evaluate(async (workspaceCwd) => {
    const run = await window.spark.orchestration.createRun({
      workspaceId: "ws-e2e",
      workspaceName: "workspace",
      cwd: workspaceCwd,
      title: "Delete me",
    });
    await window.spark.orchestration.addRunMessage({
      runId: run.id,
      author: "spark",
      kind: "note",
      message: "Archive this result.",
    });
    return run.id;
  }, cwd);
}

async function readOnlyRun(userDataDir: string): Promise<{
  status: string;
  autopilot?: { status: string };
  plans: Array<{ sourceFile?: string; rawContent?: string }>;
  humanMessages: Array<{
    id: string;
    kind?: string;
    message: string;
    questionOptions?: Array<{ id?: string; answer?: string }>;
  }>;
  sparkCalls: Array<{ status: string; mode?: string }>;
  steps: unknown[];
  workerTasks: Array<{ status: string; runtimePreference: string }>;
  workerAttempts: Array<{
    status: string;
    promptPath?: string;
    stdoutLogPath?: string;
    stderrLogPath?: string;
    rawLogPath?: string;
    finalReportPath?: string;
  }>;
}> {
  const runsDir = join(userDataDir, "runs");
  const entries = await readdir(runsDir);
  expect(entries).toHaveLength(1);
  const raw = await readFile(join(runsDir, entries[0], "run.json"), "utf8");
  return JSON.parse(raw);
}

async function expectWorkerPlan(page: Page, runId: string, text: string): Promise<void> {
  const readRun = () => page.evaluate((id) => window.spark.orchestration.getRun(id), runId);
  await expect.poll(async () => (await readRun())?.workerAttempts[0]?.promptPath, { timeout: 10_000 }).toBeTruthy();
  const run = await readRun();
  expect(run?.plans[0].rawContent).toContain(text);
  expect(run?.workerTasks[0].description).toContain(text);
  const promptPath = run?.workerAttempts[0].promptPath;
  if (!promptPath) throw new Error("Missing prompt path");
  const prompt = await readFile(promptPath, "utf8");
  expect(prompt).toContain("## TASK");
  expect(prompt).toContain(text);
}
