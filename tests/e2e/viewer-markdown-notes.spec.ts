import { expect, test, type Page } from "@playwright/test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { bar, eachLook, SHOTS, studio, type Studio } from "./viewer-bar-kit";

// A note or report as people really write them: opened, read, ticked, edited
// and saved without a line changing that nobody touched.

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAGQAAAAoCAIAAACHGsgUAAAAWklEQVR42u3QQREAAAgDINe/9IzhzxMI0JWUR6sCWbJkyZIlS4EsWbJkyZIlS4EsWbJkyZIlS4EsWbJkyZIlS4EsWbJkyZIlS4EsWbJkyZIlS4EsWbJkyfo2Bc4BT5xvHhsAAAAASUVORK5CYII=", "base64");
const LONG = "which has been waiting on customs papers since the second week of September and will not leave until someone signs for it in person at the desk";

// Odd on purpose: mixed line endings, trailing spaces, * and + bullets, an
// uneven table, no newline at the end.
const REPORT = [
  "---\r\n", "title: Supplier review\r\n", "tags: [procurement, q3]\r\n", "---\r\n", "\r\n",
  "# Supplier review\r\n", "\r\n",
  "Three were late. See [next steps](#next-steps), the [notes](notes.md#open-points) or the export.[^1]  \r\n", "\r\n",
  "![Lead times](images/lead%20times.png)\r\n", "\r\n", "![Site plan](images/none.png)\r\n", "\r\n",
  "Next steps\n", "----------\n", "\n",
  "* [x] Ask for a new date\n", `* [ ] Call the warehouse about the delivery, ${LONG}\n`, "    + [ ] Bring the papers\n", `+ A plain point ${LONG}\n`, "\n",
  "| Supplier | Agreed days | Actual days | Orders | Status of the account | Comment |\r\n", "|---|--:|--:|--:|---|---|\r\n",
  ...Array.from({ length: 12 }, (_, i) => `|Supplier ${i + 1}  | 14|${14 + i}| ${i * 3} |Under review| Waiting for papers from customs  |\r\n`), "\r\n",
  "> Decision: keep them until January.\r\n", "\r\n",
  "```python\r\n", "def late(orders):\r\n", "\treturn [o for o in orders if o.late]\r\n", "```\r\n", "\r\n",
  "```mermaid\r\n", "graph LR\r\n", "  A[Order] --> B[Late?]\r\n", "```\r\n", "\r\n",
  "مرحبا بالعالم هذا نص من اليمين إلى اليسار\r\n", "\r\n", "- عنصر أول\r\n", "- item two\r\n", "\r\n",
  ...Array.from({ length: 30 }, (_, i) => `Paragraph ${i + 1}: the delivery, ${LONG}.\r\n\r\n`),
  "[^1]: Taken from the export of 12 October.",
].join("");

let s: Studio;
const mode = (page: Page, name: string) => page.getByRole("button", { name, exact: true }).filter({ visible: true }).click();
const disk = (name: string) => readFile(join(s.cwd, name), "utf8");
const preview = () => s.page.locator(".spark-markdown:visible");
const topText = (selector: string) => s.page.locator(selector).filter({ visible: true }).first().evaluate((root) => {
  const box = root.getBoundingClientRect();
  const found = [...Array.from(root.querySelectorAll("p, li, h1, h2, td, .cm-line"))].find((el) => el.textContent?.trim() && el.getBoundingClientRect().bottom > box.top + 6);
  return found?.textContent?.trim().slice(0, 14);
});

test.beforeAll(async () => {
  s = await studio({
    "report.md": REPORT,
    "notes.md": `# Notes\n\n${"Text\n\n".repeat(80)}## Open points\n\nHere.\n\n${"More\n\n".repeat(80)}`,
    "one.json": JSON.stringify({ id: "PLACE", rows: Array.from({ length: 200 }, (_, i) => ({ id: i, name: `Row ${i}`, ok: true })) }).replace('"PLACE"', "12345678901234567890"),
    "memo.txt": Buffer.from("R\u00e9sum\u00e9 of the caf\u00e9 meeting\r\nSecond line\r\n", "latin1"),
    "cut.log": Buffer.concat([Buffer.from("08:00 déjà reçu, tout est réglé\n08:01 fin"), Buffer.from([0xc3])]),
  });
  await mkdir(join(s.cwd, "images"));
  await writeFile(join(s.cwd, "images", "lead times.png"), PNG);
});
test.afterAll(() => s?.app.close());

