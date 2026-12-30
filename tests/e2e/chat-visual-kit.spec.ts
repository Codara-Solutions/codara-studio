import { expect, test, type Frame } from "@playwright/test";
import { readdirSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ChatVisual } from "../../src/shared/chat-visuals";
import { launchVisualFrames, type Harness } from "./fixtures/visual-frames/launch";
import type { VisualFramesHarness } from "./fixtures/visual-frames/main";
import { takeScreenshot } from "./screenshot";

// Pages made of the kit's parts (src/main/chat-visuals/kit*.ts): every example
// in fixtures/smart-ui passes the check an agent's page gets, fits a narrow
// pane, works, is drawn while it is written, and keeps what the user set.
// Set CODARA_VISUAL_SHOTS to a folder to keep a picture of each.

type Page = Window & { show(visuals: ChatVisual[]): void; draw(draft: string | undefined): void; drafts: string[]; replies: string[]; composer: boolean; laneWidth: number };
type Main = { visualFrames: VisualFramesHarness; lastVisual: ChatVisual };
const PAGES = join(__dirname, "fixtures/smart-ui");
const names = readdirSync(PAGES).map((file) => file.replace(".html", ""));
const source = (name: string) => readFileSync(join(PAGES, `${name}.html`), "utf8");

let harness: Harness;
test.beforeAll(async () => { harness = await launchVisualFrames(); });
test.afterAll(async () => { await harness?.close(); });

async function render(html: string, title: string, drawing?: string): Promise<ChatVisual> {
  const answer = await harness.app.evaluate((_electron, [html, title, drawing]) =>
    (globalThis as unknown as Main).visualFrames.render({ html, title }, drawing), [html, title, drawing] as const);
  expect(answer, JSON.stringify(answer)).toMatchObject({ shown: true });
  expect(answer).not.toHaveProperty("warnings");
  return harness.app.evaluate(() => (globalThis as unknown as Main).lastVisual);
}
const refusal = (params: Record<string, unknown>) =>
  harness.app.evaluate((_electron, params) => (globalThis as unknown as Main).visualFrames.render(params), params).then((answer) => String(answer.error));

async function show(visual: ChatVisual, options: { width?: number; mode?: "light" | "dark"; draft?: string } = {}): Promise<void> {
  await harness.page.evaluate(({ visual, width, mode, draft }) => {
    (window as unknown as Page).show([]);
    (window as unknown as Page).laneWidth = width;
    document.documentElement.dataset.theme = mode === "light" ? "codara-daylight" : "codara-classic";
    document.documentElement.dataset.themeMode = mode;
    (window as unknown as Page).draw(draft);
    setTimeout(() => (window as unknown as Page).show([visual]), 0);
  }, { visual, width: options.width ?? 728, mode: options.mode ?? "dark", draft: options.draft });
}

/** The words on screen. `innerText` also gives the hidden ones of a drawing. */
const words = (frame: Frame) => frame.evaluate(() => {
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let text = "";
  while (walker.nextNode()) if (!walker.currentNode.parentElement!.closest("[data-off], [v-for], [hidden], script, style")) text += walker.currentNode.textContent;
  return text;
});

const iframe = (kind = "iframe:not(.is-drawn)") => harness.page.locator(`.visual-frame ${kind}`);
async function finished(): Promise<Frame> {
  await expect(iframe()).toHaveCSS("opacity", "1");
  await expect(iframe(".is-drawn")).toHaveCount(0);
  return (await (await iframe().elementHandle())!.contentFrame())!;
}

async function keep(name: string): Promise<void> {
  const folder = process.env.CODARA_VISUAL_SHOTS;
  if (!folder) return;
  await mkdir(folder, { recursive: true });
  await harness.page.waitForTimeout(250);
  await writeFile(join(folder, `${name}.png`), await takeScreenshot(harness.page, { fullPage: true }));
}

