import { test, expect, type ElectronApplication, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Only the chat on screen stays mounted per workspace (ChatStack), so a chat
// left for another chat tab is built again when the person comes back. It
// must come back where they left it: the same message at the same height,
// and its whiteboard at the same zoom and pan.

const WORKSPACE_ID = "ws-chat-place";

test("a chat tab keeps its scroll and whiteboard view across a switch to another chat tab", async () => {
  test.setTimeout(150_000);
  const fixture = await prepareFixture();
  let app: ElectronApplication | null = null;
  try {
    app = await electron.launch({
      args: [".", "--force-device-scale-factor=2"],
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
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForLoadState("domcontentloaded");

    const { longRun, shortRun } = await seedRuns(page, fixture.workspaceDir);
    const longTab = page.locator(`[data-tab-id="${longRun}"]`);
    const shortTab = page.locator(`[data-tab-id="${shortRun}"]`);
    await expect(longTab).toBeAttached({ timeout: 15_000 });
    await expect(shortTab).toBeAttached({ timeout: 15_000 });

    // ---- Conversation scroll
    await longTab.dispatchEvent("click");
    await expect(visibleMessage(page, "Answer 25.")).toBeVisible({ timeout: 20_000 });
    await expect.poll(() => distanceToEnd(page), { timeout: 10_000 }).toBeLessThanOrEqual(4);

    const scroller = page.locator('[data-testid="cora-conversation"]:visible [data-virtuoso-scroller]');
    const box = await scroller.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
    for (let step = 0; step < 6; step += 1) await page.mouse.wheel(0, -500);
    const before = await settledPlace(page);
    expect(before.fromBottom).toBeGreaterThan(1500);
    await shot(page, "chat-scrolled-up-before-switch");

    await shortTab.dispatchEvent("click");
    await expect(visibleMessage(page, "Short answer.")).toBeVisible({ timeout: 15_000 });
    await longTab.dispatchEvent("click");
    await expect(page.locator('[data-testid="cora-conversation"]:visible [data-message-author]').first()).toBeVisible({ timeout: 15_000 });
    const after = await settledPlace(page);
    await shot(page, "chat-after-switch-back");
    // Soft, so one run reports both the scroll and the whiteboard.
    expect.soft(after.message).toBe(before.message);
    expect.soft(Math.abs(after.offset - before.offset)).toBeLessThanOrEqual(4);
    expect.soft(after.fromBottom).toBeGreaterThan(1500);

    // A reader who was at the bottom still lands on what arrived meanwhile.
    // Absent when the chat came back at its end (the loss this test catches).
    const jump = page.getByRole("button", { name: "Jump to latest" });
    if (await jump.isVisible()) await jump.click();
    await expect.poll(() => distanceToEnd(page), { timeout: 10_000 }).toBeLessThanOrEqual(4);
    await shortTab.dispatchEvent("click");
    await expect(visibleMessage(page, "Short answer.")).toBeVisible({ timeout: 15_000 });
    await page.evaluate(async (runId) => {
      const spark = (window as unknown as { spark: any }).spark;
      await spark.orchestration.addRunMessage({ runId, author: "spark", kind: "note", message: "Answer 26. Written while the chat was away." });
    }, longRun);
    await longTab.dispatchEvent("click");
    await expect(visibleMessage(page, "Answer 26.")).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => distanceToEnd(page), { timeout: 10_000 }).toBeLessThanOrEqual(4);

    // ---- Whiteboard zoom and pan
    await page.getByRole("tab", { name: "Whiteboard", exact: true }).first().click();
    const surface = page.locator('[data-testid="cora-whiteboard-surface"]:visible');
    await expect(surface.getByText("User request", { exact: true })).toBeVisible({ timeout: 15_000 });
    const viewport = surface.locator(".react-flow__viewport");
    const fitted = await settledTransform(page, viewport);
    const flow = await surface.locator(".react-flow__pane").boundingBox();
    expect(flow).not.toBeNull();
    await page.mouse.move(flow!.x + 60, flow!.y + flow!.height - 60);
    await page.mouse.wheel(0, 300);
    await page.mouse.move(flow!.x + 40, flow!.y + 40);
    await page.mouse.down();
    await page.mouse.move(flow!.x + 240, flow!.y + 160, { steps: 10 });
    await page.mouse.up();
    const moved = await settledTransform(page, viewport);
    expect(moved).not.toEqual(fitted);
    await shot(page, "whiteboard-moved-before-switch");

    await shortTab.dispatchEvent("click");
    await expect(page.locator('[data-testid="cora-whiteboard-surface"]:visible').getByText("User request", { exact: true })).toHaveCount(0);
    await longTab.dispatchEvent("click");
    await expect(surface.getByText("User request", { exact: true })).toBeVisible({ timeout: 15_000 });
    const back = await settledTransform(page, viewport);
    await shot(page, "whiteboard-after-switch-back");
    expect.soft(Math.abs(back.x - moved.x)).toBeLessThanOrEqual(1);
    expect.soft(Math.abs(back.y - moved.y)).toBeLessThanOrEqual(1);
    expect.soft(Math.abs(back.zoom - moved.zoom)).toBeLessThanOrEqual(0.001);
  } finally {
    await app?.close();
  }
});

function visibleMessage(page: Page, text: string) {
  return page
    .locator('[data-testid="cora-conversation"]:visible [data-message-author]')
    .filter({ hasText: text })
    .first();
}

interface Place {
  message: string;
  offset: number;
  fromBottom: number;
}

// The first message whose box reaches into the visible conversation, how far
// its top sits from the scroller's top edge, and the distance to the end.
async function conversationPlace(page: Page): Promise<Place | null> {
  return page.evaluate(() => {
    const root = Array.from(document.querySelectorAll<HTMLElement>('[data-testid="cora-conversation"]')).find(
      (element) => getComputedStyle(element).visibility !== "hidden" && element.getBoundingClientRect().width > 0,
    );
    const scroller = root?.querySelector<HTMLElement>("[data-virtuoso-scroller]");
    if (!scroller) return null;
    const top = scroller.getBoundingClientRect().top;
    for (const message of Array.from(scroller.querySelectorAll<HTMLElement>("[data-message-author]"))) {
      const rect = message.getBoundingClientRect();
      if (rect.bottom <= top + 1) continue;
      const label = /^(Question|Answer) \d+/.exec(message.textContent?.trim() ?? "")?.[0] ?? "";
      return {
        message: label,
        offset: Math.round(rect.top - top),
        fromBottom: Math.max(0, Math.round(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop)),
      };
    }
    return null;
  });
}

// At 2x a scroller parked at its end can sit a pixel or two short of it.
async function distanceToEnd(page: Page): Promise<number> {
  return (await conversationPlace(page))?.fromBottom ?? Number.POSITIVE_INFINITY;
}

// The same place read on two polls 300 ms apart.
async function settledPlace(page: Page): Promise<Place> {
  let last: Place | null = null;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    await page.waitForTimeout(300);
    const now = await conversationPlace(page);
    if (now && last && JSON.stringify(now) === JSON.stringify(last)) return now;
    last = now;
  }
  throw new Error(`the conversation never settled: ${JSON.stringify(last)}`);
}

interface Transform {
  x: number;
  y: number;
  zoom: number;
}

async function settledTransform(page: Page, viewport: ReturnType<Page["locator"]>): Promise<Transform> {
  let last = "";
  for (let attempt = 0; attempt < 40; attempt += 1) {
    await page.waitForTimeout(300);
    const now = (await viewport.evaluate((element) => (element as HTMLElement).style.transform)) ?? "";
    if (now && now === last) {
      const match = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)\s*scale\(([-\d.]+)\)/.exec(now);
      if (!match) throw new Error(`unexpected viewport transform: ${now}`);
      return { x: Number(match[1]), y: Number(match[2]), zoom: Number(match[3]) };
    }
    last = now;
  }
  throw new Error(`the whiteboard never settled: ${last}`);
}