test("a report reads well, its links and boxes work, and a tick changes one letter on disk", async () => {
  const { page } = s;
  await s.open("report.md");
  await expect(page.locator(".md-writing .cm-content:visible")).toBeVisible();
  await mode(page, "Preview");
  await expect(preview().locator("dl")).toHaveText("titleSupplier reviewtagsprocurement, q3");
  await expect(preview().locator("h1")).toHaveText("Supplier review");
  await expect(preview().getByText("Cannot show image: Site plan")).toBeVisible();
  await expect(preview().locator(".spark-mermaid svg")).toBeVisible({ timeout: 20_000 });
  await expect(preview().locator("p[dir=rtl]")).toHaveCSS("direction", "rtl");
  await expect(preview().locator("li[dir=ltr], ul:not([dir]) li[dir=rtl]").first()).toBeAttached();

  await preview().getByRole("link", { name: "next steps" }).click();
  await expect.poll(() => topText(".spark-markdown")).toBe("Next steps");
  await preview().locator("sup a").click();
  await expect(preview().getByText("Taken from the export")).toBeInViewport();
  await preview().locator("a[data-footnote-backref]").click();
  await expect(preview().getByText("Three were late")).toBeInViewport();

  await preview().locator("pre", { hasText: "def late" }).hover();
  await preview().getByRole("button", { name: "Copy code" }).click();
  await expect(preview().getByRole("button", { name: "Copied" })).toBeVisible();
  expect(await s.app.evaluate(({ clipboard }) => clipboard.readText())).toBe("def late(orders):\n\treturn [o for o in orders if o.late]");

  await preview().getByRole("checkbox").nth(1).click();
  await expect(preview().getByRole("checkbox").nth(1)).toBeChecked();
  expect(await disk("report.md")).toBe(REPORT);
  await page.keyboard.press("ControlOrMeta+s");
  const ticked = REPORT.replace("* [ ] Call", "* [x] Call");
  await expect.poll(() => disk("report.md")).toBe(ticked);

  await mode(page, "Edit");
  await page.locator(".cm-content:visible").focus();
  await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End");
  await page.keyboard.type(" Checked.");
  await page.keyboard.press("ControlOrMeta+s");
  await expect.poll(() => disk("report.md")).toBe(`${ticked} Checked.`);

  // Rewritten by an agent while open: the text follows in place.
  await writeFile(join(s.cwd, "report.md"), REPORT.replace("Three were late", "Four were late"));
  await expect(page.locator(".cm-content:visible")).not.toContainText("Checked.", { timeout: 10_000 });
  await page.locator(".cm-scroller:visible").evaluate((el) => { el.scrollTop = 0; });
  await expect(page.locator(".cm-content:visible")).toContainText("Four were late");

  await mode(page, "Preview");
  await preview().getByRole("link", { name: "notes" }).click();
  await expect(page.getByRole("tab", { name: "notes.md" })).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => topText(".spark-markdown")).toBe("Open points");
});

test("Edit and Preview keep the place, with no blank or unstyled frame between them", async () => {
  const { page } = s;
  await s.open("report.md");
  await mode(page, "Edit");
  await page.locator(".cm-scroller:visible").evaluate((el) => { el.scrollTop = el.scrollHeight * 0.7; });
  await page.waitForTimeout(300);
  const place = await topText(".cm-scroller");
  expect(place).toMatch(/^Paragraph/);
  // What each painted frame shows during the switches.
  await page.evaluate(() => {
    const frames: string[] = [];
    (window as unknown as { frames: string[] }).frames = frames;
    const shown = (el: Element | null) => !!el && getComputedStyle(el).visibility !== "hidden" && el.getBoundingClientRect().height > 100 && !!el.textContent;
    const look = () => {
      const editor = Array.from(document.querySelectorAll(".cm-content")).find(shown);
      const reading = Array.from(document.querySelectorAll(".spark-markdown__zoom")).find(shown);
      frames.push(reading ? "preview" : !editor || editor.closest('[style*="opacity"]') ? "blank" : editor.closest(".md-writing") ? "edit" : "plain");
      requestAnimationFrame(look);
    };
    look();
  });
  for (let i = 0; i < 4; i++) {
    await mode(page, "Preview");
    await expect.poll(() => topText(".spark-markdown")).toBe(place);
    await mode(page, "Edit");
    await expect.poll(() => topText(".cm-scroller")).toBe(place);
  }
  const frames = await page.evaluate(() => (window as unknown as { frames: string[] }).frames);
  expect(frames.filter((f) => f === "blank" || f === "plain")).toEqual([]);
});

