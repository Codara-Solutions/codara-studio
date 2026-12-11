import { test, expect, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { bar, clipboardText, fullScreen, hiddenTabClosesMenu, shots, studio } from "./viewer-bar-kit";

// The viewer bar and its View menu on an image, a video, a sound and a
// .coraboard. Every action the old bar, the floating full screen button and
// the board's own zoom buttons had is on the bar or a row, and works: an
// image's zoom, actual pixels and fit; a player's speed (the chip), volume,
// picture in picture and full screen; a board's zoom, fit (the chip) and
// Save. Each type also walks the menu by keyboard, loses it with its hidden
// tab, and gives focus back to the viewer after a row. With VIEWER_BAR_SHOTS
// set to a folder, it saves the bar and the open menu in dark and light, at
// the default width and with a 480 px pane.

const MARKDOWN = "# Notes\n\nA page to switch to.\n";

/** A plain RGB PNG with a gradient, larger than the pane. */
function png(width: number, height: number): Buffer {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) raw.set([x % 256, y % 256, 140], y * (width * 3 + 1) + 1 + x * 3);
  }
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const frame = Buffer.alloc(8 + data.length + 4);
    frame.writeUInt32BE(data.length, 0);
    body.copy(frame, 4);
    frame.writeUInt32BE(crc32(body), 8 + data.length);
    return frame;
  };
  const header = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 8, 2, 0, 0, 0]);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Two seconds of a 440 Hz tone: 8 kHz, mono, 16 bit. */
function wav(): Buffer {
  const rate = 8000;
  const samples = rate * 2;
  const out = Buffer.alloc(44 + samples * 2);
  out.write("RIFF", 0, "latin1");
  out.writeUInt32LE(36 + samples * 2, 4);
  out.write("WAVEfmt ", 8, "latin1");
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(rate, 24);
  out.writeUInt32LE(rate * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write("data", 36, "latin1");
  out.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i += 1) out.writeInt16LE(Math.round(Math.sin((i / rate) * 2 * Math.PI * 440) * 8000), 44 + i * 2);
  return out;
}

const BOARD = JSON.stringify({
  format: "codara.whiteboard",
  version: 1,
  board: {
    version: 1,
    title: "Release plan",
    nodes: [
      { id: "a", kind: "topic", title: "Ship the bar", x: 0, y: 0 },
      { id: "b", kind: "note", title: "Write the tests", x: 320, y: 0 },
      { id: "c", kind: "note", title: "Take the pictures", x: 160, y: 220 },
    ],
    edges: [
      { id: "ab", from: "a", to: "b" },
      { id: "bc", from: "b", to: "c" },
    ],
  },
});

async function files() {
  return {
    "notes.md": MARKDOWN,
    "wide.png": png(2400, 1800),
    "tone.wav": wav(),
    "clip.webm": await readFile(join(__dirname, "fixtures", "sample-clip.webm")),
    "plan.coraboard": BOARD,
  };
}

const share = ["Copy path", "Open in default app", expect.stringMatching(/^Reveal in /)];
/** A board is Studio's own file: no Open in default app. */
const boardShare = ["Copy path", expect.stringMatching(/^Reveal in /)];

/** After a row ran from a mouse-opened menu, focus is back on what had it. */
async function copyPathKeepsFocus(page: Page, focused: () => Promise<boolean>) {
  const b = bar(page);
  expect(await focused()).toBe(true);
  await b.open();
  await b.row("Copy path").click();
  await expect(b.menu).toHaveCount(0);
  await expect.poll(focused).toBe(true);
  await expect(b.view).toContainText("Copied");
}

test("image: size and type, the chip, Actual pixels and every View row, by keyboard too", async () => {
  test.setTimeout(180_000);
  const { app, page, cwd, open } = await studio(await files());
  try {
    const b = bar(page);
    await open("notes.md");
    await open("wide.png");
    const scroller = page.locator("[data-image-viewport]:visible");
    await expect(scroller).toBeVisible({ timeout: 15_000 });
    await expect(page.locator(".viewer-bar__facts:visible")).toHaveText(/^2400 × 1800 · PNG · \d+(\.\d)? (KB|MB)$/);
    // Fit is below 100%; the old Fit and 100% buttons are gone.
    await expect(b.chip).not.toHaveText("100%");
    const fitted = (await b.chip.textContent())!.trim();
    await expect(page.getByRole("button", { name: /^Fit/ })).toHaveCount(0);
    await shots(page, "image");

    // By keyboard: Actual pixels is 100%, and focus is on the image after it.
    await b.view.focus();
    await page.keyboard.press("Enter");
    await expect(b.menu).toBeVisible();
    expect(await b.rows()).toEqual([
      "Zoom out",
      `Zoom ${fitted}, reset`,
      "Zoom in",
      "Actual pixels",
      "Background, Checkerboard",
      "Full screen",
      "Copy image",
      ...share,
    ]);
    await b.walkTo("Actual pixels");
    await page.keyboard.press("Enter");
    await expect(b.menu).toHaveCount(0);
    await expect(b.chip).toHaveText("100%");
    const onImage = () => scroller.evaluate((el) => el.contains(document.activeElement));
    await expect.poll(onImage).toBe(true);
    // The chip goes back to fit.
    await b.chip.click();
    await expect(b.chip).toHaveText(fitted);
    await expect.poll(onImage).toBe(true);
    // A zoom step from the menu; Escape gives the keys back to the image.
    await b.open();
    await b.row("Zoom in").click();
    await expect(b.chip).not.toHaveText(fitted);
    await page.keyboard.press("Escape");
    await expect.poll(onImage).toBe(true);
    await b.chip.click();

    await fullScreen(page);
    await copyPathKeepsFocus(page, onImage);
    await expect.poll(() => clipboardText(app)).toBe(join(cwd, "wide.png"));
    await b.open();
    await expect(b.row(/^Reveal in /)).toBeEnabled();
    await b.close();

    await hiddenTabClosesMenu(page, "wide.png");
  } finally {
    await app.close();
  }
});

