import { expect, test, type ElectronApplication } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { injections, stubPanes } from "./fixtures/inert-panes";

test("the shortcut list shows the agent controls and the session launcher", async () => {
  const fixture = await prepareFixture();
  const app = await launchApp(fixture.userDataDir);
  try {
    const page = await app.firstWindow();
    await expect(page.getByRole("region", { name: "Start a session" })).toBeVisible();
    await page.keyboard.press(modKey("/", { shift: true }));
    const sheet = page.getByRole("dialog");
    await expect(sheet).toBeVisible({ timeout: 10_000 });
    await expect(sheet.getByRole("heading", { name: "Agent" })).toBeVisible();
    // chordToDisplay orders modifiers ⌃ ⌥ ⇧ ⌘ on macOS and Ctrl Alt Shift
    // elsewhere, so the Alt-bearing row differs in shape per platform.
    const isMac = process.platform === "darwin";
    const modGlyph = isMac ? "⌘" : "Ctrl";
    const modAlt = isMac ? ["⌥", "⌘"] : ["Ctrl", "Alt"];
    for (const [label, keys] of [
      ["Cycle model", [modGlyph, "M"]],
      ["Cycle thinking effort", [modGlyph, "N"]],
      ["New session", [...modAlt, "N"]],
    ] as const) {
      const row = sheet.locator("li").filter({ hasText: label }).first();
      await expect(row).toBeVisible();
      const chips = (await row.locator("kbd").allTextContents()).map((chip) => chip.trim());
      expect(chips).toEqual([...keys]);
    }
  } finally {
    await app.close();
  }
});

async function launchApp(home: string): Promise<ElectronApplication> {
  return electron.launch({
    args: ["."],
    env: {
      ...process.env,
      SPARK_USER_DATA_DIR: home,
      CODARA_HOME_DIR: home,
      SPARK_HOME_DIR: home,
      SPARK_SKIP_LEGACY_MIGRATION: "1",
      SPARK_NO_SHELL_INTEGRATION: "1",
      CODARA_E2E_SEED_TERMINAL: "0",
    },
  });
}

// The seeded pane id, asserted against the injection the chord produces.
const LIVE_PANE_ID = "pane-live-agent";

// The terminal branch: a pane whose CLI agent is live gets the matching slash
// command typed at it, opening the CLI's own picker. Rather than boot a real
// CLI, this seeds the persisted tab layout with a pane already carrying a live
// agentSession, which is exactly the state the runtime detector produces.
test("over a live agent pane Ctrl+M types /model and Ctrl+N types /effort", async () => {
  test.setTimeout(120_000);
  const fixture = await prepareFixture();
  // Restoring a persisted agentSession is gated on this preference; without it
  // the layout is re-saved with the session stripped and the pane reads as a
  // plain shell.
  await writeFile(
    join(fixture.userDataDir, "spark-preferences.json"),
    JSON.stringify({ restoreAgentSessions: true }, null, 2),
    "utf8",
  );
  const app = await launchApp(fixture.userDataDir);
  try {
    const page = await app.firstWindow();
    await expect(page.getByRole("region", { name: "Start a session" })).toBeVisible();
    await stubPanes(app);

    // Seed the layout BEFORE any app script runs: written afterwards it loses
    // to the app's own persistence, which has already minted a fresh terminal.
    await page.addInitScript(
      ({ payload }) => {
        window.localStorage.setItem("spark.tabs:ws-model-chords", payload);
      },
      {
        payload: JSON.stringify({
          v: 7,
          activeId: "tab-live-agent",
          tabs: [
            {
              kind: "terminal",
              id: "tab-live-agent",
              title: "agent",
              activePaneId: LIVE_PANE_ID,
              root: {
                kind: "leaf",
                paneId: LIVE_PANE_ID,
                cwd: fixture.workspaceDir,
                // Exactly the shape the runtime detector writes when it sees a
                // CLI agent take over a pane.
                agentSession: {
                  runtime: "claude",
                  sessionId: "11111111-2222-4333-8444-555555555555",
                  cwd: fixture.workspaceDir,
                  capturedAt: new Date().toISOString(),
                  active: true,
                },
              },
            },
          ],
        }),
      },
    );
    await page.reload();
    await page.waitForLoadState("domcontentloaded");

    await expect(page.locator(`[data-terminal-pane-id="${LIVE_PANE_ID}"]`)).toBeVisible();

    // Both chords type the CLI's own slash command at it, as if the user had.
    // Claude Code takes `/effort` mid-session ("Set effort level for model
    // usage"), so the pane needs no respawn to change reasoning depth. Both
    // stash the draft first (Claude Code's own Ctrl+S) so a half-typed message
    // is not submitted with the command glued onto its end.
    const expected = [];
    for (const shift of [false, true]) {
      for (const [key, text] of [["m", "/model"], ["n", "/effort"]]) {
        await page.keyboard.press(modKey(key, { shift }));
        expected.push({ id: LIVE_PANE_ID, text, submit: true, stashDraft: true });
        await expect.poll(() => injections(app)).toEqual(expected);
      }
    }
  } finally {
    await app.close();
  }
});

function modKey(key: string, modifiers: { shift?: boolean } = {}): string {
  const mod = process.platform === "darwin" ? "Meta" : "Control";
  return `${mod}+${modifiers.shift ? "Shift+" : ""}${key}`;
}

async function prepareFixture(): Promise<{ userDataDir: string; workspaceDir: string }> {
  const root = await mkdtemp(join(tmpdir(), "codara-model-effort-shortcuts-"));
  const userDataDir = join(root, "user-data");
  const workspaceDir = join(root, "workspace");
  await Promise.all([
    mkdir(userDataDir, { recursive: true }),
    mkdir(workspaceDir, { recursive: true }),
  ]);
  await writeFile(join(workspaceDir, "README.md"), "# Model chord probe\n", "utf8");
  await writeFile(
    join(userDataDir, "spark-state.json"),
    JSON.stringify(
      {
        workspaces: [
          {
            id: "ws-model-chords",
            name: "workspace",
            cwd: workspaceDir,
            color: "#34D3C3",
            workers: [],
          },
        ],
        activeWorkspaceId: "ws-model-chords",
      },
      null,
      2,
    ),
    "utf8",
  );
  return { userDataDir, workspaceDir };
}