async function shot(page: Page, name: string): Promise<void> {
  const dir = process.env.CHAT_PLACE_SHOTS;
  const path = dir ? join(dir, `${name}.png`) : test.info().outputPath(`${name}.png`);
  // Through the protocol, in device pixels (the window runs at 2x):
  // page.screenshot keeps CSS pixels here.
  const cdp = await page.context().newCDPSession(page);
  const { width, height } = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  const { data } = await cdp.send("Page.captureScreenshot", {
    format: "png",
    clip: { x: 0, y: 0, width, height, scale: 1 },
  });
  await cdp.detach();
  await writeFile(path, Buffer.from(data, "base64"));
  await test.info().attach(name, { path, contentType: "image/png" });
}

async function prepareFixture(): Promise<{ userDataDir: string; workspaceDir: string }> {
  const root = await mkdtemp(join(tmpdir(), "codara-chat-place-"));
  const userDataDir = join(root, "user-data");
  const workspaceDir = join(root, "workspace");
  await mkdir(userDataDir, { recursive: true });
  await mkdir(workspaceDir, { recursive: true });
  await writeFile(join(workspaceDir, "README.md"), "# Project\n", "utf8");
  await writeFile(
    join(userDataDir, "spark-state.json"),
    JSON.stringify({
      workspaces: [{ id: WORKSPACE_ID, name: "workspace", cwd: workspaceDir, color: "#F0C419", workers: [] }],
      activeWorkspaceId: WORKSPACE_ID,
    }),
    "utf8",
  );
  return { userDataDir, workspaceDir };
}

async function seedRuns(page: Page, cwd: string): Promise<{ longRun: string; shortRun: string }> {
  return page.evaluate(
    async ({ workspaceCwd, workspaceId }) => {
      const spark = (window as unknown as { spark: any }).spark;
      const long = await spark.orchestration.createRun({ workspaceId, workspaceName: "workspace", cwd: workspaceCwd, title: "Long chat" });
      for (let index = 1; index <= 25; index += 1) {
        await spark.orchestration.addRunMessage({
          runId: long.id,
          author: "user",
          kind: "note",
          message: `Question ${index}: ` + "please explain this part of the code in detail. ".repeat(4),
        });
        await spark.orchestration.addRunMessage({
          runId: long.id,
          author: "spark",
          kind: "note",
          message: `Answer ${index}.\n\n` + "- a point that takes a line of text to read through\n".repeat(6),
        });
      }
      await spark.orchestration.updateWhiteboard({
        runId: long.id,
        action: "replace",
        title: "Request to verified change",
        summary: "A persisted Cora explanation.",
        nodes: [
          { id: "request", kind: "topic", title: "User request", body: "The outcome Cora is coordinating.", x: 80, y: 120 },
          { id: "worker", kind: "flow", title: "Pi worker", body: "Implements and verifies a bounded change.", x: 440, y: 120 },
        ],
        edges: [{ id: "delegates", from: "request", to: "worker", label: "delegates", tone: "accent" }],
      });
      const short = await spark.orchestration.createRun({ workspaceId, workspaceName: "workspace", cwd: workspaceCwd, title: "Short chat" });
      await spark.orchestration.addRunMessage({ runId: short.id, author: "user", kind: "note", message: "Short question." });
      await spark.orchestration.addRunMessage({ runId: short.id, author: "spark", kind: "note", message: "Short answer." });
      return { longRun: long.id as string, shortRun: short.id as string };
    },
    { workspaceCwd: cwd, workspaceId: WORKSPACE_ID },
  );
}