test("video: time and size, the speed chip, Playback and every View row, by keyboard too", async () => {
  test.setTimeout(180_000);
  const { app, page, cwd, open } = await studio(await files());
  try {
    const b = bar(page);
    await open("notes.md");
    await open("clip.webm");
    const video = page.locator("video:visible");
    await expect(page.locator(".viewer-bar__facts:visible")).toHaveText("0:00 / 0:03 · 320 × 180", { timeout: 15_000 });
    // The floating full screen button is gone: full screen is in View.
    await expect(page.getByRole("button", { name: /full screen/i })).toHaveCount(0);
    const speed = page.getByTestId("viewer-speed").filter({ visible: true });
    await expect(speed).toHaveText("1×");
    await expect(b.chip).toHaveCount(0);
    await shots(page, "video");

    // The chip shows the speed the player's own menu sets; a click is 1× again.
    await video.evaluate((el: HTMLVideoElement) => {
      el.playbackRate = 1.5;
    });
    await expect(speed).toHaveText("1.5×");
    await speed.click();
    await expect(speed).toHaveText("1×");
    expect(await video.evaluate((el: HTMLVideoElement) => el.playbackRate)).toBe(1);
    await expect(video).toBeFocused();

    // By keyboard: the Playback section, then the volume by the arrows.
    const pip = await page.evaluate(() => document.pictureInPictureEnabled);
    await b.view.focus();
    await page.keyboard.press("Enter");
    await expect(b.menu).toBeVisible();
    await expect(b.menu).toContainText("Playback");
    expect(await b.rows()).toEqual([
      "Volume, 100%",
      "Speed, 1×",
      "Loop",
      ...(pip ? ["Picture in picture"] : []),
      "Full screen",
      ...share,
    ]);
    await b.walkTo("Volume, 100%");
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowLeft");
    await expect(b.row("Volume, 90%")).toBeFocused();
    expect(await video.evaluate((el: HTMLVideoElement) => el.volume)).toBeCloseTo(0.9);
    await page.keyboard.press("ArrowRight");
    await expect(b.row("Volume, 95%")).toBeFocused();
    await b.close();
    await expect(b.view).toBeFocused();
    // The player's own volume shows on the row.
    await video.evaluate((el: HTMLVideoElement) => {
      el.volume = 0.4;
    });
    await b.open();
    await expect(b.row("Volume, 40%")).toBeVisible();
    // A click on the slider sets the volume and leaves focus on the row, so
    // the arrows walk on from there instead of jumping to the first row.
    const slider = b.menu.locator('input[type="range"]');
    const track = (await slider.boundingBox())!;
    await page.mouse.click(track.x + track.width * 0.9, track.y + track.height / 2);
    await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.volume)).toBeGreaterThan(0.6);
    await expect(b.menu.locator(".view-menu__slider")).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(b.menu.locator(":focus")).toHaveAccessibleName(/^Speed/);
    await b.close();

    if (pip) {
      await b.open();
      await b.toggle("Picture in picture").click();
      await expect.poll(() => page.evaluate(() => document.pictureInPictureElement?.tagName ?? "")).toBe("VIDEO");
      await b.open();
      await expect(b.toggle("Picture in picture")).toHaveAttribute("aria-checked", "true");
      await b.toggle("Picture in picture").click();
      await expect.poll(() => page.evaluate(() => document.pictureInPictureElement?.tagName ?? "")).toBe("");
    }

    await fullScreen(page);
    await video.focus();
    await copyPathKeepsFocus(page, () => video.evaluate((el) => el === document.activeElement));
    await expect.poll(() => clipboardText(app)).toBe(join(cwd, "clip.webm"));

    await hiddenTabClosesMenu(page, "clip.webm");
  } finally {
    await app.close();
  }
});