test("rich text pastes as Markdown", async () => {
  const { page } = s;
  await writeFile(join(s.cwd, "paste.md"), "");
  await s.open("paste.md");
  const editor = page.locator(".md-writing .cm-content:visible");
  await editor.focus();
  await editor.evaluate((el) => {
    const data = new DataTransfer();
    data.setData("text/plain", "x");
    data.setData("text/html", `<b style="font-weight:normal"><h2>Plan</h2><p>Ship <span style="font-weight:700">today</span> or <a href="https://example.com/a(b)">ask</a>, <a href="javascript:alert(1)">no</a>.</p>
      <ul><li>One<ul><li>Deep</li></ul></li><li><p>Two</p></li></ul><table><tr><th>A</th><th>B|C</th></tr><tr><td>1</td><td></td></tr></table></b><script>x</script>`);
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await page.keyboard.press("ControlOrMeta+s");
  await expect.poll(() => disk("paste.md")).toBe(
    "## Plan\n\nShip **today** or [ask](https://example.com/a%28b%29), no.\n\n- One\n  - Deep\n- Two\n\n| A | B\\|C |\n| --- | --- |\n| 1 |  |",
  );
});

test("one-line JSON opens laid out, and other encodings are kept", async () => {
  const { page } = s;
  await s.open("one.json");
  const editor = page.locator(".cm-content:visible");
  await expect(editor).toContainText('"id": 12345678901234567890,');
  const before = await disk("one.json");
  await editor.focus();
  await page.keyboard.type("x");
  await page.keyboard.press("ControlOrMeta+s");
  if (SHOTS) await page.screenshot({ path: join(SHOTS, "json.png") });
  await bar(page).open();
  await expect(bar(page).toggle("Formatted")).toBeChecked();
  await bar(page).close();
  await page.getByRole("button", { name: "Edit the original" }).click();
  await expect(editor).toContainText('{"id":12345678901234567890,');
  expect(await disk("one.json")).toBe(before);

  await s.open("memo.txt");
  await expect(editor).toContainText("Résumé of the café");
  await editor.focus();
  await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End");
  await page.keyboard.type("Fin");
  await page.keyboard.press("ControlOrMeta+s");
  await expect.poll(async () => (await readFile(join(s.cwd, "memo.txt"))).toString("latin1")).toBe("Résumé of the café meeting\r\nSecond line\r\nFin");

  await s.open("cut.log");
  await expect(page.getByText("Read only: this file has broken characters").filter({ visible: true })).toBeVisible();
});

test("screenshots", async () => {
  test.skip(!SHOTS, "set VIEWER_BAR_SHOTS");
  const { page } = s;
  await s.open("report.md");
  await eachLook(page, async (folder, name) => {
    for (const view of ["Preview", "Edit"]) {
      await mode(page, view);
      // The theme's own page color; paper, the default, looks the same in both.
      await page.evaluate(() => document.querySelectorAll<HTMLElement>("[data-reader-background]").forEach((el) => { el.dataset.readerBackground = "theme"; }));
      for (const top of [0, 620, 1300]) {
        await page.locator(view === "Preview" ? ".spark-markdown:visible" : ".cm-scroller:visible").evaluate((el, y) => { el.scrollTop = y; }, top);
        await page.waitForTimeout(500);
        await page.screenshot({ path: join(folder, `notes-${view}-${name}-${top}.png`) });
      }
    }
  });
});
