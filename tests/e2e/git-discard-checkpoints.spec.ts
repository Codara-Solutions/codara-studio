import { expect, test } from "@playwright/test";
import { _electron as electron, type ElectronApplication } from "playwright";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chooseMore, openChanges, prepare, roomy, shots } from "./source-control-fixture";

test("Source Control restores a guarded discard only while the file still matches", async () => {
  test.skip(process.platform === "win32", "the checkpoint tool is a POSIX executable");
  test.setTimeout(120_000);
  const { root, repo, env } = await prepare();
  let app: ElectronApplication | null = null;
  try {
    const bin = join(env.HOME, ".local", "bin");
    const readme = join(repo, "README.md");
    const calls = join(env.HOME, "calls");
    const id = "a".repeat(32);
    await mkdir(bin, { recursive: true });
    await writeFile(
      join(bin, "discard-checkpoint"),
      `#!/bin/sh
set -eu
echo "$1" >> "$HOME/calls"
case "$1" in
  list)
    test "$2" = --repo && test "$4" = --json || exit 1
    ready=false
    if [ "$(cat "$3/README.md")" = "# widgets" ]; then ready=true; fi
    printf '[{"id":"${id}","createdAt":1797050000000,"files":["README.md"],"restorable":%s}]' "$ready"
    ;;
  restore)
    test "$2" = "${id}" && test "$3" = --repo || exit 1
    test "$(cat "$4/README.md")" = "# widgets"
    echo "saved edit" > "$4/README.md"
    ;;
  *) exit 1 ;;
esac
`,
      { mode: 0o755 },
    );
    app = await electron.launch({ args: ["."], env });
    const page = await app.firstWindow();
    await expect(page.getByTestId("source-tree")).toBeVisible({ timeout: 45_000 });
    await roomy(app, page);
    expect(existsSync(calls)).toBe(false);
    await chooseMore(page, "Restore discarded changes");
    await page.getByRole("button", { name: "Restore discarded changes" }).click();
    const restore = page.getByRole("button", { name: /^Restore README.md from / });
    await expect(restore).toBeVisible();
    await shots(page, "discard-guard");
    expect(await readFile(calls, "utf8")).toBe("list\n");

    await writeFile(readme, "newer edit\n");
    await restore.click();
    await expect(page.getByText(/^Checkpoint unavailable/)).toBeVisible();
    await expect(page.getByText(/^Unavailable\. The file/)).toBeVisible();
    await expect(restore).toHaveCount(0);
    expect(await readFile(readme, "utf8")).toBe("newer edit\n");
    expect(await readFile(calls, "utf8")).not.toContain("restore");

    await writeFile(readme, "# widgets\n");
    await page.getByTitle("Refresh discard checkpoints").click();
    await restore.click();
    await expect(page.getByText("Restored", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "‹ Back" }).click();
    await openChanges(page);
    await expect(page.getByTitle("Modified: README.md")).toBeVisible();
    expect(await readFile(readme, "utf8")).toBe("saved edit\n");
    expect((await readFile(calls, "utf8")).match(/restore/g)).toHaveLength(1);
    await shots(page, "discard-restored");
  } finally {
    await app?.close();
    await rm(root, { recursive: true, force: true });
  }
});
