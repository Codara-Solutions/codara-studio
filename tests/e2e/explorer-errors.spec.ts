import { expect, test } from "@playwright/test";
import { build } from "esbuild";

test.use({ channel: process.env.SPARK_E2E_BROWSER_CHANNEL });

test("Explorer reports a duplicate once and releases its error banner", async ({ page }) => {
  const bundle = await build({
    stdin: {
      contents: `
        import { createRoot } from "react-dom/client";
        import FileTree from "./src/renderer/src/components/FileTree";
        const host = createRoot(document.querySelector("#tree"));
        window.attempts = 0;
        window.spark = { fs: {
          list: async () => [],
          addWatchRoot: async () => {},
          setWatchedDirs: async () => [],
          onChanged: () => () => {},
          removeWatchRoot: async () => {},
          createFile: async ({ parentPath, name }) => {
            window.attempts++;
            await new Promise(resolve => { window.finishCreate = resolve; });
            throw new Error("Error invoking remote method 'fs:createFile': Error: EEXIST: file already exists, open '" + parentPath + "/" + name + "'");
          },
        }};
        window.showRoot = cwd => host.render(
          <FileTree cwd={cwd} onOpenFile={() => {}} collapsed={false} onToggleCollapse={() => {}} />
        );
        window.showRoot("/tmp/fake-home/project");
      `,
      resolveDir: process.cwd(),
      loader: "tsx",
    },
    tsconfig: "tsconfig.web.json",
    bundle: true,
    write: false,
    format: "iife",
    loader: { ".svg": "text" },
  });
  await page.setContent('<button id="outside">Outside Explorer</button><div id="tree"></div>');
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  await page.clock.install();
  const alert = page.getByRole("alert");
  const dismiss = page.getByRole("button", { name: "Dismiss Explorer error" });
  const outside = page.getByRole("button", { name: "Outside Explorer" });
  const createDuplicate = async () => {
    await page.getByTitle("New file, folder, or attached folder").click();
    await page.getByRole("button", { name: "New File", exact: true }).click();
    const input = page.getByRole("textbox");
    await input.fill("example.ipynb");
    await input.press("Enter");
    await outside.click();
    await page.evaluate(() => (window as any).finishCreate());
    await expect(alert).toHaveText("example.ipynb already exists.");
  };

  await createDuplicate();
  expect(await page.evaluate(() => (window as any).attempts)).toBe(1);
  await page.clock.fastForward(4000);
  await createDuplicate();
  await page.clock.fastForward(3000);
  await expect(alert).toBeVisible();
  await alert.hover();
  await page.clock.fastForward(7000);
  await expect(alert).toBeVisible();
  await dismiss.focus();
  await outside.hover();
  await page.clock.fastForward(7000);
  await expect(alert).toBeVisible();
  await outside.focus();
  await page.clock.fastForward(6100);
  await expect(alert).toHaveCount(0);

  await createDuplicate();
  await dismiss.press("Enter");
  await expect(alert).toHaveCount(0);
  await createDuplicate();
  await page.evaluate(() => (window as any).showRoot("/tmp/fake-home/other"));
  await expect(alert).toHaveCount(0);
});