test("audio: time, type and size, the speed chip and every View row, by keyboard too", async () => {
  test.setTimeout(180_000);
  const { app, page, cwd, open } = await studio(await files());
  try {
    const b = bar(page);
    await open("notes.md");
    await open("tone.wav");
    const audio = page.locator("audio:visible");
    await expect(page.locator(".viewer-bar__facts:visible")).toHaveText("0:00 / 0:02 · WAV · 31 KB", { timeout: 15_000 });
    const speed = page.getByTestId("viewer-speed").filter({ visible: true });
    await expect(speed).toHaveText("1×");
    await shots(page, "audio");

    await audio.evaluate((el: HTMLAudioElement) => {
      el.playbackRate = 0.5;
    });
    await expect(speed).toHaveText("0.5×");
    await speed.click();
    await expect(speed).toHaveText("1×");

    // A sound has no full screen and no picture in picture.
    await b.view.focus();
    await page.keyboard.press("Enter");
    expect(await b.rows()).toEqual(["Volume, 100%", "Speed, 1×", "Loop", ...share]);
    await b.walkTo("Volume, 100%");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowLeft");
    await expect(b.row("Volume, 95%")).toBeFocused();
    expect(await audio.evaluate((el: HTMLAudioElement) => el.volume)).toBeCloseTo(0.95);
    await b.close();

    await audio.focus();
    await copyPathKeepsFocus(page, () => audio.evaluate((el) => el === document.activeElement));
    await expect.poll(() => clipboardText(app)).toBe(join(cwd, "tone.wav"));

    await hiddenTabClosesMenu(page, "tone.wav");
  } finally {
    await app.close();
  }
});

test("board: the title on the left, the zoom chip, Save, and every View row, by keyboard too", async () => {
  test.setTimeout(180_000);
  const { app, page, cwd, open } = await studio(await files());
  try {
    const b = bar(page);
    await open("notes.md");
    await open("plan.coraboard");
    const editor = page.getByTestId("cora-whiteboard-file-editor");
    const canvas = page.getByTestId("cora-whiteboard-canvas").filter({ visible: true });
    await expect(page.getByText("Ship the bar", { exact: true })).toBeVisible({ timeout: 15_000 });
    const left = page.locator(".viewer-bar__board:visible");
    await expect(left).toContainText("Release plan");
    await expect(left).toContainText("Saved");
    await expect(left).toContainText("3 cards · 2 links");
    // The title is left of the chip; the board's own zoom buttons are gone.
    expect((await left.boundingBox())!.x).toBeLessThan((await b.chip.boundingBox())!.x);
    await expect(editor.getByRole("button", { name: "Fit board" })).toHaveCount(0);
    await expect(editor.locator(".react-flow__controls")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
    await expect(b.chip).toHaveText(/^\d+%$/);
    // The board frames itself once its cards are measured: wait until the level holds.
    const level = async () => {
      const first = (await b.chip.textContent())!.trim();
      await page.waitForTimeout(400);
      return first === (await b.chip.textContent())!.trim() ? first : "";
    };
    await expect.poll(level).not.toBe("");
    const fitted = (await b.chip.textContent())!.trim();
    await shots(page, "board");

    // By keyboard: a zoom step, and Escape gives the keys back to the board.
    await b.view.focus();
    await page.keyboard.press("Enter");
    expect(await b.rows()).toEqual([
      "Zoom out",
      `Zoom ${fitted}, reset`,
      "Zoom in",
      "Full screen",
      "Copy as Markdown",
      ...boardShare,
      "Find",
    ]);
    await b.walkTo("Zoom out");
    await page.keyboard.press("Enter");
    await expect(b.chip).not.toHaveText(fitted);
    await page.keyboard.press("Escape");
    await expect(b.menu).toHaveCount(0);
    const onBoard = () => canvas.evaluate((el) => el.contains(document.activeElement));
    await expect.poll(onBoard).toBe(true);
    // The zoom keys and the chip agree; the chip fits the board again.
    await page.keyboard.press("Control+=");
    await page.keyboard.press("Control+=");
    await expect(b.chip).not.toHaveText(fitted);
    await b.chip.click();
    await expect(b.chip).toHaveText(fitted);

    await fullScreen(page);

    await b.open();
    await b.row("Find").click();
    await expect(page.getByRole("textbox", { name: /Find on board/i }).filter({ visible: true })).toBeFocused();
    await page.keyboard.press("Escape");

    // An edit shows Save on the bar until it is saved.
    await editor.getByRole("button", { name: /Add card/ }).click();
    const title = page.getByRole("complementary", { name: "Whiteboard card inspector" }).getByRole("textbox", { name: "Title" });
    await title.fill("Fourth card");
    await title.press("Tab");
    await expect(left).toContainText("Unsaved changes");
    await expect(left).toContainText("4 cards · 2 links");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(left).toContainText("Saved");
    await expect(page.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
    await expect
      .poll(async () => JSON.parse(await readFile(join(cwd, "plan.coraboard"), "utf8")).board.nodes.length)
      .toBe(4);

    await canvas.focus();
    await copyPathKeepsFocus(page, onBoard);
    await expect.poll(() => clipboardText(app)).toBe(join(cwd, "plan.coraboard"));

    await hiddenTabClosesMenu(page, "plan.coraboard");
  } finally {
    await app.close();
  }
});