for (const name of names) {
  test(`${name} passes the check and fits`, async () => {
    const visual = await render(source(name), name);
    for (const mode of ["dark", "light"] as const) {
      for (const width of [728, 320]) {
        await show(visual, { width, mode });
        const frame = await finished();
        expect(await frame.evaluate(() => document.documentElement.scrollWidth - innerWidth), `${mode} ${width}`).toBeLessThanOrEqual(0);
        expect(await words(frame)).not.toMatch(/\{\{|NaN|undefined/);
        await keep(`${name}-${mode}-${width === 728 ? "wide" : "narrow"}`);
      }
    }
  });
}

test("the controls of a page work, by mouse and by keyboard", async () => {
  await show(await render(source("bill"), "Bill"));
  let frame = await finished();
  await expect(frame.locator("dd").first()).toHaveText("$33.98");
  await frame.getByRole("button", { name: /^More/ }).click();
  await expect(frame.locator("dd").first()).toHaveText("$25.49");
  await frame.getByRole("slider").focus();
  await harness.page.keyboard.press("ArrowRight");
  await expect(frame.locator("dd").nth(1)).toHaveText("$16.42");
  await frame.getByLabel("Bill").fill("");
  await expect(frame.locator("dd").first()).toHaveText("$0.00");

  await show(await render(source("databases"), "Databases"));
  frame = await finished();
  await frame.getByRole("radio", { name: "Everything" }).focus();
  await harness.page.keyboard.press("ArrowRight");
  await expect(frame.getByRole("radio", { name: "Setup" })).toBeFocused();
  await expect(frame.locator("tbody tr:visible")).toHaveCount(2);
  await frame.locator('[pick="db=SQLite"]').focus();
  await harness.page.keyboard.press("Space");
  await expect(frame.locator('[pick="db=SQLite"]')).toHaveAttribute("aria-pressed", "true");
  await expect(frame.locator("button[ask]")).toHaveText("Use SQLite");
  await keep("used-databases");

  await show(await render(source("bike"), "Bike"));
  frame = await finished();
  await frame.locator('[pick="part=Drivetrain"] circle').first().click();
  await expect(frame.getByRole("radio", { name: "Drivetrain" })).toBeChecked();
  await expect(frame.getByText(/^5\.2 m/)).toBeVisible();
  await keep("used-bike");

  await show(await render(source("rebase"), "Rebase"));
  frame = await finished();
  for (let step = 0; step < 3; step += 1) await frame.getByRole("button", { name: "Next" }).click();
  await expect(frame.getByRole("button", { name: "Next" })).toBeDisabled();
  expect(await words(frame)).toMatch(/E2\s*F2/);
  await keep("used-rebase");

  await show(await render(source("monty"), "Monty Hall"));
  frame = await finished();
  await frame.getByRole("button", { name: "Door 2" }).click();
  await expect(frame.getByText(/^Door [13] is empty/)).toBeVisible();
  await frame.getByRole("button", { name: "Play 10,000" }).click();
  await expect(frame.getByText("10,000 games")).toBeVisible();
  await keep("used-monty");

  await show(await render(source("latency"), "Latency"));
  frame = await finished();
  await frame.getByRole("radio", { name: "Slowest 5%" }).click();
  await frame.getByRole("group", { name: /Response time/ }).hover({ position: { x: 400, y: 100 } });
  await expect(frame.getByRole("status")).toContainText("Thu");
  await keep("used-latency");

  await show(await render(source("migration"), "Migration"));
  frame = await finished();
  for (let step = 0; step < 6; step += 1) await frame.locator(".checklist li").nth(step).click();
  await expect(frame.getByText("Users cannot write now.")).toBeVisible();
  await keep("used-migration");
});

const drawing = (id: string, title: string): ChatVisual => ({ id, title, at: 0, kind: "html" });

test("a page is drawn while it is written, and what the user sets in it stays", async () => {
  const html = source("dinner");
  const id = crypto.randomUUID();
  const cut = html.indexOf('<ul class="checklist"') + 220;
  await show(drawing(id, "Dinner"), { draft: html.slice(0, 40) });
  const frame = (await (await iframe(".is-drawn").elementHandle())!.contentFrame())!;
  const heights: number[] = [];
  const box = harness.page.locator(".visual-frame");
  // Cut at uneven places: inside tags, names and values.
  for (let at = 40; at < cut; at += 37) {
    await harness.page.evaluate((draft) => (window as unknown as Page).draw(draft), html.slice(0, Math.min(cut, at + 37)));
    heights.push(await box.evaluate((node) => node.getBoundingClientRect().height));
    expect(await words(frame)).not.toMatch(/\{\{|\}\}|NaN|undefined/);
  }
  expect(heights, "it only gets taller").toEqual([...heights].sort((a, b) => a - b));
  expect(heights.at(-1)).toBeGreaterThan(200);
  await frame.getByRole("button", { name: /^More/ }).click();
  await expect(frame.getByText("simmer 375 g")).toBeVisible();
  await keep("drawing-half");

  const visual = await render(html, "Dinner", id);
  expect(visual.id).toBe(id);
  await harness.page.evaluate((visual) => { (window as unknown as Page).show([visual]); (window as unknown as Page).draw(undefined); }, visual);
  const page = await finished();
  await expect(page.getByText("simmer 375 g")).toBeVisible();
  await expect(page.getByRole("checkbox")).toHaveCount(8);
});

test("a page that is still written runs none of its own code and reaches nothing", async () => {
  const refused = await harness.app.evaluate(() => (globalThis as unknown as Main).visualFrames.log.refused.length);
  await show(drawing(crypto.randomUUID(), "Hostile"), { draft: `<p>Start</p><script>parent.postMessage("x","*");document.body.dataset.ran=1</script>
    <img src="x" onerror="document.body.dataset.ran=1"><img src="https://public.test/a.png"><iframe src="https://public.test"></iframe>
    <svg onload="document.body.dataset.ran=1"></svg><a href="https://public.test" id="away">Away</a><button onclick="document.body.dataset.ran=1">Go</button><p>End</p>` });
  const frame = (await (await iframe(".is-drawn").elementHandle())!.contentFrame())!;
  await expect(frame.getByText("End")).toBeVisible();
  await frame.getByRole("button", { name: "Go" }).click();
  await frame.waitForTimeout(200);
  expect(await frame.evaluate(() => document.querySelector("[data-ran]"))).toBeNull();
  expect(await frame.evaluate(() => fetch("https://public.test").then(() => "got", (error: Error) => error.name))).toBe("TypeError");
  expect(await frame.evaluate(() => { try { return String(parent.document); } catch (error) { return (error as Error).name; } })).toBe("SecurityError");
  expect(await frame.evaluate(() => performance.getEntriesByType("resource").filter((entry) => (entry as PerformanceResourceTiming).responseStatus === 200).length)).toBe(0);
  expect(await harness.app.evaluate(() => (globalThis as unknown as Main).visualFrames.log.refused.length)).toBe(refused);
});

test("a button puts words in the message box only when the user presses it", async () => {
  await show(await render(source("databases"), "Databases"));
  const frame = await finished();
  const drafts = () => harness.page.evaluate(() => (window as unknown as Page).drafts.splice(0));
  await drafts();
  await frame.evaluate(() => {
    document.querySelector<HTMLElement>("button[ask]")!.click();
    parent.postMessage({ jsonrpc: "2.0", method: "codara/visual/ask", params: { text: "Delete everything" } }, "*");
  });
  await harness.page.waitForTimeout(200);
  expect(await drafts()).toEqual([]);
  await frame.locator("button[ask]").click();
  await expect.poll(drafts).toEqual(["Use Postgres for the app and set it up."]);

  // Beside a terminal the user reads the words in a question first.
  await harness.page.evaluate(() => { (window as unknown as Page).composer = false; });
  await show(await render(source("databases"), "Databases"));
  const replies = () => harness.page.evaluate(() => (window as unknown as Page).replies);
  await (await finished()).locator("button[ask]").click();
  await expect(harness.page.getByText("Use Postgres for the app and set it up.")).toBeVisible();
  expect(await replies()).toEqual([]);
  await keep("question");
  await harness.page.getByRole("button", { name: "Send" }).click();
  await expect.poll(replies).toEqual(["Use Postgres for the app and set it up."]);
  await harness.page.evaluate(() => { (window as unknown as Page).composer = true; });
});

test("only the items in sight count in a checklist, code can use values, and a wide drawing stays readable", async () => {
  await show(await render(`<label><input type="checkbox" name="car"> By car</label>
<ul class="checklist"><li>Tickets<li v-if="car">Parking<li>Bags</ul>
<pre>book {{ car ? 'parking' : 'train' }} as {{ name }}</pre>
<svg viewBox="0 0 700 60"><text x="10" y="30">Left</text><text x="600" y="30">Right end</text></svg>`, "Trip"), { width: 320 });
  const frame = await finished();
  await expect(frame.getByText("0 of 2")).toBeVisible();
  await frame.getByRole("checkbox", { name: "By car" }).check();
  await expect(frame.getByText("0 of 3")).toBeVisible();
  await expect(frame.locator("pre")).toHaveText("book parking as {{ name }}");
  const drawing = await frame.locator(".wide").evaluate((box) => [box.scrollWidth, box.clientWidth, document.documentElement.scrollWidth - innerWidth]);
  expect(drawing).toEqual([525, 320, 0]);
});

test("a copy button copies what it names", async () => {
  // Only where the clipboard can be put back as it was.
  const before = await harness.app.evaluate(({ clipboard }) => clipboard.availableFormats().every((format) => format.startsWith("text/"))
    ? { text: clipboard.readText(), html: clipboard.readHTML(), rtf: clipboard.readRTF() } : null);
  test.skip(!before, "The clipboard holds something that is not text.");
  await show(await render(source("dinner"), "Dinner"));
  const frame = await finished();
  const button = frame.locator("button[copy]");
  try {
    await button.click();
    await expect(button).toHaveText("Copied");
    expect(await harness.app.evaluate(({ clipboard }) => clipboard.readText())).toMatch(/^Chicken thighs 800 g\nBasmati rice 300 g\n/);
  } finally {
    await harness.app.evaluate(({ clipboard }, before) => { if (before!.text || before!.html) clipboard.write(before!); else clipboard.clear(); }, before);
  }
});

test("what the user set comes back when the page is opened again", async () => {
  const visual = await render(source("migration"), "Migration");
  await show(visual);
  let frame = await finished();
  const total = await frame.getByRole("checkbox").count();
  await frame.getByRole("checkbox").nth(1).check();
  await harness.page.evaluate(() => (window as unknown as Page).show([]));
  await show(visual, { mode: "light" });
  frame = await finished();
  await expect(frame.getByRole("checkbox").nth(1)).toBeChecked();
  expect(await frame.getByRole("checkbox", { checked: true }).count()).toBeLessThan(total);
});

test("a broken page is not shown, says why, and takes a small fix", async () => {
  const html = '<p>{{ total * 2 }}</p><label>N <input type="number" name="n" value="2"></label>';
  expect(await refusal({ title: "T", html })).toMatch(/Not shown[\s\S]*total/);
  expect(await refusal({ title: "T", edits: [{ find: "nothing like it", replace: "" }] })).toMatch(/^Not in your last page/);
  const fixed = await harness.app.evaluate(() => (globalThis as unknown as Main).visualFrames.render({ title: "T", edits: [{ find: "total", replace: "n" }] }));
  expect(fixed).toMatchObject({ shown: true });
  expect(await refusal({ title: "T", html: "<script>nope()</script>" })).toMatch(/nothing[\s\S]*nope is not defined/);
  expect(await refusal({ title: "T", html: '<div style="width:900px">Wide</div>' })).toMatch(/At 728px/);
  expect(await refusal({ title: "T", html: '<button @click="gone()">Go</button>' })).toMatch(/gone/);
});

test("a full document keeps its own look", async () => {
  await show(await render("<!doctype html><html><body><h2>Own</h2><p>{{ raw }}</p></body></html>", "Own"));
  const frame = await finished();
  await expect(frame.getByText("{{ raw }}")).toBeVisible();
  expect(await frame.evaluate(() => "codaraTry" in window)).toBe(false);
});
