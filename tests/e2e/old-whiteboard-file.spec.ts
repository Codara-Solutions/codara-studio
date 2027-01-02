import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { studio } from "./viewer-bar-kit";

// A .coraboard an older version saved: Studio has no whiteboard any more, so
// the file opens as the JSON text it is and stays as it was on disk.

const BOARD = `${JSON.stringify(
  {
    format: "codara.whiteboard",
    version: 1,
    exportedAt: "2026-11-17T09:00:00.000Z",
    board: { version: 1, title: "Release plan", nodes: [{ id: "a", kind: "note", title: "Ship it", x: 0, y: 0 }], edges: [], updatedAt: "2026-11-17T09:00:00.000Z" },
  },
  null,
  2,
)}\n`;

test("an old .coraboard file opens as text and is not changed", async () => {
  test.setTimeout(120_000);
  const { app, page, cwd, open } = await studio({ "plan.coraboard": BOARD });
  try {
    await open("plan.coraboard");
    const text = page.locator(".cm-content").filter({ visible: true });
    await expect(text).toContainText("codara.whiteboard", { timeout: 15_000 });
    await expect(text).toContainText("Release plan");
    expect(await readFile(join(cwd, "plan.coraboard"), "utf8")).toBe(BOARD);
  } finally {
    await app.close();
  }
});
